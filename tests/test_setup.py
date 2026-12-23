import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "packages"))

import compass_core.setup as S  # noqa: E402


class FakeRest:
    def __init__(self, sps=None, scopes=None, secrets=None, endpoint=None, deny=()):
        self.sps, self.scopes, self.secrets, self.endpoint, self.deny = sps or [], scopes or [], secrets or [], endpoint, deny
        self.calls = []

    def __call__(self, method, path, body=None):
        self.calls.append((method, path.split("?")[0]))
        if any(d in path for d in self.deny):
            raise RuntimeError("403 PERMISSION_DENIED")
        if path.startswith("/api/2.0/preview/scim/v2/ServicePrincipals") and method == "GET":
            return {"Resources": self.sps}
        if path == "/api/2.0/preview/scim/v2/ServicePrincipals" and method == "POST":
            return {"id": "9", "applicationId": "app-9"}
        if path == "/api/2.0/secrets/scopes/list":
            return {"scopes": [{"name": s} for s in self.scopes]}
        if path.startswith("/api/2.0/secrets/list"):
            return {"secrets": [{"key": k} for k in self.secrets]}
        if "/credentials/secrets" in path:
            return {"secret": "s3cr3t", "expire_time": "2028"}
        if path == "/api/2.0/serving-endpoints" and method == "POST":
            self.endpoint = {"id": "ep-1", "name": body["name"]}
            return self.endpoint
        if path.startswith("/api/2.0/serving-endpoints/") and method == "GET":
            if self.endpoint is None:
                raise RuntimeError("404 RESOURCE_DOES_NOT_EXIST")
            return self.endpoint
        return {}


def test_dry_run_plans_without_writing():
    rest, res = FakeRest(), S.SetupResult()
    sp = S.ensure_scanner_sp(rest, "compass-scanner", False, res, "1")
    S.ensure_secret(rest, sp, "compass", False, res, "1")
    assert sp is None and [s.status for s in res.steps] == ["planned", "planned"]
    assert not [c for c in rest.calls if c[0] in ("POST", "PATCH", "PUT")]


def test_apply_creates_sp_and_stores_secret():
    rest, res = FakeRest(), S.SetupResult()
    sp = S.ensure_scanner_sp(rest, "compass-scanner", True, res, "1")
    S.ensure_secret(rest, sp, "compass", True, res, "1")
    assert sp["applicationId"] == "app-9"
    assert [s.status for s in res.steps] == ["done", "done"]
    assert ("POST", "/api/2.0/secrets/put") in rest.calls


def test_existing_state_is_ok_and_idempotent():
    rest = FakeRest(sps=[{"id": "1", "applicationId": "a"}], scopes=["compass"], secrets=["scanner_client_id", "scanner_client_secret"])
    res = S.SetupResult()
    sp = S.ensure_scanner_sp(rest, "compass-scanner", True, res, "1")
    S.ensure_secret(rest, sp, "compass", True, res, "1")
    assert [s.status for s in res.steps] == ["ok", "ok"]


def test_remote_without_admin_credentials_is_needs_admin_with_action():
    res = S.SetupResult()
    S.ensure_remote(None, "2", "app-9", True, res)
    S.ensure_browse(None, "2", "app-9", True, res)
    assert all(s.status == "needs_admin" for s in res.steps)
    assert "GRANT BROWSE" in res.steps[-1].detail


def test_permission_denied_maps_to_needs_admin():
    rest, res = FakeRest(deny=("/api/2.0/preview/scim",)), S.SetupResult()
    S.ensure_scanner_sp(rest, "compass-scanner", True, res, "1")
    assert res.steps[0].status == "needs_admin"


def test_proxy_config_is_fully_governed():
    cfg = S.proxy_config("compass-llm-governed", "https://h", "databricks-claude-sonnet-4-5", "{{secrets/compass/llm_proxy_token}}", "cat", "sch")
    gw = cfg["ai_gateway"]
    assert gw["usage_tracking_config"]["enabled"] and gw["inference_table_config"]["enabled"]
    assert gw["rate_limits"] and "guardrails" not in gw  # see proxy_config note
    em = cfg["config"]["served_entities"][0]["external_model"]
    assert em["provider"] == "databricks-model-serving"
    assert em["databricks_model_serving_config"]["databricks_api_token"].startswith("{{secrets/")


def test_llm_proxy_create_then_record_setting():
    rest, res, rec = FakeRest(), S.SetupResult(), {}
    cfg = S.proxy_config("p", "https://h", "src", "{{secrets/s/k}}", "c", "s")
    S.ensure_llm_proxy(rest, cfg, "app-sp", True, res, "1", record_setting=lambda k, v: rec.update({k: v}))
    assert res.steps[0].status == "done" and rec == {"llm_endpoint": "p"}
    assert ("POST", "/api/2.0/serving-endpoints") in rest.calls
    assert ("PATCH", "/api/2.0/permissions/serving-endpoints/ep-1") in rest.calls  # permissions use the endpoint id


def test_verify_as_reader_marks_existing_access_ok():
    class R:
        def __call__(self, m, p, body=None):
            if p.endswith("/Me"):
                return {"userName": "app-9"}
            if p.startswith("/api/2.0/sql/warehouses"):
                return {"warehouses": [{"id": "w1"}]}
            if p.startswith("/api/2.0/genie/spaces"):
                return {"spaces": [{"space_id": "s1"}]}
            return {"catalogs": [{"name": "c", "isolation_mode": "ISOLATED"}, {"name": "o", "isolation_mode": "OPEN"}]}
    res = S.SetupResult()
    assert S.verify_as_reader(R(), "2", res)
    assert [s.status for s in res.steps] == ["ok", "ok", "ok"]
    assert "1 workspace-bound" in res.steps[-1].detail


def test_verify_as_reader_unassigned_returns_false():
    def r(m, p, body=None):
        raise RuntimeError("401 Unauthorized")
    assert not S.verify_as_reader(r, "2", S.SetupResult())

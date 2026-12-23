import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "packages"))

from compass_core.models.capability import Availability  # noqa: E402
from compass_core.remote import RemoteClients, classify_error  # noqa: E402


class _Api:
    def __init__(self, fail=None):
        self.fail = fail
        self.calls = []

    def do(self, method, path, body=None):
        self.calls.append((method, path))
        if self.fail:
            raise RuntimeError(self.fail)
        if path.endswith("/Me"):
            return {"userName": "sp-app-id"}
        return {"ok": path}


class _Client:
    def __init__(self, fail=None):
        self.api_client = _Api(fail)


def _clients(fail=None, **kw):
    made = []

    def factory(host, cid, sec):
        made.append(host)
        return _Client(fail)

    c = RemoteClients(local_ws="1", local_rest=lambda *a, **k: "local", local_pg=None, local_identity="me@x",
                      urls={"2": "https://prod.example"}, client_id="cid", client_secret="sec",
                      client_factory=factory, **kw)
    return c, made


def test_local_uses_job_identity_without_capability():
    c, made = _clients()
    t = c.target("1")
    assert t.rest() == "local" and t.capability is None and made == []


def test_remote_ok_builds_client_once_and_reports_available():
    c, made = _clients()
    t = c.target("2")
    assert t.capability.availability == Availability.AVAILABLE
    assert t.identity == "sp-app-id"
    assert t.rest("GET", "/api/2.0/genie/spaces") == {"ok": "/api/2.0/genie/spaces"}
    c.target("2")
    assert made == ["https://prod.example"]


def test_remote_unconfigured_is_not_available():
    c = RemoteClients(local_ws="1", local_rest=None, local_pg=None, local_identity="")
    t = c.target("2")
    assert t.rest is None and t.capability.availability == Availability.NOT_AVAILABLE
    assert "not configured" in t.capability.error


def test_remote_unknown_url():
    c, _ = _clients()
    t = c.target("3")
    assert t.rest is None and "URL unknown" in t.capability.error


def test_remote_auth_failure_is_classified_not_raised():
    c, _ = _clients(fail="401 Unauthorized: invalid access token")
    t = c.target("2")
    assert t.rest is None and "not assigned" in t.capability.error


def test_classify_error():
    assert "IP Access List" in classify_error("403: Source IP address 1.2.3.4 is blocked by Databricks IP ACL")
    assert "lacks permission" in classify_error("403 PERMISSION_DENIED")
    assert "client secret" in classify_error("invalid_client")
    assert "unreachable" in classify_error("Connection timed out")
    assert "serverless" in classify_error(
        "Cert validation failed. Workspace comparison, snp system trusted, and snp trusted workload checks did not pass.")

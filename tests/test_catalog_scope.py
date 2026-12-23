import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "packages"))

from compass_core.catalog_scope import resolve_scope  # noqa: E402
from compass_core.collectors.governance import GovernanceCollector  # noqa: E402
from compass_core.models.capability import Availability  # noqa: E402


def _rest(pages):
    calls = {"n": 0}

    def rest(method, path, body=None):
        i = calls["n"]
        calls["n"] += 1
        return pages[i]
    return rest


def test_scope_splits_readable_and_unreadable_and_skips_platform_catalogs():
    rest = _rest([
        {"catalogs": [{"name": "shared", "catalog_type": "MANAGED_CATALOG", "isolation_mode": "ISOLATED"},
                      {"name": "latam_open", "catalog_type": "MANAGED_CATALOG", "isolation_mode": "OPEN"},
                      {"name": "system", "catalog_type": "SYSTEM_CATALOG"},
                      {"name": "samples", "catalog_type": "SYSTEM_CATALOG"}],
         "next_page_token": "p2"},
        {"catalogs": [{"name": "prod_only", "catalog_type": "MANAGED_CATALOG", "isolation_mode": "ISOLATED"}]},
    ])
    s = resolve_scope("2", rest, hub_readable={"shared", "dev_only", "latam_open"})
    assert s.error is None
    assert s.readable == ["shared"] and s.unreadable == ["prod_only"]  # OPEN = metastore scope, excluded


def test_scope_without_rest_or_catalogs_reports_error():
    assert "not reachable" in resolve_scope("2", None, {"x"}).error
    assert "BROWSE" in resolve_scope("2", _rest([{"catalogs": []}]), {"x"}).error


class _Row:
    def __init__(self, d):
        self.d = d

    def asDict(self, recursive=True):
        return self.d


class _Spark:
    def __init__(self):
        self.queries = []

    def sql(self, q):
        self.queries.append(q)

        class DF:
            def collect(_):
                return [_Row({"total": 10, "with_comment": 1})]
        return DF()


def test_governance_scoped_to_attributed_catalogs():
    sp = _Spark()
    res = GovernanceCollector("c", "2", catalogs=["shared"], unreadable_catalogs=["prod_only"]).collect(sp)
    assert any("table_catalog IN ('shared')" in q for q in sp.queries)
    ids = {f.rule_id for f in res.findings}
    assert ids == {"GOV-025", "MWS-001"}
    cap = {c.id: c for c in res.capabilities}["catalog_attribution"]
    assert cap.availability == Availability.AVAILABLE


def test_governance_never_falls_back_to_hub_view_on_scope_error():
    sp = _Spark()
    res = GovernanceCollector("c", "2", scope_error="no REST").collect(sp)
    assert not any("information_schema.tables" in q for q in sp.queries)
    assert not res.findings
    assert {c.id: c for c in res.capabilities}["catalog_attribution"].availability == Availability.NOT_AVAILABLE


def test_governance_local_legacy_behaviour_unchanged():
    sp = _Spark()
    res = GovernanceCollector("c", "1").collect(sp)
    assert [f.rule_id for f in res.findings] == ["GOV-025"]
    assert "catalog_attribution" not in {c.id for c in res.capabilities}


def test_genie_readiness_scoped_sources():
    from compass_core.collectors.genie_readiness import GenieReadinessCollector

    gr = GenieReadinessCollector("2", catalogs=["b", "a"])
    gr.sources = {"system_ok": True, "catalogs": []}
    gr._matviews = {}
    assert "table_catalog IN ('a', 'b')" in gr._src("tables")
    assert "catalog_name IN ('a', 'b')" in gr._src("schemata")
    hub = GenieReadinessCollector("1")
    hub.sources = {"system_ok": True, "catalogs": []}
    hub._matviews = {}
    assert "IN (" not in hub._src("tables")  # hub keeps the metastore-wide view

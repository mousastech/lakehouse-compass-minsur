"""Unit tests for the storage hygiene collector (D26)."""

import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "packages"))

from compass_core.collectors.storage import (  # noqa: E402
    DEFAULTS, StorageCollector, classify, draft_fixes, reconcile, run_with_budget)
from compass_core.models.finding import Severity  # noqa: E402


def _raw(n, **kw):
    base = {"c": "cat", "s": "sch", "n": n, "table_type": "MANAGED", "fmt": "DELTA", "uc_owner": "a@x.com",
            "created": "2026-01-01", "last_altered": "2026-05-01", "active_bytes": 2_000_000_000, "active_files": 100,
            "po": True, "time_travel_bytes": None, "vacuumable_bytes": None, "write_days": 0, "last_write": None,
            "reads": 0, "readers": 0, "last_read": None, "producer_type": None, "producer_id": None,
            "producer_usd_month": None, "older_than_window": True}
    base.update(kw)
    return base


def test_classify():
    p = DEFAULTS
    assert classify(_raw("a", reads=3), p) == "read"
    assert classify(_raw("a", write_days=5), p) == "written_unread"
    assert classify(_raw("a", write_days=2), p) == "unread"
    assert classify(_raw("a"), p) == "idle"
    assert classify(_raw("a", older_than_window=False), p) == "unread"  # too new to call idle


def test_draft_fixes_quarantine_po_bloat_lc():
    f = draft_fixes(_raw("t1"), "idle", "2026-12-09", ["STO-002"])
    assert [x["kind"] for x in f] == ["quarantine"]
    assert "SET TAGS ('compass_quarantine' = '2026-12-09')" in f[0]["code"] and "UNSET TAGS" in f[0]["rollback"]
    assert "`cat`.`sch`.`t1`" in f[0]["code"]
    # retiring wins: no layout fixes for a table to quarantine
    assert [x["kind"] for x in draft_fixes(_raw("t", po=False), "idle", "d", ["STO-002", "STO-003", "STO-005"], "dt")] == ["quarantine"]
    f = draft_fixes(_raw("t2", po=False, reads=1), "read", "d", ["STO-003", "STO-004", "STO-005"], "dt,region")
    assert [x["kind"] for x in f] == ["predictive_optimization", "bloat", "liquid_clustering"]
    assert "ENABLE PREDICTIVE" in f[0]["code"] and "DISABLE PREDICTIVE" in f[0]["rollback"]
    assert "enableDeletionVectors" in f[1]["code"] and "VACUUM" in f[1]["code"]
    assert "CLUSTER BY (`dt`, `region`)" in f[2]["code"] and "RESTORE TABLE" in f[2]["rollback"]
    # pipeline-owned objects are not tagged by ALTER TABLE
    assert draft_fixes(_raw("mv", table_type="MATERIALIZED_VIEW"), "idle", "d", ["STO-002"]) == []
    # backtick in a name is escaped
    assert "`we``ird`" in draft_fixes(_raw("we`ird"), "idle", "d", ["STO-002"])[0]["code"]


def test_rows_findings_and_summary():
    facts = [{"c": "cat", "s": "sch", "n": "gold_t", "owner": "steward@x.com", "layer": "gold", "cert": ""},
             {"c": "cat", "s": "sch", "n": "read_t", "owner": "s@x.com", "layer": "", "cert": ""}]
    col = StorageCollector("1", "s1", "ws", table_facts=facts, exclude_schemas=["cat.compass"])
    raw = [
        _raw("wu", write_days=20, producer_type="JOB", producer_id="9", producer_usd_month=1500.0),
        _raw("idle_t", active_bytes=200_000_000_000),
        _raw("gold_t"),                                    # idle, has steward, gold → STO-002 + STO-011
        _raw("read_t", reads=10, readers=2, po=False),     # PO off only
        _raw("ext", table_type="EXTERNAL", reads=1),
        {**_raw("own"), "s": "compass"},                   # Compass's own schema → excluded
    ]
    rows = col.build_rows(raw, today="2026-12-09")
    assert len(rows) == 5
    by = {r["table"]: r for r in rows}
    assert by["wu"]["flags"] == "STO-001,STO-010" and by["wu"]["producer"] == "JOB:9"
    assert "STO-011" in by["gold_t"]["flags"] and "STO-010" not in by["gold_t"]["flags"]
    assert by["read_t"]["flags"] == "STO-003" and by["read_t"]["fix_kind"] == "predictive_optimization"
    assert by["read_t"]["savings_usd_month"] == 0.0
    # retire = producer share + all storage of the table
    assert by["wu"]["savings_basis"] == "retire" and by["wu"]["savings_usd_month"] == round(1500 + 2 * 0.023, 2)
    assert by["idle_t"]["storage_usd_month"] == round(200 * 0.023, 2)
    assert by["idle_t"]["avg_file_mb"] == 2000.0

    f = {x.rule_id: x for x in col.findings(rows)}
    assert set(f) == {"STO-001", "STO-002", "STO-003", "STO-010", "STO-011"}
    assert f["STO-001"].severity == Severity.HIGH and f["STO-001"].evidence["attributed_usd_month"] == 1500.0
    assert f["STO-002"].severity == Severity.MEDIUM  # ≥ 100 GB idle
    assert f["STO-003"].evidence["managed_po_off"] == 1 and f["STO-003"].evidence["external"] == 1
    assert all(x.domain == "storage" for x in f.values())

    s = col.summary(rows)
    assert s["tables"] == 5 and s["idle"] == 2 and s["written_unread"] == 1 and s["po_off"] == 1
    assert s["po_on_pct"] == 75.0 and s["time_travel_known"] is False and s["time_travel_gb"] is None


def test_no_facts_means_no_steward_rule():
    col = StorageCollector("1", table_facts=[])
    rows = col.build_rows([_raw("idle_t")], today="d")
    assert "STO-010" not in rows[0]["flags"]
    assert col.summary(rows)["steward_known"] is False


def test_keep_puts_flagged_first_and_caps():
    col = StorageCollector("1", params={"max_rows": 2})
    rows = col.build_rows([_raw("big", reads=1, active_bytes=9e12), _raw("idle_t"), _raw("wu", write_days=9)], today="d")
    kept = col._keep(rows)
    assert [r["table"] for r in kept] == ["idle_t", "wu"] or [r["table"] for r in kept] == ["wu", "idle_t"]


def test_bloat_and_partitions():
    col = StorageCollector("1", params={"bloat_min_gb": 10})
    raw = [
        _raw("fat", reads=5, active_bytes=50e9, time_travel_bytes=90e9, vacuumable_bytes=30e9),   # 120 ≥ 2×50
        _raw("ok", reads=5, active_bytes=50e9, time_travel_bytes=10e9, vacuumable_bytes=0),
        _raw("small_part", reads=9, active_bytes=0.5e9, active_files=100),                         # < 1 GB
        _raw("frag", reads=3, active_bytes=20e9, active_files=2000),                               # 10 MB files
        _raw("fine_part", reads=3, active_bytes=20e9, active_files=100),                           # 200 MB files
        _raw("idle_part", active_bytes=0.5e9),                                                     # idle → retire, not LC
    ]
    parts = {("cat", "sch", n): "dt" for n in ("small_part", "frag", "fine_part", "idle_part")}
    rows = {r["table"]: r for r in col.build_rows(raw, today="d", partitions=parts)}
    assert "STO-004" in rows["fat"]["flags"] and "STO-004" not in rows["ok"]["flags"]
    assert rows["fat"]["savings_basis"] == "vacuum"
    assert rows["fat"]["savings_usd_month"] == round(120 * 0.023 * 0.8, 2)
    assert "STO-005" in rows["small_part"]["flags"] and "STO-005" in rows["frag"]["flags"]
    assert "STO-005" not in rows["fine_part"]["flags"] and "STO-005" not in rows["idle_part"]["flags"]
    assert "liquid_clustering" in rows["frag"]["fix_kind"]
    f = {x.rule_id: x for x in col.findings(list(rows.values()))}
    assert f["STO-004"].evidence["excess_gb"] == 120.0 and f["STO-005"].evidence["tables"] == 2


def test_reconcile_nets_against_finops():
    col = StorageCollector("1")
    rows = col.build_rows([
        _raw("a", write_days=9, producer_type="JOB", producer_id="7", producer_usd_month=100.0, active_bytes=0),
        _raw("b", write_days=9, producer_type="JOB", producer_id="8", producer_usd_month=50.0, active_bytes=0),
    ], today="d")
    summary = col.summary(rows)
    assert summary["savings_usd_month"] == 150.0
    recs = [{"resource_type": "job", "resource_id": "7", "monthly_spend_usd": 400.0, "savings_point_usd": 100.0},
            {"resource_type": "cluster", "resource_id": "8", "monthly_spend_usd": 10.0, "savings_point_usd": 10.0}]
    removed = reconcile(rows, summary, recs)
    by = {r["table"]: r for r in rows}
    assert removed == 25.0 and by["a"]["savings_usd_month"] == 75.0 and by["a"]["overlap_usd_month"] == 25.0
    assert by["b"]["savings_usd_month"] == 50.0  # cluster rec does not touch a job producer
    assert summary["savings_usd_month"] == 125.0 and summary["overlap_removed_usd_month"] == 25.0


class _SlowSpark:
    def __init__(self, delay): self.delay = delay
    def sql(self, q):
        import time
        time.sleep(self.delay)

        class _DF:
            def collect(self_inner):
                class R(dict):
                    def asDict(self, recursive=True): return dict(self)
                return [R(c="c", s="s", n="n", cols="dt")]
        return _DF()


def test_run_with_budget():
    assert run_with_budget(_SlowSpark(0.0), "SELECT 1", 2) == [{"c": "c", "s": "s", "n": "n", "cols": "dt"}]
    assert run_with_budget(_SlowSpark(1.0), "SELECT 1", 0.1) is None


def test_partitions_timeout_marks_capability():
    col = StorageCollector("1", params={"part_timeout_s": 0.1})
    from compass_core.collectors.base import CollectorResult
    res = CollectorResult()
    assert col._partitions(_SlowSpark(1.0), [_raw("x", reads=1)], res) == {}
    assert col.partitions_checked == "timeout"
    assert res.capabilities[0].id == "storage_partitions" and res.capabilities[0].availability.value == "NOT_AVAILABLE"

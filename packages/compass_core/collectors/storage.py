"""Storage hygiene collector (D26).

Metastore-wide, like the metadata collector: it runs once, for the local workspace,
over the tables the scan identity can see in information_schema. One query joins

  * information_schema.tables            — type, format, UC owner, created / altered
  * storage.table_metrics_history        — latest snapshot: active bytes/files, PO flag,
                                           time-travel / vacuumable bytes (often NULL)
  * access.table_lineage (all workspaces) — write days, reads and readers in the window,
                                           and the JOB/PIPELINE that writes the table
  * billing.usage × list_prices          — the producer's cost, split evenly across the
                                           tables it writes (simple allocation)

and the Tag Profile facts from the metadata collector add the steward / layer /
certification roles. Rules:

  STO-001  written and never read in the window (producer cost attributed)
  STO-002  idle: no writes and no reads in the window, created before it
  STO-003  managed tables with Predictive Optimization off + external tables (no PO)
  STO-004  time travel + vacuumable bytes ≥ 2× the active data (MERGE / overwrite bloat) —
           only where table_metrics_history populates those columns
  STO-005  partitioned tables with small files or too small to partition → liquid clustering
           (information_schema.columns, run under a time budget; skipped when it runs out)
  STO-010  unread / idle tables with no steward — quarantine first
  STO-011  certified or gold tables that nobody reads

Lineage does not see reads made directly against storage paths, so every
unread/idle finding asks the owner to confirm before anything is touched. Each
flagged row carries a deterministic SQL draft + rollback; the app turns them into
ProposedChanges (NEEDS_INFO) — Compass never executes them."""

from __future__ import annotations

import json
import threading
from datetime import date
from typing import Any, Iterable

from ..models.capability import Availability
from ..models.finding import Finding, Severity
from .base import CollectorResult, SparkLike, cap, rows_as_dicts, sysref

_INTERNAL = ("system", "samples", "__databricks_internal", "hive_metastore")
_TYPES = ("MANAGED", "EXTERNAL", "STREAMING_TABLE", "MATERIALIZED_VIEW")
QUARANTINE_TAG = "compass_quarantine"

DEFAULTS: dict[str, Any] = {
    "window_days": 90,          # reads/writes look-back (lineage)
    "cost_days": 30,            # producer cost look-back (billing), scaled to a month
    "min_write_days": 5,        # STO-001: written on at least this many days
    "usd_per_gb_month": 0.023,  # assumption: standard object storage list price
    "max_rows": 3000,           # storage_tables rows persisted (flagged first)
    "top_evidence": 25,         # tables listed in each finding's evidence
    "bloat_min_gb": 10,         # STO-004: active data at least this big
    "bloat_ratio": 2.0,         # STO-004: (time travel + vacuumable) ÷ active at least this
    "bloat_recoverable": 0.8,   # STO-004: share of the excess a VACUUM/retention fix reclaims (assumption)
    "part_mb_max": 32,          # STO-005: average file below this is fragmented
    "part_min_gb": 1,           # STO-005: below this a table does not need partitions
    "part_timeout_s": 240,      # STO-005: time budget for the information_schema.columns scan
}


def _q(fq: str) -> str:
    return ".".join("`" + p.replace("`", "``") + "`" for p in fq.split("."))


def _lit(s: str) -> str:
    return "'" + str(s).replace("\\", "\\\\").replace("'", "\\'") + "'"


def tables_sql(p: dict[str, Any], catalogs: Iterable[str] | None = None) -> str:
    """`catalogs` (multi-workspace F2): restrict to the catalogs attributed to a
    remote workspace; None = every catalog the scan identity can read (hub)."""
    internal = ", ".join(_lit(c) for c in _INTERNAL)
    scope = (" AND table_catalog IN (" + (", ".join(_lit(c) for c in sorted(set(catalogs))) or "''") + ")") if catalogs is not None else ""
    types = ", ".join(_lit(t) for t in _TYPES)
    w, cd = int(p["window_days"]), int(p["cost_days"])
    return f"""
WITH t AS (
  SELECT table_catalog AS c, table_schema AS s, table_name AS n, table_type, data_source_format AS fmt,
         table_owner AS uc_owner, CAST(created AS DATE) AS created, CAST(last_altered AS DATE) AS last_altered
  FROM {sysref('information_schema.tables')}
  WHERE table_type IN ({types}) AND table_schema <> 'information_schema'
    AND table_catalog NOT IN ({internal}) AND table_catalog NOT RLIKE '^__'{scope}
),
m AS (
  SELECT catalog_name AS c, schema_name AS s, table_name AS n, active_bytes, active_files,
         predictive_optimization_enabled AS po, time_travel_bytes, vacuumable_bytes
  FROM {sysref('storage.table_metrics_history')}
  WHERE snapshot_date = (SELECT MAX(snapshot_date) FROM {sysref('storage.table_metrics_history')})
    AND table_dropped_time IS NULL
),
lin AS (
  SELECT source_table_full_name AS src, target_table_full_name AS tgt, entity_type, entity_id,
         created_by, event_date
  FROM {sysref('access.table_lineage')}
  WHERE event_date >= DATE_SUB(CURRENT_DATE(), {w})
),
w AS (
  SELECT tgt AS fq, COUNT(DISTINCT event_date) AS write_days, MAX(event_date) AS last_write
  FROM lin WHERE tgt IS NOT NULL GROUP BY tgt
),
r AS (
  SELECT src AS fq, COUNT(*) AS reads, COUNT(DISTINCT created_by) AS readers, MAX(event_date) AS last_read
  FROM lin WHERE src IS NOT NULL GROUP BY src
),
prod AS (
  SELECT tgt AS fq, entity_type, entity_id, COUNT(*) AS k
  FROM lin WHERE tgt IS NOT NULL AND entity_type IN ('JOB', 'PIPELINE') AND entity_id IS NOT NULL
    AND event_date >= DATE_SUB(CURRENT_DATE(), {cd})
  GROUP BY ALL
),
top_prod AS (
  SELECT fq, entity_type, entity_id FROM (
    SELECT *, ROW_NUMBER() OVER (PARTITION BY fq ORDER BY k DESC, entity_id) AS rk FROM prod) WHERE rk = 1
),
ntab AS (SELECT entity_type, entity_id, COUNT(DISTINCT fq) AS n_tables FROM prod GROUP BY ALL),
cost AS (
  SELECT CASE WHEN u.usage_metadata.dlt_pipeline_id IS NOT NULL THEN 'PIPELINE' ELSE 'JOB' END AS entity_type,
         COALESCE(u.usage_metadata.dlt_pipeline_id, u.usage_metadata.job_id) AS entity_id,
         SUM(u.usage_quantity * COALESCE(lp.pricing.default, 0)) AS usd
  FROM {sysref('billing.usage')} u
  LEFT JOIN {sysref('billing.list_prices')} lp
    ON u.sku_name = lp.sku_name AND u.usage_unit = lp.usage_unit
   AND u.usage_end_time >= lp.price_start_time
   AND (u.usage_end_time < lp.price_end_time OR lp.price_end_time IS NULL)
  WHERE u.usage_date >= DATE_SUB(CURRENT_DATE(), {cd})
    AND (u.usage_metadata.job_id IS NOT NULL OR u.usage_metadata.dlt_pipeline_id IS NOT NULL)
  GROUP BY ALL
)
SELECT t.c, t.s, t.n, t.table_type, t.fmt, t.uc_owner,
       CAST(t.created AS STRING) AS created, CAST(t.last_altered AS STRING) AS last_altered,
       m.active_bytes, m.active_files, m.po, m.time_travel_bytes, m.vacuumable_bytes,
       COALESCE(w.write_days, 0) AS write_days, CAST(w.last_write AS STRING) AS last_write,
       COALESCE(r.reads, 0) AS reads, COALESCE(r.readers, 0) AS readers, CAST(r.last_read AS STRING) AS last_read,
       tp.entity_type AS producer_type, tp.entity_id AS producer_id,
       ROUND(cost.usd / NULLIF(nt.n_tables, 0) * 30.0 / {cd}, 2) AS producer_usd_month,
       (t.created < DATE_SUB(CURRENT_DATE(), {w})) AS older_than_window
FROM t
LEFT JOIN m ON m.c = t.c AND m.s = t.s AND m.n = t.n
LEFT JOIN w ON w.fq = concat_ws('.', t.c, t.s, t.n)
LEFT JOIN r ON r.fq = concat_ws('.', t.c, t.s, t.n)
LEFT JOIN top_prod tp ON tp.fq = concat_ws('.', t.c, t.s, t.n)
LEFT JOIN ntab nt ON nt.entity_type = tp.entity_type AND nt.entity_id = tp.entity_id
LEFT JOIN cost ON cost.entity_type = tp.entity_type AND cost.entity_id = tp.entity_id
"""


def partitions_sql(catalogs: Iterable[str]) -> str:
    """Partition columns (in order) per table, restricted to the catalogs in scope —
    information_schema.columns covers the whole metastore and is the slow part."""
    cats = ", ".join(_lit(c) for c in sorted(set(catalogs))) or "''"
    return f"""
SELECT table_catalog AS c, table_schema AS s, table_name AS n,
       array_join(transform(array_sort(collect_list(struct(partition_index, column_name))), x -> x.column_name), ',') AS cols
FROM {sysref('information_schema.columns')}
WHERE partition_index IS NOT NULL AND table_catalog IN ({cats})
GROUP BY ALL
"""


def run_with_budget(spark: SparkLike, query: str, timeout_s: float) -> list[dict[str, Any]] | None:
    """Run a query in a worker thread; None when it does not finish within the budget.
    On Spark Connect (serverless) the query is tagged and interrupted on timeout so it
    does not keep burning the warehouse; elsewhere it is simply abandoned."""
    tag = "compass_storage_partitions"
    out: dict[str, Any] = {}

    def work() -> None:
        try:
            # Classic compute exposes addTag but raises ONLY_SUPPORTED_WITH_SPARK_CONNECT;
            # tagging is only for interrupting on timeout, so it is best-effort.
            try:
                spark.addTag(tag)  # type: ignore[attr-defined]
            except Exception:
                pass
            out["rows"] = rows_as_dicts(spark, query)
        except Exception as e:  # pragma: no cover - live only
            out["error"] = e
        finally:
            if hasattr(spark, "removeTag"):
                try:
                    spark.removeTag(tag)  # type: ignore[attr-defined]
                except Exception:
                    pass

    t = threading.Thread(target=work, daemon=True)
    t.start()
    t.join(timeout_s)
    if t.is_alive():
        if hasattr(spark, "interruptTag"):
            try:
                spark.interruptTag(tag)  # type: ignore[attr-defined]
            except Exception:
                pass
        return None
    if "error" in out:
        raise out["error"]
    return out.get("rows", [])


def _f(v: Any) -> float:
    try:
        return float(v) if v is not None else 0.0
    except (TypeError, ValueError):
        return 0.0


def _gb(b: Any) -> float | None:
    return round(_f(b) / 1e9, 3) if b is not None else None


def classify(r: dict[str, Any], p: dict[str, Any]) -> str:
    """read | written_unread | idle | unread (written on too few days or too new)."""
    reads, wd = int(r.get("reads") or 0), int(r.get("write_days") or 0)
    if reads > 0:
        return "read"
    if wd >= int(p["min_write_days"]):
        return "written_unread"
    if wd == 0 and r.get("older_than_window"):
        return "idle"
    return "unread"


def draft_fixes(r: dict[str, Any], status: str, today: str, flags: list[str],
                part_cols: str = "") -> list[dict[str, str]]:
    """Deterministic SQL drafts (kind, code, rollback) for one table, most decisive first;
    never executed by Compass. A table to retire gets only the quarantine draft — fixing
    the layout of data nobody reads is wasted work."""
    fq = f"{r['c']}.{r['s']}.{r['n']}"
    q = _q(fq)
    ttype = str(r.get("table_type") or "")
    if status in ("written_unread", "idle") and ttype in ("MANAGED", "EXTERNAL"):
        return [{"kind": "quarantine",
                 "code": f"ALTER TABLE {q} SET TAGS ({_lit(QUARANTINE_TAG)} = {_lit(today)});",
                 "rollback": f"ALTER TABLE {q} UNSET TAGS ({_lit(QUARANTINE_TAG)});"}]
    out: list[dict[str, str]] = []
    if ttype == "MANAGED" and r.get("po") is False:
        out.append({"kind": "predictive_optimization",
                    "code": f"ALTER TABLE {q} ENABLE PREDICTIVE OPTIMIZATION;",
                    "rollback": f"ALTER TABLE {q} DISABLE PREDICTIVE OPTIMIZATION;"})
    if "STO-004" in flags:
        out.append({"kind": "bloat",
                    "code": (f"-- MERGE/UPDATE rewrite whole files without deletion vectors; then reclaim the excess\n"
                             f"ALTER TABLE {q} SET TBLPROPERTIES ('delta.enableDeletionVectors' = 'true');\n"
                             f"VACUUM {q};"),
                    "rollback": (f"ALTER TABLE {q} UNSET TBLPROPERTIES ('delta.enableDeletionVectors');\n"
                                 f"-- VACUUM cannot be undone: versions older than the retention window are gone.")})
    if "STO-005" in flags and part_cols:
        keys = ", ".join("`" + c.replace("`", "``") + "`" for c in part_cols.split(",") if c)
        out.append({"kind": "liquid_clustering",
                    "code": (f"-- Partitioned tables cannot switch in place: rewrite once (costs a full read + write).\n"
                             f"-- Before: note the current version (DESCRIBE HISTORY) and check grants, comments, constraints.\n"
                             f"CREATE OR REPLACE TABLE {q} CLUSTER BY ({keys}) AS SELECT * FROM {q};"),
                    "rollback": f"RESTORE TABLE {q} TO VERSION AS OF <version_before_replace>;"})
    return out


# --- savings cascade -----------------------------------------------------------
# One lever per table, never summed twice:
#   retire  (STO-001 / STO-002) — the producer's share of cost + all the table's storage
#           (active + time travel + vacuumable). It subsumes STO-004 on the same table.
#   vacuum  (STO-004)           — recoverable share of time travel + vacuumable storage.
#   none    (STO-003 / STO-005) — layout / maintenance: real but not dollarized here.
# Producer shares are an even split of the producer's cost across the tables it writes,
# so retiring every table of a producer adds up to its cost, never more. reconcile()
# later nets the producer share against FinOps recommendations on the same job/pipeline.
def cascade(rows: list[dict[str, Any]], usd_gb: float, recoverable: float) -> list[dict[str, Any]]:
    for x in rows:
        flags = x["flags"].split(",") if x["flags"] else []
        stor = (_f(x["active_gb"]) + _f(x["time_travel_gb"]) + _f(x["vacuumable_gb"])) * usd_gb
        if "STO-001" in flags or "STO-002" in flags:
            x["savings_basis"] = "retire"
            x["savings_usd_month"] = round(_f(x["producer_usd_month"]) + stor, 2)
        elif "STO-004" in flags:
            x["savings_basis"] = "vacuum"
            x["savings_usd_month"] = round((_f(x["time_travel_gb"]) + _f(x["vacuumable_gb"])) * usd_gb * recoverable, 2)
        else:
            x["savings_basis"] = ""
            x["savings_usd_month"] = 0.0
        x["overlap_usd_month"] = 0.0
    return rows


def reconcile(rows: list[dict[str, Any]], summary: dict[str, Any] | None,
              recs: Iterable[dict[str, Any]]) -> float:
    """Net retire savings against FinOps recommendations on the same producer.

    A FinOps lever that already cuts a job/pipeline's bill by a fraction f leaves only
    (1 − f) of the producer share to reclaim by retiring its tables. Returns the total
    removed; mutates rows (and the summary) in place."""
    frac: dict[str, float] = {}
    for r in recs:
        rtype = str(r.get("resource_type") or "").upper()
        if rtype not in ("JOB", "PIPELINE"):
            continue
        spend = _f(r.get("monthly_spend_usd"))
        save = _f(r.get("savings_point_usd"))
        if spend <= 0 or save <= 0:
            continue
        k = f"{rtype}:{r.get('resource_id')}"
        frac[k] = min(1.0, max(frac.get(k, 0.0), save / spend))
    removed = 0.0
    for x in rows:
        f = frac.get(x.get("producer") or "")
        if not f or x.get("savings_basis") != "retire":
            continue
        cut = round(_f(x["producer_usd_month"]) * f, 2)
        x["savings_usd_month"] = round(max(0.0, _f(x["savings_usd_month"]) - cut), 2)
        x["overlap_usd_month"] = round(_f(x.get("overlap_usd_month")) + cut, 2)
        removed += cut
    if summary is not None:
        summary["savings_usd_month"] = round(sum(_f(x["savings_usd_month"]) for x in rows), 2)
        summary["overlap_removed_usd_month"] = round(sum(_f(x["overlap_usd_month"]) for x in rows), 2)
    return round(removed, 2)


def _sev_usd(usd: float) -> Severity:
    return Severity.HIGH if usd >= 1000 else Severity.MEDIUM if usd >= 200 else Severity.LOW


class StorageCollector:
    domain = "storage"

    def __init__(self, workspace_id: str, scan_id: str = "live", workspace_name: str = "",
                 table_facts: Iterable[dict[str, Any]] | None = None, gold_values: Iterable[str] = ("gold",),
                 certified_values: Iterable[str] = ("certified",), params: dict[str, Any] | None = None,
                 exclude_schemas: Iterable[str] = (), catalogs: Iterable[str] | None = None):
        self.workspace_id = workspace_id
        self.catalogs = list(catalogs) if catalogs is not None else None
        self.workspace_name = workspace_name
        self.scan_id = scan_id
        self.p = {**DEFAULTS, **(params or {})}
        self.facts = {(str(f.get("c")), str(f.get("s")), str(f.get("n"))): f for f in (table_facts or [])}
        self.has_facts = bool(self.facts)  # empty facts (tag query failed) ≠ "no steward"
        # Compass's own schema (catalog.schema) is written by the scan and read by the app
        # through the SQL API — never report it against the customer.
        self.exclude = {str(x).lower() for x in exclude_schemas if x}
        self.partitions_checked: str = "skipped"  # ok | timeout | error | skipped
        self.gold = {str(v).lower() for v in gold_values}
        self.certified = {str(v).lower() for v in certified_values}

    # -- assembly -----------------------------------------------------------------
    def build_rows(self, raw: list[dict[str, Any]], today: str | None = None,
                   partitions: dict[tuple[str, str, str], str] | None = None) -> list[dict[str, Any]]:
        today = today or date.today().isoformat()
        usd_gb = float(self.p["usd_per_gb_month"])
        parts = partitions or {}
        out = []
        for r in raw:
            key = (str(r["c"]), str(r["s"]), str(r["n"]))
            if f"{key[0]}.{key[1]}".lower() in self.exclude:
                continue
            fact = self.facts.get(key) or {}
            status = classify(r, self.p)
            gb = _gb(r.get("active_bytes"))
            files = r.get("active_files")
            avg_mb = round(_f(r.get("active_bytes")) / _f(files) / 1e6, 1) if files else None
            tt, vac = _gb(r.get("time_travel_bytes")), _gb(r.get("vacuumable_bytes"))
            part_cols = parts.get(key, "")
            steward = str(fact.get("owner") or "")
            layer = str(fact.get("layer") or "").lower()
            certified = str(fact.get("cert") or "").lower() in self.certified
            flags = []
            if status == "written_unread":
                flags.append("STO-001")
            if status == "idle":
                flags.append("STO-002")
            if (r.get("table_type") == "MANAGED" and r.get("po") is False) or r.get("table_type") == "EXTERNAL":
                flags.append("STO-003")
            if status in ("written_unread", "idle") and self.has_facts and not steward:
                flags.append("STO-010")
            if status != "read" and (certified or layer in self.gold) and r.get("older_than_window"):
                flags.append("STO-011")
            excess = _f(tt) + _f(vac)
            if (r.get("table_type") == "MANAGED" and (tt is not None or vac is not None) and gb is not None
                    and gb >= float(self.p["bloat_min_gb"]) and excess >= float(self.p["bloat_ratio"]) * gb):
                flags.append("STO-004")
            if part_cols and status not in ("written_unread", "idle") and gb is not None and (
                    gb < float(self.p["part_min_gb"]) or (avg_mb is not None and avg_mb < float(self.p["part_mb_max"]))):
                flags.append("STO-005")
            fixes = draft_fixes(r, status, today, flags, part_cols)
            out.append({
                "scan_id": self.scan_id, "workspace_id": self.workspace_id, "workspace_name": self.workspace_name,
                "catalog": key[0], "schema": key[1], "table": key[2],
                "table_type": r.get("table_type"), "format": r.get("fmt"), "uc_owner": r.get("uc_owner"),
                "steward": steward, "layer": layer, "certified": certified,
                "created": r.get("created"), "last_altered": r.get("last_altered"),
                "active_gb": gb, "active_files": int(files) if files is not None else None,
                "avg_file_mb": avg_mb, "partition_cols": part_cols,
                "po_enabled": r.get("po"),
                "time_travel_gb": tt, "vacuumable_gb": vac,
                "write_days": int(r.get("write_days") or 0), "last_write": r.get("last_write"),
                "reads": int(r.get("reads") or 0), "readers": int(r.get("readers") or 0), "last_read": r.get("last_read"),
                "producer": f"{r['producer_type']}:{r['producer_id']}" if r.get("producer_id") else "",
                "producer_usd_month": _f(r.get("producer_usd_month")) if r.get("producer_usd_month") is not None else None,
                "storage_usd_month": round(gb * usd_gb, 2) if gb is not None else None,
                "status": status, "flags": ",".join(flags),
                "fix_kind": ",".join(f["kind"] for f in fixes),
                "fix_code": fixes[0]["code"] if fixes else "", "rollback": fixes[0]["rollback"] if fixes else "",
                "fixes_json": json.dumps(fixes) if fixes else "",
            })
        return cascade(out, usd_gb, float(self.p["bloat_recoverable"]))

    def summary(self, rows: list[dict[str, Any]]) -> dict[str, Any]:
        def tot(pred, k="active_gb"):
            return round(sum(_f(x.get(k)) for x in rows if pred(x)), 2)
        managed = [x for x in rows if x["table_type"] == "MANAGED"]
        po_known = [x for x in managed if x["po_enabled"] is not None]
        tt_known = any(x["time_travel_gb"] is not None for x in rows)
        return {
            "scan_id": self.scan_id, "workspace_id": self.workspace_id, "workspace_name": self.workspace_name,
            "window_days": int(self.p["window_days"]), "usd_per_gb_month": float(self.p["usd_per_gb_month"]),
            "tables": len(rows), "managed": len(managed),
            "external": sum(1 for x in rows if x["table_type"] == "EXTERNAL"),
            "with_metrics": sum(1 for x in rows if x["active_gb"] is not None),
            "active_gb": tot(lambda x: True),
            "po_on_pct": round(100.0 * sum(1 for x in po_known if x["po_enabled"]) / len(po_known), 1) if po_known else None,
            "po_off": sum(1 for x in po_known if not x["po_enabled"]),
            "written_unread": sum(1 for x in rows if x["status"] == "written_unread"),
            "written_unread_gb": tot(lambda x: x["status"] == "written_unread"),
            "written_unread_usd_month": tot(lambda x: x["status"] == "written_unread", "producer_usd_month"),
            "idle": sum(1 for x in rows if x["status"] == "idle"),
            "idle_gb": tot(lambda x: x["status"] == "idle"),
            "idle_usd_month": tot(lambda x: x["status"] == "idle", "storage_usd_month"),
            "no_steward_unread": sum(1 for x in rows if "STO-010" in x["flags"]),
            "steward_known": self.has_facts,
            "time_travel_known": tt_known,
            "time_travel_gb": tot(lambda x: True, "time_travel_gb") if tt_known else None,
            "vacuumable_gb": tot(lambda x: True, "vacuumable_gb") if tt_known else None,
            "bloat_tables": sum(1 for x in rows if "STO-004" in x["flags"]),
            "partition_candidates": sum(1 for x in rows if "STO-005" in x["flags"]),
            "partitions_checked": self.partitions_checked,
            "savings_usd_month": tot(lambda x: True, "savings_usd_month"),
            "overlap_removed_usd_month": tot(lambda x: True, "overlap_usd_month"),
        }

    # -- findings -----------------------------------------------------------------
    def _finding(self, rule_id: str, title: str, sev: Severity, resource: str, evidence: dict[str, Any],
                 remediation: str) -> Finding:
        return Finding(id=f"{self.scan_id}-{rule_id}", rule_id=rule_id, domain="storage", title=title, severity=sev,
                       resource=resource, evidence=evidence, remediation=remediation, scan_id=self.scan_id,
                       workspace_id=self.workspace_id, workspace_name=self.workspace_name)

    def _top(self, rows: list[dict[str, Any]], key: str, fields: tuple[str, ...]) -> list[dict[str, Any]]:
        ranked = sorted(rows, key=lambda x: _f(x.get(key)), reverse=True)[: int(self.p["top_evidence"])]
        return [{"table": f"{x['catalog']}.{x['schema']}.{x['table']}", **{f: x.get(f) for f in fields}} for x in ranked]

    def findings(self, rows: list[dict[str, Any]]) -> list[Finding]:
        w = int(self.p["window_days"])
        out: list[Finding] = []
        wu = [x for x in rows if "STO-001" in x["flags"]]
        if wu:
            usd = round(sum(_f(x["producer_usd_month"]) for x in wu), 2)
            out.append(self._finding(
                "STO-001", f"{len(wu)} tables are written but nobody read them in {w} days", _sev_usd(usd),
                f"{len(wu)} tables",
                {"tables": len(wu), "attributed_usd_month": usd, "window_days": w,
                 "active_gb": round(sum(_f(x["active_gb"]) for x in wu), 2),
                 "top": self._top(wu, "producer_usd_month", ("write_days", "producer", "producer_usd_month", "active_gb", "steward"))},
                "Confirm with the owner that nothing reads the table outside Unity Catalog lineage, then tag it for "
                "quarantine and stop (or slow) the job that writes it. Compass drafts the tag SQL on the Storage screen."))
        idle = [x for x in rows if "STO-002" in x["flags"]]
        if idle:
            gb = round(sum(_f(x["active_gb"]) for x in idle), 2)
            usd = round(sum(_f(x["storage_usd_month"]) for x in idle), 2)
            out.append(self._finding(
                "STO-002", f"{len(idle)} tables had no writes and no reads in {w} days",
                Severity.MEDIUM if gb >= 100 or len(idle) >= 100 else Severity.LOW, f"{len(idle)} tables",
                {"tables": len(idle), "active_gb": gb, "storage_usd_month": usd, "window_days": w,
                 "usd_per_gb_month": float(self.p["usd_per_gb_month"]),
                 "top": self._top(idle, "active_gb", ("active_gb", "last_altered", "uc_owner", "steward"))},
                "Review the idle tables with their owners: quarantine (tag), archive or drop the ones nobody needs. "
                "Storage cost is an estimate at the list object-storage price."))
        po_off = [x for x in rows if x["table_type"] == "MANAGED" and x["po_enabled"] is False]
        ext = [x for x in rows if x["table_type"] == "EXTERNAL"]
        if po_off or ext:
            gb = round(sum(_f(x["active_gb"]) for x in po_off), 2)
            schemas: dict[str, int] = {}
            for x in po_off:
                k = f"{x['catalog']}.{x['schema']}"
                schemas[k] = schemas.get(k, 0) + 1
            ext_schemas: dict[str, int] = {}
            for x in ext:
                k = f"{x['catalog']}.{x['schema']}"
                ext_schemas[k] = ext_schemas.get(k, 0) + 1
            out.append(self._finding(
                "STO-003", f"{len(po_off)} managed tables without Predictive Optimization; {len(ext)} external tables",
                Severity.MEDIUM if gb >= 10 else Severity.LOW, f"{len(po_off) + len(ext)} tables",
                {"managed_po_off": len(po_off), "managed_po_off_gb": gb, "external": len(ext),
                 "po_off_schemas": dict(sorted(schemas.items(), key=lambda kv: -kv[1])[:15]),
                 "external_schemas": dict(sorted(ext_schemas.items(), key=lambda kv: -kv[1])[:15]),
                 "top": self._top(po_off, "active_gb", ("active_gb", "active_files", "avg_file_mb"))},
                "Enable Predictive Optimization on the managed tables (OPTIMIZE / VACUUM / ANALYZE run automatically). "
                "External tables cannot use it: plan ALTER TABLE … SET MANAGED (DBR 17.3 LTS+ or serverless) where it fits."))
        bloat = [x for x in rows if "STO-004" in x["flags"]]
        if bloat:
            excess = round(sum(_f(x["time_travel_gb"]) + _f(x["vacuumable_gb"]) for x in bloat), 2)
            usd = round(sum(_f(x["savings_usd_month"]) for x in bloat if x["savings_basis"] == "vacuum"), 2)
            out.append(self._finding(
                "STO-004", f"{len(bloat)} tables keep more time travel / vacuumable data than active data",
                _sev_usd(usd) if usd >= 200 else Severity.MEDIUM if excess >= 1000 else Severity.LOW, f"{len(bloat)} tables",
                {"tables": len(bloat), "excess_gb": excess, "savings_usd_month": usd,
                 "ratio_min": float(self.p["bloat_ratio"]), "recoverable": float(self.p["bloat_recoverable"]),
                 "top": self._top(bloat, "time_travel_gb", ("active_gb", "time_travel_gb", "vacuumable_gb", "po_enabled"))},
                "Frequent MERGE/UPDATE without deletion vectors rewrites whole files and keeps the old ones for time "
                "travel. Enable deletion vectors, keep Predictive Optimization on (it runs VACUUM) and review the "
                "retention properties; the saving assumes 80% of the excess is reclaimable."))
        lc = [x for x in rows if "STO-005" in x["flags"]]
        if lc:
            out.append(self._finding(
                "STO-005", f"{len(lc)} partitioned tables are fragmented or too small to partition",
                Severity.MEDIUM if sum(1 for x in lc if x["reads"] > 0) >= 10 else Severity.LOW, f"{len(lc)} tables",
                {"tables": len(lc), "read_tables": sum(1 for x in lc if x["reads"] > 0),
                 "mb_per_file_max": float(self.p["part_mb_max"]), "min_gb": float(self.p["part_min_gb"]),
                 "top": self._top(lc, "reads", ("partition_cols", "active_gb", "active_files", "avg_file_mb", "reads"))},
                "Small files per partition slow every read. Move the most-read tables to liquid clustering (one "
                "rewrite: CREATE OR REPLACE … CLUSTER BY … AS SELECT), or drop the partitioning on small tables. "
                "The benefit is read speed, not dollars, so it is not counted in the savings."))
        ns = [x for x in rows if "STO-010" in x["flags"]]
        if ns:
            out.append(self._finding(
                "STO-010", f"{len(ns)} unread or idle tables have no steward", Severity.MEDIUM, f"{len(ns)} tables",
                {"tables": len(ns), "active_gb": round(sum(_f(x["active_gb"]) for x in ns), 2),
                 "top": self._top(ns, "active_gb", ("status", "active_gb", "uc_owner", "producer"))},
                "No steward tag means nobody answers for these tables: assign one, or quarantine them first — "
                "they are the safest place to start reclaiming storage and compute."))
        gold = [x for x in rows if "STO-011" in x["flags"]]
        if gold:
            out.append(self._finding(
                "STO-011", f"{len(gold)} certified or gold tables are not read", Severity.MEDIUM, f"{len(gold)} tables",
                {"tables": len(gold), "top": self._top(gold, "active_gb", ("status", "layer", "certified", "steward", "last_read"))},
                "A certified/gold table nobody reads is a governance inconsistency: deprecate it or find out why "
                "consumers go elsewhere (and point Genie / dashboards at it)."))
        return out

    # -- collect ------------------------------------------------------------------
    def _keep(self, rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
        flagged = [x for x in rows if x["flags"]]
        rest = sorted((x for x in rows if not x["flags"]), key=lambda x: _f(x["active_gb"]), reverse=True)
        flagged.sort(key=lambda x: (_f(x["savings_usd_month"]), _f(x["active_gb"])), reverse=True)
        return (flagged + rest)[: int(self.p["max_rows"])]

    def _partitions(self, spark: SparkLike, raw: list[dict[str, Any]], res: CollectorResult) -> dict:
        """Partition columns for the catalogs that hold read or sizeable tables, under a
        time budget. Out of budget or failing → STO-005 not evaluated (stated), the rest stands."""
        cats = {str(r["c"]) for r in raw if int(r.get("reads") or 0) > 0 or _f(r.get("active_bytes")) >= 1e9}
        src = sysref("information_schema.columns")
        if not cats:
            self.partitions_checked = "skipped"
            return {}
        try:
            rows = run_with_budget(spark, partitions_sql(cats), float(self.p["part_timeout_s"]))
        except Exception as e:  # pragma: no cover - live only
            self.partitions_checked = "error"
            res.capabilities.append(cap("storage_partitions", src, Availability.NOT_AVAILABLE, str(e)[:300]))
            return {}
        if rows is None:
            self.partitions_checked = "timeout"
            res.capabilities.append(cap("storage_partitions", src, Availability.NOT_AVAILABLE,
                                        f"partition scan exceeded {self.p['part_timeout_s']} s; STO-005 not evaluated"))
            return {}
        self.partitions_checked = "ok"
        res.capabilities.append(cap("storage_partitions", src, Availability.AVAILABLE))
        return {(str(r["c"]), str(r["s"]), str(r["n"])): str(r.get("cols") or "") for r in rows}

    def collect(self, spark: SparkLike) -> CollectorResult:
        res = CollectorResult()
        src = sysref("storage.table_metrics_history")
        try:
            raw = rows_as_dicts(spark, tables_sql(self.p, self.catalogs))
        except Exception as e:  # pragma: no cover - depends on live grants
            res.capabilities.append(cap("storage_metrics", src, Availability.NOT_AVAILABLE, str(e)[:300]))
            return res
        res.capabilities.append(cap("storage_metrics", src, Availability.AVAILABLE))
        if not any(r.get("time_travel_bytes") is not None or r.get("vacuumable_bytes") is not None for r in raw):
            res.capabilities.append(cap("storage_bloat", src, Availability.NOT_AVAILABLE,
                                        "time_travel_bytes / vacuumable_bytes are not populated in this account; STO-004 not measured"))
        else:
            res.capabilities.append(cap("storage_bloat", src, Availability.AVAILABLE))
        parts = self._partitions(spark, raw, res)
        rows = self.build_rows(raw, partitions=parts)
        res.findings = self.findings(rows)
        res.inventory["storage_summary"] = [self.summary(rows)]
        res.inventory["storage_tables"] = self._keep(rows)
        return res


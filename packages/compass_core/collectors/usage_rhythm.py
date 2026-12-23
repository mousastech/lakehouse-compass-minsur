"""Usage rhythm + user segmentation collector.

Rhythm (table usage_rhythm): activity by hour × day-of-week and hour × day-of-month,
from two sources — `sql` (system.query.history: count, avg and p95 duration per
slot, the per-slot "SLA" baseline) and `classic` (system.access.audit notebook
events, which query.history does not see on classic clusters).

Segmentation (table user_segments), last N days, per user:
  SQL_ONLY  queries on SQL, no classic DBUs and no notebook activity
  HEAVY     classic DBUs ≥ max(P75 of classic users, HEAVY_MIN_DBUS)
  POWER     heavy AND also SQL AND notebooks (mixed, variable workloads)
  LIGHT     any other classic user
Each segment maps to a recommended compute (serverless SQL / shared cluster /
dedicated memory-optimised or pool / flexible policy).

USG-020: LIGHT users who own dedicated interactive clusters → shared cluster.
"""

from __future__ import annotations

from typing import Any

from ..models.capability import Availability
from ..models.finding import Finding, Severity
from .base import CollectorResult, SparkLike, cap, rows_as_dicts, sysref

HEAVY_MIN_DBUS = 20.0
RECOMMENDED = {
    "SQL_ONLY": "serverless_sql",
    "LIGHT": "shared_cluster",
    "HEAVY": "dedicated_memory_optimized",
    "POWER": "flexible_policy",
}


def _p75(values: list[float]) -> float:
    if not values:
        return 0.0
    s = sorted(values)
    return s[min(len(s) - 1, int(round(0.75 * (len(s) - 1))))]


def segment_users(sql: dict[str, dict], classic_dbus: dict[str, float], notebook: dict[str, int]) -> list[dict[str, Any]]:
    """Pure segmentation (tested). Inputs keyed by user identity."""
    users = set(sql) | set(classic_dbus) | set(notebook)
    classic_vals = [d for u, d in classic_dbus.items() if d > 0]
    thr = max(_p75(classic_vals), HEAVY_MIN_DBUS)
    out = []
    for u in sorted(users):
        q = int((sql.get(u) or {}).get("n") or 0)
        dbus = float(classic_dbus.get(u) or 0.0)
        nb = int(notebook.get(u) or 0)
        if dbus <= 0 and nb == 0:
            seg = "SQL_ONLY" if q > 0 else None
        elif dbus >= thr:
            seg = "POWER" if (q > 0 and nb > 0) else "HEAVY"
        else:
            seg = "LIGHT"
        if seg is None:
            continue
        out.append({"user": u, "segment": seg, "recommended": RECOMMENDED[seg], "sql_queries": q,
                    "sql_p95_ms": float((sql.get(u) or {}).get("p95") or 0.0), "classic_dbus": round(dbus, 2),
                    "notebook_events": nb, "heavy_threshold_dbus": round(thr, 2)})
    return out


class UsageRhythmCollector:
    domain = "usage"

    def __init__(self, workspace_id: str, scan_id: str = "live", workspace_name: str = "", window_days: int = 30):
        self.workspace_id = workspace_id
        self.workspace_name = workspace_name
        self.scan_id = scan_id
        self.window_days = window_days

    def _row(self, kind: str, source: str, r: dict) -> dict:
        return {"scan_id": self.scan_id, "workspace_id": self.workspace_id, "workspace_name": self.workspace_name,
                "kind": kind, "source": source, "x": int(r["x"]), "hour": int(r["hour"]), "n": int(r["n"]),
                "avg_ms": float(r.get("avg_ms") or 0.0), "p95_ms": float(r.get("p95_ms") or 0.0)}

    def collect(self, spark: SparkLike) -> CollectorResult:
        res = CollectorResult()
        ws, wd = self.workspace_id, self.window_days
        rhythm: list[dict] = []
        sql_users: dict[str, dict] = {}
        nb_users: dict[str, int] = {}
        classic: dict[str, float] = {}

        # ---- SQL rhythm + per-user SQL activity (query.history) ----------------
        qh = f"FROM {sysref('query.history')} WHERE workspace_id='{ws}' AND start_time>=DATEADD(DAY,-{wd},CURRENT_DATE())"
        try:
            for kind, xexpr in (("dow", "dayofweek(start_time)"), ("dom", "dayofmonth(start_time)")):
                for r in rows_as_dicts(spark, f"""
                        SELECT CAST({xexpr} AS INT) AS x, CAST(hour(start_time) AS INT) AS hour, COUNT(*) AS n,
                               AVG(total_duration_ms) AS avg_ms, PERCENTILE_APPROX(total_duration_ms, 0.95) AS p95_ms
                        {qh} GROUP BY 1, 2"""):
                    rhythm.append(self._row(kind, "sql", r))
            for r in rows_as_dicts(spark, f"""
                    SELECT executed_by AS u, COUNT(*) AS n, PERCENTILE_APPROX(total_duration_ms, 0.95) AS p95
                    {qh} AND executed_by IS NOT NULL GROUP BY 1"""):
                sql_users[str(r["u"])] = {"n": int(r["n"]), "p95": float(r.get("p95") or 0)}
            res.capabilities.append(cap("query", sysref("query.history"), Availability.AVAILABLE))
        except Exception as e:  # pragma: no cover - live only
            res.capabilities.append(cap("query", sysref("query.history"), Availability.NOT_AVAILABLE, str(e)[:200]))

        # ---- classic rhythm + notebook users (audit) ---------------------------
        au = (f"FROM {sysref('access.audit')} WHERE workspace_id='{ws}' AND service_name='notebook' "
              f"AND event_date>=DATEADD(DAY,-{wd},CURRENT_DATE())")
        try:
            for kind, xexpr in (("dow", "dayofweek(event_time)"), ("dom", "dayofmonth(event_time)")):
                for r in rows_as_dicts(spark, f"""
                        SELECT CAST({xexpr} AS INT) AS x, CAST(hour(event_time) AS INT) AS hour, COUNT(*) AS n
                        {au} GROUP BY 1, 2"""):
                    rhythm.append(self._row(kind, "classic", r))
            for r in rows_as_dicts(spark, f"""
                    SELECT user_identity.email AS u, COUNT(*) AS n {au} AND user_identity.email IS NOT NULL GROUP BY 1"""):
                nb_users[str(r["u"])] = int(r["n"])
            res.capabilities.append(cap("access", sysref("access.audit"), Availability.AVAILABLE))
        except Exception as e:  # pragma: no cover - live only
            res.capabilities.append(cap("access", sysref("access.audit"), Availability.NOT_AVAILABLE, str(e)[:200]))

        # ---- classic DBUs per identity (billing) -------------------------------
        try:
            for r in rows_as_dicts(spark, f"""
                    SELECT COALESCE(identity_metadata.run_as, identity_metadata.owned_by) AS u, SUM(usage_quantity) AS dbus
                    FROM {sysref('billing.usage')}
                    WHERE workspace_id='{ws}' AND usage_date>=DATEADD(DAY,-{wd},CURRENT_DATE())
                      AND billing_origin_product IN ('ALL_PURPOSE','JOBS')
                      AND NOT COALESCE(product_features.is_serverless, false)
                    GROUP BY 1 HAVING u IS NOT NULL"""):
                classic[str(r["u"])] = float(r.get("dbus") or 0)
        except Exception as e:  # pragma: no cover - live only
            print(f"[compass] classic DBUs by identity unavailable: {str(e)[:160]}")

        res.inventory["usage_rhythm"] = rhythm
        segs = segment_users(sql_users, classic, nb_users)
        res.inventory["user_segments"] = [
            {"scan_id": self.scan_id, "workspace_id": ws, "workspace_name": self.workspace_name, **s} for s in segs]

        # ---- USG-020: light users owning dedicated interactive clusters ---------
        light = {s["user"] for s in segs if s["segment"] == "LIGHT"}
        if light:
            try:
                owned = rows_as_dicts(spark, f"""
                    WITH c AS (SELECT *, ROW_NUMBER() OVER (PARTITION BY cluster_id ORDER BY change_time DESC) rn
                               FROM {sysref('compute.clusters')} WHERE workspace_id='{ws}')
                    SELECT owned_by AS u, COUNT(*) AS n, COLLECT_LIST(cluster_name) AS names FROM c
                    WHERE rn=1 AND delete_time IS NULL AND cluster_source='UI'
                      AND change_time >= DATEADD(DAY,-90,CURRENT_DATE()) GROUP BY 1""")
            except Exception:  # pragma: no cover - live only
                owned = []
            hits = [r for r in owned if str(r.get("u")) in light]
            if hits:
                res.findings.append(Finding(
                    id=f"{self.scan_id}-USG-020-{ws}", rule_id="USG-020", domain="usage",
                    title="Light users run their own dedicated interactive clusters", severity=Severity.LOW,
                    resource=f"{len(hits)} light user(s) owning {sum(int(r['n']) for r in hits)} interactive cluster(s)",
                    evidence={"users": [{"user": str(r["u"]), "clusters": list(r.get("names") or [])[:5]} for r in hits[:20]]},
                    remediation=("Light users (simple notebooks, low DBUs) fit a shared, IT-managed cluster in Standard "
                                 "access mode with small autoscaling (2–4 workers), spot with fallback and 30–60 min "
                                 "auto-termination. Remove their cluster-creation rights or give them a restrictive policy."),
                    scan_id=self.scan_id, workspace_id=ws, workspace_name=self.workspace_name))
        return res

"""Compute governance collector — cost guardrails on classic compute.

Rules (see rules/definitions/finops.yaml):
  FIN-110  interactive/API clusters created without a cluster policy
  FIN-111  cluster policies missing cost guardrails (DBU/h cap, auto-termination,
           mandatory tags)
  FIN-112  classic clusters whose workers run on-demand (spot-with-fallback candidate)
  FIN-113  Photon on short job runs (DBU premium unlikely to pay back)
  FIN-114  Photon on interactive all-purpose clusters (premium accrues while idle)

Sources: system.compute.clusters (latest row per cluster), system.billing.usage
(product_features.is_photon, usage_metadata.cluster_id/job_id, list price),
system.lakeflow.job_run_timeline (run durations) and the cluster-policies REST API
(definitions). Clusters created by Compass itself (tag project=lakehouse-compass)
are excluded so the tool never flags its own scan compute.
"""

from __future__ import annotations

import json
from typing import Any, Callable

from ..models.capability import Availability
from ..models.finding import Finding, Severity
from .base import CollectorResult, SparkLike, cap, rows_as_dicts, sysref

# Photon DBU multiplier on classic Jobs compute (Databricks pricing pages): AWS ≈2.9×,
# Azure/GCP ≈2.5×. Photon pays back only when it runs at least that many times faster.
PHOTON_MULTIPLIER = {"AWS": 2.9, "AZURE": 2.5, "GCP": 2.5}
SHORT_JOB_SECONDS = 300  # median execution below this → startup-dominated, Photon rarely pays
SELF_TAG = ("project", "lakehouse-compass")

GUARDRAILS = {
    "dbus_per_hour": "DBU/hour cap",
    "autotermination_minutes": "auto-termination",
    "custom_tags.*": "mandatory tags",
}


def _spot_state(r: dict[str, Any]) -> str:
    """'spot' | 'on_demand' | 'unknown' for a cluster's workers, across clouds."""
    aws, az, gcp = r.get("aws_av") or "", r.get("azure_av") or "", r.get("gcp_preemptible")
    av = (aws or az).upper()
    if av:
        return "spot" if "SPOT" in av else "on_demand"
    if gcp is not None:
        return "spot" if bool(gcp) else "on_demand"
    return "unknown"


def has_workers(r: dict[str, Any]) -> bool:
    return int(r.get("worker_count") or 0) > 0 or int(r.get("max_workers") or 0) > 0


def policy_gaps(definition: str | dict[str, Any] | None) -> list[str]:
    """Which cost guardrails a policy definition does not enforce."""
    try:
        d = json.loads(definition) if isinstance(definition, str) else (definition or {})
    except Exception:
        d = {}
    keys = set(d.keys())
    gaps = []
    if "dbus_per_hour" not in keys:
        gaps.append("dbus_per_hour")
    if "autotermination_minutes" not in keys:
        gaps.append("autotermination_minutes")
    if not any(k.startswith("custom_tags.") for k in keys):
        gaps.append("custom_tags.*")
    return gaps


def photon_premium(cost: float, cloud: str) -> float:
    m = PHOTON_MULTIPLIER.get((cloud or "").upper(), 2.5)
    return cost * (1.0 - 1.0 / m)


class ComputeGovernanceCollector:
    domain = "finops"

    def __init__(self, workspace_id: str, scan_id: str = "live", workspace_name: str = "",
                 window_days: int = 30, rest: Callable[..., Any] | None = None):
        self.workspace_id = workspace_id
        self.workspace_name = workspace_name
        self.scan_id = scan_id
        self.window_days = window_days
        self.rest = rest

    def _f(self, rule: str, title: str, sev: Severity, resource: str, evidence: dict, remediation: str) -> Finding:
        return Finding(id=f"{self.scan_id}-{rule}-{self.workspace_id}", rule_id=rule, domain="finops", title=title,
                       severity=sev, resource=resource, evidence=evidence, remediation=remediation,
                       scan_id=self.scan_id, workspace_id=self.workspace_id, workspace_name=self.workspace_name)

    def collect(self, spark: SparkLike) -> CollectorResult:
        res = CollectorResult()
        ws, wd = self.workspace_id, self.window_days
        k, v = SELF_TAG
        inventory: list[dict] = []

        # ---- clusters (latest row) + 30d list cost + Photon share ----------------
        try:
            clusters = rows_as_dicts(spark, f"""
                WITH c AS (
                  SELECT *, ROW_NUMBER() OVER (PARTITION BY cluster_id ORDER BY change_time DESC) AS rn
                  FROM {sysref('compute.clusters')} WHERE workspace_id = '{ws}')
                SELECT cluster_id, cluster_name, cluster_source, owned_by, policy_id,
                       aws_attributes.availability AS aws_av, azure_attributes.availability AS azure_av,
                       gcp_attributes.use_preemptible_executors AS gcp_preemptible,
                       worker_node_type, driver_node_type, worker_count,
                       max_autoscale_workers AS max_workers, size(tags) AS n_tags, dbr_version
                FROM c
                WHERE rn = 1 AND delete_time IS NULL
                  AND change_time >= DATEADD(DAY, -{max(wd, 90)}, CURRENT_DATE())
                  AND COALESCE(tags['{k}'], '') <> '{v}'
                  AND cluster_source IN ('UI', 'API', 'JOB')""")
            cost = rows_as_dicts(spark, f"""
                SELECT u.usage_metadata.cluster_id AS cluster_id, MAX(u.cloud) AS cloud,
                       ROUND(SUM(u.usage_quantity * COALESCE(lp.pricing.default, 0)), 2) AS cost,
                       ROUND(SUM(CASE WHEN u.product_features.is_photon THEN u.usage_quantity * COALESCE(lp.pricing.default, 0) ELSE 0 END), 2) AS photon_cost
                FROM {sysref('billing.usage')} u
                LEFT JOIN {sysref('billing.list_prices')} lp
                  ON u.sku_name = lp.sku_name AND u.usage_unit = lp.usage_unit
                 AND u.usage_end_time >= lp.price_start_time
                 AND (u.usage_end_time < lp.price_end_time OR lp.price_end_time IS NULL)
                WHERE u.workspace_id = '{ws}' AND u.usage_metadata.cluster_id IS NOT NULL
                  AND u.usage_date >= DATEADD(DAY, -{wd}, CURRENT_DATE())
                GROUP BY 1""")
            res.capabilities.append(cap("compute", sysref("compute.clusters"), Availability.AVAILABLE))
        except Exception as e:  # pragma: no cover - live only
            res.capabilities.append(cap("compute", sysref("compute.clusters"), Availability.NOT_AVAILABLE, str(e)[:200]))
            return res

        by_cost = {str(r["cluster_id"]): r for r in cost}
        cloud = next((str(r.get("cloud") or "") for r in cost if r.get("cloud")), "")
        for c in clusters:
            cc = by_cost.get(str(c["cluster_id"]), {})
            inventory.append({
                "scan_id": self.scan_id, "workspace_id": ws, "workspace_name": self.workspace_name,
                "cluster_id": str(c["cluster_id"]), "cluster_name": str(c.get("cluster_name") or ""),
                "cluster_source": str(c.get("cluster_source") or ""), "owner": str(c.get("owned_by") or ""),
                "has_policy": bool(c.get("policy_id")), "spot": _spot_state(c), "has_workers": has_workers(c),
                "worker_node_type": str(c.get("worker_node_type") or ""), "tagged": int(c.get("n_tags") or 0) > 0,
                "cost_30d": float(cc.get("cost") or 0.0), "photon_cost_30d": float(cc.get("photon_cost") or 0.0),
            })
        res.inventory["compute_guardrails"] = inventory

        interactive = [r for r in inventory if r["cluster_source"] in ("UI", "API")]
        # FIN-110 — interactive/API clusters without a policy.
        nopol = [r for r in interactive if not r["has_policy"]]
        if nopol:
            spend = sum(r["cost_30d"] for r in nopol)
            res.findings.append(self._f(
                "FIN-110", "Clusters created without a cluster policy",
                Severity.MEDIUM if spend >= 100 or len(nopol) >= 3 else Severity.LOW,
                f"{len(nopol)} of {len(interactive)} interactive/API cluster(s), ${spend:,.0f} in {wd}d",
                {"clusters": [{"name": r["cluster_name"], "owner": r["owner"], "cost_30d": r["cost_30d"]} for r in nopol[:20]],
                 "spend_usd": round(spend, 2)},
                "Remove unrestricted cluster creation and assign cluster policies (with a DBU/hour cap, "
                "auto-termination and mandatory tags) to users and groups; move these clusters under a policy."))

        # FIN-112 — workers on-demand (classic, with workers). VM cost only; DBUs unchanged.
        ondemand = [r for r in inventory if r["has_workers"] and r["spot"] == "on_demand"]
        if ondemand:
            spend = sum(r["cost_30d"] for r in ondemand)
            res.findings.append(self._f(
                "FIN-112", "Cluster workers run on on-demand instances (spot with fallback candidate)", Severity.LOW,
                f"{len(ondemand)} cluster(s) with on-demand workers, ${spend:,.0f} DBU list cost in {wd}d",
                {"clusters": [{"name": r["cluster_name"], "source": r["cluster_source"], "node": r["worker_node_type"]} for r in ondemand[:20]]},
                "Set availability to SPOT_WITH_FALLBACK (AWS/Azure) or preemptible executors (GCP) for workers, "
                "keeping the driver on-demand; enforce it as the default in cluster policies. Savings are on the "
                "cloud VM bill (DBUs do not change)."))

        # FIN-114 — Photon on interactive all-purpose clusters.
        ph_int = [r for r in interactive if r["photon_cost_30d"] > 0]
        if ph_int:
            spend = sum(r["photon_cost_30d"] for r in ph_int)
            prem = photon_premium(spend, cloud)
            res.findings.append(self._f(
                "FIN-114", "Photon on interactive all-purpose clusters", Severity.MEDIUM if prem >= 100 else Severity.LOW,
                f"{len(ph_int)} cluster(s), ${spend:,.0f} Photon spend in {wd}d (≈${prem:,.0f} Photon premium)",
                {"clusters": [{"name": r["cluster_name"], "owner": r["owner"], "photon_cost_30d": r["photon_cost_30d"]} for r in ph_int[:20]],
                 "photon_premium_usd": round(prem, 2), "cloud": cloud},
                "Interactive development clusters spend long stretches idle, where the Photon DBU premium buys "
                "nothing. Disable Photon on dev clusters and keep it for heavy, benchmarked workloads."))

        # FIN-113 — Photon on short job runs.
        try:
            short = rows_as_dicts(spark, f"""
                WITH ph AS (
                  SELECT u.usage_metadata.job_id AS job_id, MAX(u.usage_metadata.job_name) AS job_name, MAX(u.cloud) AS cloud,
                         ROUND(SUM(u.usage_quantity * COALESCE(lp.pricing.default, 0)), 2) AS photon_cost
                  FROM {sysref('billing.usage')} u
                  LEFT JOIN {sysref('billing.list_prices')} lp
                    ON u.sku_name = lp.sku_name AND u.usage_unit = lp.usage_unit
                   AND u.usage_end_time >= lp.price_start_time
                   AND (u.usage_end_time < lp.price_end_time OR lp.price_end_time IS NULL)
                  WHERE u.workspace_id = '{ws}' AND u.billing_origin_product = 'JOBS'
                    AND u.product_features.is_photon AND NOT COALESCE(u.product_features.is_serverless, false)
                    AND u.usage_metadata.job_id IS NOT NULL
                    AND u.usage_date >= DATEADD(DAY, -{wd}, CURRENT_DATE())
                  GROUP BY 1),
                runs AS (
                  SELECT job_id, COUNT(DISTINCT run_id) AS runs,
                         PERCENTILE_APPROX(COALESCE(execution_duration_seconds, run_duration_seconds), 0.5) AS p50_s
                  FROM {sysref('lakeflow.job_run_timeline')}
                  WHERE workspace_id = '{ws}' AND period_start_time >= DATEADD(DAY, -{wd}, CURRENT_DATE())
                  GROUP BY 1)
                SELECT ph.*, runs.runs, runs.p50_s FROM ph JOIN runs USING (job_id)
                WHERE runs.p50_s < {SHORT_JOB_SECONDS} ORDER BY ph.photon_cost DESC""")
            res.capabilities.append(cap("lakeflow", sysref("lakeflow.job_run_timeline"), Availability.AVAILABLE))
        except Exception as e:  # pragma: no cover - live only
            short = []
            res.capabilities.append(cap("lakeflow", sysref("lakeflow.job_run_timeline"), Availability.NOT_AVAILABLE, str(e)[:200]))
        if short:
            spend = sum(float(r.get("photon_cost") or 0) for r in short)
            prem = sum(photon_premium(float(r.get("photon_cost") or 0), str(r.get("cloud") or cloud)) for r in short)
            mult = PHOTON_MULTIPLIER.get((cloud or "").upper(), 2.5)
            res.findings.append(self._f(
                "FIN-113", "Photon on short job runs", Severity.MEDIUM if prem >= 100 else Severity.LOW,
                f"{len(short)} job(s) with median run < {SHORT_JOB_SECONDS // 60} min, ${spend:,.0f} Photon spend (≈${prem:,.0f} premium)",
                {"jobs": [{"job_id": str(r["job_id"]), "name": str(r.get("job_name") or ""), "runs": int(r.get("runs") or 0),
                           "p50_seconds": float(r.get("p50_s") or 0), "photon_cost": float(r.get("photon_cost") or 0)} for r in short[:20]],
                 "photon_multiplier": mult, "photon_premium_usd": round(prem, 2)},
                f"Photon bills ≈{mult}× the DBUs on Jobs compute here, so it must make the job at least {mult}× faster. "
                "Short, startup-dominated runs rarely get there: benchmark each job with and without Photon and "
                "keep it only where the speed-up beats the multiplier."))

        # FIN-111 — policy definitions without cost guardrails (REST, workspace-scoped).
        if self.rest is not None:
            try:
                pols = (self.rest("GET", "/api/2.0/policies/clusters/list") or {}).get("policies", []) or []
                gaps = []
                for p in pols:
                    g = policy_gaps(p.get("definition"))
                    if g:
                        gaps.append({"policy": p.get("name", ""), "missing": [GUARDRAILS[x] for x in g]})
                res.inventory["policy_guardrails"] = [
                    {"scan_id": self.scan_id, "workspace_id": ws, "workspace_name": self.workspace_name,
                     "policy_id": str(p.get("policy_id", "")), "name": str(p.get("name", "")),
                     "missing_json": json.dumps([GUARDRAILS[x] for x in policy_gaps(p.get("definition"))])}
                    for p in pols]
                res.capabilities.append(cap("cluster_policies", "policies/clusters API", Availability.AVAILABLE))
                no_cap = [x for x in gaps if "DBU/hour cap" in x["missing"]]
                if gaps:
                    res.findings.append(self._f(
                        "FIN-111", "Cluster policies without cost guardrails",
                        Severity.MEDIUM if len(no_cap) == len(pols) else Severity.LOW,
                        f"{len(gaps)} of {len(pols)} polic(ies) missing a guardrail; {len(no_cap)} without a DBU/hour cap",
                        {"policies": gaps[:30]},
                        "Add dbus_per_hour (hard cost ceiling), a fixed/maximum autotermination_minutes and required "
                        "custom_tags.<key> (team / cost center / project) to every policy users can create clusters with."))
            except Exception as e:  # pragma: no cover - live only
                res.capabilities.append(cap("cluster_policies", "policies/clusters API", Availability.NOT_AVAILABLE, str(e)[:200]))
        return res

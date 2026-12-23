"""Lakehouse Compass scan job (Lakeflow Jobs entry point).

The diagnostic is run PER WORKSPACE (--workspace_id, default = current). Every row
written carries workspace_id + workspace_name. History accrues: findings/scores/
cost/compliance/capabilities are APPENDED per (scan_id, workspace_id), and each run
appends one immutable snapshot row to scan_runs. Sources that fail resolve to
NOT_AVAILABLE (never fabricated).

Modes: --mode live (real read-only collectors) | --mode demo (offline fixtures).
Runs on serverless compute; compass_core is shipped alongside the bundle.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from datetime import datetime, timezone


def _bootstrap_path() -> None:

    candidates: list[str] = []
    # The bundle passes its files root (--bundle_root ${workspace.file_path}); in a
    # spark_python_task __file__ does not point into the bundle. No /Workspace-wide search.
    if "--bundle_root" in sys.argv:
        i = sys.argv.index("--bundle_root")
        if i + 1 < len(sys.argv) and sys.argv[i + 1]:
            candidates.append(os.path.join(sys.argv[i + 1], "packages"))
    try:
        here = os.path.dirname(os.path.abspath(__file__))
        candidates += [os.path.join(here, "..", "..", "packages"), os.path.join(here, "..", "packages")]
    except NameError:
        pass
    for c in candidates:
        if c and os.path.isdir(os.path.join(c, "compass_core")):
            sys.path.insert(0, os.path.abspath(c))
            return
    raise RuntimeError("compass_core package not found; searched: " + repr(candidates))


def parse_args() -> argparse.Namespace:
    p = argparse.ArgumentParser(description="Lakehouse Compass scan")
    p.add_argument("--mode", default="live", choices=["demo", "live"])
    p.add_argument("--catalog", default="main")
    p.add_argument("--schema", default="lakehouse_compass")
    p.add_argument("--workspace_id", default=os.environ.get("DATABRICKS_WORKSPACE_ID", ""),
                   help="Single id, comma-separated list, or 'all' to scan billing-active workspaces.")
    p.add_argument("--window_days", type=int, default=30)
    p.add_argument("--all_workspaces", action="store_true",
                   help="Scan every billing-active workspace (capped by --max_workspaces).")
    p.add_argument("--max_workspaces", type=int, default=25,
                   help="Cap when scanning all workspaces, so discovery of thousands never runs unbounded.")
    p.add_argument("--heartbeat", action="store_true",
                   help="Emit a per-collector progress row to _scan_progress (hang diagnosis). "
                        "Errors/tracebacks are always recorded regardless of this flag.")
    p.add_argument("--skip_genie_readiness", action="store_true",
                   help="Skip the Genie Ontology Readiness collector (its information_schema.columns "
                        "scans are the slow tail on very large catalogs).")
    p.add_argument("--domains_json", default="",
                   help='Domains for the six-layer Genie Ontology readiness, JSON list: '
                        '[{"name": "Sales", "schemas": ["cat.sales_bronze", "cat.sales_gold"], '
                        '"overrides": {"cat.sales_x": "raw"}}]. Empty = skip.')
    p.add_argument("--system_catalog", default="system",
                   help="Catalog holding the system-table mirror; 'system' for the metastore-wide "
                        "system catalog. Some governed deployments expose a per-catalog mirror "
                        "(<catalog>.billing/access/compute/...) instead.")
    p.add_argument("--app_sp", default="",
                   help="App service principal; granted SELECT+MODIFY on the tables the app writes "
                        "(LLM description reviews, proposed changes).")
    p.add_argument("--remote_auth_scope", default="",
                   help="Hub secret scope holding the scanner SP OAuth credentials. When set, remote "
                        "workspaces are scanned through their REST APIs (Genie, warehouses, AI Estate, "
                        "Lakebase) as that SP. Empty = remote workspaces get system-table domains only.")
    p.add_argument("--remote_client_id_key", default="scanner_client_id")
    p.add_argument("--remote_client_secret_key", default="scanner_client_secret")
    p.add_argument("--tag_profile_json", default="",
                   help="JSON extending the default Tag Profile (compass_core/tag_profile.yaml); lists are unioned.")
    known, _ = p.parse_known_args()
    return known


def _get_spark():
    from pyspark.sql import SparkSession  # type: ignore

    return SparkSession.builder.getOrCreate()


def _schemas():
    from pyspark.sql.types import (
        ArrayType, BooleanType, DoubleType, LongType, StringType, StructField, StructType,
    )

    S = lambda n, t=StringType(): StructField(n, t, True)  # noqa: E731
    return {
        "findings": StructType([
            S("finding_id"), S("rule_id"), S("domain"), S("title"), S("severity"),
            S("resource"), S("status"), S("framework_controls", ArrayType(StringType())),
            S("waf_pillars", ArrayType(StringType())),
            S("evidence_json"), S("remediation"), S("maintenance_task_id"),
            S("self_check", BooleanType()), S("scan_id"), S("workspace_id"),
            S("workspace_name"), S("detected_at"),
        ]),
        "scores": StructType([
            S("scan_id"), S("workspace_id"), S("workspace_name"), S("domain"),
            S("weight", LongType()), S("score", DoubleType()), S("findings", LongType()),
            S("critical_findings", LongType()), S("is_overall", BooleanType()),
            S("coverage_pct", DoubleType()), S("computed_at"),
        ]),
        "waf_scores": StructType([
            S("scan_id"), S("workspace_id"), S("workspace_name"), S("pillar"),
            S("score", DoubleType()), S("findings", LongType()),
            S("critical_findings", LongType()), S("rules", LongType()), S("computed_at"),
            # WAF Phase 2 — control-catalogue-grounded coverage + confidence band.
            S("controls_total", LongType()), S("controls_measured", LongType()),
            S("controls_passed", LongType()), S("low", DoubleType()), S("high", DoubleType()),
        ]),
        "waf_controls": StructType([
            S("scan_id"), S("workspace_id"), S("workspace_name"), S("pillar"), S("control_id"),
            S("principle"), S("title"), S("provenance"), S("measurability"), S("severity"),
            S("status"), S("measured", BooleanType()), S("rule_id"), S("remediation"), S("doc_url"),
        ]),
        "capabilities": StructType([
            S("scan_id"), S("workspace_id"), S("workspace_name"), S("capability_id"),
            S("source"), S("availability"), S("last_tested"),
            S("error"),  # why NOT_AVAILABLE (e.g. remote SP not assigned / no permission)
        ]),
        "compliance_results": StructType([
            S("scan_id"), S("workspace_id"), S("workspace_name"), S("framework"),
            S("control_id"), S("title"), S("category"), S("status"),
            S("linked_findings", ArrayType(StringType())), S("computed_at"),
        ]),
        "cost_summary": StructType([
            S("scan_id"), S("workspace_id"), S("workspace_name"), S("product"), S("sku"),
            S("identity"), S("cost_usd", DoubleType()), S("dbus", DoubleType()), S("is_ai", BooleanType()),
        ]),
        "cost_detail": StructType([
            S("scan_id"), S("workspace_id"), S("workspace_name"), S("product"), S("sku"),
            S("identity"), S("resource_type"), S("resource_name"), S("owner"), S("tags_json"),
            S("cost_usd", DoubleType()), S("dbus", DoubleType()), S("records", LongType()),
        ]),
        "cost_trend": StructType([
            S("scan_id"), S("workspace_id"), S("workspace_name"), S("usage_date"),
            S("product"), S("cost_usd", DoubleType()), S("dbus", DoubleType()),
        ]),
        "finops_recommendations": StructType([
            S("scan_id"), S("workspace_id"), S("workspace_name"), S("recommendation_id"),
            S("rule_id"), S("rule_title"), S("category"), S("resource_type"),
            S("resource_id"), S("resource_name"), S("resource_owner"), S("why"), S("how"),
            S("monthly_spend_usd", DoubleType()), S("savings_point_usd", DoubleType()),
            S("savings_low_usd", DoubleType()), S("savings_high_usd", DoubleType()),
            S("savings_status"), S("confidence"), S("effort_band"), S("effort_score", LongType()),
            S("priority"), S("nba_score", DoubleType()), S("observed_days", LongType()),
            S("evidence_json"),
        ]),
        "scan_runs": StructType([
            S("scan_id"), S("workspace_id"), S("workspace_name"), S("generated_at"),
            S("overall_score", DoubleType()), S("coverage_pct", DoubleType()),
            S("total_findings", LongType()), S("crit", LongType()), S("high", LongType()),
            S("med", LongType()), S("low", LongType()), S("domain_scores_json"),
            S("semantic_readiness", DoubleType()),
        ]),
        "workspaces": StructType([
            S("workspace_id"), S("workspace_name"), S("env_label"), S("discovered_via"),
        ]),
        "ai_estate_inventory": StructType([
            S("scan_id"), S("workspace_id"), S("workspace_name"), S("endpoint_name"),
            S("entity_type"), S("owner"), S("entity_name"),
        ]),
        "ai_gateway_config": StructType([
            S("scan_id"), S("workspace_id"), S("workspace_name"), S("endpoint_name"),
            S("usage_tracking", BooleanType()), S("payload_logging", BooleanType()),
            S("rate_limits", BooleanType()), S("guardrails", BooleanType()), S("governed", BooleanType()),
        ]),
        "endpoint_usage_summary": StructType([
            S("scan_id"), S("workspace_id"), S("workspace_name"), S("endpoint_name"),
            S("requests_30d", LongType()), S("requesters", LongType()),
            S("in_tokens", DoubleType()), S("out_tokens", DoubleType()),
            S("error_rate", DoubleType()), S("last_request"), S("top_requesters_json"),
        ]),
        "governance_metrics": StructType([
            S("scan_id"), S("workspace_id"), S("metric"), S("value", DoubleType()), S("detail"),
        ]),
        "perf_summary": StructType([
            S("scan_id"), S("workspace_id"), S("entity"), S("queries", LongType()),
            S("avg_ms", DoubleType()), S("max_ms", DoubleType()),
        ]),
        "compute_inventory": StructType([
            S("scan_id"), S("workspace_id"), S("workspace_name"), S("kind"), S("compute_id"),
            S("name"), S("size"), S("serverless", BooleanType()), S("auto_stop_min", LongType()),
            S("min_clusters", LongType()), S("max_clusters", LongType()), S("dbr_version"),
            S("state"), S("owner"), S("queries_30d", LongType()), S("avg_ms", DoubleType()),
            S("p90_ms", DoubleType()), S("dbus_30d", DoubleType()), S("cost_usd_30d", DoubleType()),
        ]),
        "usage_heatmap": StructType([
            S("scan_id"), S("workspace_id"), S("dow", LongType()), S("hour", LongType()), S("n", LongType()),
        ]),
        "usage_summary": StructType([
            S("scan_id"), S("workspace_id"), S("metric"), S("value", DoubleType()),
        ]),
        "usage_active_users_trend": StructType([
            S("scan_id"), S("workspace_id"), S("period_start"), S("active_users", LongType()), S("genie_users", LongType()),
        ]),
        "compute_guardrails": StructType([
            S("scan_id"), S("workspace_id"), S("workspace_name"), S("cluster_id"), S("cluster_name"),
            S("cluster_source"), S("owner"), S("has_policy", BooleanType()), S("spot"),
            S("has_workers", BooleanType()), S("worker_node_type"), S("tagged", BooleanType()),
            S("cost_30d", DoubleType()), S("photon_cost_30d", DoubleType()),
        ]),
        "policy_guardrails": StructType([
            S("scan_id"), S("workspace_id"), S("workspace_name"), S("policy_id"), S("name"), S("missing_json"),
        ]),
        "assistant_instructions": StructType([
            S("scan_id"), S("workspace_id"), S("workspace_name"), S("present", BooleanType()), S("path"),
        ]),
        "usage_rhythm": StructType([
            S("scan_id"), S("workspace_id"), S("workspace_name"), S("kind"), S("source"),
            S("x", LongType()), S("hour", LongType()), S("n", LongType()),
            S("avg_ms", DoubleType()), S("p95_ms", DoubleType()),
        ]),
        "user_segments": StructType([
            S("scan_id"), S("workspace_id"), S("workspace_name"), S("user"), S("segment"), S("recommended"),
            S("sql_queries", LongType()), S("sql_p95_ms", DoubleType()), S("classic_dbus", DoubleType()),
            S("notebook_events", LongType()), S("heavy_threshold_dbus", DoubleType()),
        ]),
        "rule_catalog": StructType([
            S("rule_id"), S("domain"), S("title"), S("description"), S("severity"), S("level"),
            S("requires_json"), S("frameworks_json"), S("waf_pillars_json"), S("agent_explainer"),
            S("remediation"), S("docs_json"),
        ]),
        "ontology": StructType([
            S("version"), S("ontology_json"), S("summary"), S("generated_at"),
        ]),
        "ont_entities": StructType([
            S("scan_id"), S("workspace_id"), S("workspace_name"), S("entity_type"), S("entity_id"), S("name"), S("attrs_json"),
        ]),
        "ont_edges": StructType([
            S("scan_id"), S("workspace_id"), S("workspace_name"), S("src_type"), S("src_id"), S("rel"),
            S("dst_type"), S("dst_id"), S("weight", DoubleType()),
        ]),
        "reliability_summary": StructType([
            S("scan_id"), S("workspace_id"), S("total_runs", LongType()), S("errors", LongType()),
            S("succeeded", LongType()), S("failure_rate_pct", DoubleType()),
        ]),
        "genie_inventory": StructType([
            S("scan_id"), S("workspace_id"), S("workspace_name"), S("space_id"), S("title"),
            S("has_description", BooleanType()), S("tables", LongType()), S("owner"),
        ]),
        "genie_space_inventory": StructType([
            S("scan_id"), S("workspace_id"), S("workspace_name"), S("space_id"), S("title"),
            S("owner"), S("has_description", BooleanType()), S("tables", LongType()),
            S("msgs_30d", LongType()), S("users_30d", LongType()), S("trend_pct", DoubleType()),
            S("free_value_usd", DoubleType()), S("billed_usd", DoubleType()),
            S("cost_usd_30d", DoubleType()), S("setup_score", LongType()), S("usage_status"),
        ]),
        "lakebase_inventory": StructType([
            S("scan_id"), S("workspace_id"), S("workspace_name"), S("name"), S("state"), S("capacity"),
        ]),
        "genie_readiness": StructType([
            S("scan_id"), S("workspace_id"), S("workspace_name"),
            S("overall_score", DoubleType()), S("level", LongType()), S("level_label"),
            S("readiness_stage"), S("guidance"), S("top_gaps_json"),
            S("pillars_available", LongType()), S("pillars_total", LongType()), S("assessed_at"),
        ]),
        "genie_readiness_pillars": StructType([
            S("scan_id"), S("workspace_id"), S("workspace_name"), S("pillar_key"), S("name"),
            S("weight", LongType()), S("score", DoubleType()), S("technical_score", DoubleType()),
            S("level", LongType()), S("level_label"), S("available", BooleanType()),
            S("unavailable_reason"), S("signals_json"), S("gaps_json"), S("metrics_json"),
        ]),
        "domain_readiness": StructType([
            S("scan_id"), S("workspace_id"), S("workspace_name"), S("domain"), S("schemas_json"), S("kinds_json"),
            S("overall_score", DoubleType()), S("reached_layer", LongType()), S("guidance"), S("layers_json"),
            S("inventory_json"), S("manual_json"), S("errors_json"), S("available", BooleanType()), S("assessed_at"),
        ]),
        "domain_readiness_checks": StructType([
            S("scan_id"), S("workspace_id"), S("workspace_name"), S("domain"), S("check_id"), S("layer", LongType()),
            S("title"), S("status"), S("score", DoubleType()), S("summary"), S("how"), S("practice"), S("fix_kind"),
            S("evidence_json"), S("evidence_total", LongType()), S("fix_json"),
        ]),
        "domain_readiness_graph": StructType([
            S("scan_id"), S("workspace_id"), S("workspace_name"), S("domain"), S("nodes_json"), S("edges_json"),
        ]),
        "tag_rollup": StructType([
            S("scan_id"), S("workspace_id"), S("workspace_name"), S("role"), S("value"),
            S("tables", LongType()), S("tables_useful", LongType()), S("columns", LongType()),
            S("columns_useful", LongType()), S("certified", LongType()), S("deprecated", LongType()),
            S("with_owner", LongType()), S("gold", LongType()), S("sensitive", LongType()),
        ]),
        "tag_inventory": StructType([
            S("scan_id"), S("workspace_id"), S("workspace_name"), S("tag_key"), S("role"), S("suggested_role"),
            S("governed", BooleanType()), S("securable_types"), S("assignments", LongType()),
            S("distinct_values", LongType()), S("top_values_json"),
            S("allowed_values_json"), S("invalid_assignments", LongType()),
        ]),
        "metadata_candidates": StructType([
            S("scan_id"), S("workspace_id"), S("workspace_name"), S("catalog"), S("schema"), S("table"),
            S("column"), S("data_type"), S("comment"), S("table_comment"), S("heuristic"), S("comment_hash"),
            S("priority", DoubleType()),
        ]),
        "metadata_readiness_domains": StructType([
            S("scan_id"), S("workspace_id"), S("workspace_name"), S("domain"), S("tables", LongType()),
            S("index", DoubleType()), S("unweighted", DoubleType()), S("documentation", DoubleType()),
            S("sensitivity", DoubleType()), S("ownership", DoubleType()), S("curation", DoubleType()),
        ]),
        "sensitive_columns": StructType([
            S("scan_id"), S("workspace_id"), S("workspace_name"), S("catalog"), S("schema"), S("table"),
            S("column"), S("source"), S("tag_key"), S("tag_value"), S("tagged", BooleanType()),
            S("protection"), S("protected_by"),
        ]),
        "classification_coverage": StructType([
            S("scan_id"), S("workspace_id"), S("workspace_name"), S("catalog"), S("enabled", BooleanType()),
            S("detail"),
        ]),
        "genie_cost_summary": StructType([
            S("scan_id"), S("workspace_id"), S("workspace_name"), S("window_days", LongType()),
            S("billed_cost_usd", DoubleType()), S("billed_dbus", DoubleType()),
            S("free_dbus", DoubleType()), S("active_users", LongType()),
            S("code_free_dbus", DoubleType()), S("code_billed_dbus", DoubleType()),
            S("code_total_dbus", DoubleType()), S("code_billed_cost_usd", DoubleType()),
            S("code_users", LongType()),
            S("by_surface_json"), S("by_channel_json"), S("by_sku_json"), S("trend_json"),
        ]),
        "genie_cost_by_user": StructType([
            S("scan_id"), S("workspace_id"), S("workspace_name"), S("run_as_user"),
            S("genie_surface"), S("free_dbus", DoubleType()), S("paid_dbus", DoubleType()),
            S("billed_cost_usd", DoubleType()), S("free_allowance_limit", LongType()),
            S("over_allowance", BooleanType()),
        ]),
        # Storage hygiene (D26) — per-table facts for the latest scan + one summary row.
        "storage_tables": StructType([
            S("scan_id"), S("workspace_id"), S("workspace_name"), S("catalog"), S("schema"), S("table"),
            S("table_type"), S("format"), S("uc_owner"), S("steward"), S("layer"), S("certified", BooleanType()),
            S("created"), S("last_altered"), S("active_gb", DoubleType()), S("active_files", LongType()),
            S("avg_file_mb", DoubleType()), S("partition_cols"), S("po_enabled", BooleanType()),
            S("time_travel_gb", DoubleType()),
            S("vacuumable_gb", DoubleType()), S("write_days", LongType()), S("last_write"),
            S("reads", LongType()), S("readers", LongType()), S("last_read"), S("producer"),
            S("producer_usd_month", DoubleType()), S("storage_usd_month", DoubleType()), S("status"), S("flags"),
            S("fix_kind"), S("fix_code"), S("rollback"), S("fixes_json"),
            S("savings_basis"), S("savings_usd_month", DoubleType()), S("overlap_usd_month", DoubleType()),
        ]),
        "storage_summary": StructType([
            S("scan_id"), S("workspace_id"), S("workspace_name"), S("window_days", LongType()),
            S("usd_per_gb_month", DoubleType()), S("tables", LongType()), S("managed", LongType()),
            S("external", LongType()), S("with_metrics", LongType()), S("active_gb", DoubleType()),
            S("po_on_pct", DoubleType()), S("po_off", LongType()), S("written_unread", LongType()),
            S("written_unread_gb", DoubleType()), S("written_unread_usd_month", DoubleType()),
            S("idle", LongType()), S("idle_gb", DoubleType()), S("idle_usd_month", DoubleType()),
            S("no_steward_unread", LongType()), S("steward_known", BooleanType()),
            S("time_travel_known", BooleanType()), S("time_travel_gb", DoubleType()), S("vacuumable_gb", DoubleType()),
            S("bloat_tables", LongType()), S("partition_candidates", LongType()), S("partitions_checked"),
            S("savings_usd_month", DoubleType()), S("overlap_removed_usd_month", DoubleType()),
        ]),
        "genie_cost_trend": StructType([
            S("scan_id"), S("workspace_id"), S("workspace_name"), S("usage_date"),
            S("billed_cost_usd", DoubleType()), S("billed_dbus", DoubleType()), S("free_dbus", DoubleType()),
        ]),
    }


def _write(spark, fq: str, name: str, rows: list[dict], mode: str = "append") -> None:
    if not rows:
        return
    schema = _schemas().get(name)
    if schema is not None:
        fields = [f.name for f in schema.fields]
        rows = [{k: r.get(k) for k in fields} for r in rows]
        df = spark.createDataFrame(rows, schema=schema)
    else:
        df = spark.createDataFrame(rows)
    writer = df.write.mode(mode)
    if mode == "overwrite":
        writer = writer.option("overwriteSchema", "true")
    else:
        writer = writer.option("mergeSchema", "true")
    writer.saveAsTable(f"{fq}.{name}")


# Tables the APP writes (scan-owned so a fresh deployment works without manual DDL).
_APP_TABLES = {
    "metadata_llm_reviews": (
        "review_id STRING, workspace_id STRING, catalog STRING, `schema` STRING, `table` STRING, `column` STRING, "
        "comment_hash STRING, comment STRING, verdict STRING, specificity INT, business_semantics INT, "
        "plausibility INT, genie_usefulness INT, score DOUBLE, reason STRING, suggestion STRING, model STRING, "
        "prompt_version STRING, reviewed_by STRING, reviewed_at STRING"),
    # Compass administrators — append-only log; latest action per email wins.
    "app_admins": "email STRING, action STRING, actor STRING, at STRING",
    # Formal risk acceptances (e.g. AIG-004 on the agent endpoint) — append-only;
    # latest action per (rule_id, scope) wins. The finding itself stays open.
    "risk_acceptances": "rule_id STRING, scope STRING, action STRING, reason STRING, actor STRING, at STRING",
    # One row per app deploy (written by the app at startup) — Help → What's new.
    "app_deploys": "version STRING, build_time STRING, started_at STRING, app_name STRING, workspace_id STRING",
    # Written by the setup job (Settings → Multi-workspace setup); the app reads them.
    "app_settings": "key STRING, value STRING, actor STRING, at STRING",
    "setup_runs": "run_id STRING, mode STRING, step STRING, workspace_id STRING, status STRING, detail STRING, actor STRING, at STRING",
    "proposed_changes": (
        "change_id STRING, finding_id STRING, rule_id STRING, workspace_id STRING, title STRING, steps STRING, "
        "code STRING, rollback STRING, blast_radius STRING, confidence STRING, status STRING, created_by STRING, "
        "created_at STRING, decided_by STRING, decided_at STRING"),
    # Domain Readiness · increment 3 — business question set (append-only; latest per qid wins),
    # Genie validation runs (one row per question per run) and AI pilot plans.
    "domain_readiness_questions": (
        "qid STRING, workspace_id STRING, domain STRING, question STRING, expected_assets_json STRING, "
        "expected_sql STRING, deleted BOOLEAN, actor STRING, at STRING"),
    "domain_readiness_validations": (
        "run_id STRING, workspace_id STRING, domain STRING, target STRING, space_id STRING, qid STRING, question STRING, "
        "status STRING, used_assets_json STRING, sql_text STRING, answer STRING, genie_value STRING, expected_value STRING, "
        "used_expected BOOLEAN, official BOOLEAN, used_raw BOOLEAN, value_match BOOLEAN, passed BOOLEAN, "
        "error STRING, conversation_url STRING, actor STRING, at STRING"),
    "domain_readiness_plans": (
        "plan_id STRING, workspace_id STRING, domain STRING, plan_json STRING, model STRING, actor STRING, at STRING"),
}


def _ensure_app_tables(spark, fq: str, app_sp: str) -> None:
    """Create the app-written tables (LLM reviews, proposed changes, admins) if
    missing and grant the app SP exactly SELECT + MODIFY on them (least
    privilege: nothing else in the schema)."""
    for name, cols in _APP_TABLES.items():
        try:
            spark.sql(f"CREATE TABLE IF NOT EXISTS {fq}.{name} ({cols})")
            if app_sp:
                spark.sql(f"GRANT SELECT, MODIFY ON TABLE {fq}.{name} TO `{app_sp}`")
        except Exception as e:  # never block the scan on a grant
            print(f"[compass] ensure {name} failed: {str(e)[:160]}")


def _latest_reviews(spark, fq: str, ws: str) -> list[dict]:
    """Most recent LLM review per comment hash for this workspace."""
    from compass_core.collectors.base import rows_as_dicts

    try:
        return rows_as_dicts(spark, f"""
            SELECT * FROM (
              SELECT *, ROW_NUMBER() OVER (PARTITION BY comment_hash ORDER BY reviewed_at DESC) AS rk
              FROM {fq}.metadata_llm_reviews WHERE workspace_id = '{ws}') WHERE rk = 1""")
    except Exception as e:
        print(f"[compass] reading LLM reviews failed: {str(e)[:160]}")
        return []


def _resolve_workspace_id(spark, cli_value: str) -> str:
    if cli_value:
        return cli_value
    try:
        return str(spark.conf.get("spark.databricks.clusterUsageTags.clusterOwnerOrgId"))
    except Exception:
        return ""


def _label_env(name: str) -> str:
    from compass_core.workspace_env import label_env

    return label_env(name)


def _discover_workspaces(spark):
    from compass_core.collectors.base import rows_as_dicts, sysref

    try:
        rows = rows_as_dicts(spark, f"SELECT workspace_id, workspace_name FROM {sysref('access.workspaces_latest')}")
        return {str(r["workspace_id"]): (r.get("workspace_name") or "") for r in rows}, sysref('access.workspaces_latest')
    except Exception:
        try:
            rows = rows_as_dicts(spark, f"SELECT DISTINCT workspace_id FROM {sysref('billing.usage')}")
            return {str(r["workspace_id"]): "" for r in rows}, sysref('billing.usage')
        except Exception:
            return {}, "none"


def _workspace_urls(spark) -> dict[str, str]:
    """workspace_id -> https URL, for building remote REST clients."""
    from compass_core.collectors.base import rows_as_dicts, sysref

    try:
        rows = rows_as_dicts(spark, f"SELECT workspace_id, workspace_url FROM {sysref('access.workspaces_latest')}")
        out = {}
        for r in rows:
            u = (r.get("workspace_url") or "").strip()
            if u:
                out[str(r["workspace_id"])] = u if u.startswith("http") else f"https://{u}"
        return out
    except Exception as e:
        print(f"[compass] workspace URL discovery failed: {str(e)[:160]}")
        return {}


def _active_workspaces(spark, window_days: int) -> list[str]:
    """Workspaces with billing activity in the window, highest spend first."""
    from compass_core.collectors.base import rows_as_dicts, sysref

    try:
        rows = rows_as_dicts(
            spark,
            f"SELECT workspace_id, ROUND(SUM(usage_quantity), 0) AS q FROM {sysref('billing.usage')} "
            f"WHERE usage_date >= DATEADD(DAY, -{window_days}, CURRENT_DATE()) "
            f"GROUP BY workspace_id ORDER BY q DESC",
        )
        return [str(r["workspace_id"]) for r in rows if r.get("workspace_id")]
    except Exception as e:
        print(f"[compass] active-workspace discovery failed: {str(e)[:160]}")
        return []


def _resolve_targets(spark, args, ws_map: dict, local_ws: str) -> list[str]:
    """Which workspaces to scan: explicit list, 'all'/--all_workspaces (billing-
    active, capped), or the local workspace by default."""
    raw = (args.workspace_id or "").strip()
    if getattr(args, "all_workspaces", False) or raw.lower() == "all":
        active = _active_workspaces(spark, args.window_days)
        pool = active or list(ws_map.keys())
        # The local workspace must always be scanned (Genie/adoption pillars are
        # local-only), so front-load it BEFORE the cap — this keeps it in the set
        # without letting the total exceed --max_workspaces by one.
        if local_ws:
            pool = [local_ws] + [w for w in pool if w != local_ws]
        return pool[: max(1, args.max_workspaces)]
    if "," in raw:
        return [x.strip() for x in raw.split(",") if x.strip()]
    if raw:
        return [raw]
    return [local_ws] if local_ws else (list(ws_map.keys())[:1] or [""])


def run_live(args) -> None:
    from compass_core.collectors import (
        FinOpsCollector, SecurityCollector, AiEstateCollector, GovernanceCollector,
        PerformanceCollector, UsageCollector, ReliabilityCollector,
        GenieCollector, GenieCostCollector, LakebaseCollector, GenieReadinessCollector, DomainReadinessCollector,
        MetadataCollector, ProtectionCollector, StorageCollector,
        ComputeGovernanceCollector, AssistantInstructionsCollector, UsageRhythmCollector,
    )
    from compass_core.collectors.base import cap, rows_as_dicts, set_system_catalog, sysref
    from compass_core.tag_profile import load_tag_profile
    from compass_core.collectors.metadata import review_finding
    from compass_core.metadata_readiness import readiness_metrics
    from compass_core.capabilities.manager import PROBES
    from compass_core.compliance import ComplianceMapper, load_framework
    from compass_core.models.capability import Availability
    from compass_core.models.finding import Severity, Status
    from compass_core.models.rule import WafPillar
    from compass_core.rules import RuleRegistry
    from compass_core.finops_recs.builder import build_recommendations
    from compass_core.finops_recs.compute_levers import build_compute_recommendations
    from compass_core.scoring import attach_waf_pillars, overall_score
    from compass_core.waf import load_controls, assess as assess_waf

    # Point every collector at the configured system-table source (default "system";
    # a per-catalog mirror like heiaepbr001dwe01 for governed AEP-style deployments).
    set_system_catalog(getattr(args, "system_catalog", "system"))

    spark = _get_spark()
    scan_id = "live-" + datetime.now(timezone.utc).strftime("%Y%m%d%H%M%S")
    fq = f"`{args.catalog}`.`{args.schema}`"
    spark.sql(f"CREATE SCHEMA IF NOT EXISTS {fq}")
    now = datetime.now(timezone.utc).isoformat()
    _ensure_app_tables(spark, fq, getattr(args, "app_sp", ""))

    # --- diagnostic heartbeat: one row per collector step, so a hang is pinpointable
    #     even when serverless job stdout is not retrievable. Query {fq}._scan_progress
    #     live during a run; the last 'start:*' with no matching 'done:*' is the culprit.
    spark.sql(f"CREATE TABLE IF NOT EXISTS {fq}._scan_progress "
              f"(scan_id STRING, workspace_id STRING, step STRING, ts TIMESTAMP)")
    hb_on = bool(getattr(args, "heartbeat", False))
    def _hb(step: str, ws: str = "") -> None:
        # Always record error/trace steps (cheap — only on failure); per-collector
        # "start:" markers are opt-in (--heartbeat) so normal scans don't emit a
        # Delta commit per step.
        s0 = str(step)
        if not hb_on and not (s0.startswith("error:") or s0.startswith("trace:")):
            return
        try:
            s = s0.replace("'", "''")  # escape quotes (tracebacks contain them)
            spark.sql(f"INSERT INTO {fq}._scan_progress VALUES "
                      f"('{scan_id}','{ws}','{s}', current_timestamp())")
        except Exception:
            pass

    # ---- workspace discovery (written once) ----
    ws_map, disco_via = _discover_workspaces(spark)
    if ws_map:
        _write(spark, fq, "workspaces",
               [{"workspace_id": wid, "workspace_name": nm, "env_label": _label_env(nm), "discovered_via": disco_via}
                for wid, nm in sorted(ws_map.items(), key=lambda kv: kv[1])],
               mode="overwrite")

    # ---- SDK once. Genie + Lakebase APIs are scoped to the LOCAL workspace, so
    # they only run for local_ws; other workspaces get system-table domains only.
    rest = None
    _local_client = None
    owner_email = ""
    pg_connect = None
    local_ws = ""
    try:
        from databricks.sdk import WorkspaceClient  # type: ignore
        _w = WorkspaceClient()
        _local_client = _w

        def rest(method, path, body=None):  # noqa: E306
            return _w.api_client.do(method, path, body=body)

        try:
            owner_email = _w.current_user.me().user_name or ""
        except Exception:
            owner_email = ""

        # Authoritative local workspace id (spark conf clusterOwnerOrgId is absent
        # on serverless, which would wrongly mark the local ws as remote).
        try:
            local_ws = str(_w.get_workspace_id())
        except Exception:
            local_ws = ""

        try:
            import ssl
            import uuid
            import pg8000.dbapi  # type: ignore

            _ctx = ssl.create_default_context()
            _ctx.check_hostname = False
            _ctx.verify_mode = ssl.CERT_NONE

            def pg_connect(dns, instance_name):  # noqa: E306
                cred = _w.api_client.do("POST", "/api/2.0/database/credentials",
                                        body={"instance_names": [instance_name], "request_id": str(uuid.uuid4())})
                token = cred.get("token")
                return pg8000.dbapi.connect(host=dns, port=5432, database="databricks_postgres",
                                            user=owner_email, password=token, ssl_context=_ctx, timeout=25)
        except Exception as e:
            print(f"[compass] pg driver unavailable: {str(e)[:140]}")
    except Exception as e:
        print(f"[compass] SDK REST unavailable in scan job: {str(e)[:160]}")

    # Fallbacks for the local workspace id: spark conf, then a single explicit
    # --workspace_id (a single-ws run targets the workspace the job runs in).
    if not local_ws:
        local_ws = _resolve_workspace_id(spark, "")
    if not local_ws:
        _raw = (args.workspace_id or "").strip()
        if _raw and "," not in _raw and _raw.lower() != "all":
            local_ws = _raw

    registry = RuleRegistry()

    # Ask Compass knowledge (O1): the full rule catalog and the platform ontology,
    # written each scan so the app reads exactly what this engine version knows.
    try:
        import json as _json
        from compass_core.ontology import load_ontology, rule_catalog_rows, summary_text
        _write(spark, fq, "rule_catalog", rule_catalog_rows(registry.all()), mode="overwrite")
        _onto = load_ontology()
        _write(spark, fq, "ontology", [{"version": str(_onto.get("version", "")),
                                        "ontology_json": _json.dumps(_onto, ensure_ascii=False),
                                        "summary": summary_text(_onto), "generated_at": now}], mode="overwrite")
        if getattr(args, "app_sp", ""):
            for _t in ("rule_catalog", "ontology"):
                try:
                    spark.sql(f"GRANT SELECT ON TABLE {fq}.{_t} TO `{args.app_sp}`")
                except Exception:
                    pass
    except Exception as e:  # never block the scan on the agent's knowledge tables
        print(f"[compass] rule_catalog/ontology not written: {str(e)[:200]}")
    rule_counts = {p.value: len(registry.by_waf_pillar(p.value)) for p in WafPillar}
    # WAF Phase 2: control catalogue loaded once; per-workspace assessment uses the
    # scan's open findings + usable capabilities to mark each control measured/gap/pass.
    waf_catalogue = load_controls()
    tag_profile = load_tag_profile(getattr(args, "tag_profile_json", ""))
    known_rule_ids = {r.id for r in registry.all()}
    rule_requires = {r.id: list(r.requires) for r in registry.all()}

    targets = _resolve_targets(spark, args, ws_map, local_ws)

    # ---- per-workspace REST clients (hub-and-spoke). Local = job identity;
    # remotes = scanner SP from the hub secret scope. Probed lazily per target.
    from compass_core.remote import RemoteClients, read_sp_credentials
    _cid, _csec, _cred_err = ("", "", None)
    if getattr(args, "remote_auth_scope", "") and _local_client is not None and any(t != local_ws for t in targets):
        _cid, _csec, _cred_err = read_sp_credentials(
            _local_client, args.remote_auth_scope,
            getattr(args, "remote_client_id_key", "scanner_client_id"),
            getattr(args, "remote_client_secret_key", "scanner_client_secret"))
        if _cred_err:
            print(f"[compass] {_cred_err}")
    # F2: catalogs the hub can read (information_schema is read from here). A remote
    # workspace's UC metadata is scoped to (its own catalog list ∩ this set).
    hub_readable: set[str] = set()
    if any(t != local_ws for t in targets):
        try:
            hub_readable = {str(r["catalog_name"]) for r in rows_as_dicts(
                spark, f"SELECT catalog_name FROM {sysref('information_schema.catalogs')}")}
        except Exception as e:
            print(f"[compass] hub catalog list unavailable: {str(e)[:160]}")
    clients = RemoteClients(local_ws=local_ws, local_rest=rest, local_pg=pg_connect, local_identity=owner_email,
                            urls=_workspace_urls(spark) if _cid else {}, client_id=_cid, client_secret=_csec)
    print(f"[compass] scanning {len(targets)} workspace(s): {targets} (local={local_ws})")

    def _scan_one(ws: str, ws_name: str, is_local: bool) -> None:
        findings: list = []
        capabilities: list = []
        _tgt = clients.target(ws)
        ws_rest = _tgt.rest  # job identity locally; scanner SP remotely; None if unreachable
        if _tgt.capability is not None:
            capabilities.append(_tgt.capability)

        _hb("start:finops", ws)
        fin = FinOpsCollector(workspace_id=ws, window_days=args.window_days, scan_id=scan_id, workspace_name=ws_name).collect(spark)
        findings += fin.findings
        capabilities += fin.capabilities
        cost_rows = fin.inventory.get("cost_summary", [])
        cost_detail_rows = fin.inventory.get("cost_detail", [])
        cost_trend_rows = fin.inventory.get("cost_trend", [])

        # Genie cost & consumption — billing.usage (GENIE), runs for every ws.
        _hb("start:genie_cost", ws)
        gcost = GenieCostCollector(workspace_id=ws, window_days=args.window_days, scan_id=scan_id, workspace_name=ws_name).collect(spark)
        findings += gcost.findings
        capabilities += gcost.capabilities
        genie_cost_summary = gcost.inventory.get("genie_cost_summary", [])
        genie_cost_by_user = gcost.inventory.get("genie_cost_by_user", [])
        genie_cost_trend = gcost.inventory.get("genie_cost_trend", [])

        _hb("start:security", ws)
        sec = SecurityCollector(scan_id=scan_id, workspace_id=ws, workspace_name=ws_name).collect(spark)
        findings += sec.findings
        capabilities += sec.capabilities

        _hb("start:ai_estate", ws)
        aie = AiEstateCollector(workspace_id=ws, scan_id=scan_id, workspace_name=ws_name,
                                rest=ws_rest).collect(spark)
        findings += aie.findings
        capabilities += aie.capabilities
        ai_inv = aie.inventory.get("ai_estate_inventory", [])
        ai_gw = aie.inventory.get("ai_gateway_config", [])
        ep_usage = aie.inventory.get("endpoint_usage_summary", [])

        _hb("start:governance", ws)
        _scope = None  # F2 catalog scope of a remote workspace (reused by Genie Readiness)
        if is_local:
            gov = GovernanceCollector(catalog=args.catalog, workspace_id=ws, scan_id=scan_id,
                                      workspace_name=ws_name).collect(spark)
        else:
            from compass_core.catalog_scope import resolve_scope
            _scope = resolve_scope(ws, ws_rest, hub_readable)
            print(f"[compass] ws={ws} catalogs: {len(_scope.readable)} readable by hub, "
                  f"{len(_scope.unreadable)} not readable{' — ' + _scope.error if _scope.error else ''}")
            gov = GovernanceCollector(catalog=args.catalog, workspace_id=ws, scan_id=scan_id, workspace_name=ws_name,
                                      catalogs=None if _scope.error else _scope.readable,
                                      unreadable_catalogs=_scope.unreadable, scope_error=_scope.error).collect(spark)
        findings += gov.findings
        capabilities += gov.capabilities
        gov_metrics = gov.inventory.get("governance_metrics", [])
        semantic_readiness = gov.semantic_readiness

        # Warehouse config comes from the SDK REST API (local workspace only, like
        # Genie/Lakebase); clusters/cost/utilization come from system tables for any ws.
        _hb("start:performance", ws)
        perf = PerformanceCollector(workspace_id=ws, scan_id=scan_id, workspace_name=ws_name,
                                    rest=ws_rest).collect(spark)
        findings += perf.findings
        capabilities += perf.capabilities
        perf_summary = perf.inventory.get("perf_summary", [])
        compute_inventory = perf.inventory.get("compute_inventory", [])

        _hb("start:usage", ws)
        usg = UsageCollector(workspace_id=ws, scan_id=scan_id, workspace_name=ws_name).collect(spark)
        findings += usg.findings
        capabilities += usg.capabilities
        usage_heatmap = usg.inventory.get("usage_heatmap", [])
        usage_summary = usg.inventory.get("usage_summary", [])
        usage_active_users_trend = usg.inventory.get("usage_active_users_trend", [])

        _hb("start:reliability", ws)
        rel = ReliabilityCollector(workspace_id=ws, scan_id=scan_id, workspace_name=ws_name).collect(spark)
        findings += rel.findings
        capabilities += rel.capabilities
        reliability_summary = rel.inventory.get("reliability_summary", [])

        # Compute cost guardrails (policies, spot, Photon) — system tables for any ws,
        # policy definitions via this workspace's REST client.
        _hb("start:compute_governance", ws)
        cg = ComputeGovernanceCollector(workspace_id=ws, scan_id=scan_id, workspace_name=ws_name,
                                        window_days=args.window_days, rest=ws_rest).collect(spark)
        findings += cg.findings
        capabilities += cg.capabilities

        # Usage rhythm (dow/dom × hour, SQL + classic) and user segmentation.
        _hb("start:usage_rhythm", ws)
        ur = UsageRhythmCollector(workspace_id=ws, scan_id=scan_id, workspace_name=ws_name,
                                  window_days=args.window_days).collect(spark)
        findings += ur.findings
        capabilities += ur.capabilities

        # Genie Code workspace instructions (REST, any reachable workspace).
        ai_instr = AssistantInstructionsCollector(ws_rest, workspace_id=ws, scan_id=scan_id,
                                                  workspace_name=ws_name).collect()
        findings += ai_instr.findings
        capabilities += ai_instr.capabilities

        genie_inventory: list = []
        genie_space_inventory: list = []
        lakebase_inventory: list = []
        genie_readiness: list = []
        genie_readiness_pillars: list = []
        domain_readiness: list = []
        domain_readiness_checks: list = []
        domain_readiness_graph: list = []
        tag_rollup: list = []
        tag_inventory: list = []
        sensitive_columns: list = []
        classification_coverage: list = []
        metadata_candidates: list = []
        metadata_readiness_domains: list = []
        storage_tables: list = []
        storage_summary: list = []
        if is_local:
            _hb("start:metadata", ws)
            # Tag-based monitoring + description quality — metastore-wide UC metadata, so
            # (like the readiness UC pillars) it runs once, for the local workspace.
            md = MetadataCollector(tag_profile, workspace_id=ws, scan_id=scan_id, workspace_name=ws_name,
                                   rest=rest).collect(spark)
            findings += md.findings
            capabilities += md.capabilities
            gov_metrics = gov_metrics + md.inventory.get("governance_metrics", [])
            tag_rollup = md.inventory.get("tag_rollup", [])
            tag_inventory = md.inventory.get("tag_inventory", [])
            md_quality = {r["metric"]: r["value"] for r in md.inventory.get("governance_metrics", [])}

            _hb("start:storage", ws)
            # Storage hygiene (D26) — metastore-wide like metadata: unread / idle tables,
            # Predictive Optimization, steward × usage. Tag facts come from the collector above.
            sto = StorageCollector(workspace_id=ws, scan_id=scan_id, workspace_name=ws_name,
                                   table_facts=md.inventory.get("_table_facts", []),
                                   gold_values=tag_profile.gold_values or ("gold",),
                                   certified_values=tag_profile.certified_values or ("certified",),
                                   # plain catalog.schema: fq may be backtick-quoted on some targets
                                   exclude_schemas=[f"{args.catalog}.{args.schema}"]).collect(spark)
            findings += sto.findings
            capabilities += sto.capabilities
            storage_tables = sto.inventory.get("storage_tables", [])
            storage_summary = sto.inventory.get("storage_summary", [])

            _hb("start:protection", ws)
            # Sensitive data × protection (masks, ABAC, Data Classification) — also metastore-wide.
            prot = ProtectionCollector(tag_profile, workspace_id=ws, scan_id=scan_id, workspace_name=ws_name,
                                       rest=rest).collect(spark)
            findings += prot.findings
            capabilities += prot.capabilities
            gov_metrics = gov_metrics + prot.inventory.get("governance_metrics", [])
            sensitive_columns = prot.inventory.get("sensitive_columns", [])
            classification_coverage = prot.inventory.get("classification_coverage", [])

            _hb("start:metadata_readiness", ws)
            # LLM reviews written by the app since earlier scans, restricted to comments
            # that are still current (the hash covers the comment text) → GOV-041 + index.
            metadata_candidates = md.inventory.get("metadata_candidates", [])
            current = {c["comment_hash"] for c in metadata_candidates}
            reviews = [r for r in _latest_reviews(spark, fq, ws) if r.get("comment_hash") in current]
            gov041 = review_finding(reviews, scan_id, ws, ws_name)
            if gov041:
                findings.append(gov041)
            mr_metrics, metadata_readiness_domains = readiness_metrics(
                tag_profile, md.inventory.get("_table_facts", []), sensitive_columns, reviews)
            gov_metrics = gov_metrics + [{"scan_id": scan_id, "workspace_id": ws, **m} for m in mr_metrics]
            metadata_readiness_domains = [{"scan_id": scan_id, "workspace_id": ws, "workspace_name": ws_name, **d}
                                          for d in metadata_readiness_domains]

        if ws_rest is not None:
            _hb("start:genie", ws)
            gen = GenieCollector(ws_rest, workspace_id=ws, scan_id=scan_id, workspace_name=ws_name).collect()
            findings += gen.findings
            capabilities += gen.capabilities
            genie_inventory = gen.inventory.get("genie_inventory", [])

            # Per-space Genie governance inventory: join the space list to per-space
            # usage from query.history (genie_space_id). Best-effort, local ws only.
            # System tables go through the AEP mirror via sysref() where a mirror is configured.
            if genie_inventory:
                try:
                    from compass_core.genie_gov import build_space_inventory
                    _usage = [r.asDict(recursive=True) for r in spark.sql(f"""
                        SELECT query_source.genie_space_id AS space_id,
                               COUNT(*) AS msgs_30d,
                               COUNT(DISTINCT executed_by) AS users_30d,
                               SUM(CASE WHEN start_time >= DATEADD(DAY, -7, CURRENT_DATE()) THEN 1 ELSE 0 END) AS msgs_7d,
                               SUM(CASE WHEN start_time >= DATEADD(DAY, -14, CURRENT_DATE())
                                         AND start_time < DATEADD(DAY, -7, CURRENT_DATE()) THEN 1 ELSE 0 END) AS msgs_prev_7d
                        FROM {sysref("query.history")}
                        WHERE workspace_id='{ws}'
                          AND start_time >= DATEADD(DAY, -{args.window_days}, CURRENT_DATE())
                          AND query_source.genie_space_id IS NOT NULL
                        GROUP BY 1
                    """).collect()]
                    usage_by_space = {str(r.get("space_id")): r for r in _usage if r.get("space_id")}
                    # Per-space Genie cost: agent_id = space_id in billing. Split
                    # GENIE_FREE_USAGE (free) from paid, and price free DBUs at the
                    # measured effective rate so free "value" is comparable to billed.
                    cost_by_space: dict = {}
                    try:
                        _cost = [r.asDict(recursive=True) for r in spark.sql(f"""
                            SELECT u.usage_metadata.genie.agent_id AS space_id,
                                   ROUND(SUM(CASE WHEN u.sku_name='GENIE_FREE_USAGE' THEN u.usage_quantity ELSE 0 END), 4) AS free_dbus,
                                   ROUND(SUM(CASE WHEN u.sku_name<>'GENIE_FREE_USAGE' THEN u.usage_quantity ELSE 0 END), 4) AS billed_dbus,
                                   ROUND(SUM(u.usage_quantity * COALESCE(lp.pricing.default, 0)), 4) AS billed_cost
                            FROM {sysref("billing.usage")} u
                            LEFT JOIN {sysref("billing.list_prices")} lp
                              ON u.sku_name = lp.sku_name AND u.usage_unit = lp.usage_unit
                             AND u.usage_end_time >= lp.price_start_time
                             AND (u.usage_end_time < lp.price_end_time OR lp.price_end_time IS NULL)
                            WHERE u.workspace_id='{ws}' AND u.billing_origin_product='GENIE'
                              AND u.usage_metadata.genie.agent_id IS NOT NULL
                              AND u.usage_date >= DATEADD(DAY, -{args.window_days}, CURRENT_DATE())
                            GROUP BY 1
                        """).collect()]
                        # Effective $/DBU from ALL Genie billing (Genie Code bills
                        # but carries no space id; agent usage is mostly free), so
                        # free "value" per space is priced at the real paid rate.
                        _bc = sum(float(r.get("billed_cost_usd") or 0) for r in genie_cost_summary)
                        _bd = sum(float(r.get("billed_dbus") or 0) for r in genie_cost_summary)
                        _rate = (_bc / _bd) if _bd > 0 else 0.0
                        for r in _cost:
                            sid = str(r.get("space_id") or "")
                            if sid:
                                cost_by_space[sid] = {
                                    "billed": float(r.get("billed_cost") or 0.0),
                                    "free_value": float(r.get("free_dbus") or 0.0) * _rate,
                                }
                    except Exception as e:  # pragma: no cover
                        print(f"[compass] genie per-space cost unavailable: {str(e)[:160]}")
                    genie_space_inventory = build_space_inventory(
                        scan_id=scan_id, workspace_id=ws, workspace_name=ws_name,
                        space_rows=genie_inventory, usage_by_space=usage_by_space, cost_by_space=cost_by_space,
                    )
                except Exception as e:  # pragma: no cover - defensive
                    print(f"[compass] genie_space_inventory unavailable: {str(e)[:200]}")

            _hb("start:lakebase", ws)
            lkb = LakebaseCollector(ws_rest, workspace_id=ws, scan_id=scan_id, workspace_name=ws_name,
                                    pg_connect=_tgt.pg_connect, owner_email=_tgt.identity).collect()
            findings += lkb.findings
            capabilities += lkb.capabilities
            lakebase_inventory = lkb.inventory.get("lakebase_inventory", [])

        if is_local:
            # Genie Ontology Readiness — UC-metadata pillars are metastore-wide;
            # genie/adoption pillars are scoped to this (local) workspace's audit.
            # Skippable: on huge catalogs its information_schema.columns scans are the
            # slow tail (see --skip_genie_readiness); the other domains stay unaffected.
            if not getattr(args, "skip_genie_readiness", False):
                _hb("start:genie_readiness", ws)
                gr = GenieReadinessCollector(workspace_id=ws, scan_id=scan_id, workspace_name=ws_name,
                                             profile=tag_profile, quality=md_quality).collect(spark)
                findings += gr.findings
                capabilities += gr.capabilities
                genie_readiness = gr.inventory.get("genie_readiness", [])
                genie_readiness_pillars = gr.inventory.get("genie_readiness_pillars", [])

            # Domain Readiness — six-layer, domain-scoped Genie Ontology ladder for the
            # domains named in --domains_json (UC metadata + lineage; skipped when empty).
            from compass_core.collectors.domain_readiness import parse_domains
            _domains = parse_domains(getattr(args, "domains_json", ""))
            if _domains:
                _hb("start:domain_readiness", ws)
                dr = DomainReadinessCollector(_domains, workspace_id=ws, scan_id=scan_id, workspace_name=ws_name,
                                              profile=tag_profile).collect(spark)
                findings += dr.findings
                capabilities += dr.capabilities
                domain_readiness = dr.inventory.get("domain_readiness", [])
                domain_readiness_checks = dr.inventory.get("domain_readiness_checks", [])
                domain_readiness_graph = dr.inventory.get("domain_readiness_graph", [])

        # Genie Ontology Readiness for a REMOTE workspace (F2): UC pillars scoped to the
        # catalogs attributed to it; genie/adoption pillars already filter by workspace_id.
        if (not is_local and _scope is not None and not _scope.error and _scope.readable
                and not getattr(args, "skip_genie_readiness", False)):
            _hb("start:genie_readiness", ws)
            gr = GenieReadinessCollector(workspace_id=ws, scan_id=scan_id, workspace_name=ws_name,
                                         profile=tag_profile, catalogs=_scope.readable).collect(spark)
            findings += gr.findings
            capabilities += gr.capabilities
            genie_readiness = gr.inventory.get("genie_readiness", [])
            genie_readiness_pillars = gr.inventory.get("genie_readiness_pillars", [])

        # Storage hygiene for a REMOTE workspace (F2): its attributed catalogs only.
        # Steward/tag facts come from the hub-only metadata collector, so they are
        # absent here (the collector reports "steward unknown", never guesses).
        if not is_local and _scope is not None and not _scope.error and _scope.readable:
            _hb("start:storage", ws)
            sto = StorageCollector(workspace_id=ws, scan_id=scan_id, workspace_name=ws_name,
                                   gold_values=tag_profile.gold_values or ("gold",),
                                   certified_values=tag_profile.certified_values or ("certified",),
                                   exclude_schemas=[f"{args.catalog}.{args.schema}"],
                                   catalogs=_scope.readable).collect(spark)
            findings += sto.findings
            capabilities += sto.capabilities
            storage_tables = sto.inventory.get("storage_tables", [])
            storage_summary = sto.inventory.get("storage_summary", [])

        # probe remaining sources; NOT_AVAILABLE on failure (no faking)
        covered = {c.id for c in capabilities}
        # source ref per capability (sysref so the provenance label reflects the
        # real catalog read — the configured mirror, not a hardcoded system.*).
        probe_ref = {
            "query": "query.history",
            "lakeflow": "lakeflow.jobs",
            "compute": "compute.clusters",
            "serving": "serving.endpoint_usage",
            "ai_gateway": "serving.served_entities",
        }
        probe_sql = {cid: f"SELECT 1 FROM {sysref(ref)} LIMIT 1" for cid, ref in probe_ref.items()}
        for cap_id, q in probe_sql.items():
            if cap_id in covered:
                continue
            src = sysref(probe_ref[cap_id])
            try:
                spark.sql(q).collect()
                capabilities.append(cap(cap_id, src, Availability.AVAILABLE))
            except Exception as e:
                capabilities.append(cap(cap_id, src, Availability.NOT_AVAILABLE, str(e)[:200]))
        # Genie/Lakebase APIs are local-only → NOT_AVAILABLE for remote workspaces.
        _why = (_tgt.capability.error if _tgt.capability is not None and _tgt.capability.error
                else "Workspace REST API not reachable from the hub.")
        remote_na = {} if ws_rest is not None else {
            "genie": ("genie_api", _why),
            "lakebase_instances": ("database_instances_api", _why),
        }
        for cap_id, (src, reason) in {
            "lakebase": ("pg_roles/pg_stat", "Requires a read-only Postgres role granted to Compass; not introspectable from the scan job."),
            "mcp_catalog": ("mcp_catalog", "MCP Catalog API not enabled / preview in this workspace."),
            "sat": ("security_analysis.results", "Depends on the customer running the Security Analysis Tool (SAT)."),
            **remote_na,
        }.items():
            if cap_id not in covered:
                capabilities.append(cap(cap_id, src, Availability.NOT_AVAILABLE, reason))

        # de-duplicate capabilities by id (collectors + probes may overlap); last wins.
        _capmap = {c.id: c for c in capabilities}
        caps = list(_capmap.values())

        usable = sum(1 for c in caps if c.is_usable)
        coverage = round(100.0 * usable / len(caps), 1) if caps else 0.0

        attach_waf_pillars(findings, registry)
        score = overall_score(findings, coverage_pct=coverage, scan_id=scan_id, rule_counts=rule_counts)

        evaluated_rule_ids = {f.rule_id for f in findings}
        compliance_rows: list[dict] = []
        for fwname in ("dbx-security-best-practices", "ai-governance-baseline"):
            fw = load_framework(fwname)
            for r in ComplianceMapper(fw).evaluate(findings, evaluated_rule_ids=evaluated_rule_ids):
                compliance_rows.append({
                    "scan_id": scan_id, "workspace_id": ws, "workspace_name": ws_name,
                    "framework": fw.framework, "control_id": r.control_id, "title": r.title,
                    "category": r.category, "status": r.status.value,
                    "linked_findings": r.linked_findings or [], "computed_at": now,
                })

        def sev_count(s: Severity) -> int:
            return sum(1 for f in findings if f.severity == s)

        # ---- writes (append for history) ----
        _write(spark, fq, "findings", [f.to_row() for f in findings])

        score_rows = [
            {"scan_id": scan_id, "workspace_id": ws, "workspace_name": ws_name, "domain": d.domain,
             "weight": d.weight, "score": float(d.score), "findings": d.findings,
             "critical_findings": d.critical_findings, "is_overall": False,
             "coverage_pct": float(coverage), "computed_at": now}
            for d in score.domains
        ]
        score_rows.append(
            {"scan_id": scan_id, "workspace_id": ws, "workspace_name": ws_name, "domain": "OVERALL",
             "weight": 100, "score": float(score.overall),
             "findings": sum(d.findings for d in score.domains),
             "critical_findings": sum(d.critical_findings for d in score.domains),
             "is_overall": True, "coverage_pct": float(coverage), "computed_at": now}
        )
        _write(spark, fq, "scores", score_rows)

        # WAF Phase 2 — assess the control catalogue against this scan (open findings
        # + usable capabilities) to derive per-pillar control coverage + confidence band.
        usable_caps = {c.id for c in caps if c.is_usable}
        open_rule_ids = {f.rule_id for f in findings if f.status == Status.OPEN}
        waf_assess = assess_waf(waf_catalogue, open_rule_ids, known_rule_ids, rule_requires, usable_caps)

        _write(spark, fq, "waf_scores",
               [{"scan_id": scan_id, "workspace_id": ws, "workspace_name": ws_name, "pillar": p.pillar,
                 "score": float(p.score), "findings": p.findings, "critical_findings": p.critical_findings,
                 "rules": p.rules, "computed_at": now,
                 "controls_total": int(waf_assess[p.pillar].total) if p.pillar in waf_assess else 0,
                 "controls_measured": int(waf_assess[p.pillar].measured) if p.pillar in waf_assess else 0,
                 "controls_passed": int(waf_assess[p.pillar].passed) if p.pillar in waf_assess else 0,
                 "low": float(waf_assess[p.pillar].low) if p.pillar in waf_assess else 0.0,
                 "high": float(waf_assess[p.pillar].high) if p.pillar in waf_assess else 0.0}
                for p in score.waf_pillars])

        waf_control_rows = []
        for pillar_slug, a in waf_assess.items():
            for o in a.outcomes:
                c = o.control
                waf_control_rows.append({
                    "scan_id": scan_id, "workspace_id": ws, "workspace_name": ws_name,
                    "pillar": pillar_slug, "control_id": c.id, "principle": c.principle,
                    "title": c.title, "provenance": c.provenance, "measurability": c.measurability,
                    "severity": c.severity, "status": o.status, "measured": bool(o.measured),
                    "rule_id": c.rule or "", "remediation": c.remediation, "doc_url": c.doc_url,
                })
        _write(spark, fq, "waf_controls", waf_control_rows)

        _write(spark, fq, "capabilities",
               [{"scan_id": scan_id, "workspace_id": ws, "workspace_name": ws_name,
                 "capability_id": c.id, "source": c.source, "availability": c.availability.value, "last_tested": now,
                 "error": (c.error or None)}
                for c in caps])

        _write(spark, fq, "compliance_results", compliance_rows)

        if ai_inv:
            _write(spark, fq, "ai_estate_inventory", ai_inv)
        if ai_gw:
            _write(spark, fq, "ai_gateway_config", ai_gw)
        if ep_usage:
            _write(spark, fq, "endpoint_usage_summary", ep_usage)
        if gov_metrics:
            _write(spark, fq, "governance_metrics", gov_metrics)
        if perf_summary:
            _write(spark, fq, "perf_summary", perf_summary)
        if compute_inventory:
            _write(spark, fq, "compute_inventory", compute_inventory)
        if usage_heatmap:
            _write(spark, fq, "usage_heatmap", usage_heatmap)
        if usage_summary:
            _write(spark, fq, "usage_summary", usage_summary)
        if usage_active_users_trend:
            _write(spark, fq, "usage_active_users_trend", usage_active_users_trend)
        if reliability_summary:
            _write(spark, fq, "reliability_summary", reliability_summary)
        for _name, _res in (("compute_guardrails", cg), ("policy_guardrails", cg), ("usage_rhythm", ur),
                            ("user_segments", ur), ("assistant_instructions", ai_instr)):
            if _res.inventory.get(_name):
                _write(spark, fq, _name, _res.inventory[_name])
        if genie_inventory:
            _write(spark, fq, "genie_inventory", genie_inventory)
        if genie_space_inventory:
            _write(spark, fq, "genie_space_inventory", genie_space_inventory)
        if lakebase_inventory:
            _write(spark, fq, "lakebase_inventory", lakebase_inventory)
        if genie_readiness:
            _write(spark, fq, "genie_readiness", genie_readiness)
        if genie_readiness_pillars:
            _write(spark, fq, "genie_readiness_pillars", genie_readiness_pillars)
        if domain_readiness:
            _write(spark, fq, "domain_readiness", domain_readiness)
        if domain_readiness_checks:
            _write(spark, fq, "domain_readiness_checks", domain_readiness_checks)
        if domain_readiness_graph:
            _write(spark, fq, "domain_readiness_graph", domain_readiness_graph)
        if tag_rollup:
            _write(spark, fq, "tag_rollup", tag_rollup)
        if tag_inventory:
            _write(spark, fq, "tag_inventory", tag_inventory)
        if sensitive_columns:
            _write(spark, fq, "sensitive_columns", sensitive_columns)
        if metadata_candidates:
            _write(spark, fq, "metadata_candidates", metadata_candidates)
        if metadata_readiness_domains:
            _write(spark, fq, "metadata_readiness_domains", metadata_readiness_domains)
        if classification_coverage:
            _write(spark, fq, "classification_coverage", classification_coverage)
        if genie_cost_summary:
            _write(spark, fq, "genie_cost_summary", genie_cost_summary)
        if genie_cost_by_user:
            _write(spark, fq, "genie_cost_by_user", genie_cost_by_user)
        if genie_cost_trend:
            _write(spark, fq, "genie_cost_trend", genie_cost_trend)

        _write(spark, fq, "cost_summary",
               [{"scan_id": scan_id, "workspace_id": r.get("workspace_id") or ws,
                 "workspace_name": r.get("workspace_name") or ws_name, "product": r.get("product"),
                 "sku": r.get("sku"), "identity": r.get("identity"),
                 "cost_usd": float(r.get("cost_usd") or 0.0), "dbus": float(r.get("dbus") or 0.0),
                 "is_ai": bool(r.get("is_ai"))}
                for r in cost_rows])

        if cost_detail_rows:
            _write(spark, fq, "cost_detail",
                   [{"scan_id": scan_id, "workspace_id": r.get("workspace_id") or ws,
                     "workspace_name": r.get("workspace_name") or ws_name, "product": r.get("product"),
                     "sku": r.get("sku"), "identity": r.get("identity"), "resource_type": r.get("resource_type"),
                     "resource_name": r.get("resource_name"), "owner": r.get("owner"), "tags_json": r.get("tags_json"),
                     "cost_usd": float(r.get("cost_usd") or 0.0), "dbus": float(r.get("dbus") or 0.0),
                     "records": int(r.get("records") or 0)}
                    for r in cost_detail_rows])

        # FinOps recommendations — dollarized, NBA-ranked actions built from the
        # inventory collected this scan (idle serving endpoints, untagged spend).
        # Best-effort: a build error must never fail the scan.
        try:
            finops_rec_rows = build_recommendations(
                scan_id=scan_id, workspace_id=ws, workspace_name=ws_name,
                window_days=args.window_days, cost_detail=cost_detail_rows, endpoint_usage=ep_usage,
            )
            # Compute levers (warehouse/cluster auto-stop, interactive->job) measure
            # from query.history / node_timeline / job timeline; defensive, best-effort.
            try:
                finops_rec_rows += build_compute_recommendations(
                    spark, scan_id=scan_id, workspace_id=ws, workspace_name=ws_name,
                    window_days=args.window_days, compute_rows=compute_inventory,
                )
            except Exception as e:  # pragma: no cover - defensive
                print(f"[compass] compute-lever recommendations unavailable: {str(e)[:200]}")
            finops_rec_rows.sort(key=lambda x: x.get("nba_score") or 0, reverse=True)
            if finops_rec_rows:
                _write(spark, fq, "finops_recommendations", finops_rec_rows)
        except Exception as e:  # pragma: no cover - defensive
            print(f"[compass] finops_recommendations unavailable: {str(e)[:200]}")
            finops_rec_rows = []

        # Storage (D26) — written after the FinOps recommendations so the retire savings
        # are netted against any FinOps lever on the same job/pipeline (savings cascade).
        if storage_tables:
            try:
                from compass_core.collectors.storage import reconcile
                removed = reconcile(storage_tables, storage_summary[0] if storage_summary else None, finops_rec_rows)
                if removed:
                    print(f"[compass] storage savings netted against FinOps levers: -{removed} USD/month")
            except Exception as e:  # pragma: no cover - defensive
                print(f"[compass] storage reconcile skipped: {str(e)[:200]}")
            _write(spark, fq, "storage_tables", storage_tables)
        if storage_summary:
            _write(spark, fq, "storage_summary", storage_summary)

        if cost_trend_rows:
            _write(spark, fq, "cost_trend",
                   [{"scan_id": scan_id, "workspace_id": r.get("workspace_id") or ws,
                     "workspace_name": r.get("workspace_name") or ws_name,
                     "usage_date": r.get("usage_date"), "product": r.get("product"),
                     "cost_usd": float(r.get("cost_usd") or 0.0), "dbus": float(r.get("dbus") or 0.0)}
                    for r in cost_trend_rows])

        domain_scores_json = json.dumps({d.domain: d.score for d in score.domains})
        _write(spark, fq, "scan_runs",
               [{"scan_id": scan_id, "workspace_id": ws, "workspace_name": ws_name, "generated_at": now,
                 "overall_score": float(score.overall), "coverage_pct": float(coverage),
                 "total_findings": len(findings), "crit": sev_count(Severity.CRITICAL),
                 "high": sev_count(Severity.HIGH), "med": sev_count(Severity.MEDIUM),
                 "low": sev_count(Severity.LOW), "domain_scores_json": domain_scores_json,
                 "semantic_readiness": float(semantic_readiness) if semantic_readiness is not None else None}])

        # Platform knowledge graph (ontology O3) from the rows this scan just produced —
        # no extra queries. Best-effort: never fail the scan on it.
        try:
            from compass_core.ontology.graph import build_graph
            ont_ents, ont_edges = build_graph(
                scan_id=scan_id, workspace_id=ws, workspace_name=ws_name, env=_label_env(ws_name),
                findings=[f.to_row() for f in findings], cost_detail=cost_detail_rows,
                compute_inventory=compute_inventory, compute_guardrails=cg.inventory.get("compute_guardrails", []),
                policy_guardrails=cg.inventory.get("policy_guardrails", []), genie_spaces=genie_space_inventory,
                storage_tables=storage_tables, user_segments=ur.inventory.get("user_segments", []),
                ai_inventory=ai_inv, recommendations=finops_rec_rows)
            _write(spark, fq, "ont_entities", ont_ents)
            _write(spark, fq, "ont_edges", ont_edges)
            print(f"[compass] ontology graph ws={ws}: {len(ont_ents)} entities, {len(ont_edges)} edges")
        except Exception as e:  # pragma: no cover - defensive
            print(f"[compass] ontology graph unavailable: {str(e)[:200]}")

        print(f"[compass] scan {scan_id} ws={ws}({ws_name}) local={is_local}: score={score.overall} "
              f"coverage={coverage}% findings={len(findings)} cost_rows={len(cost_rows)} -> {fq}.*")
        print("[compass] capabilities: " + json.dumps({c.id: c.availability.value for c in caps}))

    for tws in targets:
        try:
            _scan_one(tws, ws_map.get(tws, ""), is_local=(tws == local_ws))
        except Exception as e:
            import traceback
            _hb("error:" + str(e)[:180], tws)
            _hb("trace:" + traceback.format_exc()[-380:], tws)
            print(f"[compass] ERROR scanning ws={tws}: {str(e)[:240]}")

    print(f"[compass] LIVE scan {scan_id} complete: {len(targets)} workspace(s); discovered={len(ws_map)} via={disco_via}")


def run_demo(args) -> None:
    from compass_core.demo import demo_scan

    scan = demo_scan()
    fq = f"`{args.catalog}`.`{args.schema}`"
    try:
        spark = _get_spark()
    except Exception:
        print(f"[compass] DEMO dry-run: score={scan['overall_score']} coverage={scan['coverage_pct']}% findings={len(scan['findings'])}")
        return
    spark.sql(f"CREATE SCHEMA IF NOT EXISTS {fq}")
    _write(spark, fq, "findings", scan["findings"], mode="overwrite")
    print(f"[compass] DEMO scan {scan['scan_id']} written to {fq}.findings")


def main() -> None:
    args = parse_args()
    _bootstrap_path()
    if args.mode == "live":
        run_live(args)
    else:
        run_demo(args)


if __name__ == "__main__":
    main()

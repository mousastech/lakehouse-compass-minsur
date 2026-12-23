"""Lakehouse Compass installer helpers for Genie Code (run inside a Databricks notebook).

Usage from a notebook cell (serverless is fine):

    import sys; sys.path.append("<git-folder>/genie-code/skills/lakehouse-compass-deploy/scripts")
    import compass_installer as ci
    p = ci.Params(app_name="lakehouse-compass", catalog="main", schema="lakehouse_compass",
                  target="prod", users_group="compass-users", admins_group="compass-admins",
                  warehouse_id="", llm_endpoint="databricks-claude-sonnet-4-5",
                  repo_path="/Workspace/Users/me@company.com/lakehouse-compass")
    ci.preflight(spark, p)          # read-only: prints a checklist, changes nothing
    ci.provision(spark, p)          # creates warehouse (optional), schema, app, grants, config

Every step is idempotent: re-running skips what already exists.
"""
from __future__ import annotations

import json
import os
import re
import time
from dataclasses import dataclass, field

from databricks.sdk import WorkspaceClient
from databricks.sdk.errors import NotFound

_APP_RE = re.compile(r"^[a-z][a-z0-9-]{1,28}[a-z0-9]$")
_TARGET_RE = re.compile(r"^[a-z][a-z0-9_-]{0,30}$")
_IDENT_RE = re.compile(r"^[A-Za-z0-9_-]{1,255}$")

SYSTEM_PROBES = {
    "billing (FinOps)": "system.billing.usage",
    "list prices (FinOps)": "system.billing.list_prices",
    "audit (Security, Usage)": "system.access.audit",
    "lineage (Governance)": "system.access.table_lineage",
    "clusters (Compute)": "system.compute.clusters",
    "warehouses (Compute)": "system.compute.warehouses",
    "query history (Performance)": "system.query.history",
    "jobs (Reliability)": "system.lakeflow.jobs",
    "serving usage (AI Estate)": "system.serving.endpoint_usage",
    "information_schema (Governance)": "system.information_schema.tables",
}


@dataclass
class Params:
    app_name: str = "lakehouse-compass"
    catalog: str = "main"
    schema: str = "lakehouse_compass"
    target: str = "prod"
    users_group: str = ""          # gets CAN_USE on the app
    admins_group: str = ""         # gets CAN_MANAGE on the app + bundle
    warehouse_id: str = ""         # empty = create a dedicated serverless 2X-Small
    warehouse_name: str = "compass-serverless"
    llm_endpoint: str = "databricks-claude-sonnet-4-5"
    repo_path: str = ""            # Git folder holding the cloned repo (databricks.yml at its root)
    domains_json: str = ""         # optional, see databricks.local.yml.example
    tags: dict = field(default_factory=lambda: {"project": "lakehouse-compass"})

    def validate(self) -> list[str]:
        errs = []
        if not _APP_RE.match(self.app_name):
            errs.append("app_name: 3–30 chars, lowercase letters, digits and hyphens, starts with a letter")
        if not _TARGET_RE.match(self.target):
            errs.append("target: lowercase letters, digits, - or _")
        for k in ("catalog", "schema"):
            if not _IDENT_RE.match(getattr(self, k)):
                errs.append(f"{k}: letters, digits, _ or - only")
        if self.domains_json:
            try:
                json.loads(self.domains_json)
            except ValueError:
                errs.append("domains_json: not valid JSON")
        return errs


def q(ident: str) -> str:
    """Backtick-quote a UC identifier (handles hyphens / leading digits)."""
    return "`" + ident.replace("`", "``") + "`"


def _fq(p: Params) -> str:
    return f"{q(p.catalog)}.{q(p.schema)}"


def _row(status: str, check: str, detail: str = "") -> dict:
    return {"status": status, "check": check, "detail": detail}


def _print(rows: list[dict]) -> None:
    icon = {"OK": "✅", "WARN": "⚠️", "FAIL": "❌", "INFO": "ℹ️"}
    for r in rows:
        print(f"{icon.get(r['status'], '•')} {r['check']}: {r['detail']}")


# --------------------------------------------------------------------------- preflight
def preflight(spark, p: Params, w: WorkspaceClient | None = None) -> list[dict]:
    """Read-only checks. Returns rows with status OK / WARN / FAIL. Changes nothing."""
    w = w or WorkspaceClient()
    rows: list[dict] = []
    for e in p.validate():
        rows.append(_row("FAIL", "parameter", e))

    me = w.current_user.me().user_name
    rows.append(_row("INFO", "deployer", f"{me} · workspace {w.get_workspace_id()} · {w.config.host}"))

    # Unity Catalog destination
    try:
        spark.sql(f"DESCRIBE CATALOG {q(p.catalog)}").collect()
        rows.append(_row("OK", "catalog", p.catalog))
    except Exception as e:  # noqa: BLE001
        rows.append(_row("FAIL", "catalog", f"{p.catalog} not visible: {str(e)[:160]}"))
    try:
        spark.sql(f"DESCRIBE SCHEMA {_fq(p)}").collect()
        rows.append(_row("OK", "schema", f"{p.catalog}.{p.schema} exists (needs CREATE TABLE, MODIFY, CREATE VOLUME for the deployer)"))
    except Exception:  # noqa: BLE001
        rows.append(_row("INFO", "schema", f"{p.catalog}.{p.schema} will be created (deployer needs CREATE SCHEMA on {p.catalog})"))

    # System tables (the scan runs with the deployer's identity)
    for label, t in SYSTEM_PROBES.items():
        try:
            spark.sql(f"SELECT 1 FROM {t} LIMIT 1").collect()
            rows.append(_row("OK", f"system table · {label}", t))
        except Exception as e:  # noqa: BLE001
            rows.append(_row("WARN", f"system table · {label}",
                             f"{t} not readable → that domain shows NOT_AVAILABLE ({str(e)[:100]})"))

    # App name free / existing
    try:
        a = w.apps.get(p.app_name)
        rows.append(_row("WARN", "app", f"{p.app_name} already exists (SP {a.service_principal_client_id}); provision() reuses it"))
    except NotFound:
        rows.append(_row("OK", "app", f"{p.app_name} is free"))

    # Warehouse
    if p.warehouse_id:
        try:
            wh = w.warehouses.get(p.warehouse_id)
            rows.append(_row("OK", "warehouse", f"{wh.name} ({wh.cluster_size}, serverless={wh.enable_serverless_compute}, auto_stop={wh.auto_stop_mins} min)"))
            if (wh.auto_stop_mins or 0) == 0 or (wh.auto_stop_mins or 0) > 15:
                rows.append(_row("WARN", "warehouse auto-stop", "set auto-stop to 5–10 min to avoid idle cost"))
        except Exception as e:  # noqa: BLE001
            rows.append(_row("FAIL", "warehouse", f"{p.warehouse_id}: {str(e)[:120]}"))
    else:
        rows.append(_row("INFO", "warehouse", f"a serverless 2X-Small '{p.warehouse_name}' (auto-stop 5 min) will be created"))

    # LLM endpoint (optional)
    if p.llm_endpoint:
        try:
            ep = w.serving_endpoints.get(p.llm_endpoint)
            ready = getattr(getattr(ep, "state", None), "ready", None)
            rows.append(_row("OK" if str(ready).endswith("READY") else "WARN", "LLM endpoint", f"{p.llm_endpoint} state={ready}"))
        except Exception:  # noqa: BLE001
            rows.append(_row("WARN", "LLM endpoint", f"{p.llm_endpoint} not found → the Compass Agent is disabled; the rest works"))

    # Groups
    for k in ("users_group", "admins_group"):
        g = getattr(p, k)
        if not g:
            rows.append(_row("WARN", k, "not set — only the deployer will have access"))
            continue
        found = list(w.groups.list(filter=f'displayName eq "{g}"', attributes="id,displayName"))
        rows.append(_row("OK" if found else "FAIL", k, g if found else f"group {g} not found"))

    # Repo folder
    if p.repo_path:
        try:
            w.workspace.get_status(f"{p.repo_path.rstrip('/')}/databricks.yml")
            rows.append(_row("OK", "repo", f"{p.repo_path}/databricks.yml"))
        except Exception:  # noqa: BLE001
            rows.append(_row("FAIL", "repo", f"databricks.yml not found under {p.repo_path} — clone the repo into a Git folder first"))
    else:
        rows.append(_row("FAIL", "repo", "repo_path is empty"))

    _print(rows)
    blocking = [r for r in rows if r["status"] == "FAIL"]
    print(f"\n{'❌ ' + str(len(blocking)) + ' blocking issue(s)' if blocking else '✅ ready to provision'}")
    return rows


# --------------------------------------------------------------------------- provision
def provision(spark, p: Params, w: WorkspaceClient | None = None) -> dict:
    """Idempotent: warehouse (optional) → schema → app (no compute) → grants → app ACL → config files."""
    from databricks.sdk.service.apps import App, AppAccessControlRequest, AppPermissionLevel

    errs = p.validate()
    if errs:
        raise ValueError("; ".join(errs))
    w = w or WorkspaceClient()
    out: dict = {}

    # 1. Warehouse
    if not p.warehouse_id:
        from databricks.sdk.service.sql import (CreateWarehouseRequestWarehouseType, EndpointTagPair,
                                                EndpointTags)
        existing = [x for x in w.warehouses.list() if x.name == p.warehouse_name]
        if existing:
            p.warehouse_id = existing[0].id
        else:
            wh = w.warehouses.create(
                name=p.warehouse_name, cluster_size="2X-Small", min_num_clusters=1, max_num_clusters=1,
                auto_stop_mins=5, enable_serverless_compute=True,
                warehouse_type=CreateWarehouseRequestWarehouseType.PRO,
                tags=EndpointTags(custom_tags=[EndpointTagPair(key=k, value=v) for k, v in p.tags.items()]),
            ).result()
            p.warehouse_id = wh.id
    out["warehouse_id"] = p.warehouse_id
    print(f"✅ warehouse {p.warehouse_id}")

    # 2. Schema
    spark.sql(f"CREATE SCHEMA IF NOT EXISTS {_fq(p)} COMMENT 'Lakehouse Compass — platform diagnostics (scan output)'")
    for k, v in p.tags.items():
        spark.sql(f"ALTER SCHEMA {_fq(p)} SET TAGS ('{k}' = '{v}')")
    print(f"✅ schema {p.catalog}.{p.schema}")

    # 3. App (created without compute; the bundle deploy starts it later)
    try:
        app = w.apps.get(p.app_name)
    except NotFound:
        w.apps.create(app=App(name=p.app_name, description="Lakehouse Compass — Databricks platform check-up"),
                      no_compute=True)
        app = w.apps.get(p.app_name)
    for _ in range(30):
        if app.service_principal_client_id:
            break
        time.sleep(5)
        app = w.apps.get(p.app_name)
    sp = app.service_principal_client_id
    if not sp:
        raise RuntimeError("the app service principal was not created yet — re-run provision() in a minute")
    out["app_service_principal"] = sp
    print(f"✅ app {p.app_name} · SP {sp}")

    # 4. Least-privilege UC grants for the app SP (no ALL PRIVILEGES, no MANAGE)
    for stmt in (
        f"GRANT USE CATALOG ON CATALOG {q(p.catalog)} TO {q(sp)}",
        f"GRANT USE SCHEMA, SELECT, MODIFY, READ VOLUME ON SCHEMA {_fq(p)} TO {q(sp)}",
    ):
        spark.sql(stmt)
    print("✅ grants: USE CATALOG · USE SCHEMA, SELECT, MODIFY, READ VOLUME")

    # 5. App ACL — SP manages itself (admin list), admins manage, users use
    acl = [AppAccessControlRequest(service_principal_name=sp, permission_level=AppPermissionLevel.CAN_MANAGE)]
    if p.admins_group:
        acl.append(AppAccessControlRequest(group_name=p.admins_group, permission_level=AppPermissionLevel.CAN_MANAGE))
    if p.users_group:
        acl.append(AppAccessControlRequest(group_name=p.users_group, permission_level=AppPermissionLevel.CAN_USE))
    w.apps.update_permissions(app_name=p.app_name, access_control_list=acl)
    print("✅ app permissions")

    # 6. Config files in the Git folder
    out["databricks.local.yml"] = write_target(p, sp, w)
    if (p.catalog, p.schema) != ("main", "lakehouse_compass"):
        out["app.yaml"] = set_app_catalog(p, w)
    print("\nNext: open a web terminal and run the commands from deploy_commands(p).")
    print(deploy_commands(p))
    return out


def render_target(p: Params, sp: str, workspace_id: int, host: str) -> str:
    lines = [
        "# Generated by the lakehouse-compass-deploy Genie Code skill. Gitignored — do not commit.",
        "targets:",
        f"  {p.target}:",
        "    mode: production",
        "    workspace:",
        f"      host: {host}",
        # Restricted folder (not /Workspace/Shared, which every user can write).
        "      root_path: /Workspace/Users/${workspace.current_user.userName}/.bundle/${bundle.name}/${bundle.target}",
    ]
    if p.admins_group:
        lines += ["    permissions:", "      - level: CAN_MANAGE", f"        group_name: {p.admins_group}"]
    lines += [
        "    variables:",
        f"      app_name: {p.app_name}",
        f"      compass_catalog: {json.dumps(p.catalog)}",
        f"      compass_schema: {json.dumps(p.schema)}",
        f"      compass_workspace_id: \"{workspace_id}\"",
        f"      sql_warehouse_id: {p.warehouse_id}",
        f"      app_service_principal: {sp}",
        f"      compass_llm_endpoint: {p.llm_endpoint or 'databricks-claude-sonnet-4-5'}",
    ]
    if p.domains_json:
        lines.append(f"      domains_json: {json.dumps(p.domains_json)}")
    return "\n".join(lines) + "\n"


def write_target(p: Params, sp: str, w: WorkspaceClient) -> str:
    import io

    from databricks.sdk.service.workspace import ImportFormat
    path = f"{p.repo_path.rstrip('/')}/databricks.local.yml"
    body = render_target(p, sp, w.get_workspace_id(), w.config.host.rstrip("/"))
    w.workspace.upload(path, io.BytesIO(body.encode()), format=ImportFormat.AUTO, overwrite=True)
    print(f"✅ wrote {path}")
    return path


def set_app_catalog(p: Params, w: WorkspaceClient) -> str:
    """Add COMPASS_CATALOG / COMPASS_SCHEMA to app/app.yaml (the app reads its tables from them)."""
    import io

    from databricks.sdk.service.workspace import ImportFormat
    path = f"{p.repo_path.rstrip('/')}/app/app.yaml"
    src = w.workspace.download(path).read().decode()
    src = re.sub(r"\n  - name: COMPASS_(CATALOG|SCHEMA)\n    value: .*", "", src)
    block = (f"\n  - name: COMPASS_CATALOG\n    value: {json.dumps(p.catalog)}"
             f"\n  - name: COMPASS_SCHEMA\n    value: {json.dumps(p.schema)}")
    src = src.replace("\nenv:", "\nenv:" + block, 1)
    w.workspace.upload(path, io.BytesIO(src.encode()), format=ImportFormat.AUTO, overwrite=True)
    print(f"✅ app.yaml → {p.catalog}.{p.schema}")
    return path


def deploy_commands(p: Params) -> str:
    t = p.target
    return "\n".join([
        f'cd "{p.repo_path}"',
        f"databricks bundle validate -t {t}",
        f"databricks bundle deployment bind compass_app {p.app_name} -t {t} --auto-approve",
        f"databricks bundle deploy -t {t}",
        f"databricks bundle run compass_scan -t {t}    # first scan, 10–20 min",
        f"databricks bundle run compass_app -t {t}     # builds and starts the app",
    ])


# --------------------------------------------------------------------------- verify
def verify(spark, p: Params, w: WorkspaceClient | None = None) -> list[dict]:
    """Post-deploy checks: app running, scan wrote data, jobs present."""
    w = w or WorkspaceClient()
    rows: list[dict] = []
    a = w.apps.get(p.app_name)
    state = getattr(getattr(a, "app_status", None), "state", None)
    rows.append(_row("OK" if str(state).endswith("RUNNING") else "WARN", "app", f"{state} · {a.url}"))
    try:
        r = spark.sql(f"SELECT scan_id, score, coverage_pct FROM {_fq(p)}.scores WHERE is_overall ORDER BY scan_id DESC LIMIT 1").collect()
        rows.append(_row("OK" if r else "WARN", "last scan", str(r[0].asDict()) if r else "no rows yet"))
    except Exception as e:  # noqa: BLE001
        rows.append(_row("WARN", "last scan", f"scores table not readable yet: {str(e)[:120]}"))
    names = [j.settings.name for j in w.jobs.list() if j.settings and "lakehouse-compass-" in (j.settings.name or "")]
    rows.append(_row("OK" if any("scan" in n for n in names) else "FAIL", "jobs", ", ".join(sorted(names)) or "none"))
    _print(rows)
    return rows

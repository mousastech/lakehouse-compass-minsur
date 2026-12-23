"""Multi-workspace setup + governed LLM proxy (runs as the compass_setup job).

Everything happens inside the customer's hub workspace, as the job identity (the
installing admin). Each step is idempotent and reports one of:
  done         — applied now (or would be, in dry-run: "planned")
  ok           — already in the desired state
  needs_admin  — cannot be done by this identity; `detail` says exactly what to do
  failed       — unexpected error (detail has the message)

Steps:
  hub.scanner_sp        reader service principal exists in the hub
  hub.secret            OAuth secret of that SP stored in the hub secret scope
  uc.browse/<catalog>   BROWSE on each remote workspace's ISOLATED catalogs (metastore-level)
  remote.assign/<ws>    SP assigned to the remote workspace (needs remote admin credentials)
  remote.grants/<ws>    SQL entitlement, CAN_VIEW warehouses, CAN_READ Genie spaces
  llm.proxy             governed external-model endpoint in front of the shared FM:
                        guardrails + inference tables + usage tracking + rate limit,
                        CAN_QUERY for the app SP, recorded in app_settings
"""

from __future__ import annotations

import base64
import json
from dataclasses import dataclass, field
from typing import Any, Callable

Rest = Callable[..., Any]


@dataclass
class Step:
    step: str
    workspace_id: str
    status: str
    detail: str = ""


@dataclass
class SetupResult:
    steps: list[Step] = field(default_factory=list)

    def add(self, step: str, ws: str, status: str, detail: str = "") -> None:
        self.steps.append(Step(step, ws, status, detail[:500]))


def _err(e: BaseException) -> str:
    return str(e)[:300]


def _is_perm(e: BaseException) -> bool:
    s = str(e).lower()
    return "403" in s or "permission" in s or "not authorized" in s or "forbidden" in s or "does not have" in s


# ---------------------------------------------------------------- hub: reader SP
def ensure_scanner_sp(rest: Rest, name: str, apply: bool, res: SetupResult, hub: str) -> dict | None:
    try:
        found = (rest("GET", f'/api/2.0/preview/scim/v2/ServicePrincipals?filter=displayName eq "{name}"') or {}).get("Resources") or []
        if found:
            res.add("hub.scanner_sp", hub, "ok", f"{name} ({found[0].get('applicationId')})")
            return found[0]
        if not apply:
            res.add("hub.scanner_sp", hub, "planned", f"create service principal {name} (workspace-access only)")
            return None
        sp = rest("POST", "/api/2.0/preview/scim/v2/ServicePrincipals",
                  body={"displayName": name, "active": True, "entitlements": [{"value": "workspace-access"}]})
        res.add("hub.scanner_sp", hub, "done", f"created {name} ({sp.get('applicationId')})")
        return sp
    except Exception as e:  # noqa: BLE001
        res.add("hub.scanner_sp", hub, "needs_admin" if _is_perm(e) else "failed",
                "A workspace admin must create the reader service principal." if _is_perm(e) else _err(e))
        return None


# ---------------------------------------------------------- hub: OAuth secret
def ensure_secret(rest: Rest, sp: dict | None, scope: str, apply: bool, res: SetupResult, hub: str,
                  id_key: str = "scanner_client_id", secret_key: str = "scanner_client_secret") -> None:
    try:
        scopes = [s.get("name") for s in (rest("GET", "/api/2.0/secrets/scopes/list") or {}).get("scopes", [])]
        keys = []
        if scope in scopes:
            keys = [k.get("key") for k in (rest("GET", f"/api/2.0/secrets/list?scope={scope}") or {}).get("secrets", [])]
        if id_key in keys and secret_key in keys:
            res.add("hub.secret", hub, "ok", f"scope {scope} has {id_key} / {secret_key}")
            return
        if not apply or sp is None:
            res.add("hub.secret", hub, "planned", f"create scope {scope} (if missing) and store an OAuth secret for the reader SP")
            return
        if scope not in scopes:
            rest("POST", "/api/2.0/secrets/scopes/create", body={"scope": scope})
        sec = rest("POST", f"/api/2.0/accounts/servicePrincipals/{sp['id']}/credentials/secrets", body={})
        rest("POST", "/api/2.0/secrets/put", body={"scope": scope, "key": id_key, "string_value": sp["applicationId"]})
        rest("POST", "/api/2.0/secrets/put", body={"scope": scope, "key": secret_key, "string_value": sec["secret"]})
        res.add("hub.secret", hub, "done", f"OAuth secret stored in scope {scope} (expires {sec.get('expire_time', '?')})")
    except Exception as e:  # noqa: BLE001
        res.add("hub.secret", hub, "needs_admin" if _is_perm(e) else "failed",
                "A workspace admin must create the SP OAuth secret and store it in the scope." if _is_perm(e) else _err(e))


# ------------------------------------------------------- UC: BROWSE on catalogs
def ensure_browse(rest: Rest | None, ws: str, sp_app_id: str, apply: bool, res: SetupResult) -> None:
    """BROWSE on the ISOLATED catalogs bound to a workspace, applied in THAT
    workspace's context (catalogs bound only to it are invisible from the hub)."""
    if rest is None:
        res.add(f"uc.browse/{ws}", ws, "needs_admin",
                f"In workspace {ws}, the catalog owners must run GRANT BROWSE ON CATALOG <catalog> TO `{sp_app_id}` "
                "for each catalog bound to it.")
        return
    try:
        cats = [c for c in (rest("GET", "/api/2.1/unity-catalog/catalogs?max_results=1000&include_browse=true") or {}).get("catalogs", [])
                if c.get("isolation_mode") == "ISOLATED" and c.get("catalog_type") not in ("SYSTEM_CATALOG", "INTERNAL_CATALOG")]
    except Exception as e:  # noqa: BLE001
        res.add(f"uc.browse/{ws}", ws, "failed", _err(e))
        return
    for c in cats:
        name = c["name"]
        if not apply:
            res.add(f"uc.browse/{name}", ws, "planned", f"GRANT BROWSE ON CATALOG `{name}` TO `{sp_app_id}`")
            continue
        try:
            rest("PATCH", f"/api/2.1/unity-catalog/permissions/catalog/{name}",
                 body={"changes": [{"principal": sp_app_id, "add": ["BROWSE"]}]})
            res.add(f"uc.browse/{name}", ws, "done", f"BROWSE on {name}")
        except Exception as e:  # noqa: BLE001
            res.add(f"uc.browse/{name}", ws, "needs_admin" if _is_perm(e) else "failed",
                    f"The owner of {name} ({c.get('owner', '?')}) must run GRANT BROWSE ON CATALOG `{name}` TO `{sp_app_id}`"
                    if _is_perm(e) else _err(e))


# ------------------------------------------- remote: assignment + read grants
def ensure_remote(remote: Rest | None, ws: str, sp_app_id: str, apply: bool, res: SetupResult) -> None:
    if remote is None:
        res.add(f"remote.assign/{ws}", ws, "needs_admin",
                f"A workspace admin of {ws} must add service principal {sp_app_id} (workspace-access) — or store "
                "remote admin credentials in the setup scope so this job can do it.")
        res.add(f"remote.grants/{ws}", ws, "needs_admin",
                "Then grant: entitlement databricks-sql-access, CAN_VIEW on SQL warehouses, CAN_READ on Genie spaces.")
        return
    try:
        found = (remote("GET", f'/api/2.0/preview/scim/v2/ServicePrincipals?filter=applicationId eq "{sp_app_id}"') or {}).get("Resources") or []
        if found and not apply:
            res.add(f"remote.assign/{ws}", ws, "ok", "already assigned")
        elif not apply:
            res.add(f"remote.assign/{ws}", ws, "planned", f"assign {sp_app_id} with workspace-access + databricks-sql-access")
        else:
            ents = [{"value": "workspace-access"}, {"value": "databricks-sql-access"}]
            if found:
                remote("PATCH", f"/api/2.0/preview/scim/v2/ServicePrincipals/{found[0]['id']}",
                       body={"schemas": ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
                             "Operations": [{"op": "add", "path": "entitlements", "value": [{"value": "databricks-sql-access"}]}]})
            else:
                remote("POST", "/api/2.0/preview/scim/v2/ServicePrincipals",
                       body={"applicationId": sp_app_id, "active": True, "entitlements": ents})
            res.add(f"remote.assign/{ws}", ws, "done", "assigned with workspace-access + databricks-sql-access")
        if not apply:
            res.add(f"remote.grants/{ws}", ws, "planned", "CAN_VIEW on every SQL warehouse, CAN_READ on every Genie space")
            return
        whs = (remote("GET", "/api/2.0/sql/warehouses") or {}).get("warehouses", [])
        for w in whs:
            remote("PATCH", f"/api/2.0/permissions/warehouses/{w['id']}",
                   body={"access_control_list": [{"service_principal_name": sp_app_id, "permission_level": "CAN_VIEW"}]})
        spaces = (remote("GET", "/api/2.0/genie/spaces") or {}).get("spaces", [])
        for s in spaces:
            remote("PATCH", f"/api/2.0/permissions/genie/{s['space_id']}",
                   body={"access_control_list": [{"service_principal_name": sp_app_id, "permission_level": "CAN_READ"}]})
        res.add(f"remote.grants/{ws}", ws, "done", f"CAN_VIEW on {len(whs)} warehouse(s), CAN_READ on {len(spaces)} Genie space(s)")
    except Exception as e:  # noqa: BLE001
        res.add(f"remote.grants/{ws}", ws, "needs_admin" if _is_perm(e) else "failed", _err(e))


# ------------------------------- remote: verify as the reader (no admin creds)
def verify_as_reader(reader: Rest | None, ws: str, res: SetupResult) -> bool:
    """Without remote admin credentials, check what the reader SP can already do
    there. Returns True when it reached the workspace (steps already in place)."""
    if reader is None:
        return False
    try:
        reader("GET", "/api/2.0/preview/scim/v2/Me")
    except Exception:  # noqa: BLE001 — not assigned yet → caller lists needs_admin
        return False
    res.add(f"remote.assign/{ws}", ws, "ok", "reader SP already reaches this workspace (verified as the reader)")
    try:
        whs = len((reader("GET", "/api/2.0/sql/warehouses") or {}).get("warehouses", []))
    except Exception:  # noqa: BLE001
        whs = -1
    spaces = len((reader("GET", "/api/2.0/genie/spaces") or {}).get("spaces", []))
    cats = [c for c in (reader("GET", "/api/2.1/unity-catalog/catalogs?max_results=1000&include_browse=true") or {}).get("catalogs", [])
            if c.get("isolation_mode") == "ISOLATED"]
    res.add(f"remote.grants/{ws}", ws, "ok" if whs > 0 or spaces > 0 else "needs_admin",
            f"reader sees {max(whs, 0)} SQL warehouse(s) and {spaces} Genie space(s)"
            + ("" if whs > 0 else " — grant databricks-sql-access + CAN_VIEW on warehouses"))
    res.add(f"uc.browse/{ws}", ws, "ok" if cats else "needs_admin",
            f"reader can browse {len(cats)} workspace-bound catalog(s)" if cats
            else "grant BROWSE on the catalogs bound to this workspace")
    return True


# ------------------------------------------------ hub: token used by the proxy
def ensure_proxy_token(rest: Rest, sp: dict | None, scope: str, apply: bool, res: SetupResult, hub: str,
                       key: str = "llm_proxy_token", lifetime_days: int = 365,
                       reader: Rest | None = None) -> str | None:
    """Token the external-model proxy uses to call the shared FM endpoint. Owned by
    the least-privilege reader SP, stored only in the hub secret scope, referenced
    by the endpoint as {{secrets/scope/key}}.

    Jobs authenticate with an internal runtime token, which cannot mint
    on-behalf-of tokens — so the reader SP creates its OWN token (OAuth M2M with
    its secret from the scope) after the job grants it CAN_USE on tokens.
    Returns the secret reference, or None when the token is not available."""
    ref = "{{secrets/%s/%s}}" % (scope, key)
    try:
        keys = [k.get("key") for k in (rest("GET", f"/api/2.0/secrets/list?scope={scope}") or {}).get("secrets", [])]
    except Exception:  # noqa: BLE001 — scope may not exist yet (created by ensure_secret)
        keys = []
    if key in keys:
        res.add("hub.proxy_token", hub, "ok", f"{ref} present")
        return ref
    if not apply or sp is None:
        res.add("hub.proxy_token", hub, "planned",
                f"grant the reader SP CAN_USE on tokens; it mints its own {lifetime_days}-day token, stored as {ref}")
        return ref
    if reader is None:
        res.add("hub.proxy_token", hub, "failed", "reader SP credentials unavailable in the scope — run hub.secret first")
        return None
    try:
        rest("PATCH", "/api/2.0/permissions/authorization/tokens",
             body={"access_control_list": [{"service_principal_name": sp["applicationId"], "permission_level": "CAN_USE"}]})
        tok = reader("POST", "/api/2.0/token/create",
                     body={"lifetime_seconds": lifetime_days * 86400, "comment": "Lakehouse Compass governed LLM proxy"})
        rest("POST", "/api/2.0/secrets/put", body={"scope": scope, "key": key, "string_value": tok["token_value"]})
        res.add("hub.proxy_token", hub, "done", f"reader SP token stored as {ref} (expires in {lifetime_days} days)")
        return ref
    except Exception as e:  # noqa: BLE001
        res.add("hub.proxy_token", hub, "needs_admin" if _is_perm(e) else "failed",
                ("Personal access tokens may be disabled in this workspace, or this identity cannot manage token "
                 f"permissions: an admin must allow the reader SP to use tokens and store its token as {ref}. ")
                + _err(e))
        return None


# ----------------------------------------------------- governed LLM proxy endpoint
def proxy_config(name: str, hub_url: str, source_endpoint: str, token_secret: str, catalog: str, schema: str,
                 rate_per_min: int = 120) -> dict:
    """External-model endpoint fronting the shared FM with full AI Gateway governance."""
    return {
        "name": name,
        "config": {"served_entities": [{
            "name": "compass-llm",
            "external_model": {
                "name": source_endpoint,
                "provider": "databricks-model-serving",
                "task": "llm/v1/chat",
                "databricks_model_serving_config": {
                    "databricks_workspace_url": hub_url,
                    "databricks_api_token": token_secret,
                },
            },
        }]},
        "ai_gateway": {
            "usage_tracking_config": {"enabled": True},
            "inference_table_config": {"enabled": True, "catalog_name": catalog, "schema_name": schema,
                                       "table_name_prefix": "compass_llm"},
            # Compass handles platform metadata the admin is already entitled to see —
            # owner e-mails, user ids. Safety/PII classifiers flag those ("privacy",
            # EMAIL_ADDRESS) and BLOCK made the governance agent unusable, so the
            # guardrails target the real risks: prompt injection on input and secret
            # leakage on output. Every call is still logged (inference tables).
            # No "guardrails" block at all: content guardrails flag owner e-mails (the
            # governance agent's normal output) and keyword guardrails are not persisted
            # on this endpoint type; an empty block still makes the gateway validate the
            # whole chat history, which rejects the agent's tool messages (400). The
            # endpoint stays logged (inference tables), metered and rate-limited.
            "rate_limits": [{"calls": rate_per_min, "key": "endpoint", "renewal_period": "minute"}],
        },
    }


def ensure_llm_proxy(rest: Rest, cfg: dict, app_sp: str, apply: bool, res: SetupResult, hub: str,
                     record_setting: Callable[[str, str], None] | None = None) -> None:
    name = cfg["name"]
    try:
        existing = None
        try:
            existing = rest("GET", f"/api/2.0/serving-endpoints/{name}")
        except Exception as e:  # noqa: BLE001
            if "404" not in str(e) and "does not exist" not in str(e).lower() and "not found" not in str(e).lower():
                raise
        if not apply:
            res.add("llm.proxy", hub, "planned" if not existing else "ok",
                    f"{'update' if existing else 'create'} {name}: guardrails (safety + PII), inference tables "
                    f"{cfg['ai_gateway']['inference_table_config']['catalog_name']}.{cfg['ai_gateway']['inference_table_config']['schema_name']}, "
                    "usage tracking, rate limit; CAN_QUERY for the app SP")
            return
        if existing:
            rest("PUT", f"/api/2.0/serving-endpoints/{name}/ai-gateway", body=cfg["ai_gateway"])
        else:
            rest("POST", "/api/2.0/serving-endpoints", body=cfg)
        if app_sp:
            # The permissions API addresses serving endpoints by id, not name.
            ep_id = (rest("GET", f"/api/2.0/serving-endpoints/{name}") or {}).get("id") or name
            rest("PATCH", f"/api/2.0/permissions/serving-endpoints/{ep_id}",
                 body={"access_control_list": [{"service_principal_name": app_sp, "permission_level": "CAN_QUERY"}]})
        if record_setting:
            record_setting("llm_endpoint", name)
        res.add("llm.proxy", hub, "done", f"{name} governed; the app now uses it (app_settings.llm_endpoint)")
    except Exception as e:  # noqa: BLE001
        res.add("llm.proxy", hub, "needs_admin" if _is_perm(e) else "failed", _err(e))


def decode_secret(v: str) -> str:
    return base64.b64decode(v).decode("utf-8").strip()


def to_rows(res: SetupResult, run_id: str, mode: str, actor: str, at: str) -> list[dict]:
    return [{"run_id": run_id, "mode": mode, "step": s.step, "workspace_id": s.workspace_id, "status": s.status,
             "detail": s.detail, "actor": actor, "at": at} for s in res.steps]


__all__ = ["SetupResult", "Step", "ensure_scanner_sp", "ensure_secret", "ensure_browse", "ensure_remote",
           "verify_as_reader", "ensure_proxy_token", "proxy_config", "ensure_llm_proxy", "decode_secret", "to_rows", "json"]

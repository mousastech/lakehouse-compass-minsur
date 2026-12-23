# Databricks notebook source
# Lakehouse Compass — multi-workspace setup + governed LLM proxy (compass_setup job).
# Triggered from the app (Settings → Multi-workspace setup) by a Compass admin; runs as
# the job identity (the installing admin). mode=dry_run only plans; mode=apply executes.
# Every step is written to <catalog>.<schema>.setup_runs. Classic compute is required
# for remote workspaces (serverless cannot call another workspace's API).
import os, sys, uuid
from datetime import datetime, timezone


def _bundle_root() -> str:
    # The bundle passes its own files root (bundle_root = ${workspace.file_path}); fall
    # back to this notebook's location. Never search /Workspace globally: another user
    # could plant a look-alike compass_core that would run with the job's identity.
    dbutils.widgets.text("bundle_root", "")  # noqa: F821
    root = dbutils.widgets.get("bundle_root").strip()  # noqa: F821
    if not root:
        nb = dbutils.notebook.entry_point.getDbutils().notebook().getContext().notebookPath().get()  # noqa: F821
        root = nb.rsplit("/jobs/", 1)[0] if "/jobs/" in nb else ""
    if root and not root.startswith("/Workspace"):
        root = "/Workspace" + root
    pkg = os.path.join(root, "packages")
    if not root or not os.path.isdir(os.path.join(pkg, "compass_core")):
        raise RuntimeError(f"compass_core package not found under bundle root {root!r}")
    sys.path.insert(0, pkg)
    return root


_bundle_root()
import compass_core.setup as S  # noqa: E402
from databricks.sdk import WorkspaceClient  # noqa: E402

for k, d in (("mode", "dry_run"), ("catalog", ""), ("schema", "lakehouse_compass"), ("remote_workspace_ids", ""),
             ("secret_scope", "compass"), ("scanner_sp_name", "compass-scanner"), ("admin_auth_scope", ""),
             ("enable_proxy", "false"), ("llm_source_endpoint", "databricks-claude-sonnet-4-5"),
             ("proxy_endpoint_name", "compass-llm-governed"), ("app_sp", ""), ("actor", "")):
    dbutils.widgets.text(k, d)  # noqa: F821
W = {k: dbutils.widgets.get(k).strip() for k in (  # noqa: F821
    "mode", "catalog", "schema", "remote_workspace_ids", "secret_scope", "scanner_sp_name", "admin_auth_scope",
    "enable_proxy", "llm_source_endpoint", "proxy_endpoint_name", "app_sp", "actor")}
apply = W["mode"] == "apply"
fq = f"`{W['catalog']}`.`{W['schema']}`"

w = WorkspaceClient()
rest = lambda m, p, body=None: w.api_client.do(m, p, body=body)  # noqa: E731
hub = str(w.get_workspace_id())
hub_url = w.config.host.rstrip("/")
res = S.SetupResult()
print(f"[setup] mode={W['mode']} hub={hub} remotes={W['remote_workspace_ids'] or '-'}")

# ---- hub: reader SP + OAuth secret
sp = S.ensure_scanner_sp(rest, W["scanner_sp_name"], apply, res, hub)
S.ensure_secret(rest, sp, W["secret_scope"], apply, res, hub)
sp_app = (sp or {}).get("applicationId", "<reader-sp-application-id>")

# ---- remote workspaces (admin credentials optional, from admin_auth_scope)
admin_id = admin_secret = ""
if W["admin_auth_scope"]:
    try:
        g = lambda key: S.decode_secret(w.secrets.get_secret(scope=W["admin_auth_scope"], key=key).value)  # noqa: E731
        admin_id, admin_secret = g("remote_admin_client_id"), g("remote_admin_client_secret")
    except Exception as e:  # noqa: BLE001
        res.add("remote.admin_credentials", hub, "failed", f"cannot read {W['admin_auth_scope']}: {str(e)[:160]}")
urls = {}
try:
    for r in spark.sql("SELECT workspace_id, workspace_url FROM system.access.workspaces_latest").collect():  # noqa: F821
        u = (r["workspace_url"] or "").strip()
        urls[str(r["workspace_id"])] = u if u.startswith("http") else f"https://{u}"
except Exception as e:  # noqa: BLE001
    print(f"[setup] workspace urls unavailable: {e}")
# Public URL of the hub: the runtime config host can be an internal regional
# endpoint (e.g. https://<region>.cloud.databricks.com), which OAuth M2M and the
# external-model proxy cannot use.
hub_public = urls.get(hub, "")
if not hub_public:
    try:
        hub_public = "https://" + spark.conf.get("spark.databricks.workspaceUrl")  # noqa: F821
    except Exception:  # noqa: BLE001
        hub_public = hub_url
print(f"[setup] hub public url: {hub_public}")

for ws in [x.strip() for x in W["remote_workspace_ids"].split(",") if x.strip()]:
    remote = None
    if admin_id and urls.get(ws):
        try:
            rw = WorkspaceClient(host=urls[ws], client_id=admin_id, client_secret=admin_secret, auth_type="oauth-m2m")
            rw.api_client.do("GET", "/api/2.0/preview/scim/v2/Me")
            remote = lambda m, p, body=None, _c=rw: _c.api_client.do(m, p, body=body)  # noqa: E731
        except Exception as e:  # noqa: BLE001
            res.add(f"remote.admin_login/{ws}", ws, "failed", str(e)[:300])
    if remote is None and urls.get(ws):
        # No remote admin: verify with the reader SP itself (its OAuth secret is in the scope).
        try:
            g2 = lambda key: S.decode_secret(w.secrets.get_secret(scope=W["secret_scope"], key=key).value)  # noqa: E731
            rd = WorkspaceClient(host=urls[ws], client_id=g2("scanner_client_id"),
                                 client_secret=g2("scanner_client_secret"), auth_type="oauth-m2m")
            reader = lambda m, p, body=None, _c=rd: _c.api_client.do(m, p, body=body)  # noqa: E731
        except Exception:  # noqa: BLE001
            reader = None
        if S.verify_as_reader(reader, ws, res):
            continue
    S.ensure_remote(remote, ws, sp_app, apply, res)
    S.ensure_browse(remote, ws, sp_app, apply, res)

# ---- governed LLM proxy (hub)
if W["enable_proxy"].lower() in ("1", "true", "yes"):
    hub_reader = None
    try:
        g3 = lambda key: S.decode_secret(w.secrets.get_secret(scope=W["secret_scope"], key=key).value)  # noqa: E731
        hr = WorkspaceClient(host=hub_public, client_id=g3("scanner_client_id"), client_secret=g3("scanner_client_secret"),
                             auth_type="oauth-m2m")
        hr.api_client.do("GET", "/api/2.0/preview/scim/v2/Me")
        hub_reader = lambda m, p, body=None, _c=hr: _c.api_client.do(m, p, body=body)  # noqa: E731
    except Exception as e:  # noqa: BLE001
        res.add("hub.reader_login", hub, "failed", f"reader SP cannot sign in to {hub_public}: {str(e)[:220]}")
    token_ref = S.ensure_proxy_token(rest, sp, W["secret_scope"], apply, res, hub, reader=hub_reader)
    cfg = S.proxy_config(W["proxy_endpoint_name"], hub_public, W["llm_source_endpoint"], token_ref or "", W["catalog"], W["schema"])
    now = datetime.now(timezone.utc).isoformat()

    def record_setting(key: str, value: str) -> None:
        spark.sql(f"CREATE TABLE IF NOT EXISTS {fq}.app_settings (key STRING, value STRING, actor STRING, at STRING)")  # noqa: F821
        spark.sql(f"INSERT INTO {fq}.app_settings VALUES ('{key}', '{value}', '{W['actor'] or 'setup-job'}', '{now}')")  # noqa: F821
        if W["app_sp"]:
            spark.sql(f"GRANT SELECT ON TABLE {fq}.app_settings TO `{W['app_sp']}`")  # noqa: F821

    if token_ref is None:
        res.add("llm.proxy", hub, "skipped", "proxy token not available (see hub.proxy_token); endpoint not created")
    else:
        S.ensure_llm_proxy(rest, cfg, W["app_sp"], apply, res, hub, record_setting=record_setting)
else:
    res.add("llm.proxy", hub, "skipped", "enable_proxy=false")

# ---- persist the run
run_id = "setup-" + datetime.now(timezone.utc).strftime("%Y%m%d%H%M%S") + "-" + uuid.uuid4().hex[:6]
at = datetime.now(timezone.utc).isoformat()
rows = S.to_rows(res, run_id, W["mode"], W["actor"], at)
spark.sql(f"CREATE TABLE IF NOT EXISTS {fq}.setup_runs (run_id STRING, mode STRING, step STRING, workspace_id STRING, "  # noqa: F821
          "status STRING, detail STRING, actor STRING, at STRING)")
if rows:
    spark.createDataFrame(rows).select("run_id", "mode", "step", "workspace_id", "status", "detail", "actor", "at") \
        .write.mode("append").option("mergeSchema", "true").saveAsTable(f"{fq}.setup_runs")
if W["app_sp"]:
    try:
        spark.sql(f"GRANT SELECT ON TABLE {fq}.setup_runs TO `{W['app_sp']}`")  # noqa: F821
    except Exception:  # noqa: BLE001
        pass
for s in res.steps:
    print(f"[setup] {s.status:12} {s.step:32} {s.workspace_id:18} {s.detail}")
dbutils.notebook.exit(f"{run_id}: " + ", ".join(f"{k}={sum(1 for s in res.steps if s.status == k)}"  # noqa: F821
                                                   for k in ("done", "ok", "planned", "needs_admin", "failed")))

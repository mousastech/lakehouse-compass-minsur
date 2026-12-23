# Databricks notebook source
# Scan job entry point (notebook_task). Runs on serverless by default; targets where
# spark_python_task hangs against UC (seen on some workspaces) add an all-purpose cluster via
# existing_cluster_id — notebook_task is the one task type both can share, since a
# target override can only add fields, never drop the base task's. It bootstraps the
# bundled compass_core + jobs/scan onto sys.path and calls run_scan.run_live.
import sys, os, importlib, importlib.util, subprocess

# Notebook tasks take no job `environments`, so install what's missing here.
# Best-effort: pg8000 is optional (Lakebase introspection degrades to NOT_AVAILABLE).
_missing = [pkg for mod, pkg in (("yaml", "pyyaml"), ("pg8000", "pg8000"))
            if importlib.util.find_spec(mod) is None]
if _missing:
    try:
        subprocess.check_call([sys.executable, "-m", "pip", "install", "-q", *_missing])
        importlib.invalidate_caches()
    except Exception as e:  # noqa: BLE001
        print(f"[nb] pip install {_missing} failed: {e}")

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

_base = _bundle_root()
sys.path.insert(0, os.path.join(_base, "jobs", "scan"))
import run_scan  # noqa: E402

dbutils.widgets.text("mode", "live")
dbutils.widgets.text("catalog", "main")
dbutils.widgets.text("schema", "lakehouse_compass")
dbutils.widgets.text("workspace_id", "")
dbutils.widgets.text("window_days", "30")
dbutils.widgets.text("system_catalog", "system")
dbutils.widgets.text("skip_genie_readiness", "false")
dbutils.widgets.text("tag_profile_json", "")
dbutils.widgets.text("app_sp", "")
dbutils.widgets.text("domains_json", "")
dbutils.widgets.text("remote_auth_scope", "")
dbutils.widgets.text("remote_workspace_ids", "")


class _Args:
    pass


a = _Args()
a.mode = dbutils.widgets.get("mode")
a.catalog = dbutils.widgets.get("catalog")
a.schema = dbutils.widgets.get("schema")
a.workspace_id = dbutils.widgets.get("workspace_id")
a.window_days = int(dbutils.widgets.get("window_days"))
a.system_catalog = dbutils.widgets.get("system_catalog")
a.skip_genie_readiness = dbutils.widgets.get("skip_genie_readiness").lower() in ("1", "true", "yes")
a.tag_profile_json = dbutils.widgets.get("tag_profile_json")
a.app_sp = dbutils.widgets.get("app_sp")
a.domains_json = dbutils.widgets.get("domains_json")
# Hub-and-spoke: scanner SP credentials for remote workspaces (empty = system tables only).
a.remote_auth_scope = dbutils.widgets.get("remote_auth_scope").strip()
_extra = [x.strip() for x in dbutils.widgets.get("remote_workspace_ids").split(",") if x.strip()]
if _extra and a.workspace_id.strip().lower() != "all":
    _base_ids = [x.strip() for x in a.workspace_id.split(",") if x.strip()]
    a.workspace_id = ",".join(dict.fromkeys(_base_ids + _extra))
a.remote_client_id_key = "scanner_client_id"
a.remote_client_secret_key = "scanner_client_secret"
a.all_workspaces = False
a.max_workspaces = 25

print(f"[nb] scan {a.mode} catalog={a.catalog} ws={a.workspace_id} window={a.window_days} "
      f"skip_genie_readiness={a.skip_genie_readiness} remote_auth_scope={a.remote_auth_scope or '-'}")
if a.mode == "live":
    run_scan.run_live(a)
else:
    run_scan.run_demo(a)
dbutils.notebook.exit("scan complete")

"""Catalog → workspace attribution for multi-workspace scans (F2).

UC metadata (information_schema) is read once, from the hub. With workspace-
catalog bindings (ISOLATED catalogs) each workspace sees a different subset, so
stamping the hub's view with a remote workspace id would attribute the wrong
catalogs to it. Instead, each workspace's own catalog list (its REST API, as the
scan identity there) defines its scope:

  readable   = catalogs the workspace sees  ∩ catalogs the hub can read
  unreadable = catalogs the workspace sees  − catalogs the hub can read
               (→ MWS-001: bind them READ_ONLY to the hub to diagnose them)
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Callable

# Never attributed to a workspace: platform catalogs present everywhere.
_SKIP_TYPES = {"SYSTEM_CATALOG", "INTERNAL_CATALOG"}
_SKIP_NAMES = {"system", "samples", "hive_metastore", "__databricks_internal"}


@dataclass
class CatalogScope:
    workspace_id: str
    visible: list[dict[str, Any]] = field(default_factory=list)  # catalogs the workspace sees
    readable: list[str] = field(default_factory=list)
    unreadable: list[str] = field(default_factory=list)
    error: str | None = None


def list_catalogs(rest: Callable[..., Any], max_pages: int = 20) -> list[dict[str, Any]]:
    """All catalogs visible to the REST identity in that workspace (paginated)."""
    out: list[dict[str, Any]] = []
    token = ""
    for _ in range(max_pages):
        # include_browse: without it, catalogs where the identity only has BROWSE
        # (the least-privilege grant for a metadata scanner) are omitted.
        path = ("/api/2.1/unity-catalog/catalogs?max_results=1000&include_browse=true"
                + (f"&page_token={token}" if token else ""))
        resp = rest("GET", path) or {}
        for c in resp.get("catalogs", []) or []:
            out.append({
                "name": c.get("name", ""),
                "isolation_mode": c.get("isolation_mode", ""),
                "catalog_type": c.get("catalog_type", ""),
                "owner": c.get("owner", ""),
            })
        token = resp.get("next_page_token") or ""
        if not token:
            break
    return out


def attributable(c: dict[str, Any]) -> bool:
    """Only catalogs bound to specific workspaces (ISOLATED) belong to one workspace.
    OPEN catalogs are visible from every workspace of the metastore — they are
    metastore scope, already covered by the hub, and would otherwise be counted
    again for every remote workspace."""
    return (bool(c.get("name")) and c.get("catalog_type") not in _SKIP_TYPES
            and c.get("name") not in _SKIP_NAMES and c.get("isolation_mode") == "ISOLATED")


def resolve_scope(workspace_id: str, rest: Callable[..., Any] | None, hub_readable: set[str]) -> CatalogScope:
    scope = CatalogScope(workspace_id=str(workspace_id))
    if rest is None:
        scope.error = "Workspace REST API not reachable from the hub, so its catalogs cannot be attributed."
        return scope
    try:
        scope.visible = [c for c in list_catalogs(rest) if attributable(c)]
    except Exception as e:  # noqa: BLE001 — surfaced as a capability, never raised
        scope.error = f"Cannot list this workspace's catalogs: {str(e)[:160]}"
        return scope
    if not scope.visible:
        scope.error = ("The scan identity sees no workspace-bound (ISOLATED) catalogs here — grant it "
                       "BROWSE on the catalogs bound to this workspace to diagnose them.")
        return scope
    names = sorted({c["name"] for c in scope.visible})
    scope.readable = [n for n in names if n in hub_readable]
    scope.unreadable = [n for n in names if n not in hub_readable]
    return scope

"""Genie Code workspace instructions collector.

GEN-020: the workspace has no `.assistant_workspace_instructions.md` at the
workspace root. Admins use that file to give Genie Code (the assistant) house
rules for every user — the cheapest FinOps lever on query cost: filter partitions
before joins, no SELECT *, avoid Python UDFs, prefer gold tables, never cartesian
joins. A starter template ships in docs/templates/assistant_workspace_instructions.md.
"""

from __future__ import annotations

from typing import Any, Callable

from ..models.capability import Availability, Capability
from ..models.finding import Finding, Severity
from .base import CollectorResult

INSTRUCTIONS_PATHS = ("/Workspace/.assistant_workspace_instructions.md", "/.assistant_workspace_instructions.md")


def _cap(av: Availability, err: str | None = None) -> Capability:
    from datetime import datetime, timezone

    return Capability(id="assistant_instructions", kind="api", source="workspace/get-status",
                      required_permission="workspace-access", scope="workspace", availability=av,
                      last_tested=datetime.now(timezone.utc).isoformat(), error=err, freshness="scan")


def _missing(err: BaseException) -> bool:
    s = str(err)
    return "RESOURCE_DOES_NOT_EXIST" in s or "doesn't exist" in s or "does not exist" in s or "404" in s


class AssistantInstructionsCollector:
    domain = "genie"

    def __init__(self, rest: Callable[..., Any] | None, workspace_id: str, scan_id: str = "live", workspace_name: str = ""):
        self.rest = rest
        self.workspace_id = workspace_id
        self.workspace_name = workspace_name
        self.scan_id = scan_id

    def collect(self) -> CollectorResult:
        res = CollectorResult()
        if self.rest is None:
            res.capabilities.append(_cap(Availability.NOT_AVAILABLE, "Workspace REST API not reachable."))
            return res
        found = None
        for path in INSTRUCTIONS_PATHS:
            try:
                st = self.rest("GET", f"/api/2.0/workspace/get-status?path={path}") or {}
                found = {"path": path, "modified_at": st.get("modified_at"), "size": st.get("size")}
                break
            except Exception as e:  # noqa: BLE001
                if not _missing(e):
                    res.capabilities.append(_cap(Availability.NOT_AVAILABLE, str(e)[:200]))
                    return res
        res.capabilities.append(_cap(Availability.AVAILABLE))
        res.inventory["assistant_instructions"] = [{
            "scan_id": self.scan_id, "workspace_id": self.workspace_id, "workspace_name": self.workspace_name,
            "present": found is not None, "path": (found or {}).get("path") or INSTRUCTIONS_PATHS[0],
        }]
        if found is None:
            res.findings.append(Finding(
                id=f"{self.scan_id}-GEN-020-{self.workspace_id}", rule_id="GEN-020", domain="genie",
                title="Genie Code has no workspace instructions", severity=Severity.LOW,
                resource=f"{INSTRUCTIONS_PATHS[0]} not found",
                evidence={"checked_paths": list(INSTRUCTIONS_PATHS)},
                remediation=("A workspace admin creates .assistant_workspace_instructions.md at the workspace root "
                             "with the house rules for cost-efficient code (partition filters before joins, no "
                             "SELECT *, broadcast small dimensions, avoid Python UDFs, gold over staging tables, "
                             "no cartesian joins, /optimize for long queries). Start from the Compass template."),
                scan_id=self.scan_id, workspace_id=self.workspace_id, workspace_name=self.workspace_name))
        return res

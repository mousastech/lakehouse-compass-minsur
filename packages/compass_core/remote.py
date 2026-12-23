"""Per-workspace REST clients for multi-workspace scans (hub-and-spoke).

The scan runs in ONE hub workspace. The local workspace uses the job identity;
every remote target uses a service principal (OAuth M2M) whose client id/secret
live in a secret scope of the hub. Reach is probed per workspace and surfaced as
the ``remote_api`` capability with a classified reason, never faked.

Read-only by design: the returned ``rest`` callables are used by collectors for
GET/LIST calls only (remediation stays on the local workspace)."""

from __future__ import annotations

import base64
from dataclasses import dataclass, field
from typing import Any, Callable

from .models.capability import Availability, Capability

RestFn = Callable[..., Any]


def classify_error(err: BaseException | str) -> str:
    """Map an auth/transport error to an actionable reason for the capability."""
    s = str(err)
    low = s.lower()
    # Serverless compute attaches a workload identity that the target workspace
    # rejects when it differs from the caller's ("Workspace comparison ... trusted
    # workload checks did not pass"). Cross-workspace REST needs classic compute.
    if "cert validation failed" in low or "trusted workload" in low:
        return ("Cross-workspace call rejected from serverless compute (trusted-workload check). "
                "Run the scan task on classic job compute to reach remote workspaces.")
    if "invalid_client" in low or "invalid client" in low or "client authentication failed" in low:
        return "OAuth client rejected (wrong/expired client secret)"
    if "401" in s or "unauthorized" in low or "not assigned" in low or "invalid access token" in low:
        return "Service principal not assigned to this workspace (401)"
    # IP ACL rejections are 403s too ("Source IP address ... is blocked"), so check first.
    if "ip access list" in low or "ip acl" in low or ("blocked" in low and " ip" in low):
        return "Blocked by the workspace IP Access List (allow the hub's egress)"
    if "403" in s or "permission" in low or "forbidden" in low:
        return "Service principal lacks permission in this workspace (403)"
    if "timed out" in low or "timeout" in low or "connection" in low or "name or service" in low:
        return "Workspace unreachable from the hub (network / Private Link)"
    return s[:200]


def _cap(availability: Availability, source: str, error: str | None = None) -> Capability:
    from datetime import datetime, timezone

    return Capability(
        id="remote_api",
        kind="api",
        source=source,
        required_permission="workspace-access (service principal)",
        scope="workspace",
        availability=availability,
        last_tested=datetime.now(timezone.utc).isoformat(),
        error=error,
        freshness="scan",
    )


@dataclass
class RemoteTarget:
    workspace_id: str
    rest: RestFn | None
    pg_connect: Callable[..., Any] | None
    identity: str
    capability: Capability | None  # None for the local workspace


@dataclass
class RemoteClients:
    """Resolves a REST callable per workspace. ``local_rest``/``local_pg`` come from
    the job identity; remotes are built lazily from ``urls`` + SP credentials."""

    local_ws: str
    local_rest: RestFn | None
    local_pg: Callable[..., Any] | None
    local_identity: str
    urls: dict[str, str] = field(default_factory=dict)
    client_id: str = ""
    client_secret: str = ""
    # injectable for tests: (host, client_id, client_secret) -> WorkspaceClient-like
    client_factory: Callable[[str, str, str], Any] | None = None
    _cache: dict[str, RemoteTarget] = field(default_factory=dict)

    @property
    def enabled(self) -> bool:
        return bool(self.client_id and self.client_secret)

    def target(self, ws: str) -> RemoteTarget:
        ws = str(ws)
        if ws in self._cache:
            return self._cache[ws]
        if ws == self.local_ws:
            t = RemoteTarget(ws, self.local_rest, self.local_pg, self.local_identity, None)
        else:
            t = self._build_remote(ws)
        self._cache[ws] = t
        return t

    def _build_remote(self, ws: str) -> RemoteTarget:
        if not self.enabled:
            return RemoteTarget(ws, None, None, "", _cap(
                Availability.NOT_AVAILABLE, "remote_api",
                "Remote scanning not configured (set remote_auth_scope with the scanner SP credentials)."))
        url = (self.urls.get(ws) or "").rstrip("/")
        if not url:
            return RemoteTarget(ws, None, None, "", _cap(
                Availability.NOT_AVAILABLE, "remote_api",
                "Workspace URL unknown (not in system.access.workspaces_latest)."))
        try:
            w = (self.client_factory or _sdk_client)(url, self.client_id, self.client_secret)
            me = w.api_client.do("GET", "/api/2.0/preview/scim/v2/Me")
            identity = (me or {}).get("userName") or self.client_id
        except Exception as e:  # noqa: BLE001 — classified, never raised
            return RemoteTarget(ws, None, None, "", _cap(Availability.NOT_AVAILABLE, url, classify_error(e)))

        def rest(method: str, path: str, body: Any = None) -> Any:
            return w.api_client.do(method, path, body=body)

        def pg_connect(dns: str, instance_name: str):
            import ssl
            import uuid

            import pg8000.dbapi  # type: ignore

            ctx = ssl.create_default_context()
            ctx.check_hostname = False
            ctx.verify_mode = ssl.CERT_NONE
            cred = w.api_client.do("POST", "/api/2.0/database/credentials",
                                   body={"instance_names": [instance_name], "request_id": str(uuid.uuid4())})
            return pg8000.dbapi.connect(host=dns, port=5432, database="databricks_postgres",
                                        user=identity, password=cred.get("token"), ssl_context=ctx, timeout=25)

        return RemoteTarget(ws, rest, pg_connect, identity, _cap(Availability.AVAILABLE, url))


def _sdk_client(host: str, client_id: str, client_secret: str):
    from databricks.sdk import WorkspaceClient  # type: ignore

    return WorkspaceClient(host=host, client_id=client_id, client_secret=client_secret, auth_type="oauth-m2m")


def read_sp_credentials(local_client: Any, scope: str, id_key: str, secret_key: str) -> tuple[str, str, str | None]:
    """Read the scanner SP credentials from a hub secret scope via the SDK
    (works in notebook and python tasks). Returns (client_id, secret, error)."""
    if not scope:
        return "", "", None
    try:
        def _get(key: str) -> str:
            v = local_client.secrets.get_secret(scope=scope, key=key).value or ""
            return base64.b64decode(v).decode("utf-8").strip()

        return _get(id_key), _get(secret_key), None
    except Exception as e:  # noqa: BLE001
        return "", "", f"Cannot read scanner credentials from secret scope '{scope}': {str(e)[:160]}"

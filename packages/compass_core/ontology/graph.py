"""Platform knowledge graph (ontology O3).

Built at the end of each workspace scan from the rows the scan just produced — no
extra queries. Written to ont_entities / ont_edges so Ask Compass can navigate it
(find / neighbors): finding → asset → owner → segment, identity → what it spends on,
recommendation → target, table → producer job, …

Entity ids are stable per workspace (cluster_id, job id, catalog.schema.table,
endpoint name, space_id, user email / SP id). Finding → asset edges are inferred
generically: every string in a finding's evidence (and its resource text) is matched
against the identifiers of the assets seen in the same scan, so new rules link
without code changes.
"""

from __future__ import annotations

import json
from typing import Any, Iterable

Row = dict[str, Any]


class _G:
    def __init__(self, scan_id: str, ws: str):
        self.scan_id, self.ws = scan_id, ws
        self.ents: dict[tuple[str, str], Row] = {}
        self.edges: dict[tuple[str, str, str, str, str], Row] = {}
        self.index: dict[str, tuple[str, str]] = {}  # identifier (lower) → (type, id)

    def node(self, etype: str, eid: Any, name: Any = None, aliases: Iterable[Any] = (), **attrs: Any) -> tuple[str, str] | None:
        eid = str(eid or "").strip()
        if not eid:
            return None
        key = (etype, eid)
        cur = self.ents.get(key)
        clean = {k: v for k, v in attrs.items() if v not in (None, "", [], {})}
        if cur is None:
            self.ents[key] = {"entity_type": etype, "entity_id": eid, "name": str(name or eid), "attrs": clean}
        else:
            cur["attrs"].update(clean)
        for a in (eid, name, *aliases):
            a = str(a or "").strip().lower()
            if len(a) >= 3 and a not in self.index:
                self.index[a] = key
        return key

    def edge(self, src: tuple[str, str] | None, rel: str, dst: tuple[str, str] | None, weight: float | None = None) -> None:
        if not src or not dst or src == dst:
            return
        k = (src[0], src[1], rel, dst[0], dst[1])
        cur = self.edges.get(k)
        if cur is None:
            self.edges[k] = {"src_type": src[0], "src_id": src[1], "rel": rel, "dst_type": dst[0], "dst_id": dst[1],
                             "weight": float(weight) if weight is not None else None}
        elif weight is not None:
            cur["weight"] = (cur["weight"] or 0.0) + float(weight)

    def rows(self, ws_name: str) -> tuple[list[Row], list[Row]]:
        base = {"scan_id": self.scan_id, "workspace_id": self.ws, "workspace_name": ws_name}
        ents = [{**base, "entity_type": e["entity_type"], "entity_id": e["entity_id"], "name": e["name"],
                 "attrs_json": json.dumps(e["attrs"], ensure_ascii=False, default=str)} for e in self.ents.values()]
        edges = [{**base, **e} for e in self.edges.values()]
        return ents, edges


def _strings(v: Any, out: list[str], depth: int = 0) -> None:
    if depth > 4:
        return
    if isinstance(v, str):
        out.append(v)
    elif isinstance(v, (int, float)) and not isinstance(v, bool):
        out.append(str(v))
    elif isinstance(v, dict):
        for x in v.values():
            _strings(x, out, depth + 1)
    elif isinstance(v, (list, tuple)):
        for x in v:
            _strings(x, out, depth + 1)


def _num(v: Any) -> float:
    try:
        return float(v or 0)
    except (TypeError, ValueError):
        return 0.0


def build_graph(*, scan_id: str, workspace_id: str, workspace_name: str = "", env: str = "",
                findings: Iterable[Row] = (), cost_detail: Iterable[Row] = (), compute_inventory: Iterable[Row] = (),
                compute_guardrails: Iterable[Row] = (), policy_guardrails: Iterable[Row] = (),
                genie_spaces: Iterable[Row] = (), storage_tables: Iterable[Row] = (), user_segments: Iterable[Row] = (),
                ai_inventory: Iterable[Row] = (), recommendations: Iterable[Row] = ()) -> tuple[list[Row], list[Row]]:
    g = _G(scan_id, workspace_id)
    wsn = g.node("Workspace", workspace_id, workspace_name or workspace_id, env_label=env)

    def ident(who: Any) -> tuple[str, str] | None:
        w = str(who or "").strip()
        if not w or w == "(unattributed)":
            return None
        return g.node("Identity", w, w)

    for u in user_segments:
        k = g.node("Identity", u.get("user"), u.get("user"), segment=u.get("segment"), recommended=u.get("recommended"),
                   sql_queries=u.get("sql_queries"), classic_dbus=u.get("classic_dbus"))
        g.edge(k, "memberOf", wsn)

    for c in compute_guardrails:
        k = g.node("Cluster", c.get("cluster_id"), c.get("cluster_name"), source=c.get("cluster_source"),
                   has_policy=c.get("has_policy"), spot=c.get("spot"), node_type=c.get("worker_node_type"),
                   cost_30d=c.get("cost_30d"), photon_cost_30d=c.get("photon_cost_30d"))
        g.edge(ident(c.get("owner")), "owns", k)
        g.edge(k, "in", wsn)

    for c in compute_inventory:
        etype = "Warehouse" if str(c.get("kind")) == "warehouse" else "Cluster"
        k = g.node(etype, c.get("compute_id"), c.get("name"), size=c.get("size"), serverless=c.get("serverless"),
                   auto_stop_min=c.get("auto_stop_min"), queries_30d=c.get("queries_30d"), p90_ms=c.get("p90_ms"),
                   cost_30d=c.get("cost_usd_30d"))
        g.edge(ident(c.get("owner")), "owns", k)
        g.edge(k, "in", wsn)

    for p in policy_guardrails:
        try:
            missing = json.loads(p.get("missing_json") or "[]")
        except (TypeError, ValueError):
            missing = []
        g.edge(g.node("ClusterPolicy", p.get("policy_id"), p.get("name"), missing_guardrails=missing), "in", wsn)

    for s in genie_spaces:
        k = g.node("GenieSpace", s.get("space_id"), s.get("title"), setup_score=s.get("setup_score"),
                   usage_status=s.get("usage_status"), msgs_30d=s.get("msgs_30d"))
        g.edge(ident(s.get("owner")), "owns", k)
        g.edge(k, "in", wsn)

    for e in ai_inventory:
        k = g.node("ServingEndpoint", e.get("endpoint_name"), e.get("endpoint_name"),
                   entity_type=e.get("entity_type"), serves=e.get("entity_name"))
        g.edge(ident(e.get("owner")), "owns", k)
        g.edge(k, "in", wsn)

    for t in storage_tables:
        fq = ".".join(str(t.get(x) or "") for x in ("catalog", "schema", "table"))
        if fq.count(".") != 2 or fq.startswith("."):
            continue
        k = g.node("Table", fq, fq, aliases=[t.get("table")], status=t.get("status"), flags=t.get("flags"),
                   active_gb=t.get("active_gb"), reads=t.get("reads"), steward=t.get("steward"),
                   storage_usd_month=t.get("storage_usd_month"), savings_usd_month=t.get("savings_usd_month"))
        cat = g.node("Catalog", t.get("catalog"), t.get("catalog"))
        g.edge(k, "in", cat)
        g.edge(cat, "boundTo", wsn)
        g.edge(ident(t.get("uc_owner")), "owns", k)
        prod = str(t.get("producer") or "")
        if prod and prod != "—":
            g.edge(g.node("Job", prod, prod), "produces", k)

    # Cost: who spends on what (weight = list-price USD in the window).
    for r in cost_detail:
        who = ident(str(r.get("identity") or "") if str(r.get("identity") or "") not in ("", "(unattributed)") else r.get("owner"))
        rname = str(r.get("resource_name") or "").strip()
        rtype = str(r.get("resource_type") or "").strip().lower()
        etype = {"warehouse": "Warehouse", "cluster": "Cluster", "job": "Job", "pipeline": "Pipeline",
                 "serving_endpoint": "ServingEndpoint", "endpoint": "ServingEndpoint", "app": "App",
                 "notebook": "Notebook"}.get(rtype, "Resource")
        res = g.index.get(rname.lower()) if rname and rname != "—" else None
        if res is None and rname and rname != "—":
            res = g.node(etype, rname, rname, product=r.get("product"))
        g.edge(who, "spendsOn", res, _num(r.get("cost_usd")))
        if res and r.get("product"):
            g.edge(res, "billedAs", g.node("Product", r.get("product"), r.get("product")), _num(r.get("cost_usd")))

    for rec in recommendations:
        k = g.node("Recommendation", rec.get("recommendation_id"), rec.get("rule_title"),
                   savings_point_usd=rec.get("savings_point_usd"), confidence=rec.get("confidence"),
                   effort=rec.get("effort_band"), status=rec.get("savings_status"))
        g.edge(k, "from", g.node("Rule", rec.get("rule_id"), rec.get("rule_id")))
        tgt = g.index.get(str(rec.get("resource_name") or "").strip().lower())
        g.edge(k, "targets", tgt)

    # Findings last, so every asset identifier of this scan is indexed.
    for f in findings:
        fid = f.get("finding_id") or f.get("id")
        k = g.node("Finding", fid, f.get("title"), rule_id=f.get("rule_id"), severity=f.get("severity"),
                   domain=f.get("domain"), resource=f.get("resource"))
        g.edge(k, "instanceOf", g.node("Rule", f.get("rule_id"), f.get("rule_id")))
        g.edge(k, "in", wsn)
        texts: list[str] = []
        ev = f.get("evidence_json") or f.get("evidence")
        if isinstance(ev, str):
            try:
                ev = json.loads(ev)
            except ValueError:
                ev = {}
        _strings(ev, texts)
        seen = set()
        for s in texts:
            hit = g.index.get(s.strip().lower())
            if hit and hit[0] not in ("Finding", "Rule", "Workspace", "Product") and hit not in seen:
                seen.add(hit)
                g.edge(k, "about", hit)
    return g.rows(workspace_name)

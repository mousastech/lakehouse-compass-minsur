import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "packages"))

from compass_core.ontology.graph import build_graph  # noqa: E402


def test_graph_links_findings_assets_owners_and_spend():
    ents, edges = build_graph(
        scan_id="s", workspace_id="1", workspace_name="prod-ws", env="prod",
        compute_guardrails=[{"cluster_id": "c-1", "cluster_name": "etl-big", "cluster_source": "UI", "owner": "ana@x.com",
                             "has_policy": False, "spot": "on_demand", "cost_30d": 120.0}],
        cost_detail=[{"identity": "ana@x.com", "owner": "", "resource_type": "cluster", "resource_name": "etl-big",
                      "product": "INTERACTIVE", "cost_usd": 120.0},
                     {"identity": "(unattributed)", "owner": "bo@x.com", "resource_type": "warehouse", "resource_name": "wh-9",
                      "product": "SQL", "cost_usd": 10.0}],
        findings=[{"finding_id": "f1", "rule_id": "FIN-110", "title": "no policy", "severity": "medium", "domain": "finops",
                   "resource": "1 cluster", "evidence_json": '{"clusters": [{"name": "etl-big", "owner": "ana@x.com"}]}'}],
        user_segments=[{"user": "ana@x.com", "segment": "LIGHT"}],
    )
    rels = {(e["src_type"], e["rel"], e["dst_type"]) for e in edges}
    assert ("Finding", "about", "Cluster") in rels and ("Finding", "instanceOf", "Rule") in rels
    assert ("Identity", "owns", "Cluster") in rels and ("Identity", "spendsOn", "Cluster") in rels
    # unattributed run-as falls back to the owner; unknown resource becomes its own node
    assert any(e["src_id"] == "bo@x.com" and e["rel"] == "spendsOn" and e["dst_type"] == "Warehouse" for e in edges)
    ana = next(e for e in ents if e["entity_id"] == "ana@x.com")
    assert '"segment": "LIGHT"' in ana["attrs_json"]
    assert next(e for e in ents if e["entity_type"] == "Workspace")["attrs_json"] == '{"env_label": "prod"}'


def test_spend_edges_accumulate_weight():
    _, edges = build_graph(scan_id="s", workspace_id="1", cost_detail=[
        {"identity": "a", "resource_type": "job", "resource_name": "j", "product": "JOBS", "cost_usd": 2.0},
        {"identity": "a", "resource_type": "job", "resource_name": "j", "product": "JOBS", "cost_usd": 3.0}])
    spend = [e for e in edges if e["rel"] == "spendsOn"]
    assert len(spend) == 1 and spend[0]["weight"] == 5.0

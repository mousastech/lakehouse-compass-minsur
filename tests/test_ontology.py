import os
import sys
from types import SimpleNamespace

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "packages"))

from compass_core.ontology import rule_catalog_rows, summary_text  # noqa: E402


def test_summary_text_lists_entities_relations_metrics_synonyms():
    onto = {"version": "0.1",
            "entities": {"Finding": {"table": "findings", "key": "finding_id", "about": "An issue."}},
            "relations": [["Finding", "instanceOf", "Rule"]],
            "metrics": {"open_findings": {"table": "findings", "def": "COUNT(*)"}},
            "synonyms": {"spend": ["gasto", "custo"]}}
    s = summary_text(onto)
    for needle in ("v0.1", "Finding (findings: finding_id)", "Finding instanceOf Rule", "open_findings: COUNT(*)", "spend: gasto, custo"):
        assert needle in s


def test_rule_catalog_rows_flattens_all_rules():
    r = SimpleNamespace(id="FIN-110", domain="finops", title="T", description=" d ", severity=SimpleNamespace(value="medium"),
                        level=SimpleNamespace(value="RECOMMENDED"), requires=["compute"], frameworks=[],
                        waf_pillars=[SimpleNamespace(value="cost_optimization")], agent_explainer="e", remediation="r",
                        docs=["https://x"])
    rows = rule_catalog_rows([r])
    assert rows[0]["rule_id"] == "FIN-110" and rows[0]["severity"] == "medium"
    assert rows[0]["waf_pillars_json"] == '["cost_optimization"]' and rows[0]["docs_json"] == '["https://x"]'
    assert rows[0]["description"] == "d"

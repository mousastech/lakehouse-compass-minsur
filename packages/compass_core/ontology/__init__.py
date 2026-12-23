"""Platform ontology for Ask Compass (O1).

`load_ontology()` reads compass.ontology.yaml; `summary_text()` renders the compact
form injected into the agent's system prompt; `rule_catalog_rows()` flattens the
rule registry. The scan job writes both to the Compass schema (tables `ontology`
and `rule_catalog`) so the app — which is deployed without this package — always
reads the same knowledge the engine used.
"""

from __future__ import annotations

import json
import os
from typing import Any

_PATH = os.path.join(os.path.dirname(__file__), "compass.ontology.yaml")


def load_ontology(path: str = _PATH) -> dict[str, Any]:
    import yaml

    with open(path, encoding="utf-8") as fh:
        return yaml.safe_load(fh) or {}


def summary_text(onto: dict[str, Any]) -> str:
    """Compact, prompt-sized description of entities, relations, metrics and synonyms."""
    lines = [f"Compass ontology v{onto.get('version', '?')} — entities (table: key — about):"]
    for name, e in (onto.get("entities") or {}).items():
        lines.append(f"- {name} ({e.get('table')}: {e.get('key')}) — {e.get('about', '')}")
    lines.append("Relations:")
    for s, r, d in onto.get("relations") or []:
        lines.append(f"- {s} {r} {d}")
    lines.append("Governed metrics:")
    for m, d in (onto.get("metrics") or {}).items():
        lines.append(f"- {m}: {d.get('def')} [{d.get('table')}]" + (f" ({d['note']})" if d.get("note") else ""))
    lines.append("Synonyms (map user words to concepts):")
    for k, v in (onto.get("synonyms") or {}).items():
        lines.append(f"- {k}: {', '.join(v)}")
    return "\n".join(lines)


def rule_catalog_rows(rules: list[Any]) -> list[dict[str, Any]]:
    """Flatten Rule objects for the `rule_catalog` table (all rules, not a subset)."""
    out = []
    for r in rules:
        sev = getattr(r.severity, "value", r.severity)
        lvl = getattr(r.level, "value", r.level)
        out.append({
            "rule_id": r.id, "domain": r.domain, "title": r.title, "description": (r.description or "").strip(),
            "severity": str(sev), "level": str(lvl),
            "requires_json": json.dumps(list(r.requires or [])),
            "frameworks_json": json.dumps(list(r.frameworks or [])),
            "waf_pillars_json": json.dumps([getattr(p, "value", p) for p in (r.waf_pillars or [])]),
            "agent_explainer": (r.agent_explainer or "").strip(),
            "remediation": (r.remediation or "").strip(),
            "docs_json": json.dumps(list(r.docs or [])),
        })
    return sorted(out, key=lambda x: x["rule_id"])

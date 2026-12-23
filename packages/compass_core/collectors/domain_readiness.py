"""Domain Readiness collector — Genie Ontology readiness for ONE business domain.

Complements :mod:`genie_readiness` (7 weighted pillars, metastore/workspace wide)
with a *domain-scoped* view modelled on the six layers of the guide
"Operationalizing Genie Ontology in Your Data Stack":

  0 Data foundation · 1 Metadata · 2 Semantic layer · 3 Context-rich assets ·
  4 Governance · 5 Evaluation & improvement

The operator names a domain and its schemas (bronze/silver/gold of one business
area) via ``--domains_json``. Each layer is scored from read-only probes over
Unity Catalog ``information_schema`` and ``system.access.table_lineage``, and
the result is a *gated ladder*: ``reached_layer`` is the highest layer such that
every layer up to it scores >= ``GATE`` (60). A flat average hides that a domain
with great governance but no comments is not ready; the gate says where to start.

Design rules (same as every Compass collector):
  * read-only SQL, no writes to customer objects;
  * a source that cannot be read makes the affected checks ``na`` with an honest
    reason — never a fabricated score;
  * the scoring is a pure function (:func:`assess`) over plain dicts, unit-tested
    without Spark.

Outputs (written by the scan job, append-only per scan):
  inventory["domain_readiness"]         — one row per domain (overall, ladder, layers)
  inventory["domain_readiness_checks"]  — one row per check per domain
  inventory["domain_readiness_graph"]   — one row per domain (nodes/edges JSON for the map)
  findings                              — DOM-READY-L<n> per assessed layer below the gate
"""

from __future__ import annotations

import json
import re
from typing import Any

from ..models.capability import Availability
from ..models.finding import Finding, Severity
from ..tag_profile import TagProfile, load_tag_profile
from .base import CollectorResult, SparkLike, cap, rows_as_dicts, sysref

GATE = 60  # a layer is "reached" at >= GATE
LINEAGE_DAYS = 90
WIDE_TABLE_COLS = 40
MAX_GRAPH_NODES = 80
MAX_EVIDENCE = 25
MAX_NODE_COLS = 80

LAYERS: list[dict[str, Any]] = [
    {"layer": 0, "key": "foundation", "name": "Data foundation",
     "description": "Gold modelled by business process: facts and dimensions, one identity per entity."},
    {"layer": 1, "key": "metadata", "name": "Metadata",
     "description": "Table descriptions, column comments and classification tags in Unity Catalog."},
    {"layer": 2, "key": "semantic", "name": "Semantic layer",
     "description": "Declared PK/FK, Metric Views for the critical KPIs, synonyms."},
    {"layer": 3, "key": "assets", "name": "Context-rich assets",
     "description": "Gold is what gets consumed; trusted assets certified, obsolete ones deprecated."},
    {"layer": 4, "key": "governance", "name": "Governance",
     "description": "Access through groups, raw layer out of broad reach, sensitive data masked."},
    {"layer": 5, "key": "evaluation", "name": "Evaluation & improvement",
     "description": "Accountable owners, benchmarks and feedback loops (partly manual)."},
]

# Not detectable from metadata — surfaced as a checklist the customer attests.
MANUAL_ITEMS: list[dict[str, Any]] = [
    {"id": "M0.1", "layer": 0, "title": "Entities reconciled into golden records",
     "practice": "The same entity (customer, product, supplier) has a single ID across source systems."},
    {"id": "M2.1", "layer": 2, "title": "Unity Catalog Domains for the pilot",
     "practice": "The domain's assets are grouped in a UC Domain so Genie narrows its search."},
    {"id": "M2.2", "layer": 2, "title": "Business glossary pages",
     "practice": "Each critical term has a page reviewed by its owner, pointing at the authoritative assets."},
    {"id": "M3.1", "layer": 3, "title": "Genie Agents curated for the domain",
     "practice": "Instructions, verified SQL and sample questions; requires CAN EDIT on the space to inspect."},
    {"id": "M5.1", "layer": 5, "title": "Question set with expected answers",
     "practice": "A benchmark of business questions with the expected asset and value, rerun after each change."},
    {"id": "M5.2", "layer": 5, "title": "Review cadence per domain",
     "practice": "The domain owner reviews answers, feedback and drift on a fixed cadence."},
]

RAW_HINTS = ("bronze", "raw", "landing", "staging", "stg", "silver", "prata", "plata", "bruto", "crudo", "ingest")
CURATED_HINTS = ("gold", "ouro", "oro", "curated", "curado", "mart", "serving", "consumption", "semantic", "presentation")

_FACT_RE = re.compile(r"^(fato|fact|fct|fto|f|hecho|hechos)_|_(fact|fato|fct)$", re.I)
_DIM_RE = re.compile(r"^(dim|d|dimension|dimensao|dimension)_|_(dim)$", re.I)
_KEY_RE = re.compile(r"^(id|sk|cod|codigo|cd|nk)_[a-z0-9_]+$|^[a-z0-9_]+_(id|sk|key|cod|code)$", re.I)
_PII_RE = re.compile(
    r"(e_?mail|correo|cpf|cnpj|\bdni\b|^dni|_dni|\bruc\b|^ruc|_ruc|\brut\b|^rut_|_rut$|ssn|passport|pasaporte|passaporte|"
    r"phone|telefone|telefono|celular|movil|whatsapp|address|endereco|direccion|logradouro|"
    r"birth|nascimento|nacimiento|fecha_nac|dt_nasc|full_name|nome_completo|nombre_completo|"
    r"documento|num_doc|nro_doc|rg$|^rg_|iban|card_number|tarjeta)", re.I)
_BROAD_GRANTEES = ("account users", "users", "all account users")
_MV_SOURCE_RE = re.compile(r"^\s*source\s*:\s*['\"]?([^\s'\"#]+)", re.I | re.M)


# ---------------------------------------------------------------------------
# pure helpers
# ---------------------------------------------------------------------------
def classify_schema(fq_schema: str, overrides: dict[str, str] | None = None) -> str:
    """'raw' or 'curated' for a ``catalog.schema``; overrides win, then name hints.
    Unknown names default to curated (the operator flips them in the config)."""
    ov = (overrides or {}).get(fq_schema)
    if ov in ("raw", "curated"):
        return ov
    name = fq_schema.split(".")[-1].lower()
    if any(h in name for h in CURATED_HINTS):
        return "curated"
    if any(h in name for h in RAW_HINTS):
        return "raw"
    return "curated"


def table_role(name: str, table_type: str = "") -> str:
    if (table_type or "").upper() == "METRIC_VIEW":
        return "metric"
    if _FACT_RE.search(name):
        return "fact"
    if _DIM_RE.search(name):
        return "dim"
    return "other"


def _entity_of_table(name: str) -> str:
    """dim_regiao -> regiao ; d_cliente -> cliente ; produto_dim -> produto."""
    n = name.lower()
    n = re.sub(r"^(dim|d|dimension|dimensao)_", "", n)
    n = re.sub(r"_(dim)$", "", n)
    return n


def _entity_of_key(col: str) -> str:
    c = col.lower()
    c = re.sub(r"^(id|sk|cod|codigo|cd|nk)_", "", c)
    c = re.sub(r"_(id|sk|key|cod|code)$", "", c)
    return c


def _norm_type(t: str) -> str:
    t = (t or "").upper()
    if t.startswith(("INT", "BIGINT", "SMALLINT", "TINYINT", "LONG", "SHORT")):
        return "INTEGER"
    if t.startswith(("DECIMAL", "NUMERIC")):
        return "DECIMAL"
    if t.startswith(("STRING", "VARCHAR", "CHAR")):
        return "STRING"
    return t.split("(")[0]


def _status(score: float | None) -> str:
    if score is None:
        return "na"
    if score >= 0.8:
        return "ok"
    if score >= 0.4:
        return "partial"
    return "fail"


def _check(cid: str, layer: int, title: str, practice: str, how: str, score: float | None,
           summary: str, evidence: list[dict] | None = None, fix: str | None = None) -> dict:
    ev = evidence or []
    return {
        "id": cid, "layer": layer, "title": title, "practice": practice, "how": how,
        "score": None if score is None else round(max(0.0, min(1.0, float(score))), 3),
        "status": _status(score), "summary": summary, "fix": fix,
        "evidence": ev[:MAX_EVIDENCE], "evidence_total": len(ev),
    }


def _frac(num: int, den: int) -> float | None:
    return None if den <= 0 else num / den


def reached_layer(layer_scores: dict[int, float | None]) -> int:
    """Highest layer L such that layers 0..L are all assessed and >= GATE; -1 if layer 0 is not."""
    reached = -1
    for L in range(len(LAYERS)):
        s = layer_scores.get(L)
        if s is None or s < GATE:
            break
        reached = L
    return reached


# ---------------------------------------------------------------------------
# assessment (pure)
# ---------------------------------------------------------------------------
def assess(meta: dict[str, Any], profile: TagProfile | None = None) -> dict[str, Any]:
    """Score one domain from gathered metadata. ``meta`` keys (all optional):

    schemas: list[str]                     — in-scope ``catalog.schema``
    kinds: {schema: 'raw'|'curated'}
    tables: [{fq, schema, name, type, comment, owner}]
    columns: [{fq, column, type, comment}]
    pk: {fq: [cols]} · fk: [(fq, column)]
    table_tags: [{fq, tag, value}] · column_tags: [{fq, column, tag, value}]
    privileges: [{fq, grantee, privilege}] (table or schema level; fq may be a schema)
    masks: [(fq, column)] · row_filters: [fq]
    consumers: {fq: {entity_type: n}}      — read-only consumers (lineage, 90d)
    mv_sources: {mv_fq: source_fq}
    errors: {source: message}              — sources that could not be read
    """
    profile = profile or load_tag_profile()
    errors: dict[str, str] = dict(meta.get("errors") or {})
    kinds: dict[str, str] = meta.get("kinds") or {}
    tables = [t for t in (meta.get("tables") or []) if t.get("fq")]
    by_fq = {t["fq"]: t for t in tables}
    for t in tables:
        t["kind"] = kinds.get(t.get("schema", ""), "curated")
        t["role"] = table_role(t.get("name", ""), t.get("type", ""))
    curated = [t for t in tables if t["kind"] == "curated"]
    curated_tabs = [t for t in curated if t["role"] != "metric"]
    raw = [t for t in tables if t["kind"] == "raw"]
    mvs = [t for t in tables if t["role"] == "metric"]
    facts = [t for t in curated_tabs if t["role"] == "fact"]
    dims = [t for t in curated_tabs if t["role"] == "dim"]

    cols_by_fq: dict[str, list[dict]] = {}
    for c in meta.get("columns") or []:
        cols_by_fq.setdefault(c["fq"], []).append(c)

    pk: dict[str, list[str]] = {k: [x.lower() for x in v] for k, v in (meta.get("pk") or {}).items()}
    fk = {(a, b.lower()) for a, b in (meta.get("fk") or [])}
    consumers: dict[str, dict[str, int]] = meta.get("consumers") or {}
    lineage_ok = "lineage" not in errors
    privs = meta.get("privileges") or []
    privs_ok = "privileges" not in errors
    masks = {(a, b.lower()) for a, b in (meta.get("masks") or [])}
    row_filters = set(meta.get("row_filters") or [])
    masks_ok = "masks" not in errors

    def tags_of(fq: str) -> list[tuple[str, str]]:
        return [(x["tag"], str(x.get("value") or "")) for x in (meta.get("table_tags") or []) if x["fq"] == fq]

    def has_role(fq: str, role: str) -> bool:
        return any(profile.role_of(k) == role for k, _ in tags_of(fq))

    def cert_state(fq: str) -> str | None:
        for k, v in tags_of(fq):
            if profile.role_of(k) == "certification":
                lv = v.lower()
                if lv in [x.lower() for x in profile.certified_values]:
                    return "certified"
                if lv in [x.lower() for x in profile.deprecated_values]:
                    return "deprecated"
        return None

    col_tag_index: dict[tuple[str, str], list[str]] = {}
    for x in meta.get("column_tags") or []:
        col_tag_index.setdefault((x["fq"], x["column"].lower()), []).append(x["tag"])

    def n_consumers(fq: str) -> int:
        return int(sum((consumers.get(fq) or {}).values()))

    # -- guessed PKs + inferred relationships (the "map") ---------------------
    guessed_pk: dict[str, str] = {}
    entity_owner: dict[str, str] = {}  # entity -> fq of the table that owns its key
    for t in dims + [x for x in curated_tabs if x["role"] == "other"]:
        cols = [c["column"].lower() for c in cols_by_fq.get(t["fq"], [])]
        ent = _entity_of_table(t["name"])
        cand = None
        if pk.get(t["fq"]):
            cand = pk[t["fq"]][0]
        else:
            for c in cols:
                if _KEY_RE.match(c) and _entity_of_key(c) == ent:
                    cand = c
                    break
        if cand and t["role"] == "dim":
            guessed_pk[t["fq"]] = cand
            entity_owner.setdefault(_entity_of_key(cand), t["fq"])

    edges: list[dict] = []
    for t in curated_tabs:
        for c in cols_by_fq.get(t["fq"], []):
            col = c["column"].lower()
            if not _KEY_RE.match(col):
                continue
            owner = entity_owner.get(_entity_of_key(col))
            if owner and owner != t["fq"]:
                edges.append({"from": t["fq"], "to": owner, "column": col,
                              "declared": (t["fq"], col) in fk, "kind": "fk"})
    for mv_fq, src in (meta.get("mv_sources") or {}).items():
        edges.append({"from": mv_fq, "to": src, "column": "source", "declared": True, "kind": "mv"})

    checks: list[dict] = []

    # ======================= Layer 0 — foundation ===========================
    if not raw:
        checks.append(_check("L0.1", 0, "Agents consume the curated layer, not raw",
                             "Expose a deliberate gold surface to agents, not a data dump.",
                             "Include the domain's bronze/silver schemas in scope to measure raw exposure.",
                             None, "No raw/intermediate schema in scope."))
    elif not lineage_ok:
        checks.append(_check("L0.1", 0, "Agents consume the curated layer, not raw",
                             "Expose a deliberate gold surface to agents, not a data dump.",
                             "Grant the scan identity SELECT on system.access.table_lineage.",
                             None, f"Lineage not readable: {errors.get('lineage', '')[:120]}"))
    else:
        hit = [t for t in raw if n_consumers(t["fq"]) > 0]
        ev = [{"object": t["fq"], "detail": ", ".join(f"{k}: {v}" for k, v in (consumers.get(t["fq"]) or {}).items())}
              for t in hit]
        checks.append(_check("L0.1", 0, "Agents consume the curated layer, not raw",
                             "Expose a deliberate gold surface to agents, not a data dump.",
                             "Point dashboards, queries and Genie at gold and deprecate the raw tables they read.",
                             1 - len(hit) / len(raw),
                             f"{len(hit)} of {len(raw)} raw/intermediate table(s) read by end consumers in {LINEAGE_DAYS} days.",
                             ev, fix="deprecate_raw"))

    patterned = [t for t in curated_tabs if t["role"] in ("fact", "dim")]
    checks.append(_check("L0.2", 0, "Facts and dimensions identifiable in gold",
                         "Facts with a clear grain and conformed, reusable dimensions (star or hybrid).",
                         "Name-based heuristic (fact_/fato_/dim_...). If you use another convention, document the grain in the table comment.",
                         _frac(len(patterned), len(curated_tabs)),
                         f"{len(patterned)} of {len(curated_tabs)} curated table(s) follow a fact/dimension pattern.",
                         [{"object": t["fq"], "detail": "name does not indicate fact or dimension"}
                          for t in curated_tabs if t["role"] == "other"]))

    key_types: dict[str, dict[str, list[str]]] = {}
    for t in curated_tabs:
        for c in cols_by_fq.get(t["fq"], []):
            col = c["column"].lower()
            if _KEY_RE.match(col):
                key_types.setdefault(col, {}).setdefault(_norm_type(c.get("type", "")), []).append(t["fq"])
    shared = {k: v for k, v in key_types.items() if sum(len(x) for x in v.values()) >= 2}
    bad = {k: v for k, v in shared.items() if len(v) > 1}
    checks.append(_check("L0.3", 0, "One identity per entity",
                         "Reconcile the same entity across sources: one ID, one type.",
                         "Standardize the key type in gold (e.g. customer_id always BIGINT) and reconcile sources before the join.",
                         None if not shared else 1 - len(bad) / len(shared),
                         (f"{len(bad)} of {len(shared)} key(s) shared across tables have different types."
                          if shared else "No key column shared across curated tables."),
                         [{"object": k, "detail": "; ".join(f"{ty} in {', '.join(sorted(fqs))}" for ty, fqs in v.items())}
                          for k, v in bad.items()]))

    wide = [t for t in curated_tabs if len(cols_by_fq.get(t["fq"], [])) > WIDE_TABLE_COLS]
    wide_doc = [t for t in wide if (t.get("comment") or "").strip()]
    checks.append(_check("L0.4", 0, "Wide tables have a documented grain",
                         "A wide consolidated table needs its grain and purpose stated, or agents guess.",
                         "Describe grain, keys and intended use in the table comment; consider splitting into fact + dims.",
                         1.0 if not wide else len(wide_doc) / len(wide),
                         (f"{len(wide_doc)} of {len(wide)} wide table(s) (>{WIDE_TABLE_COLS} columns) documented."
                          if wide else f"No curated table wider than {WIDE_TABLE_COLS} columns."),
                         [{"object": t["fq"], "detail": f"{len(cols_by_fq.get(t['fq'], []))} columns, no comment"}
                          for t in wide if t not in wide_doc], fix="comments"))

    # ======================= Layer 1 — metadata =============================
    described = [t for t in curated if (t.get("comment") or "").strip()]
    checks.append(_check("L1.1", 1, "Curated tables have a description",
                         "Genie reads the table comment to decide which asset answers a question.",
                         "Write a business description (what, grain, owner) for every gold table; AI drafts can seed it.",
                         _frac(len(described), len(curated)),
                         f"{len(described)} of {len(curated)} curated table(s)/view(s) described.",
                         [{"object": t["fq"], "detail": "no table comment"} for t in curated if t not in described],
                         fix="comments"))

    ccols = [c for t in curated for c in cols_by_fq.get(t["fq"], [])]
    ccomm = [c for c in ccols if (c.get("comment") or "").strip()]
    worst = sorted(curated, key=lambda t: sum(1 for c in cols_by_fq.get(t["fq"], []) if not (c.get("comment") or "").strip()),
                   reverse=True)
    checks.append(_check("L1.2", 1, "Columns have comments",
                         "Column comments carry units, codes and business meaning Genie cannot infer.",
                         "Comment at least keys, measures and coded columns; start with the most-consumed tables.",
                         _frac(len(ccomm), len(ccols)),
                         f"{len(ccomm)} of {len(ccols)} curated column(s) commented.",
                         [{"object": t["fq"], "detail": f"{sum(1 for c in cols_by_fq.get(t['fq'], []) if not (c.get('comment') or '').strip())} column(s) without comment"}
                          for t in worst if any(not (c.get('comment') or '').strip() for c in cols_by_fq.get(t['fq'], []))],
                         fix="comments"))

    if "table_tags" in errors:
        checks.append(_check("L1.3", 1, "Curated tables classified by domain tag",
                             "A domain tag lets Genie and people scope the search to the business area.",
                             "Grant SELECT on information_schema.table_tags.", None,
                             f"Tags not readable: {errors['table_tags'][:120]}"))
    else:
        dtag = [t for t in curated_tabs if has_role(t["fq"], "domain")]
        checks.append(_check("L1.3", 1, "Curated tables classified by domain tag",
                             "A domain tag lets Genie and people scope the search to the business area.",
                             "Apply a governed domain tag (Tag Profile role 'domain') to the gold tables.",
                             _frac(len(dtag), len(curated_tabs)),
                             f"{len(dtag)} of {len(curated_tabs)} curated table(s) carry a domain tag.",
                             [{"object": t["fq"], "detail": "no domain tag"} for t in curated_tabs if t not in dtag],
                             fix="tags_domain"))

    pii_cols = [(t["fq"], c["column"].lower()) for t in tables for c in cols_by_fq.get(t["fq"], [])
                if _PII_RE.search(c["column"])]
    if "column_tags" in errors:
        checks.append(_check("L1.4", 1, "Sensitive data classified with a tag",
                             "Classified columns drive masking, ABAC and what Genie may reveal.",
                             "Grant SELECT on information_schema.column_tags.", None,
                             f"Column tags not readable: {errors['column_tags'][:120]}"))
    else:
        tagged = [p for p in pii_cols if any(profile.role_of(tg) == "sensitivity" for tg in col_tag_index.get(p, []))]
        checks.append(_check("L1.4", 1, "Sensitive data classified with a tag",
                             "Classified columns drive masking, ABAC and what Genie may reveal.",
                             "Run Data Classification or tag the columns with the sensitivity role.",
                             None if not pii_cols else len(tagged) / len(pii_cols),
                             (f"{len(tagged)} of {len(pii_cols)} likely-sensitive column(s) carry a sensitivity tag."
                              if pii_cols else "No likely-sensitive column found by name."),
                             [{"object": f"{a}.{b}", "detail": "looks sensitive, no sensitivity tag"}
                              for a, b in pii_cols if (a, b) not in tagged], fix="tags_pii"))

    # ======================= Layer 2 — semantic =============================
    if "constraints" in errors:
        checks.append(_check("L2.1", 2, "Primary key declared on dimensions", "", "Grant SELECT on information_schema.table_constraints.",
                             None, f"Constraints not readable: {errors['constraints'][:120]}"))
        checks.append(_check("L2.2", 2, "Relationships (FK) declared", "", "Grant SELECT on information_schema.key_column_usage.",
                             None, f"Constraints not readable: {errors['constraints'][:120]}"))
    else:
        with_pk = [t for t in dims if pk.get(t["fq"])]
        checks.append(_check("L2.1", 2, "Primary key declared on dimensions",
                             "Declared keys tell Genie the grain of each entity and make joins safe.",
                             "ALTER TABLE ... ADD CONSTRAINT ... PRIMARY KEY (...) RELY on each dimension.",
                             _frac(len(with_pk), len(dims)),
                             f"{len(with_pk)} of {len(dims)} dimension(s) declare a primary key.",
                             [{"object": t["fq"], "detail": f"suggested PK: {guessed_pk.get(t['fq'], '?')}"}
                              for t in dims if t not in with_pk], fix="pk"))
        fk_edges = [e for e in edges if e["kind"] == "fk"]
        decl = [e for e in fk_edges if e["declared"]]
        checks.append(_check("L2.2", 2, "Relationships (FK) declared",
                             "Declared FKs let Genie join facts to dimensions without guessing.",
                             "ALTER TABLE <fact> ADD CONSTRAINT ... FOREIGN KEY (<col>) REFERENCES <dim>.",
                             None if not fk_edges else len(decl) / len(fk_edges),
                             (f"{len(decl)} of {len(fk_edges)} likely relationship(s) declared as FK."
                              if fk_edges else "No relationship inferred between curated tables."),
                             [{"object": f"{e['from']}.{e['column']}", "detail": f"→ {e['to']} (not declared)"}
                              for e in fk_edges if not e["declared"]], fix="fk"))

    mv_src = set((meta.get("mv_sources") or {}).values())
    facts_mv = [t for t in facts if t["fq"] in mv_src]
    checks.append(_check("L2.3", 2, "Critical KPIs defined in Metric Views",
                         "Metric Views are the governed KPI definitions Genie Ontology builds on.",
                         "Create a Metric View over each fact with the KPIs the business reports.",
                         (len(facts_mv) / len(facts)) if facts else (None if not curated_tabs else (1.0 if mvs else 0.0)),
                         (f"{len(facts_mv)} of {len(facts)} fact table(s) have a Metric View on top; {len(mvs)} Metric View(s) in scope."
                          if facts else f"No fact table identified by name; {len(mvs)} Metric View(s) in scope."),
                         [{"object": t["fq"], "detail": "no Metric View sources this fact"} for t in facts if t not in facts_mv],
                         fix="metric_view"))
    defs: dict[str, str] = meta.get("mv_definitions") or {}
    rich = [m for m in mvs if ("synonyms" in (defs.get(m["fq"]) or "").lower()) or (m.get("comment") or "").strip()]
    checks.append(_check("L2.4", 2, "Metric Views carry metadata for agents",
                         "Descriptions and synonyms on measures/dimensions are how agents map business words to KPIs.",
                         "Add comment and synonyms to the Metric View's dimensions and measures.",
                         None if not mvs else len(rich) / len(mvs),
                         (f"{len(rich)} of {len(mvs)} Metric View(s) have a comment or synonyms."
                          if mvs else "No Metric View in scope."),
                         [{"object": m["fq"], "detail": "no comment / synonyms"} for m in mvs if m not in rich],
                         fix="mv_synonyms"))

    # ======================= Layer 3 — assets ===============================
    if not lineage_ok:
        checks.append(_check("L3.1", 3, "Curated layer is what gets used", "", "Grant SELECT on system.access.table_lineage.",
                             None, f"Lineage not readable: {errors.get('lineage', '')[:120]}"))
    else:
        used = [t for t in curated if n_consumers(t["fq"]) > 0]
        checks.append(_check("L3.1", 3, "Curated layer is what gets used",
                             "Dashboards, queries and agents built on gold become the context Genie learns from.",
                             "Rebuild or repoint popular assets on gold; retire unused gold tables.",
                             _frac(len(used), len(curated)),
                             f"{len(used)} of {len(curated)} curated asset(s) read by end consumers in {LINEAGE_DAYS} days.",
                             [{"object": t["fq"], "detail": "no end consumer in the window"} for t in curated if t not in used]))
    if "table_tags" not in errors:
        cert = [t for t in curated if cert_state(t["fq"]) == "certified"]
        checks.append(_check("L3.2", 3, "Trusted assets certified",
                             "Certification tells users and Genie which asset is authoritative.",
                             "Set system.certification_status = certified on the canonical gold tables and Metric Views.",
                             _frac(len(cert), len(curated)),
                             f"{len(cert)} of {len(curated)} curated asset(s) certified.",
                             [{"object": t["fq"], "detail": "not certified"} for t in curated if t not in cert],
                             fix="certify"))
        depr = [t for t in tables if cert_state(t["fq"]) == "deprecated"]
        depr_used = [t for t in depr if lineage_ok and n_consumers(t["fq"]) > 0]
        checks.append(_check("L3.3", 3, "Deprecated assets are no longer consumed",
                             "Deprecation only helps if consumers move off the asset.",
                             "Repoint the remaining consumers, then drop or archive the deprecated table.",
                             1.0 if not depr else 1 - len(depr_used) / len(depr),
                             (f"{len(depr_used)} of {len(depr)} deprecated asset(s) still consumed."
                              if depr else "No deprecated asset in scope."),
                             [{"object": t["fq"], "detail": f"{n_consumers(t['fq'])} consumer(s)"} for t in depr_used]))

    # ======================= Layer 4 — governance ===========================
    if not privs_ok:
        for cid, title in (("L4.1", "Access granted to groups, not people"),
                           ("L4.2", "Raw layer out of broad reach")):
            checks.append(_check(cid, 4, title, "", "Grant SELECT on information_schema.table_privileges / schema_privileges.",
                                 None, f"Privileges not readable: {errors['privileges'][:120]}"))
    else:
        grants = [p for p in privs if p.get("grantee")]
        to_users = [p for p in grants if "@" in str(p["grantee"])]
        checks.append(_check("L4.1", 4, "Access granted to groups, not people",
                             "Group grants keep access reviewable and survive people changes.",
                             "Replace user grants with grants to account groups.",
                             None if not grants else 1 - len(to_users) / len(grants),
                             (f"{len(to_users)} of {len(grants)} grant(s) go to individual users." if grants
                              else "No explicit grant found on the domain's objects."),
                             [{"object": p["fq"], "detail": f"{p.get('privilege')} → {p['grantee']}"} for p in to_users]))
        def _broad(p: dict) -> bool:
            return (str(p["grantee"]).lower() in _BROAD_GRANTEES
                    and str(p.get("privilege", "")).upper() in ("SELECT", "ALL PRIVILEGES"))
        broad_objs = {p["fq"]: p for p in grants if _broad(p)}
        exposed = [t for t in raw if t["fq"] in broad_objs or t.get("schema") in broad_objs]
        checks.append(_check("L4.2", 4, "Raw layer out of broad reach",
                             "If everyone can read bronze, Genie One can answer from it.",
                             "REVOKE SELECT on the raw schemas from broad groups; grant to engineering groups only.",
                             None if not raw else 1 - len(exposed) / len(raw),
                             (f"{len(exposed)} of {len(raw)} raw table(s) readable by a broad group (table or schema grant)."
                              if raw else "No raw schema in scope."),
                             [{"object": t["fq"], "detail": "via " + ("table" if t["fq"] in broad_objs else "schema") + " grant → "
                               + str((broad_objs.get(t["fq"]) or broad_objs.get(t.get("schema")))["grantee"])} for t in exposed],
                             fix="revoke_broad"))
    if not pii_cols:
        checks.append(_check("L4.3", 4, "Sensitive data masked or filtered", "", "", None,
                             "No likely-sensitive column found by name."))
    elif not masks_ok:
        checks.append(_check("L4.3", 4, "Sensitive data masked or filtered", "",
                             "Grant SELECT on information_schema.column_masks / row_filters.", None,
                             f"Masks not readable: {errors['masks'][:120]}"))
    else:
        prot = [p for p in pii_cols if p in masks or p[0] in row_filters]
        checks.append(_check("L4.3", 4, "Sensitive data masked or filtered",
                             "Masks and row filters apply to every consumer, Genie included.",
                             "Attach a column mask (or ABAC policy by sensitivity tag) to the sensitive columns.",
                             len(prot) / len(pii_cols),
                             f"{len(prot)} of {len(pii_cols)} likely-sensitive column(s) masked or row-filtered.",
                             [{"object": f"{a}.{b}", "detail": "no mask / row filter"} for a, b in pii_cols if (a, b) not in prot],
                             fix="mask"))

    # ======================= Layer 5 — evaluation ===========================
    owned = [t for t in curated if t.get("owner")]
    grp = [t for t in owned if "@" not in str(t["owner"])]
    checks.append(_check("L5.1", 5, "Owners defined by group",
                         "A group owner is an accountable team that reviews answers and drift.",
                         "ALTER TABLE ... OWNER TO `<domain data team group>`.",
                         _frac(len(grp), len(owned)),
                         f"{len(grp)} of {len(owned)} curated asset(s) owned by a group.",
                         [{"object": t["fq"], "detail": f"owner {t['owner']}"} for t in owned if t not in grp],
                         fix="owner_group"))
    has_owner_tag = [t for t in curated if has_role(t["fq"], "owner")] if "table_tags" not in errors else []
    if "table_tags" not in errors:
        checks.append(_check("L5.2", 5, "Business steward named",
                             "Besides the technical owner, a business steward answers for meaning and quality.",
                             "Tag the gold tables with the steward (Tag Profile role 'owner').",
                             _frac(len(has_owner_tag), len(curated)),
                             f"{len(has_owner_tag)} of {len(curated)} curated asset(s) name a steward tag.",
                             [{"object": t["fq"], "detail": "no steward tag"} for t in curated if t not in has_owner_tag]))

    # -- layers / overall / ladder ------------------------------------------
    layers_out: list[dict] = []
    layer_scores: dict[int, float | None] = {}
    for L in LAYERS:
        cs = [c for c in checks if c["layer"] == L["layer"]]
        av = [c["score"] for c in cs if c["score"] is not None]
        sc = None if not av else round(100 * sum(av) / len(av))
        layer_scores[L["layer"]] = sc
        layers_out.append({**L, "score": sc, "checks": len(cs), "assessed": len(av),
                           "failing": sum(1 for c in cs if c["status"] in ("fail", "partial"))})
    assessed = [s for s in layer_scores.values() if s is not None]
    overall = round(sum(assessed) / len(assessed)) if assessed else 0
    reached = reached_layer(layer_scores)
    nxt = next((L for L in LAYERS if (layer_scores.get(L["layer"]) or 0) < GATE), None)
    if nxt is None:
        guidance = "Every layer is at or above the gate: validate answers with a question set and widen to the next domain."
    else:
        worst_checks = sorted([c for c in checks if c["layer"] == nxt["layer"] and c["score"] is not None],
                              key=lambda c: c["score"])[:2]
        tips = "; ".join(c["title"] for c in worst_checks)
        guidance = (f"Start at layer {nxt['layer']} · {nxt['name']}" + (f": {tips}." if tips else "."))

    # -- deterministic fixes (SQL drafts; Compass never executes them) --------
    domain_name = str(meta.get("domain") or "")
    ctx = {
        "domain": domain_name, "profile": profile, "pk": pk, "guessed_pk": guessed_pk, "edges": edges,
        "pii_cols": pii_cols, "masks": masks, "row_filters": row_filters, "raw": raw, "curated": curated,
        "curated_tabs": curated_tabs, "dims": dims, "privileges": privs if privs_ok else [], "kinds": kinds,
        "cert_state": cert_state, "has_role": has_role, "n_consumers": n_consumers, "lineage_ok": lineage_ok,
        "col_tag_index": col_tag_index,
    }
    for c in checks:
        c["fixes"] = build_fixes(c, ctx) if c["status"] in ("fail", "partial") and c.get("fix") else []

    # -- graph ---------------------------------------------------------------
    pii_by_fq: dict[str, int] = {}
    for a, _ in pii_cols:
        pii_by_fq[a] = pii_by_fq.get(a, 0) + 1
    nodes = [{
        "id": t["fq"], "name": t["name"], "schema": t.get("schema", ""), "kind": t["kind"], "role": t["role"],
        "type": t.get("type", ""), "columns": len(cols_by_fq.get(t["fq"], [])),
        "described": bool((t.get("comment") or "").strip()), "pk": bool(pk.get(t["fq"])),
        "certified": cert_state(t["fq"]) == "certified", "deprecated": cert_state(t["fq"]) == "deprecated",
        "pii": pii_by_fq.get(t["fq"], 0), "consumers": n_consumers(t["fq"]) if lineage_ok else None,
        "comment": (t.get("comment") or "")[:400],
        # Column list (name, type, current comment) for the in-app AI drafts of
        # descriptions and Metric Views — the app SP cannot read information_schema.
        "cols": [{"n": c["column"], "t": c.get("type", ""), "c": (c.get("comment") or "")[:200]}
                 for c in cols_by_fq.get(t["fq"], [])[:MAX_NODE_COLS]] if t["kind"] == "curated" else [],
    } for t in tables][:MAX_GRAPH_NODES]
    keep = {n["id"] for n in nodes}
    graph_edges = [e for e in edges if e["from"] in keep and e["to"] in keep]

    inventory = {"tables": len(tables), "curated": len(curated), "raw": len(raw), "columns": sum(len(v) for v in cols_by_fq.values()),
                 "metric_views": len(mvs), "facts": len(facts), "dims": len(dims),
                 "certified": sum(1 for t in tables if cert_state(t["fq"]) == "certified"),
                 "relationships": sum(1 for e in edges if e["kind"] == "fk"),
                 "undeclared_relationships": sum(1 for e in edges if e["kind"] == "fk" and not e["declared"])}
    return {"overall": overall, "reached_layer": reached, "guidance": guidance, "layers": layers_out,
            "checks": checks, "manual": MANUAL_ITEMS, "graph": {"nodes": nodes, "edges": graph_edges},
            "inventory": inventory, "errors": errors}


# ---------------------------------------------------------------------------
# fixes — SQL drafts per failing check (pure). Each fix is one reviewable unit
# (usually one table): {target, title, code, rollback, blast_radius, confidence, note}.
# They become ProposedChanges in the app; a human runs them. AI-drafted kinds
# (comments, metric_view, mv_synonyms) are produced in the app, not here.
# ---------------------------------------------------------------------------
AI_FIX_KINDS = ("comments", "metric_view", "mv_synonyms")
MAX_FIXES = 25


def qi(fq: str) -> str:
    """`a`.`b`.`c` with backtick escaping."""
    return ".".join("`" + p.replace("`", "``") + "`" for p in fq.split("."))


def sql_str(v: str) -> str:
    return "'" + str(v).replace("\\", "\\\\").replace("'", "\\'") + "'"


def slug(v: str) -> str:
    s = re.sub(r"[^a-z0-9]+", "_", (v or "").lower().encode("ascii", "ignore").decode()).strip("_")
    return s or "domain"


def _cname(*parts: str) -> str:
    return slug("_".join(parts))[:120]


def _role_key(prof: TagProfile, role: str) -> str:
    """Canonical tag key for a role: the role name itself when the profile lists it, else its first key."""
    keys = prof.keys.get(role) or []
    return role if role in keys or not keys else keys[0]


def _fix(target: str, title: str, code: str, rollback: str, blast: str, confidence: str = "MEDIUM", note: str = "") -> dict:
    return {"target": target, "title": title, "code": code, "rollback": rollback, "blast_radius": blast,
            "confidence": confidence, "note": note}


def build_fixes(check: dict, ctx: dict) -> list[dict]:
    kind = check.get("fix")
    if not kind or kind in AI_FIX_KINDS:
        return []
    prof: TagProfile = ctx["profile"]
    out: list[dict] = []
    if kind == "pk":
        for t in ctx["dims"]:
            if ctx["pk"].get(t["fq"]) or not ctx["guessed_pk"].get(t["fq"]):
                continue
            col = ctx["guessed_pk"][t["fq"]]
            cn = _cname(t["name"], "pk")
            out.append(_fix(t["fq"], f"Declare the primary key of {t['name']} ({col})",
                            f"ALTER TABLE {qi(t['fq'])} ALTER COLUMN `{col}` SET NOT NULL;\n"
                            f"ALTER TABLE {qi(t['fq'])} ADD CONSTRAINT `{cn}` PRIMARY KEY (`{col}`) RELY;",
                            f"ALTER TABLE {qi(t['fq'])} DROP CONSTRAINT `{cn}`;\n"
                            f"ALTER TABLE {qi(t['fq'])} ALTER COLUMN `{col}` DROP NOT NULL;",
                            "Low — constraint metadata; SET NOT NULL fails if the column has NULLs",
                            "MEDIUM", "RELY lets the optimizer and Genie trust the key; verify uniqueness first."))
    elif kind == "fk":
        by_from: dict[str, list[dict]] = {}
        for e in ctx["edges"]:
            if e["kind"] == "fk" and not e["declared"]:
                by_from.setdefault(e["from"], []).append(e)
        for src, es in by_from.items():
            code, rb, notes = [], [], []
            for e in es:
                dim_pk = (ctx["pk"].get(e["to"]) or [None])[0] or ctx["guessed_pk"].get(e["to"]) or e["column"]
                cn = _cname(src.split(".")[-1], e["column"], "fk")
                code.append(f"ALTER TABLE {qi(src)} ADD CONSTRAINT `{cn}` FOREIGN KEY (`{e['column']}`) "
                            f"REFERENCES {qi(e['to'])} (`{dim_pk}`);")
                rb.append(f"ALTER TABLE {qi(src)} DROP CONSTRAINT `{cn}`;")
                if not ctx["pk"].get(e["to"]):
                    notes.append(f"{e['to'].split('.')[-1]} needs its PK first (L2.1)")
            out.append(_fix(src, f"Declare {len(es)} foreign key(s) on {src.split('.')[-1]}", "\n".join(code), "\n".join(rb),
                            "Low — informational constraints, not enforced", "MEDIUM",
                            "; ".join(sorted(set(notes))) or "Types must match the referenced key (see L0.3)."))
    elif kind == "deprecate_raw":
        for t in ctx["raw"]:
            if ctx["lineage_ok"] and ctx["n_consumers"](t["fq"]) > 0:
                out.append(_fix(t["fq"], f"Mark raw table {t['name']} as deprecated for consumers",
                                f"ALTER TABLE {qi(t['fq'])} SET TAGS ('system.certification_status' = 'deprecated');",
                                f"ALTER TABLE {qi(t['fq'])} UNSET TAGS ('system.certification_status');",
                                "Medium — consumers see a deprecation warning; repoint them to gold first", "MEDIUM",
                                f"{ctx['n_consumers'](t['fq'])} end consumer(s) still read it."))
    elif kind == "certify":
        for t in ctx["curated"]:
            if ctx["cert_state"](t["fq"]) is None and (not ctx["lineage_ok"] or ctx["n_consumers"](t["fq"]) > 0):
                out.append(_fix(t["fq"], f"Certify {t['name']} as the authoritative asset",
                                f"ALTER TABLE {qi(t['fq'])} SET TAGS ('system.certification_status' = 'certified');",
                                f"ALTER TABLE {qi(t['fq'])} UNSET TAGS ('system.certification_status');",
                                "Low — metadata only", "LOW",
                                "Only certify what the domain owner vouches for; consumed gold tables are listed first."))
    elif kind == "tags_domain":
        key = _role_key(prof, "domain")
        val = slug(ctx["domain"])
        for t in ctx["curated_tabs"]:
            if not ctx["has_role"](t["fq"], "domain"):
                out.append(_fix(t["fq"], f"Tag {t['name']} with {key} = {val}",
                                f"ALTER TABLE {qi(t['fq'])} SET TAGS ({sql_str(key)} = {sql_str(val)});",
                                f"ALTER TABLE {qi(t['fq'])} UNSET TAGS ({sql_str(key)});",
                                "Low — metadata only", "HIGH",
                                "If the tag is governed, the value must be in its allowed list."))
    elif kind == "tags_pii":
        key = _role_key(prof, "sensitivity")
        by_t: dict[str, list[str]] = {}
        for a, b in ctx["pii_cols"]:
            if not any(prof.role_of(tg) == "sensitivity" for tg in ctx["col_tag_index"].get((a, b), [])):
                by_t.setdefault(a, []).append(b)
        for fq, cols in by_t.items():
            out.append(_fix(fq, f"Classify {len(cols)} sensitive column(s) of {fq.split('.')[-1]}",
                            "\n".join(f"ALTER TABLE {qi(fq)} ALTER COLUMN `{c}` SET TAGS ({sql_str(key)} = 'pii');" for c in cols),
                            "\n".join(f"ALTER TABLE {qi(fq)} ALTER COLUMN `{c}` UNSET TAGS ({sql_str(key)});" for c in cols),
                            "Low — metadata only; may trigger ABAC policies bound to the tag", "MEDIUM",
                            "Name-based detection — confirm each column, or run Data Classification instead."))
    elif kind == "mask":
        by_t = {}
        for a, b in ctx["pii_cols"]:
            if (a, b) not in ctx["masks"] and a not in ctx["row_filters"]:
                by_t.setdefault(a, []).append(b)
        for fq, cols in by_t.items():
            cat, sch, _ = fq.split(".")
            fn = f"{cat}.{sch}.mask_pii"
            code = (f"-- 1) once per schema: a mask that reveals the value only to an authorized group\n"
                    f"CREATE FUNCTION IF NOT EXISTS {qi(fn)}(v STRING) RETURNS STRING\n"
                    f"  RETURN CASE WHEN is_account_group_member('<pii_readers>') THEN v ELSE '***' END;\n"
                    + "\n".join(f"ALTER TABLE {qi(fq)} ALTER COLUMN `{c}` SET MASK {qi(fn)};" for c in cols))
            out.append(_fix(fq, f"Mask {len(cols)} sensitive column(s) of {fq.split('.')[-1]}", code,
                            "\n".join(f"ALTER TABLE {qi(fq)} ALTER COLUMN `{c}` DROP MASK;" for c in cols),
                            "High — every consumer outside the group (Genie included) sees '***'", "LOW",
                            "Replace <pii_readers> with the real group; masks apply to STRING columns as written. "
                            "At scale prefer one ABAC policy bound to the sensitivity tag."))
    elif kind == "revoke_broad":
        for p in ctx["privileges"]:
            fq = p["fq"]
            is_raw = (fq in ctx["kinds"] and ctx["kinds"][fq] == "raw") or any(t["fq"] == fq for t in ctx["raw"])
            if (is_raw and str(p["grantee"]).lower() in _BROAD_GRANTEES
                    and str(p.get("privilege", "")).upper() in ("SELECT", "ALL PRIVILEGES")):
                on = "SCHEMA" if fq.count(".") == 1 else "TABLE"
                priv = str(p.get("privilege")).upper()
                out.append(_fix(fq, f"Revoke {priv} on raw {on.lower()} {fq.split('.')[-1]} from {p['grantee']}",
                                f"REVOKE {priv} ON {on} {qi(fq)} FROM `{p['grantee']}`;\n"
                                f"-- then: GRANT SELECT ON {on} {qi(fq)} TO `<data_engineering>`;",
                                f"GRANT {priv} ON {on} {qi(fq)} TO `{p['grantee']}`;",
                                "High — anyone relying on the broad grant loses access", "MEDIUM",
                                "Check lineage for readers outside engineering before revoking."))
    elif kind == "owner_group":
        for t in ctx["curated"]:
            if t.get("owner") and "@" in str(t["owner"]):
                out.append(_fix(t["fq"], f"Transfer ownership of {t['name']} to the domain team",
                                f"ALTER TABLE {qi(t['fq'])} OWNER TO `<{slug(ctx['domain'])}_data_team>`;",
                                f"ALTER TABLE {qi(t['fq'])} OWNER TO `{t['owner']}`;",
                                "Medium — the new owner controls grants and schema changes", "MEDIUM",
                                f"Current owner {t['owner']}; replace the placeholder with the team's account group."))
    return out[:MAX_FIXES]


# ---------------------------------------------------------------------------
# collector (Spark)
# ---------------------------------------------------------------------------
def parse_domains(raw: str | list | None) -> list[dict[str, Any]]:
    """``[{"name": "Ventas", "schemas": ["cat.bronze", "cat.gold"], "overrides": {"cat.x": "raw"}}]``.
    Accepts a JSON string or a list; drops malformed entries."""
    if not raw:
        return []
    try:
        doc = json.loads(raw) if isinstance(raw, str) else raw
    except Exception:
        return []
    if isinstance(doc, dict):
        doc = [doc]
    out = []
    for d in doc or []:
        if not isinstance(d, dict):
            continue
        schemas = [str(s).strip() for s in (d.get("schemas") or []) if str(s).strip().count(".") == 1]
        if not schemas:
            continue
        out.append({"name": str(d.get("name") or schemas[0]).strip(), "schemas": schemas,
                    "overrides": {k: v for k, v in (d.get("overrides") or {}).items() if v in ("raw", "curated")}})
    return out


def _lit(v: str) -> str:
    return "'" + str(v).replace("\\", "\\\\").replace("'", "\\'") + "'"


def _in(vals) -> str:
    return ", ".join(_lit(v) for v in vals) or "''"


class DomainReadinessCollector:
    domain = "genie_readiness"

    def __init__(self, domains: list[dict[str, Any]], workspace_id: str, scan_id: str = "live",
                 workspace_name: str = "", profile: TagProfile | None = None):
        self.domains = domains
        self.workspace_id = str(workspace_id or "")
        self.workspace_name = workspace_name
        self.scan_id = scan_id
        self.profile = profile or load_tag_profile()

    # -- gathering -----------------------------------------------------------
    def _expand(self, spark: SparkLike, schemas: list[str]) -> list[str]:
        out: list[str] = []
        for s in schemas:
            cat, sch = s.split(".", 1)
            if sch != "*":
                out.append(s)
                continue
            try:
                rows = rows_as_dicts(spark, f"SELECT schema_name AS s FROM {sysref('information_schema.schemata')} "
                                            f"WHERE catalog_name = {_lit(cat)} AND schema_name <> 'information_schema'")
                out += [f"{cat}.{r['s']}" for r in rows]
            except Exception:
                pass
        return sorted(set(out))

    def gather(self, spark: SparkLike, schemas: list[str], overrides: dict[str, str]) -> dict[str, Any]:
        cats = sorted({s.split(".")[0] for s in schemas})
        sch_in = _in(schemas)
        cat_in = _in(cats)
        w_tab = f"table_catalog IN ({cat_in}) AND concat(table_catalog, '.', table_schema) IN ({sch_in})"
        w_tag = f"catalog_name IN ({cat_in}) AND concat(catalog_name, '.', schema_name) IN ({sch_in})"
        meta: dict[str, Any] = {"schemas": schemas, "kinds": {s: classify_schema(s, overrides) for s in schemas},
                                "errors": {}}

        def q(name: str, sql: str) -> list[dict]:
            try:
                return rows_as_dicts(spark, sql)
            except Exception as e:
                meta["errors"][name] = str(e)[:300]
                return []

        meta["tables"] = [{"fq": f"{r['c']}.{r['s']}.{r['t']}", "schema": f"{r['c']}.{r['s']}", "name": r["t"],
                           "type": r.get("ty") or "", "comment": r.get("cm"), "owner": r.get("ow")}
                          for r in q("tables", f"SELECT table_catalog c, table_schema s, table_name t, table_type ty, "
                                               f"comment cm, table_owner ow FROM {sysref('information_schema.tables')} WHERE {w_tab}")]
        if "tables" in meta["errors"]:
            return meta
        meta["columns"] = [{"fq": f"{r['c']}.{r['s']}.{r['t']}", "column": r["col"], "type": r.get("ty") or "",
                            "comment": r.get("cm")}
                           for r in q("columns", f"SELECT table_catalog c, table_schema s, table_name t, column_name col, "
                                                 f"data_type ty, comment cm FROM {sysref('information_schema.columns')} WHERE {w_tab}")]
        pk: dict[str, list[str]] = {}
        fk: list[tuple[str, str]] = []
        for r in q("constraints", f"SELECT k.table_catalog c, k.table_schema s, k.table_name t, k.column_name col, "
                                  f"tc.constraint_type ty FROM {sysref('information_schema.key_column_usage')} k "
                                  f"JOIN {sysref('information_schema.table_constraints')} tc "
                                  f"ON k.constraint_catalog = tc.constraint_catalog AND k.constraint_schema = tc.constraint_schema "
                                  f"AND k.constraint_name = tc.constraint_name "
                                  f"WHERE k.table_catalog IN ({cat_in}) "
                                  f"AND concat(k.table_catalog, '.', k.table_schema) IN ({sch_in})"):
            fq = f"{r['c']}.{r['s']}.{r['t']}"
            if str(r.get("ty", "")).upper().startswith("PRIMARY"):
                pk.setdefault(fq, []).append(r["col"])
            elif str(r.get("ty", "")).upper().startswith("FOREIGN"):
                fk.append((fq, r["col"]))
        meta["pk"], meta["fk"] = pk, fk
        meta["table_tags"] = [{"fq": f"{r['c']}.{r['s']}.{r['t']}", "tag": r["k"], "value": r.get("v")}
                              for r in q("table_tags", f"SELECT catalog_name c, schema_name s, table_name t, tag_name k, "
                                                       f"tag_value v FROM {sysref('information_schema.table_tags')} WHERE {w_tag}")]
        meta["column_tags"] = [{"fq": f"{r['c']}.{r['s']}.{r['t']}", "column": r["col"], "tag": r["k"], "value": r.get("v")}
                               for r in q("column_tags", f"SELECT catalog_name c, schema_name s, table_name t, column_name col, "
                                                         f"tag_name k, tag_value v FROM {sysref('information_schema.column_tags')} WHERE {w_tag}")]
        privs = [{"fq": f"{r['c']}.{r['s']}.{r['t']}", "grantee": r["g"], "privilege": r["p"]}
                 for r in q("privileges", f"SELECT table_catalog c, table_schema s, table_name t, grantee g, privilege_type p "
                                          f"FROM {sysref('information_schema.table_privileges')} WHERE {w_tab}")]
        if "privileges" not in meta["errors"]:
            privs += [{"fq": f"{r['c']}.{r['s']}", "grantee": r["g"], "privilege": r["p"]}
                      for r in q("schema_privileges", f"SELECT catalog_name c, schema_name s, grantee g, privilege_type p "
                                                      f"FROM {sysref('information_schema.schema_privileges')} WHERE {w_tag}")]
            meta["errors"].pop("schema_privileges", None)
        meta["privileges"] = privs
        meta["masks"] = [(f"{r['c']}.{r['s']}.{r['t']}", r["col"])
                         for r in q("masks", f"SELECT table_catalog c, table_schema s, table_name t, column_name col "
                                             f"FROM {sysref('information_schema.column_masks')} WHERE {w_tab}")]
        meta["row_filters"] = [f"{r['c']}.{r['s']}.{r['t']}"
                               for r in q("row_filters", f"SELECT table_catalog c, table_schema s, table_name t "
                                                         f"FROM {sysref('information_schema.row_filters')} WHERE {w_tab}")]
        if "row_filters" in meta["errors"] and "masks" not in meta["errors"]:
            meta["errors"].pop("row_filters", None)  # older metastores lack the view; masks still count
        fqs = [t["fq"] for t in meta["tables"]]
        consumers: dict[str, dict[str, int]] = {}
        if fqs:
            for r in q("lineage", f"SELECT source_table_full_name src, entity_type et, COUNT(DISTINCT entity_id) n "
                                  f"FROM {sysref('access.table_lineage')} "
                                  f"WHERE event_time >= current_timestamp() - INTERVAL {LINEAGE_DAYS} DAYS "
                                  f"AND target_table_full_name IS NULL AND source_table_full_name IN ({_in(fqs)}) "
                                  f"GROUP BY source_table_full_name, entity_type"):
                consumers.setdefault(r["src"], {})[str(r.get("et") or "OTHER")] = int(r.get("n") or 0)
        meta["consumers"] = consumers
        mv_fqs = [t["fq"] for t in meta["tables"] if (t["type"] or "").upper() == "METRIC_VIEW"]
        defs: dict[str, str] = {}
        if mv_fqs:
            for r in q("views", f"SELECT table_catalog c, table_schema s, table_name t, view_definition d "
                                f"FROM {sysref('information_schema.views')} WHERE {w_tab}"):
                fq = f"{r['c']}.{r['s']}.{r['t']}"
                if fq in mv_fqs:
                    defs[fq] = r.get("d") or ""
            meta["errors"].pop("views", None)
        meta["mv_definitions"] = defs
        srcs: dict[str, str] = {}
        for fq, d in defs.items():
            m = _MV_SOURCE_RE.search(d or "")
            if m:
                src = m.group(1).strip().rstrip(",")
                if src.count(".") == 0:
                    src = f"{fq.rsplit('.', 1)[0]}.{src}"
                elif src.count(".") == 1:
                    src = f"{fq.split('.')[0]}.{src}"
                srcs[fq] = src.replace("`", "")
        meta["mv_sources"] = srcs
        return meta

    # -- collect --------------------------------------------------------------
    def collect(self, spark: SparkLike) -> CollectorResult:
        res = CollectorResult()
        summary_rows: list[dict] = []
        check_rows: list[dict] = []
        graph_rows: list[dict] = []
        any_ok = False
        for d in self.domains:
            schemas = self._expand(spark, d["schemas"])
            if not schemas:
                continue
            meta = self.gather(spark, schemas, d.get("overrides") or {})
            meta["domain"] = d["name"]
            if "tables" in meta["errors"] or not meta.get("tables"):
                reason = meta["errors"].get("tables") or "no tables readable in the configured schemas"
                summary_rows.append(self._row(d, schemas, None, reason))
                continue
            any_ok = True
            out = assess(meta, self.profile)
            summary_rows.append(self._row(d, schemas, out, None))
            for c in out["checks"]:
                check_rows.append({
                    "scan_id": self.scan_id, "workspace_id": self.workspace_id, "workspace_name": self.workspace_name,
                    "domain": d["name"], "check_id": c["id"], "layer": c["layer"], "title": c["title"],
                    "status": c["status"], "score": c["score"], "summary": c["summary"], "how": c["how"],
                    "practice": c["practice"], "fix_kind": c["fix"], "evidence_json": json.dumps(c["evidence"], default=str),
                    "evidence_total": c["evidence_total"],
                    "fix_json": json.dumps(c.get("fixes") or [], default=str),
                })
            graph_rows.append({
                "scan_id": self.scan_id, "workspace_id": self.workspace_id, "workspace_name": self.workspace_name,
                "domain": d["name"], "nodes_json": json.dumps(out["graph"]["nodes"], default=str),
                "edges_json": json.dumps(out["graph"]["edges"], default=str),
            })
            for L in out["layers"]:
                if L["score"] is None or L["score"] >= GATE:
                    continue
                failing = [c for c in out["checks"] if c["layer"] == L["layer"] and c["status"] in ("fail", "partial")]
                res.findings.append(Finding(
                    id=f"{self.scan_id}-DOM-READY-L{L['layer']}-{self.workspace_id}-{d['name']}",
                    rule_id=f"DOM-READY-L{L['layer']}",
                    domain="genie_readiness",
                    title=f"Domain '{d['name']}' below the gate at layer {L['layer']} · {L['name']} ({L['score']}/100)",
                    severity=Severity.HIGH if L["score"] < 30 and L["layer"] <= 1 else Severity.MEDIUM,
                    resource=f"domain: {d['name']} · {', '.join(schemas)}",
                    evidence={"domain": d["name"], "layer": L["layer"], "score": L["score"],
                              "checks": [{"id": c["id"], "title": c["title"], "summary": c["summary"]} for c in failing]},
                    remediation="; ".join(c["how"] for c in failing[:3] if c["how"]),
                    framework_controls=["DBX-SBP:GOV-2"],
                    scan_id=self.scan_id, workspace_id=self.workspace_id, workspace_name=self.workspace_name,
                ))
        res.inventory["domain_readiness"] = summary_rows
        res.inventory["domain_readiness_checks"] = check_rows
        res.inventory["domain_readiness_graph"] = graph_rows
        if self.domains:
            res.capabilities.append(cap("domain_readiness", sysref("information_schema"),
                                        Availability.AVAILABLE if any_ok else Availability.NOT_AVAILABLE,
                                        None if any_ok else "No configured domain could be read (check schemas and grants)."))
        return res

    def _row(self, d: dict, schemas: list[str], out: dict | None, reason: str | None) -> dict:
        from datetime import datetime, timezone
        return {
            "scan_id": self.scan_id, "workspace_id": self.workspace_id, "workspace_name": self.workspace_name,
            "domain": d["name"], "schemas_json": json.dumps(schemas),
            "kinds_json": json.dumps({s: classify_schema(s, d.get("overrides")) for s in schemas}),
            "overall_score": None if out is None else float(out["overall"]),
            "reached_layer": None if out is None else int(out["reached_layer"]),
            "guidance": reason if out is None else out["guidance"],
            "layers_json": json.dumps([] if out is None else out["layers"], default=str),
            "inventory_json": json.dumps({} if out is None else out["inventory"], default=str),
            "manual_json": json.dumps(MANUAL_ITEMS),
            "errors_json": json.dumps({} if out is None else out["errors"], default=str),
            "available": out is not None,
            "assessed_at": datetime.now(timezone.utc).isoformat(),
        }

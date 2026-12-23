"""Unit tests for the domain-scoped, six-layer Genie Ontology readiness (DomainReadinessCollector)."""

import json
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "packages"))

from compass_core.collectors.domain_readiness import (  # noqa: E402
    GATE, LAYERS, DomainReadinessCollector, assess, classify_schema, parse_domains,
    reached_layer, table_role,
)
from compass_core.rules import RuleRegistry  # noqa: E402

C = "cat"
B, P, G = f"{C}.vendas_bronze", f"{C}.vendas_prata", f"{C}.vendas_ouro"


def _t(schema, name, cols, comment=None, owner="ana@corp.com", ttype="MANAGED"):
    fq = f"{schema}.{name}"
    return ({"fq": fq, "schema": schema, "name": name, "type": ttype, "comment": comment, "owner": owner},
            [{"fq": fq, "column": c, "type": ty, "comment": cm} for c, ty, cm in cols])


def demo_meta(**over):
    """Mirrors the Ontology Workbench demo: direct-sales domain, bronze/silver/gold."""
    parts = [
        _t(B, "raw_pedidos_erp", [("id", "STRING", None), ("payload", "STRING", None)]),
        _t(B, "raw_consultoras_crm", [("id", "STRING", None), ("email", "STRING", None), ("telefone", "STRING", None)]),
        _t(P, "pedidos", [("id_pedido", "BIGINT", None), ("id_consultora", "STRING", None)]),
        _t(G, "dim_consultora", [("id_consultora", "BIGINT", None), ("id_regiao", "INT", None), ("email", "STRING", None),
                                ("nome", "STRING", "Nome")]),
        _t(G, "dim_regiao", [("id_regiao", "INT", None), ("nome_regiao", "STRING", None)]),
        _t(G, "dim_produto", [("id_produto", "BIGINT", None), ("descricao", "STRING", "Descrição")],
           comment="Catálogo de produtos", owner="data-vendas"),
        _t(G, "fato_pedidos", [("id_pedido", "BIGINT", None), ("id_consultora", "STRING", None), ("id_produto", "BIGINT", None),
                              ("id_regiao", "INT", None), ("valor", "DECIMAL(18,2)", None)]),
        _t(G, "fato_metas_ciclo", [("id_consultora", "BIGINT", None), ("ciclo", "STRING", None), ("meta", "DOUBLE", None)]),
        _t(G, "tb_vendas_consolidado_v2", [(f"c{i}", "STRING", None) for i in range(62)]
           + [("id_consultora", "BIGINT", None), ("id_produto", "BIGINT", None)]),
        _t(G, "mv_metas", [("ciclo", "STRING", None), ("meta_total", "DOUBLE", None)], ttype="METRIC_VIEW"),
    ]
    meta = {
        "schemas": [B, P, G],
        "kinds": {B: "raw", P: "raw", G: "curated"},
        "tables": [t for t, _ in parts],
        "columns": [c for _, cs in parts for c in cs],
        "pk": {f"{G}.dim_produto": ["id_produto"]},
        "fk": [],
        "table_tags": [{"fq": f"{G}.dim_produto", "tag": "system.certification_status", "value": "certified"}],
        "column_tags": [],
        "privileges": [{"fq": B, "grantee": "account users", "privilege": "SELECT"},
                       {"fq": f"{G}.fato_pedidos", "grantee": "analistas", "privilege": "SELECT"},
                       {"fq": f"{G}.dim_regiao", "grantee": "joao@corp.com", "privilege": "SELECT"}],
        "masks": [], "row_filters": [],
        "consumers": {f"{B}.raw_pedidos_erp": {"DBSQL_QUERY": 1}, f"{P}.pedidos": {"DASHBOARD": 2},
                      f"{G}.fato_pedidos": {"DBSQL_QUERY": 3}},
        "mv_sources": {f"{G}.mv_metas": f"{G}.fato_metas_ciclo"},
        "mv_definitions": {f"{G}.mv_metas": "version: 1.1\nsource: cat.vendas_ouro.fato_metas_ciclo\n"},
        "errors": {},
    }
    meta.update(over)
    return meta


def _by_id(out):
    return {c["id"]: c for c in out["checks"]}


def test_classify_schema_hints_and_overrides():
    assert classify_schema("c.vendas_bronze") == "raw"
    assert classify_schema("c.vendas_prata") == "raw"
    assert classify_schema("c.ventas_oro") == "curated"
    assert classify_schema("c.finance") == "curated"  # unknown -> curated
    assert classify_schema("c.finance", {"c.finance": "raw"}) == "raw"


def test_table_role():
    assert table_role("fato_pedidos") == "fact"
    assert table_role("fct_orders") == "fact"
    assert table_role("dim_cliente") == "dim"
    assert table_role("mv_metas", "METRIC_VIEW") == "metric"
    assert table_role("tb_vendas_consolidado_v2") == "other"


def test_reached_layer_is_gated():
    assert reached_layer({0: 59, 1: 90, 2: 90, 3: 90, 4: 90, 5: 90}) == -1
    assert reached_layer({0: 70, 1: 61, 2: 10, 3: 99, 4: 99, 5: 99}) == 1
    assert reached_layer({0: 70, 1: None, 2: 99}) == 0
    assert reached_layer({i: GATE for i in range(6)}) == 5


def test_demo_domain_findings():
    out = assess(demo_meta())
    ck = _by_id(out)
    # L0.1: 2 of 3 raw tables read by end consumers
    assert ck["L0.1"]["status"] == "fail" and ck["L0.1"]["evidence_total"] == 2
    # L0.3: id_consultora is INTEGER in dims/metas but STRING in fato_pedidos
    assert ck["L0.3"]["evidence_total"] == 1 and ck["L0.3"]["evidence"][0]["object"] == "id_consultora"
    # L0.4: the 64-column consolidated table has no comment
    assert ck["L0.4"]["score"] == 0.0
    # L2.1: only dim_produto declares a PK (1 of 3)
    assert abs(ck["L2.1"]["score"] - 1 / 3) < 0.01
    # L2.2: relationships inferred from key names, none declared
    assert ck["L2.2"]["score"] == 0.0 and ck["L2.2"]["evidence_total"] >= 5
    # L2.3: one of two facts has a Metric View on top
    assert ck["L2.3"]["score"] == 0.5
    # L4.1: one of two table-level grants goes to a person; L4.2: raw schema broadly readable
    assert ck["L4.1"]["status"] in ("partial", "fail")
    assert ck["L4.2"]["evidence_total"] == 2  # both bronze tables exposed via the schema grant
    # L1.4 / L4.3: email/telefone look sensitive and are neither tagged nor masked
    assert ck["L1.4"]["score"] == 0.0 and ck["L4.3"]["score"] == 0.0
    # ladder: layer 0 is below the gate, so nothing is reached and guidance points at layer 0
    assert out["reached_layer"] == -1
    assert out["guidance"].startswith("Start at layer 0")
    assert len(out["layers"]) == len(LAYERS)
    assert 0 <= out["overall"] <= 100


def test_graph_edges_and_nodes():
    out = assess(demo_meta())
    edges = out["graph"]["edges"]
    pairs = {(e["from"].split(".")[-1], e["to"].split(".")[-1], e["kind"]) for e in edges}
    assert ("fato_pedidos", "dim_consultora", "fk") in pairs
    assert ("fato_pedidos", "dim_produto", "fk") in pairs
    assert ("dim_consultora", "dim_regiao", "fk") in pairs
    assert ("mv_metas", "fato_metas_ciclo", "mv") in pairs
    assert all(not e["declared"] for e in edges if e["kind"] == "fk")
    nodes = {n["name"]: n for n in out["graph"]["nodes"]}
    assert nodes["dim_produto"]["certified"] and nodes["dim_produto"]["pk"]
    assert nodes["raw_consultoras_crm"]["kind"] == "raw" and nodes["raw_consultoras_crm"]["pii"] == 2
    assert out["inventory"]["metric_views"] == 1 and out["inventory"]["raw"] == 3


def test_declaring_fixes_raises_layer_scores():
    base = assess(demo_meta())
    fixed_meta = demo_meta(
        fk=[(f"{G}.fato_pedidos", "id_consultora"), (f"{G}.fato_pedidos", "id_produto"),
            (f"{G}.fato_pedidos", "id_regiao"), (f"{G}.dim_consultora", "id_regiao"),
            (f"{G}.fato_metas_ciclo", "id_consultora"), (f"{G}.tb_vendas_consolidado_v2", "id_consultora"),
            (f"{G}.tb_vendas_consolidado_v2", "id_produto")],
        pk={f"{G}.dim_produto": ["id_produto"], f"{G}.dim_regiao": ["id_regiao"], f"{G}.dim_consultora": ["id_consultora"]},
    )
    fixed = assess(fixed_meta)
    s0 = {L["layer"]: L["score"] for L in base["layers"]}
    s1 = {L["layer"]: L["score"] for L in fixed["layers"]}
    assert s1[2] > s0[2]
    assert _by_id(fixed)["L2.2"]["score"] == 1.0


def test_unreadable_sources_are_na_never_zero():
    out = assess(demo_meta(errors={"lineage": "PERMISSION_DENIED", "privileges": "PERMISSION_DENIED",
                                   "masks": "PERMISSION_DENIED"}))
    ck = _by_id(out)
    for cid in ("L0.1", "L3.1", "L4.1", "L4.2", "L4.3"):
        assert ck[cid]["status"] == "na" and ck[cid]["score"] is None, cid
    # nodes report consumers as unknown, not zero
    assert all(n["consumers"] is None for n in out["graph"]["nodes"])


def test_no_facts_and_no_metric_views_is_a_gap_not_na():
    m = demo_meta()
    keep = {f"{G}.dim_consultora", f"{G}.dim_regiao"}
    m["tables"] = [t for t in m["tables"] if t["fq"] in keep]
    m["mv_sources"], m["mv_definitions"] = {}, {}
    ck = _by_id(assess(m))
    assert ck["L2.3"]["status"] == "fail" and ck["L2.3"]["score"] == 0.0


def test_fixes_are_sql_drafts_with_rollback():
    out = assess(demo_meta(domain="Ventas Directas"))
    ck = _by_id(out)
    pk = ck["L2.1"]["fixes"]
    assert {f["target"].split(".")[-1] for f in pk} == {"dim_consultora", "dim_regiao"}  # dim_produto already has a PK
    assert all("PRIMARY KEY" in f["code"] and "RELY" in f["code"] and "DROP CONSTRAINT" in f["rollback"] for f in pk)
    fk = {f["target"].split(".")[-1]: f for f in ck["L2.2"]["fixes"]}
    assert "REFERENCES `cat`.`vendas_ouro`.`dim_consultora` (`id_consultora`)" in fk["fato_pedidos"]["code"]
    assert "needs its PK first" in fk["fato_pedidos"]["note"]
    dom = ck["L1.3"]["fixes"][0]
    assert "SET TAGS ('domain' = 'ventas_directas')" in dom["code"] and "UNSET TAGS ('domain')" in dom["rollback"]
    assert "('sensitivity' = 'pii')" in ck["L1.4"]["fixes"][0]["code"]
    assert any("REVOKE SELECT ON SCHEMA `cat`.`vendas_bronze` FROM `account users`" in f["code"] for f in ck["L4.2"]["fixes"])
    # AI-drafted kinds and passing checks carry no deterministic fix
    assert ck["L1.1"]["fixes"] == [] and ck["L2.3"]["fixes"] == [] and ck["L0.2"]["fixes"] == []
    # every fix is reviewable: title, code, rollback, blast radius
    for c in out["checks"]:
        for f in c["fixes"]:
            assert f["title"] and f["code"].strip() and f["rollback"].strip() and f["blast_radius"]


def test_identifiers_are_quoted():
    from compass_core.collectors.domain_readiness import qi, sql_str
    assert qi("00cat.my`sch.t") == "`00cat`.`my``sch`.`t`"
    assert sql_str("it's") == "'it\\'s'"


def test_parse_domains():
    assert parse_domains("") == []
    assert parse_domains("not json") == []
    d = parse_domains(json.dumps([{"name": "Vendas", "schemas": ["c.a", "bad", "c.b"],
                                   "overrides": {"c.a": "raw", "c.b": "weird"}}]))
    assert d == [{"name": "Vendas", "schemas": ["c.a", "c.b"], "overrides": {"c.a": "raw"}}]
    assert parse_domains({"schemas": ["c.x"]})[0]["name"] == "c.x"


def test_rules_registered_for_every_layer():
    ids = {r.id for r in RuleRegistry().all()}
    for L in LAYERS:
        assert f"DOM-READY-L{L['layer']}" in ids


# -- collector end-to-end over a fake Spark ---------------------------------
class _Row:
    def __init__(self, d):
        self._d = d

    def asDict(self, recursive=False):
        return dict(self._d)


class _DF:
    def __init__(self, rows):
        self._rows = rows

    def collect(self):
        return [_Row(r) for r in self._rows]


class _Spark:
    def __init__(self, handler):
        self.h = handler
        self.queries = []

    def sql(self, q):
        self.queries.append(q)
        return _DF(self.h(q))


def _handler(q):
    if "information_schema.tables" in q:
        return [{"c": C, "s": "vendas_ouro", "t": "dim_cliente", "ty": "MANAGED", "cm": None, "ow": "x@y.com"},
                {"c": C, "s": "vendas_ouro", "t": "fato_vendas", "ty": "MANAGED", "cm": "Vendas", "ow": "grp"}]
    if "information_schema.columns" in q:
        return [{"c": C, "s": "vendas_ouro", "t": "dim_cliente", "col": "id_cliente", "ty": "BIGINT", "cm": None},
                {"c": C, "s": "vendas_ouro", "t": "fato_vendas", "col": "id_cliente", "ty": "BIGINT", "cm": None}]
    if "table_lineage" in q:
        raise RuntimeError("[INSUFFICIENT_PERMISSIONS] no SELECT on system.access.table_lineage")
    return []


def test_collector_end_to_end_with_fake_spark():
    sp = _Spark(_handler)
    col = DomainReadinessCollector(parse_domains([{"name": "Vendas", "schemas": [f"{C}.vendas_ouro"]}]),
                                   workspace_id="123", scan_id="s1", workspace_name="ws")
    res = col.collect(sp)
    summ = res.inventory["domain_readiness"]
    assert len(summ) == 1 and summ[0]["available"] and summ[0]["domain"] == "Vendas"
    assert json.loads(summ[0]["errors_json"]).get("lineage", "").startswith("[INSUFFICIENT_PERMISSIONS]")
    checks = res.inventory["domain_readiness_checks"]
    assert {c["check_id"] for c in checks} >= {"L0.1", "L1.1", "L2.2"}
    l01 = next(c for c in checks if c["check_id"] == "L0.1")
    assert l01["status"] == "na"
    graph = res.inventory["domain_readiness_graph"][0]
    assert any(e["to"].endswith("dim_cliente") for e in json.loads(graph["edges_json"]))
    assert all(f.rule_id.startswith("DOM-READY-L") for f in res.findings)
    # read-only: no DDL/DML ever issued
    assert not any(k in q.upper() for q in sp.queries for k in ("ALTER ", "INSERT ", "UPDATE ", "DELETE ", "DROP "))


def test_collector_unreadable_domain_is_honest():
    sp = _Spark(lambda q: (_ for _ in ()).throw(RuntimeError("PERMISSION_DENIED")) if "information_schema.tables" in q else [])
    res = DomainReadinessCollector([{"name": "X", "schemas": ["c.s"], "overrides": {}}], workspace_id="1").collect(sp)
    row = res.inventory["domain_readiness"][0]
    assert row["available"] is False and row["overall_score"] is None
    assert res.findings == []
    assert res.capabilities and res.capabilities[0].availability.name == "NOT_AVAILABLE"

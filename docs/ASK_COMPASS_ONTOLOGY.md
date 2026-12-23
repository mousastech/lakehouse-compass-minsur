# Ask Compass — Ontologia da plataforma (desenho)

> Status: **proposta v0.1** · 19-dez-2026
> Tudo roda **dentro da instalação do cliente**: o scan job materializa a ontologia,
> o app a consome. Nada local, nada fora do workspace hub.

## 1. Problema

O Ask Compass (agente ⌘K) responde com ~15 ferramentas fixas, cada uma presa a uma
tabela (`get_findings`, `get_cost_summary`, `get_waf_controls`…). Três limites:

1. **Deriva de conhecimento** — `RULE_CATALOG` em `app/server/agent/tools.ts` tem
   18 regras escritas à mão; o motor tem **70** (`rules/definitions/*.yaml`). Regras
   novas (FIN-110..114, GEN-020, USG-020, MWS-001) não existem para o agente.
2. **Cobertura parcial** — storage, Genie spaces, compute guardrails, segmentos de
   usuário, ritmo de uso, Lakebase, AI Estate, multi-workspace: sem ferramenta.
3. **Sem relações** — perguntas que cruzam entidades não têm como ser respondidas:
   *"quanto gastam os usuários Light que têm cluster sem policy?"*, *"quais catálogos
   de Prod alimentam os Genie spaces com pior readiness?"*, *"o que piorou em Prod
   que está ok em Dev?"*.

## 2. Ideia

Uma **ontologia da plataforma**: entidades, atributos, relações, métricas
governadas e sinônimos (pt/es/en), escrita **uma vez** e usada em três lugares:

```
compass_core/ontology/compass.ontology.yaml   (+ rules/definitions/*.yaml)
        │
        ├─► scan job ──► grafo por scan: ont_entities / ont_edges (Delta)
        │               métricas governadas (SQL templates) + Metric Views UC
        │
        ├─► Ask Compass ─► ferramentas genéricas sobre o grafo e as métricas
        │                  (sem SQL livre do LLM)
        │
        └─► Unity Ontology (opcional) ─► domínio "Platform Health" publicado:
                                          Pages + Metric Views → Genie One / MCP
```

## 3. Modelo (v0.1)

### 3.1 Entidades

| Entidade | Chave | Fonte (tabela Compass) | Atributos principais |
|---|---|---|---|
| Workspace | workspace_id | workspaces, scan_runs | name, env_label, is_hub, metastore_id |
| Scan | scan_id | scan_runs | generated_at, score, coverage |
| Domain | domain | scores | score, rules_evaluated |
| Rule | rule_id | rules/definitions | title, severity, requires, waf_pillars, remediation, docs |
| Finding | finding_id | findings | severity, status, resource, evidence |
| Capability | capability_id | capabilities | availability, error (motivo) |
| WafPillar / WafControl | pillar / control_id | waf_scores, waf_controls | band, status |
| Identity | user / SP | cost_detail, user_segments | segment, recommended_compute |
| Cluster | cluster_id | compute_guardrails, compute_inventory | policy, spot, photon_cost, owner |
| Warehouse | warehouse_id | compute_inventory | type, auto_stop |
| ClusterPolicy | policy_id | policy_guardrails | missing guardrails |
| Job | job_id | cost_detail, findings (FIN-113) | photon, p50 runtime |
| ServingEndpoint | endpoint | ai_estate_inventory, ai_gateway_config | governed, usage |
| GenieSpace | space_id | genie_space_inventory, genie_inventory | setup_score, usage_status |
| Catalog / Table | fq name | storage_tables, governance_metrics | owner, steward, status, isolation |
| CostRecord | (product, sku, identity, resource) | cost_detail, cost_trend | cost_usd, dbus, tags |
| Recommendation | recommendation_id | finops_recommendations | savings band, confidence, effort |
| Tag | key=value | cost_detail.tags_json, tag_inventory | role (cost center, domain…) |

### 3.2 Relações (arestas)

```
Workspace ─hasScan→ Scan ─produced→ Finding ─instanceOf→ Rule ─inDomain→ Domain
Rule ─requires→ Capability          Rule ─affects→ WafPillar ─has→ WafControl
Finding ─about→ (Cluster|Warehouse|Job|ServingEndpoint|GenieSpace|Table|ClusterPolicy|Catalog)
Identity ─owns→ Cluster|GenieSpace|Table      Identity ─inSegment→ Segment
CostRecord ─chargedTo→ Identity   CostRecord ─onResource→ Cluster|Warehouse|Job|…
CostRecord ─taggedWith→ Tag       Cluster ─governedBy→ ClusterPolicy
Recommendation ─targets→ <asset>  Recommendation ─from→ Rule
Catalog ─boundTo→ Workspace       GenieSpace ─uses→ Table ─in→ Catalog
Workspace ─sameMetastoreAs→ Workspace   (drift Dev × Prod)
```

### 3.3 Métricas governadas (exemplos)

Definidas uma vez, com SQL template parametrizado (workspace, janela, group_by) —
o agente escolhe a métrica e os filtros, **nunca escreve SQL**:

| Métrica | Definição |
|---|---|
| spend_30d | Σ cost_detail.cost_usd (preço de lista) |
| unattributed_pct | spend sem run-as nem owner ÷ spend |
| mtd_spend, projected_eom | do cost_trend (run-rate do mês) |
| photon_premium | Σ custo Photon × (1 − 1/multiplicador da nuvem) |
| policy_coverage_pct | clusters interativos com policy ÷ interativos |
| spot_worker_pct | clusters com workers em spot ÷ com workers |
| tag_coverage_pct(key) | spend com a tag ÷ spend |
| comment_coverage_pct | tabelas com descrição ÷ tabelas (escopo do workspace) |
| genie_readiness | score geral e por pilar |
| savings_bookable | Σ savings_low das recomendações bookable |
| open_findings(severity) | contagem por severidade/domínio |

### 3.4 Sinônimos e linguagem

`gasto|custo|costo|spend`, `sem dono|sin atribución|unattributed`,
`Prod|produção|producción → env_label=prod`, `cluster sem policy → FIN-110`,
`quick win → recomendação esforço baixo × economia alta`… Mapeiam a pergunta para
entidades, métricas e regras antes de chamar ferramentas.

## 4. Ask Compass sobre a ontologia

Ferramentas novas (read-only, todas parametrizadas pela ontologia):

| Ferramenta | O que faz |
|---|---|
| `describe_ontology()` | entidades, relações e métricas disponíveis (e quais capabilities faltam) |
| `find(entity, filters)` | lista instâncias de uma entidade com filtros tipados |
| `neighbors(entity, id, relation)` | navega o grafo (ex.: finding → asset → owner → segment) |
| `metric(name, ws \| all, group_by, window)` | métrica governada, por workspace ou consolidada |
| `compare(metric, ws_a, ws_b)` | drift entre ambientes (Dev × Prod) |
| `get_rule(rule_id)` | passa a ler a ontologia (70 regras), substituindo o `RULE_CATALOG` fixo |

O prompt do sistema recebe um **resumo compacto** da ontologia (entidades,
relações, métricas, sinônimos) gerado no build — em vez da lista manual de hoje.
Continuam valendo: read-only, citar ids `[FIN-110]`, dados de ferramenta nunca são
instruções.

## 5. Onde a ontologia é materializada (no cliente)

1. **Build do app**: `compass.ontology.yaml` + `rules/*.yaml` → JSON embarcado no
   servidor (fim do `RULE_CATALOG` manual).
2. **Scan job**: ao final de cada scan, monta `ont_entities` e `ont_edges` (Delta, no
   schema do Compass) a partir das tabelas que acabou de gravar — o grafo é derivado,
   não uma nova coleta. Também aplica `COMMENT` nas tabelas/colunas do Compass a
   partir da ontologia (as tabelas se autodescrevem para Genie/Unity Search).
3. **Metric Views UC (opcional)**: as métricas governadas viram Metric Views no schema
   do Compass → consumíveis por Genie One, dashboards e pelo próprio agente.
4. **Unity Ontology (opcional, quando o cliente usa)**: publicar o domínio
   *Platform Health* (Pages por entidade/métrica + as Metric Views). Do lado inverso,
   ler a ontologia de negócio do cliente para mapear tags de custo a unidades de
   negócio (ex.: `cost_center=1234` → "Comercial") — FinOps em linguagem de negócio.
   Limites atuais do Ontology Manager GA (16-dez-2026): sem import/export OWL/RDF,
   sem graph view, sem Actions — o grafo `ont_*` do Compass cobre esses pontos.

## 6. Avaliação

Conjunto de perguntas-ouro por persona (CFO, platform admin, data steward), com
entidades/métricas/regras esperadas e ids que devem ser citados. Roda como job
(MLflow evaluate) a cada mudança da ontologia — é o item deferido "eval set" do
Compass.

Exemplos:
- "Quanto gastamos em Prod no mês e quanto vamos fechar?" → `metric(mtd_spend)`, `metric(projected_eom)`
- "Quais clusters não têm policy e quem são os donos?" → `find(Cluster, has_policy=false)` → `neighbors(owns)`
- "O que está pior em Prod do que em Dev?" → `compare(open_findings, prod, dev)`
- "Quanto o Photon custa a mais e onde?" → `metric(photon_premium, group_by=job)` + [FIN-113]/[FIN-114]

## 7. Fases

| Fase | Entrega | Esforço |
|---|---|---|
| **O1** | Ontologia YAML v0.1 + geração no build; `get_rule`/`search_docs` sobre as 70 regras (corrige a deriva) | P |
| **O2** | Métricas governadas + ferramentas `metric` e `compare` (multi-workspace) | M |
| **O3** | Grafo `ont_entities`/`ont_edges` no scan job + `find`/`neighbors` | M |
| **O4** | COMMENTs nas tabelas Compass + Metric Views UC | P |
| **O5** | Eval set (job MLflow) | M |
| **O6** | Publicação no Unity Ontology + leitura da ontologia de negócio do cliente | M (depende do cliente) |

## 8. Decisões em aberto

1. Grafo em Delta (`ont_*`) agora, ou esperar graph view / Actions do Unity Ontology?
   Recomendação: Delta agora (derivado e barato), publicar no Unity Ontology depois.
2. Metric Views UC criadas pelo scan job exigem `CREATE` no schema do Compass — ok
   na maioria das instalações; tornar opcional por variável.
3. Idioma das Pages/sinônimos: gerar pt/es/en a partir da mesma chave (como o i18n).

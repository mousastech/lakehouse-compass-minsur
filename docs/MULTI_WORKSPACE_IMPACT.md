# Lakehouse Compass — Análise de impacto: escaneamento multi-workspace centralizado

> Status: **rascunho v0.1** · 19-dez-2026
> Escopo: permitir que **uma única instalação** do Compass (hub) diagnostique vários
> workspaces (ex.: Dev / Hom / Prod) e mostre uma visão consolidada, sem instalar o
> app em cada ambiente.

---

## 1. Problema

Clientes com vários workspaces por ambiente não querem N instalações do Compass
(N apps, N SPs, N warehouses, N schemas, N revisões de segurança). Querem **um ponto
de instalação** e **um ponto de visualização consolidada**, com a quebra por
ambiente e por workspace.

## 2. O que já existe (base de partida)

| Capacidade | Onde | Situação |
|---|---|---|
| Alvos múltiplos no scan (`--workspace_id a,b` / `all`, `--max_workspaces`) | `jobs/scan/run_scan.py` `_resolve_targets` | ✅ pronto |
| Descoberta de workspaces (`system.access.workspaces_latest`, fallback billing) | `_discover_workspaces` | ✅ pronto (já traz `workspace_url`) |
| Rótulo de ambiente `env_label` | `_label_env` | ⚠️ **bug**: `"noprod"` é classificado como `prod` (o laço testa `prod` antes de `noprod`) |
| Todas as tabelas Delta com `workspace_id` + `workspace_name` | `_ensure_app_tables` / `_write` | ✅ pronto |
| Seletor de workspace + "Account mode" (`ws=''`) no app | `app/client/src/lib/workspace.tsx` | ✅ existe; rollups consolidados ainda são "deferidos" |
| APIs REST (Genie, Lakebase, warehouses, metadata, protection) | `rest` único criado de `WorkspaceClient()` | ❌ **só workspace local** (`rest if is_local else None`) |
| Domínios UC (Metadata, Storage, Protection, Genie/Domain Readiness) | bloco `if is_local:` | ❌ **só workspace local** |

Hoje, um workspace remoto recebe só os domínios baseados em system tables
(FinOps, Genie Cost, Security, AI Estate parcial, Governance parcial, Performance
parcial, Usage, Reliability); o resto vira `NOT_AVAILABLE`.

## 3. Modelo de coleta em 3 camadas

| Camada | Fonte | Escopo físico | Alcance a partir do hub |
|---|---|---|---|
| **C1 — System tables** | `billing.usage`, `list_prices` | conta (global) | ✅ sempre |
| | `access.audit`, `query.history`, `compute.*`, `lakeflow.*`, `serving.*` | **regional** (região do metastore) | ✅ só workspaces do mesmo metastore |
| **C2 — Unity Catalog** | `information_schema`, lineage, tags, classification | metastore, **filtrado por workspace-catalog binding** | ⚠️ só catálogos OPEN ou vinculados ao hub |
| **C3 — APIs de workspace** | Genie, Lakebase (+PG), warehouses, workspace-conf, policies | workspace (HTTPS) | ❌ hoje; ✅ com cliente remoto autenticado |

## 4. Cenários de topologia

### 4.1 Mesmo metastore (caso típico Dev/Hom/Prod na mesma região)
- **1 instalação (hub)**: app + scan job + schema Delta.
- C1 direto; C2 via **binding READ_ONLY** dos catálogos ISOLATED dos outros
  ambientes ao workspace hub; C3 via **service principal** atribuído a cada
  workspace (OAuth M2M, secret no secret scope do hub).

### 4.2 Metastores distintos (multi-região) ou contas distintas
- Hub na região principal + **satélite por metastore adicional** = só o scan job
  (target `satellite` do bundle, sem app), gravando no mesmo schema lógico dentro
  do seu metastore.
- Transporte para o hub: **Delta Sharing D2D** (mesma conta, sem token; entre
  contas, D2D ou open sharing). O hub monta cada share como catálogo
  `compass_sat_<nome>`.
- Mesmo sem satélite, o hub já enxerga **billing global** e **C3 via REST**; o
  satélite é necessário para C1 regional e C2.

### 4.3 Visão consolidada (ambos os cenários)
Views `compass_all.*` = `lakehouse_compass.*` (hub) `UNION ALL` cada
`compass_sat_<nome>.*`, a partir de uma tabela de registro `compass_sources`.
Telas: Conta → Ambiente → Workspace, matriz de drift entre ambientes, saúde das
origens (último scan por satélite).

## 5. Impacto por componente

### 5.1 Scan job (`jobs/scan/run_scan.py`)
| Mudança | Detalhe | Esforço | Risco |
|---|---|---|---|
| **Fábrica de clientes remotos** `client_for(ws)` | Local = `WorkspaceClient()` (identidade do job). Remoto = `WorkspaceClient(host=workspace_url, client_id, client_secret)` com credenciais lidas de secret scope (`--remote_auth_scope`). Cache por ws. | M | Médio — auth e rede variam por cliente |
| `rest_for(ws)` / `pg_connect_for(ws)` | Substituir `rest if is_local else None`; Lakebase PG token é emitido pelo **workspace do alvo**. | P | Baixo |
| Probe de alcance por workspace | `GET /api/2.0/preview/scim/v2/Me` no alvo → capability `remote_api` AVAILABLE / NOT_AVAILABLE com motivo classificado (401 SP não atribuído · 403 sem permissão · timeout/IP ACL). | P | Baixo |
| Reabrir o bloco `if is_local:` | Rodar Metadata/Storage/Protection/Readiness para remotos **somente** sobre os catálogos atribuídos àquele ws (ver 5.2). | M | **Alto** (ver risco R1) |
| `remote_na` | Passa a ser derivado do probe, não fixo. | P | Baixo |
| `_label_env` | Corrigir ordem (`noprod`/`non-prod` antes de `prod`) + permitir override explícito por `--targets_json` (`{"ws_id": {"env": "prod"}}`). | P | Baixo |
| Duração | Linear em nº de workspaces; Genie Readiness (columns) já é a cauda lenta. Opção `--parallel_workspaces` (threads só para C3). | M | Médio |

### 5.2 Atribuição de catálogos a workspace (correção de dados)
Hoje os coletores C2 leem `information_schema` **visto pelo hub** e carimbam o
`workspace_id` do alvo. Em multi-workspace isso **atribuiria catálogos ao
workspace errado**. Mudança:
- Montar o mapa `catálogo → workspaces` com `isolation_mode` + API de bindings
  (`/api/2.1/unity-catalog/bindings/catalog/{name}`).
- Catálogo ISOLATED → pertence aos workspaces vinculados.
- Catálogo OPEN → escopo **metastore** (gravado uma vez, `workspace_id = 'metastore:<id>'`),
  não repetido por workspace.
- Catálogo não visível ao hub → finding informativo `MWS-001` ("catálogo X do ws Y
  não é legível pelo hub — binding READ_ONLY necessário"), sem fabricar score.

### 5.3 Modelo de dados (Delta)
| Mudança | Compatibilidade |
|---|---|
| Colunas novas em todas as tabelas: `metastore_id`, `region`, `source` (`hub` / `satellite:<nome>`) | Aditiva (`mergeSchema`), linhas antigas ficam `NULL` → tratadas como `hub` |
| `scan_id` com prefixo de origem quando satélite | Evita colisão no `UNION ALL` |
| Tabela `compass_sources` (catálogo, nome, tipo, último scan visto) | Nova |
| Tabela `workspaces` passa a ter `in_scope` (alvo configurado) | Aditiva; hoje lista **todos** os ws da conta |

### 5.4 App (AppKit)
| Mudança | Esforço |
|---|---|
| 39 queries em `app/config/queries/*.sql` apontam para `lakehouse_compass.*` → passar a ler views `compass_all.*` (resolvido por `resolve-catalog`) | M |
| Seletor agrupado por ambiente (Prod / Hom / Dev) | P |
| Account mode real: score consolidado (média ponderada por gasto), totais FinOps somados, findings deduplicados por escopo metastore | M |
| Tela **Drift entre ambientes** (controle presente em Prod e ausente em Dev/Hom: masking, tags, PAT expiry, policies, auto-stop) | M |
| Severidade ponderada por `env_label` (crit/high em prod; rebaixa um nível em dev) | P |
| Painel "Origens": último scan por workspace/satélite, staleness | P |
| Changes/remediação: **só workspace local** na fase 1; remotos geram plano, sem "Apply" | P |

### 5.5 Bundle / DAB
- Vars novas: `scan_targets` (lista ou `all`), `remote_auth_scope`, `remote_client_id_key`,
  `remote_client_secret_key`, `targets_json` (env override).
- Target `satellite` (só `compass_scan`, sem app/report/digest).
- Nenhuma mudança para instalações single-workspace (defaults preservam o comportamento atual).

### 5.6 Segurança e permissões (`docs/PERMISSIONS.md`)
| Item | Perfil *reader* | Perfil *admin-reader* |
|---|---|---|
| SP no workspace remoto | usuário do workspace | workspace admin (para workspace-conf, tokens, IP ACL) |
| Genie | CAN_VIEW nos spaces (ou lista parcial honesta) | idem |
| UC | `USE CATALOG`/`USE SCHEMA`/`SELECT` + `BROWSE` nos catálogos alvo; binding READ_ONLY ao hub | idem |
| System tables | `SELECT` em `system.*` (já exigido hoje) | idem |
| Secret | client_secret só no secret scope do hub, `READ` só para a identidade do job | idem |

Escrita em workspace remoto: **nenhuma** na fase 1 (read-only por desenho).

### 5.7 Compute do scan — restrição validada (19-dez-2026)
**Chamadas REST para outro workspace são rejeitadas a partir de compute serverless**,
mesmo com token OAuth M2M válido do SP: `PermissionDenied: Cert validation failed.
Workspace comparison, snp system trusted, and snp trusted workload checks did not pass`.
O serverless anexa a identidade de workload do workspace de origem e o destino a recusa.
Mesmo script e mesmo SP em **job cluster clássico → OK**.
- Consequência: o target multi-workspace roda a task de scan em **job cluster clássico**
  (single-node pequeno, criado por execução). Single-workspace continua em serverless.
- C1 (system tables) e C2 (UC) **não** são afetados — só a C3 (REST remoto).
- `classify_error` reconhece o erro e orienta a trocar o compute.
- Alternativa futura: separar a C3 numa task clássica curta e manter o resto em serverless.

### 5.8 Rede
- Se o alvo tem **IP Access List**, liberar o egress do compute do scan (serverless →
  NCC/IPs estáveis; ou cluster clássico com IP conhecido).
- **Private Link front-end only**: o hub precisa resolver o endpoint privado do alvo;
  se não alcança, aquele ws vira satélite.

## 6. Riscos

| # | Risco | Mitigação |
|---|---|---|
| R1 | Atribuição errada de catálogos (5.2) gera findings/score enganosos | Mapa de bindings obrigatório antes de reabrir C2 para remotos; testes com catálogos ISOLATED |
| R2 | Ambiente inferior (Dev) lendo Prod pode ser vetado pela segurança do cliente | Recomendar hub em Prod ou workspace de plataforma; perfil *reader* mínimo |
| R3 | Criação de SP/secret exige account admin | Alternativa: workspace admin adiciona SP de conta existente ao workspace (identity federation); documentar o pedido |
| R4 | Scan multi-ws fica longo | Paralelismo em C3; `--skip_genie_readiness` por alvo; cluster maior |
| R5 | Satélite parado mostra dado velho | Painel Origens + finding `MWS-002` (staleness > 2× agendamento) |
| R7 | Perfil *reader* exige permissão **por objeto** (CAN_VIEW por warehouse, CAN_READ por Genie space); objetos novos ficam invisíveis | Conceder via grupo `compass-readers` no processo de criação do cliente, ou perfil *admin-reader*; finding de cobertura parcial |
| R8 | Serverless não alcança outros workspaces (5.7) | Job cluster clássico no target multi-workspace; custo/tempo medidos na validação |
| R6 | Findings duplicados de escopo metastore (tags, classification) em cada ws | Gravar uma vez com `workspace_id='metastore:<id>'` |

## 7. Plano incremental

| Fase | Entrega | Critério de aceite |
|---|---|---|
| **F0** | Fix `_label_env` + `targets_json` (env override) | noprod rotulado `non-prod` |
| **F1** | Fábrica de clientes + probe `remote_api` + C3 remoto (Genie, warehouses, AI Estate, Lakebase) + job cluster clássico no target multi-ws | Workspace remoto mostra Genie/warehouses reais; falhas com motivo |
| **F2** | Mapa catálogo→workspace + C2 remoto atribuído corretamente + `MWS-001` | Nenhum catálogo atribuído a ws sem binding |
| **F3** | Colunas `metastore_id/region/source` + views `compass_all` + `compass_sources` | App lê hub via views sem regressão |
| **F4** | Account mode consolidado + tela Drift + severidade por ambiente | Score de conta e drift Prod×Dev visíveis |
| **F5** | Target `satellite` + Delta Sharing + painel Origens | Satélite em outro metastore aparece no hub |

Fora de escopo nesta iniciativa: remediação em workspaces remotos; agente com
tools multi-workspace; SAT.

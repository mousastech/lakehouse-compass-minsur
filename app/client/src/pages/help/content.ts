import type { Lang } from '../../lib/i18n';

/** Help content (markdown per language). Each panel may link to app screens. */
export interface HelpPanel { id: string; title: string; md: string; go?: string[] }
export interface HelpSection { id: 'overview' | 'news' | 'guide' | 'faq' | 'admin'; title: string; intro?: string; admin?: boolean; panels: HelpPanel[] }

type Content = Record<Lang, HelpSection[]>;

export const HELP: Content = {
  'pt-BR': [
    { id: 'overview', title: 'Visão geral', panels: [
      { id: 'what', title: 'O que é o Lakehouse Compass', md: 'O Compass é um **check-up contínuo da plataforma Databricks**: segurança, FinOps, governança, performance, uso, Genie, IA, Lakebase e storage. Ele mede, explica o porquê e sugere a correção — **nunca executa mudanças sozinho**.' },
      { id: 'how', title: 'Como funciona', md: '1. O **scan job** roda no seu workspace (botão *Run scan* ou agendamento) e lê system tables, Unity Catalog e APIs em modo somente-leitura.\n2. Os resultados ficam em tabelas Delta no schema do Compass, com histórico por scan.\n3. O app lê essas tabelas; o **Ask Compass** (⌘K) responde perguntas sobre elas.\n\nQuando uma fonte não pode ser lida, o Compass mostra **NOT_AVAILABLE com o motivo** em vez de inventar dados.', go: ['/self-check'] },
      { id: 'multi', title: 'Vários workspaces (Dev / Prod)', md: 'Uma única instalação (o **hub**) diagnostica outros workspaces do mesmo metastore. Use o **seletor de workspace** no topo; cada workspace tem um ambiente (**prod**, **non-prod**…).\n\n- Custos, uso, segurança, Genie, warehouses e endpoints: todos os workspaces.\n- Metadados UC, storage, proteção e readiness: só os catálogos que o hub consegue ler (veja o finding **MWS-001**).' },
    ] },
    { id: 'news', title: 'Novidades', intro: 'Notas de cada versão e o histórico de deploys deste app.', panels: [] },
    { id: 'guide', title: 'Guia por tela', panels: [
      { id: 'overview', title: 'Overview', md: 'Score geral (0–100), cobertura das fontes, principais findings e domínios. A cobertura indica quanto o Compass conseguiu medir — score alto com cobertura baixa merece cautela.', go: ['/'] },
      { id: 'finops', title: 'FinOps', md: '- **Informar:** mês até hoje e projeção, gasto por produto no tempo (arraste o controle para dar zoom; clique numa série para detalhar), para onde vai cada dólar, showback por tag.\n- **Otimizar:** matriz esforço × economia, guardrails de compute (policy, spot, Photon) e recomendações com faixa de economia.\n- **Operar:** calendário de gasto diário com anomalias.\n\nValores a **preço de lista**, sem descontos nem infraestrutura de nuvem.', go: ['/finops'] },
      { id: 'usage', title: 'Usage', md: 'Ritmo de uso por hora × dia da semana ou do mês (SQL ou compute clássico; volume ou p95 por faixa) e **segmentos de usuários** com o compute recomendado para cada um.', go: ['/usage'] },
      { id: 'gov', title: 'Governance, Storage e Genie Readiness', md: 'Cobertura de descrições, tags, dados sensíveis, higiene de storage e prontidão para Genie/Ontology. Em workspaces remotos, valem só os catálogos atribuídos a eles.', go: ['/governance', '/storage', '/genie-readiness'] },
      { id: 'findings', title: 'Findings e Changes', md: 'Cada finding cita a regra (ex.: **FIN-110**), a evidência e a correção. *Draft change* cria uma proposta (passos, código, rollback) que só é aplicada fora do Compass, após aprovação de um admin em **Changes**.', go: ['/findings', '/changes'] },
      { id: 'ask', title: 'Ask Compass (⌘K)', md: 'Pergunte em linguagem natural — em qualquer idioma. Exemplos:\n- *Quanto gastamos em Prod no mês e quanto vamos fechar?*\n- *Compare os findings de Dev e Prod.*\n- *Explique a regra FIN-113.*\n\nClique num **[ID]** da resposta para abrir o finding. As respostas citam sempre as regras usadas.', go: ['/agent'] },
    ] },
    { id: 'faq', title: 'Perguntas frequentes', panels: [
      { id: 'na', title: 'O que significa NOT_AVAILABLE?', md: 'O Compass não conseguiu ler aquela fonte (permissão, recurso desativado, rede). O motivo aparece na capability em **Self-check**. Nada é estimado no lugar.', go: ['/self-check'] },
      { id: 'price', title: 'Por que o custo difere da fatura?', md: 'O Compass usa o **preço de lista** de `system.billing.list_prices`. Descontos contratuais e custos da nuvem (VMs, storage, rede) não estão incluídos.' },
      { id: 'fresh', title: 'Com que frequência os dados atualizam?', md: 'A cada scan. Use *Run scan* para atualizar agora; o histórico fica em **History**.', go: ['/history'] },
      { id: 'aig', title: 'O que é o aviso AIG-004 no agente?', md: 'O endpoint do modelo usado pelo agente não tem guardrails e payload logging no AI Gateway. Um admin pode **aceitar formalmente o desvio** (com justificativa, auditado); o finding continua aberto até o endpoint ser governado.' },
    ] },
    { id: 'admin', title: 'Administração', admin: true, panels: [
      { id: 'scan', title: 'Rodar e agendar o scan', md: 'O scan é um job do próprio bundle. *Run scan* dispara sob demanda; o agendamento semanal fica no job. Multi-workspace exige compute clássico (o serverless não chama APIs de outro workspace).' },
      { id: 'remote', title: 'Habilitar um workspace remoto', md: '1. Service principal leitor atribuído ao workspace remoto.\n2. OAuth secret no secret scope do hub.\n3. Leitura: entitlement SQL, CAN_VIEW nos warehouses, CAN_READ nos Genie spaces, BROWSE nos catálogos.\n4. Para metadados completos: binding **READ_ONLY** dos catálogos ao hub (MWS-001).' },
      { id: 'genie', title: 'Instruções do Genie Code', md: 'Crie `.assistant_workspace_instructions.md` na raiz do workspace a partir do template do Compass (finding **GEN-020**).' },
    ] },
  ],
  en: [
    { id: 'overview', title: 'Overview', panels: [
      { id: 'what', title: 'What Lakehouse Compass is', md: 'Compass is a **continuous health check of your Databricks platform**: security, FinOps, governance, performance, usage, Genie, AI, Lakebase and storage. It measures, explains why and suggests the fix — **it never changes anything on its own**.' },
      { id: 'how', title: 'How it works', md: '1. The **scan job** runs in your workspace (*Run scan* button or schedule) and reads system tables, Unity Catalog and APIs read-only.\n2. Results land in Delta tables in the Compass schema, with history per scan.\n3. The app reads those tables; **Ask Compass** (⌘K) answers questions about them.\n\nWhen a source cannot be read, Compass shows **NOT_AVAILABLE with the reason** instead of inventing data.', go: ['/self-check'] },
      { id: 'multi', title: 'Several workspaces (Dev / Prod)', md: 'One install (the **hub**) diagnoses other workspaces of the same metastore. Use the **workspace selector** at the top; each workspace has an environment (**prod**, **non-prod**…).\n\n- Cost, usage, security, Genie, warehouses and endpoints: every workspace.\n- UC metadata, storage, protection and readiness: only catalogs the hub can read (see finding **MWS-001**).' },
    ] },
    { id: 'news', title: "What's new", intro: 'Notes for each version and the deploy history of this app.', panels: [] },
    { id: 'guide', title: 'Screen guide', panels: [
      { id: 'overview', title: 'Overview', md: 'Overall score (0–100), source coverage, top findings and domains. Coverage tells how much Compass could measure — a high score with low coverage deserves caution.', go: ['/'] },
      { id: 'finops', title: 'FinOps', md: '- **Inform:** month to date and projection, spend by product over time (drag the slider to zoom; click a series to drill down), where each dollar goes, showback by tag.\n- **Optimize:** effort × savings matrix, compute guardrails (policy, spot, Photon) and recommendations with a savings band.\n- **Operate:** daily spend calendar with anomalies.\n\nAmounts at **list price**, without discounts or cloud infrastructure.', go: ['/finops'] },
      { id: 'usage', title: 'Usage', md: 'Usage rhythm by hour × weekday or day of month (SQL or classic compute; volume or p95 per slot) and **user segments** with the recommended compute for each.', go: ['/usage'] },
      { id: 'gov', title: 'Governance, Storage and Genie Readiness', md: 'Description coverage, tags, sensitive data, storage hygiene and Genie/Ontology readiness. For remote workspaces, only the catalogs attributed to them count.', go: ['/governance', '/storage', '/genie-readiness'] },
      { id: 'findings', title: 'Findings and Changes', md: 'Each finding cites the rule (e.g. **FIN-110**), the evidence and the fix. *Draft change* creates a proposal (steps, code, rollback) that is applied outside Compass only after an admin approves it in **Changes**.', go: ['/findings', '/changes'] },
      { id: 'ask', title: 'Ask Compass (⌘K)', md: 'Ask in natural language — any language. Examples:\n- *How much did Prod spend this month and where will it close?*\n- *Compare Dev and Prod findings.*\n- *Explain rule FIN-113.*\n\nClick an **[ID]** in the answer to open the finding. Answers always cite the rules used.', go: ['/agent'] },
    ] },
    { id: 'faq', title: 'FAQ', panels: [
      { id: 'na', title: 'What does NOT_AVAILABLE mean?', md: 'Compass could not read that source (permission, feature off, network). The reason is on the capability in **Self-check**. Nothing is estimated instead.', go: ['/self-check'] },
      { id: 'price', title: 'Why does cost differ from the invoice?', md: 'Compass uses **list price** from `system.billing.list_prices`. Contract discounts and cloud costs (VMs, storage, network) are not included.' },
      { id: 'fresh', title: 'How often does data refresh?', md: 'Every scan. Use *Run scan* to refresh now; history is under **History**.', go: ['/history'] },
      { id: 'aig', title: 'What is the AIG-004 notice on the agent?', md: "The model endpoint the agent uses has no guardrails or payload logging in AI Gateway. An admin can **formally accept the deviation** (with a justification, audited); the finding stays open until the endpoint is governed." },
    ] },
    { id: 'admin', title: 'Administration', admin: true, panels: [
      { id: 'scan', title: 'Run and schedule the scan', md: 'The scan is a job in the same bundle. *Run scan* triggers it on demand; the weekly schedule lives on the job. Multi-workspace needs classic compute (serverless cannot call another workspace’s APIs).' },
      { id: 'remote', title: 'Enable a remote workspace', md: '1. Reader service principal assigned to the remote workspace.\n2. OAuth secret in the hub secret scope.\n3. Read access: SQL entitlement, CAN_VIEW on warehouses, CAN_READ on Genie spaces, BROWSE on catalogs.\n4. For full metadata: **READ_ONLY** catalog binding to the hub (MWS-001).' },
      { id: 'genie', title: 'Genie Code instructions', md: 'Create `.assistant_workspace_instructions.md` at the workspace root from the Compass template (finding **GEN-020**).' },
    ] },
  ],
  es: [
    { id: 'overview', title: 'Visión general', panels: [
      { id: 'what', title: 'Qué es Lakehouse Compass', md: 'Compass es un **chequeo continuo de su plataforma Databricks**: seguridad, FinOps, gobernanza, performance, uso, Genie, IA, Lakebase y storage. Mide, explica el porqué y sugiere la corrección — **nunca ejecuta cambios por sí solo**.' },
      { id: 'how', title: 'Cómo funciona', md: '1. El **scan job** corre en su workspace (botón *Run scan* o programación) y lee system tables, Unity Catalog y APIs en modo solo lectura.\n2. Los resultados quedan en tablas Delta en el schema de Compass, con historial por scan.\n3. La app lee esas tablas; **Ask Compass** (⌘K) responde preguntas sobre ellas.\n\nCuando una fuente no se puede leer, Compass muestra **NOT_AVAILABLE con el motivo** en lugar de inventar datos.', go: ['/self-check'] },
      { id: 'multi', title: 'Varios workspaces (Dev / Prod)', md: 'Una sola instalación (el **hub**) diagnostica otros workspaces del mismo metastore. Use el **selector de workspace** arriba; cada workspace tiene un ambiente (**prod**, **non-prod**…).\n\n- Costos, uso, seguridad, Genie, warehouses y endpoints: todos los workspaces.\n- Metadatos UC, storage, protección y readiness: solo los catálogos que el hub puede leer (vea el hallazgo **MWS-001**).' },
    ] },
    { id: 'news', title: 'Novedades', intro: 'Notas de cada versión y el historial de deploys de esta app.', panels: [] },
    { id: 'guide', title: 'Guía por pantalla', panels: [
      { id: 'overview', title: 'Overview', md: 'Score general (0–100), cobertura de las fuentes, principales hallazgos y dominios. La cobertura indica cuánto pudo medir Compass — un score alto con cobertura baja merece cautela.', go: ['/'] },
      { id: 'finops', title: 'FinOps', md: '- **Informar:** mes a la fecha y proyección, gasto por producto en el tiempo (arrastre el control para hacer zoom; clic en una serie para detallar), a dónde va cada dólar, showback por tag.\n- **Optimizar:** matriz esfuerzo × ahorro, guardrails de compute (policy, spot, Photon) y recomendaciones con rango de ahorro.\n- **Operar:** calendario de gasto diario con anomalías.\n\nValores a **precio de lista**, sin descuentos ni infraestructura de nube.', go: ['/finops'] },
      { id: 'usage', title: 'Usage', md: 'Ritmo de uso por hora × día de la semana o del mes (SQL o compute clásico; volumen o p95 por franja) y **segmentos de usuarios** con el compute recomendado para cada uno.', go: ['/usage'] },
      { id: 'gov', title: 'Governance, Storage y Genie Readiness', md: 'Cobertura de descripciones, tags, datos sensibles, higiene de storage y preparación para Genie/Ontology. En workspaces remotos, cuentan solo los catálogos atribuidos a ellos.', go: ['/governance', '/storage', '/genie-readiness'] },
      { id: 'findings', title: 'Hallazgos y Changes', md: 'Cada hallazgo cita la regla (ej.: **FIN-110**), la evidencia y la corrección. *Draft change* crea una propuesta (pasos, código, rollback) que se aplica fuera de Compass solo tras la aprobación de un admin en **Changes**.', go: ['/findings', '/changes'] },
      { id: 'ask', title: 'Ask Compass (⌘K)', md: 'Pregunte en lenguaje natural — en cualquier idioma. Ejemplos:\n- *¿Cuánto gastó Prod este mes y cómo va a cerrar?*\n- *Compare los hallazgos de Dev y Prod.*\n- *Explique la regla FIN-113.*\n\nHaga clic en un **[ID]** de la respuesta para abrir el hallazgo. Las respuestas siempre citan las reglas usadas.', go: ['/agent'] },
    ] },
    { id: 'faq', title: 'Preguntas frecuentes', panels: [
      { id: 'na', title: '¿Qué significa NOT_AVAILABLE?', md: 'Compass no pudo leer esa fuente (permiso, recurso desactivado, red). El motivo aparece en la capability en **Self-check**. No se estima nada en su lugar.', go: ['/self-check'] },
      { id: 'price', title: '¿Por qué el costo difiere de la factura?', md: 'Compass usa el **precio de lista** de `system.billing.list_prices`. Los descuentos contractuales y los costos de nube (VMs, storage, red) no están incluidos.' },
      { id: 'fresh', title: '¿Con qué frecuencia se actualizan los datos?', md: 'En cada scan. Use *Run scan* para actualizar ahora; el historial está en **History**.', go: ['/history'] },
      { id: 'aig', title: '¿Qué es el aviso AIG-004 en el agente?', md: 'El endpoint del modelo que usa el agente no tiene guardrails ni payload logging en AI Gateway. Un admin puede **aceptar formalmente el desvío** (con justificación, auditado); el hallazgo sigue abierto hasta que el endpoint esté gobernado.' },
    ] },
    { id: 'admin', title: 'Administración', admin: true, panels: [
      { id: 'scan', title: 'Ejecutar y programar el scan', md: 'El scan es un job del mismo bundle. *Run scan* lo dispara bajo demanda; la programación semanal está en el job. Multi-workspace requiere compute clásico (el serverless no llama APIs de otro workspace).' },
      { id: 'remote', title: 'Habilitar un workspace remoto', md: '1. Service principal lector asignado al workspace remoto.\n2. OAuth secret en el secret scope del hub.\n3. Lectura: entitlement SQL, CAN_VIEW en warehouses, CAN_READ en Genie spaces, BROWSE en catálogos.\n4. Para metadatos completos: binding **READ_ONLY** de los catálogos al hub (MWS-001).' },
      { id: 'genie', title: 'Instrucciones de Genie Code', md: 'Cree `.assistant_workspace_instructions.md` en la raíz del workspace a partir de la plantilla de Compass (hallazgo **GEN-020**).' },
    ] },
  ],
};

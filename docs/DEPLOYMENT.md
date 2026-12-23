# Despliegue de Lakehouse Compass

Guía para instalar Compass en un workspace propio con Databricks Asset Bundles (DAB).
Tiempo estimado: 45–60 min la primera vez (incluye el primer escaneo, ~15 min).

> **Alternativa guiada:** el skill de Genie Code [`lakehouse-compass-deploy`](../genie-code/README.md)
> hace estos pasos desde un notebook, con verificación previa y confirmación en cada cambio.

## 0. Requisitos

| Requisito | Detalle |
|---|---|
| Databricks CLI | v0.250+ (`databricks --version`) |
| Workspace | Unity Catalog, Databricks Apps y serverless (jobs + SQL) habilitados |
| System tables | `system.billing`, `system.access`, `system.compute`, `system.query`, `system.serving` habilitadas en el metastore |
| Quien despliega | Puede crear apps y jobs, `CREATE SCHEMA` en el catálogo destino (o un schema ya creado con `CREATE TABLE`/`MODIFY`/`CREATE VOLUME`), y `SELECT` en las system tables (el escaneo corre con su identidad) |
| SQL warehouse | Uno serverless (2X-Small alcanza), con auto-stop de 5–10 min |
| LLM (opcional) | Un serving endpoint de chat para el agente, p. ej. `databricks-claude-sonnet-4-5`. Sin endpoint el resto de la app funciona igual |

> El app se compila en el compute de Databricks Apps (`app/app.yaml` hace `npm ci && npm run build`).
> No hace falta Node.js local. Despliega siempre con `databricks bundle …`, **no** con `databricks apps deploy`.

## 1. Perfil del CLI

```bash
databricks auth login --host https://<tu-workspace> --profile compass
PROFILE=compass
TARGET=mycompany   # el nombre que pongas en databricks.local.yml
```

## 2. Crear el app (para obtener su service principal)

Los jobs dan permiso al service principal (SP) del app, y ese SP se crea junto con el app.
Por eso el app se crea primero y luego se vincula al bundle:

```bash
databricks apps create lakehouse-compass --profile $PROFILE
databricks apps get lakehouse-compass --profile $PROFILE -o json | jq -r .service_principal_client_id
# → copia el UUID: es app_service_principal
```

Para usar otro nombre, reemplaza `lakehouse-compass` en estos comandos y define `app_name` en el target.

## 3. Configurar el target

```bash
cp databricks.local.yml.example databricks.local.yml
# edita: host, compass_catalog, compass_schema, compass_workspace_id,
#        sql_warehouse_id, app_service_principal, compass_llm_endpoint
```

Si el catálogo/schema **no** es `main.lakehouse_compass`, define los mismos valores en
`app/app.yaml` (`COMPASS_CATALOG` y `COMPASS_SCHEMA`; hay un ejemplo comentado). El
app lee sus tablas desde ahí.

Nombres de catálogo con guiones o que empiezan con dígito funcionan (se escapan con backticks).

## 4. Schema y permisos del SP del app

Ejecuta en un SQL editor (como dueño del catálogo/schema). Reemplaza `<sp>` por el UUID del paso 2:

```sql
CREATE SCHEMA IF NOT EXISTS main.lakehouse_compass;
GRANT USE CATALOG ON CATALOG main TO `<sp>`;
GRANT USE SCHEMA, SELECT, MODIFY, READ VOLUME ON SCHEMA main.lakehouse_compass TO `<sp>`;
```

El SP también necesita **CAN MANAGE sobre el propio app**. Así puede leer quién administra
Compass (Settings → Administradores, aprobaciones en Changes, revisión con LLM):

```bash
databricks apps update-permissions lakehouse-compass --profile $PROFILE --json \
  '{"access_control_list":[{"service_principal_name":"<sp>","permission_level":"CAN_MANAGE"}]}'
```

`CAN USE` en el warehouse y `CAN QUERY` en el endpoint LLM los asigna el bundle (recursos del app).

## 5. Desplegar

```bash
databricks bundle validate -t $TARGET -p $PROFILE
# vincula el app creado en el paso 2 al bundle (una sola vez)
databricks bundle deployment bind compass_app lakehouse-compass -t $TARGET -p $PROFILE --auto-approve
databricks bundle deploy -t $TARGET -p $PROFILE
```

Esto crea los jobs `lakehouse-compass-{scan,report,digest,setup}-<target>` con los calendarios
en **PAUSED**.

## 6. Primer escaneo y arranque del app

```bash
databricks bundle run compass_scan -t $TARGET -p $PROFILE   # ~10–20 min
databricks bundle run compass_app  -t $TARGET -p $PROFILE   # compila e inicia el app
databricks apps get lakehouse-compass -p $PROFILE           # URL y estado
```

Mientras no haya datos, las pantallas muestran fixtures de demo con la insignia "demo".
Tras el escaneo pasan a "live". La pantalla **Self-check** del app muestra los grants
del SP, la antigüedad del último escaneo y el estado del endpoint LLM. Úsala para validar la instalación.

## 7. Operación

- **Escaneo semanal:** activa el calendario de `lakehouse-compass-scan-<target>` (lunes 06:00) en Jobs, o usa el botón *Run scan* del app (solo administradores de Compass: el job corre con la identidad de quien desplegó).
- **Acceso de usuarios:** da `CAN USE` sobre el app a un grupo (Compute → Apps → lakehouse-compass → Permissions).
- **Costo:** el app cobra mientras está encendido. Detenlo fuera de horario (`databricks apps stop lakehouse-compass`) o con un job programado.
- **Actualizar:** `git pull` y luego repite `bundle deploy` + `bundle run compass_app`.

## Opcionales

| Variable | Para qué |
|---|---|
| `domains_json` | Dominios de negocio para la escalera de readiness de Genie (6 capas) |
| `tag_profile_json` | Claves de tags propias (dominio, dueño, sensibilidad) |
| `system_catalog` | Si las system tables están expuestas como espejo en otro catálogo |
| `remote_workspace_ids` + `remote_auth_scope` | Escanear varios workspaces desde una instalación (ver `MULTI_WORKSPACE_IMPACT.md`). Requiere un job cluster clásico: serverless no llama REST de otro workspace |
| `enable_llm_proxy` | El job de setup crea un endpoint LLM gobernado (`compass-llm-governed`) con AI Gateway |

## Problemas frecuentes

| Síntoma | Causa / solución |
|---|---|
| Pantallas siguen en "demo" tras el escaneo | Faltan los grants del paso 4, o el app apunta a otro catálogo (`COMPASS_CATALOG` en `app.yaml`). Espera ~1 min: el app limpia su caché al detectar un escaneo nuevo |
| `403` al aprobar cambios o revisar metadata | Falta CAN MANAGE del SP sobre el app (paso 4) |
| `INSUFFICIENT_PERMISSIONS` en el escaneo | Quien despliega no tiene `SELECT` en alguna system table. El dominio queda como NOT_AVAILABLE, sin error |
| El agente no responde | El endpoint de `compass_llm_endpoint` no existe en el workspace |
| `bind` falla porque el app ya está en el bundle | Ya está vinculado; sigue con `bundle deploy` |

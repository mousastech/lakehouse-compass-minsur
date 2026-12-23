---
name: lakehouse-compass-deploy
description: Despliega Lakehouse Compass (Databricks App + jobs de escaneo) en este workspace con Databricks Asset Bundles, siguiendo buenas prácticas de seguridad y costo. Pide catálogo, schema, nombre del app, warehouse, grupos y endpoint LLM; verifica requisitos; aprovisiona schema, app, grants y configuración; y guía el deploy y la verificación. Úsalo para "instalar Compass", "desplegar Lakehouse Compass", "actualizar Compass" o "verificar la instalación de Compass".
---

# Despliegue guiado de Lakehouse Compass

Instalas Lakehouse Compass en el workspace actual. Trabajas en un notebook (serverless sirve)
y al final en el **web terminal** para los comandos de bundle. Responde en el idioma del usuario.

## Reglas

- **Nunca** ejecutes un paso que cambie algo sin mostrar antes el resumen y recibir un "sí" explícito.
- La verificación previa (paso 2) es solo lectura. Corre siempre antes de aprovisionar.
- Mínimo privilegio: nunca concedas `ALL PRIVILEGES`, `MANAGE` ni `OWNER` al service principal del app.
- No uses ni pidas tokens personales (PAT). El notebook y el web terminal usan la identidad del usuario.
- No hagas commit de `databricks.local.yml` (está en `.gitignore`): contiene IDs del workspace.
- Si algo falla, muestra el error tal cual y la causa probable de la tabla de problemas. No improvises atajos.

## Paso 0 — Repo en un Git folder

Confirma que el repo está clonado en un Git folder del workspace (Workspace → Create → Git folder)
y anota la ruta, p. ej. `/Workspace/Users/<usuario>/lakehouse-compass`. Debe tener `databricks.yml`
en la raíz. Si no existe, pide la URL del repo y que el usuario lo clone (necesita una credencial
Git configurada en Settings → Linked accounts).

## Paso 1 — Parámetros

Pide estos valores en **un solo mensaje**, con los valores por defecto ya puestos, y confirma la tabla final:

| Parámetro | Por defecto | Regla |
|---|---|---|
| `app_name` | `lakehouse-compass` | 3–30 caracteres: minúsculas, dígitos y guiones |
| `catalog` | `main` | Catálogo existente donde el usuario tenga `CREATE SCHEMA` |
| `schema` | `lakehouse_compass` | Schema dedicado solo a Compass (no compartirlo con otros datos) |
| `target` | `prod` | Nombre del target de bundle (minúsculas) |
| `warehouse_id` | *(vacío → crear `compass-serverless`)* | Serverless 2X-Small con auto-stop de 5 min |
| `llm_endpoint` | `databricks-claude-sonnet-4-5` | Endpoint de chat existente. Vacío = sin agente |
| `admins_group` | — | Grupo que administra Compass (CAN_MANAGE en app y bundle) |
| `users_group` | — | Grupo que usa Compass (CAN_USE en el app) |
| `domains_json` | *(vacío)* | Opcional: `[{"name":"Ventas","schemas":["cat.ventas_gold"]}]` |
| `repo_path` | ruta del paso 0 | Carpeta con `databricks.yml` |

Recomienda grupos y no usuarios individuales. Si el usuario no sabe el endpoint LLM, lista los
disponibles con `WorkspaceClient().serving_endpoints.list()` y sugiere uno de chat en estado READY.

## Paso 2 — Verificación previa (solo lectura)

```python
import sys
sys.path.append(f"{repo_path}/genie-code/skills/lakehouse-compass-deploy/scripts")
import compass_installer as ci
p = ci.Params(app_name=..., catalog=..., schema=..., target=..., warehouse_id=..., llm_endpoint=...,
              admins_group=..., users_group=..., domains_json=..., repo_path=repo_path)
rows = ci.preflight(spark, p)
```

Interpreta el resultado:
- **FAIL** bloquea el despliegue: explica qué falta y quién lo resuelve (dueño del catálogo, admin del workspace).
- **WARN en system tables**: no bloquea. Ese dominio quedará como NOT_AVAILABLE. Para habilitarlo, un
  metastore admin debe dar `USE SCHEMA` + `SELECT` sobre esos schemas `system.*` a quien despliega
  (el escaneo corre con su identidad).
- **WARN de app existente**: se reutiliza el app (es una actualización).

## Paso 3 — Aprovisionar (con confirmación)

Muestra exactamente lo que se va a crear o cambiar y pide confirmación:
1. Warehouse `compass-serverless` (solo si `warehouse_id` está vacío).
2. `CREATE SCHEMA IF NOT EXISTS <catalog>.<schema>` con el tag `project=lakehouse-compass`.
3. App `<app_name>`, creado **sin compute** (no cobra hasta el deploy). Esto genera su service principal.
4. Grants al SP: `USE CATALOG` en el catálogo y `USE SCHEMA, SELECT, MODIFY, READ VOLUME` en el schema.
5. Permisos del app: el SP con CAN_MANAGE sobre sí mismo (lo necesita para leer la lista de
   administradores), `admins_group` CAN_MANAGE y `users_group` CAN_USE.
6. Escribe `databricks.local.yml` (target en `mode: production`, root_path restringido al usuario).
   Si el catálogo/schema no es `main.lakehouse_compass`, también fija `COMPASS_CATALOG`/`COMPASS_SCHEMA` en `app/app.yaml`.

```python
out = ci.provision(spark, p)   # idempotente: se puede re-ejecutar
```

## Paso 4 — Deploy (web terminal)

El app se vincula al bundle y luego se despliega. Indica al usuario que abra el **web terminal**
(en un cluster: Compute → el cluster → Apps → Web Terminal; en notebooks también puede abrirse desde el panel inferior si está habilitado)
y pegue los comandos que imprime `ci.deploy_commands(p)`:

```bash
cd "<repo_path>"
databricks bundle validate -t <target>
databricks bundle deployment bind compass_app <app_name> -t <target> --auto-approve
databricks bundle deploy -t <target>
databricks bundle run compass_scan -t <target>    # primer escaneo, 10–20 min
databricks bundle run compass_app -t <target>     # compila e inicia el app
```

`bind` solo hace falta la primera vez. Si responde que ya está vinculado, continúa.
Despliega siempre con `databricks bundle`, **nunca** con `databricks apps deploy`.

## Paso 5 — Verificación

```python
ci.verify(spark, p)
```

Espera: el app en RUNNING con su URL, una fila en `scores` y los jobs `lakehouse-compass-{scan,report,digest,setup}-<target>`.
Pide al usuario que abra la URL y revise **Overview** (insignia "live") y **Self-check**.

## Paso 6 — Operación recomendada

Propón y aplica (con confirmación) solo lo que el usuario acepte:
- **Escaneo semanal:** quita la pausa del calendario de `lakehouse-compass-scan-<target>` (lunes 06:00).
- **Costo del app:** el app cobra mientras está encendido. Propón detenerlo fuera de horario con un
  job programado que llame `WorkspaceClient().apps.stop(app_name)`, y arrancarlo con `apps.start`.
- **Actualizaciones:** pull del Git folder y luego `bundle deploy` + `bundle run compass_app`. Sin bind.
- **Revisión de accesos:** CAN_USE solo para `users_group`. Las aprobaciones de cambios las hacen los administradores definidos en Settings.

## Problemas frecuentes

| Síntoma | Causa / solución |
|---|---|
| El app sigue en "demo" tras el escaneo | Faltan grants del paso 3, o `app.yaml` apunta a otro catálogo. Espera ~1 min: el app limpia su caché al detectar un escaneo nuevo |
| `403` al aprobar cambios | Falta CAN_MANAGE del SP sobre el app → re-ejecuta `ci.provision` |
| `PERMISSION_DENIED` en `CREATE SCHEMA` | El usuario no tiene `CREATE SCHEMA` en el catálogo. El dueño debe darlo o crear el schema |
| `bind`: "already bound" | Ya está vinculado; sigue con `bundle deploy` |
| `bundle deploy`: el app ya existe y no está en el bundle | Falta el `bind` del paso 4 |
| El agente no responde | El `llm_endpoint` no existe o no está READY |
| Dominios en NOT_AVAILABLE | Quien despliega no lee esas system tables (ver paso 2) |

Más detalle: `docs/DEPLOYMENT.md` (despliegue manual con CLI) y `docs/PERMISSIONS.md`.

# Genie Code — skill de despliegue

`skills/lakehouse-compass-deploy/` es un skill de Genie Code que guía la instalación de Compass
en un workspace: pide catálogo, schema, nombre del app, warehouse, grupos y endpoint LLM; hace una
verificación de solo lectura; aprovisiona con confirmación; y guía el deploy y la verificación.

## Instalar el skill

1. Clona este repo en un Git folder del workspace.
2. Copia la carpeta `genie-code/skills/lakehouse-compass-deploy/` a una de estas rutas:
   - **Para todo el workspace:** `/Workspace/.assistant/skills/lakehouse-compass-deploy/` (requiere permisos de escritura ahí; normalmente un admin).
   - **Solo para ti:** `/Users/<tu-usuario>/.assistant/skills/lakehouse-compass-deploy/`.
   - O registra `genie-code/skills/` del Git folder en Genie Code → **Customizations → Skills → Add from workspace folder**. Así el skill se actualiza con cada pull.
3. Abre un chat nuevo de Genie Code (modo agente) en un notebook y escribe
   `@lakehouse-compass-deploy instala Compass`, o simplemente "despliega Lakehouse Compass".

El skill usa `scripts/compass_installer.py`: `preflight()` (solo lectura), `provision()` (idempotente),
`deploy_commands()` y `verify()`. También se puede usar sin Genie Code, desde un notebook.

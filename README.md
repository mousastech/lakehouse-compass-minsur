# Lakehouse Compass

The Databricks platform doctor: continuous check-up, maintenance, compliance and
remediation planning for data, compute, Unity Catalog, Genie, agents, Unity AI
Gateway, Lakebase and storage. It runs as a Databricks App (AppKit, TypeScript +
React) and a set of Lakeflow jobs (Python `compass_core` engine) deployed with
Databricks Asset Bundles.

- **Deploy:** [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md) (ES), step by step — or guided by Genie Code with the [`lakehouse-compass-deploy`](genie-code/README.md) skill.
- **Overview:** [`docs/README.md`](docs/README.md) · [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) · [`docs/PERMISSIONS.md`](docs/PERMISSIONS.md)
- **Version:** see `app/package.json` (also shown in the app sidebar and on the Help page).

Compass only reads and proposes. It never changes the platform on its own:
every remediation is a reviewed ProposedChange with a rollback.

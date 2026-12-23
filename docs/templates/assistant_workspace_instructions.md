# Workspace instructions for Genie Code (template)

> Place this file at the workspace root as `.assistant_workspace_instructions.md`
> (workspace admins only). Genie Code applies it to every user on the next
> interaction. Adapt table names and conventions to your platform.

## Cost-efficient SQL and PySpark
- Always filter by the partition / clustering columns **before** joins and aggregations.
- Never use `SELECT *` on large tables; select only the columns you need.
- When joining a large table to a small one (< 10 MB), suggest `/*+ BROADCAST(small_table) */`.
- Use `'yyyy-MM-dd'` literals for date filters so Delta can prune files.
- Prefer native SQL / Spark functions over Python UDFs (UDFs disable Photon optimisations).
- Use `CREATE OR REPLACE TEMP VIEW` for intermediate results instead of `CREATE TABLE`.
- Never write a join without a join condition (no cartesian products).
- Do not call `collect()` / `toPandas()` on large DataFrames.
- For queries running longer than 5 minutes, suggest `/optimize`.

## Data conventions (adapt)
- Prefer `gold_` / certified tables over `stg_` / bronze tables for analysis.
- Filter fact tables by their reference date column before joining.

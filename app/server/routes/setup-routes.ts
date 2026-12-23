import type { Application, Request, Response } from 'express';
import { getSpToken, normHost, runSql } from '../lib/dbx';
import { isAdmin } from '../lib/admins';
import { userEmail } from '../agent/agent-routes';
import { CAT } from '../catalog';

interface AppKitServer {
  server: { extend(fn: (app: Application) => void): void };
}

async function findSetupJobId(host: string, token: string): Promise<number | null> {
  const r = await fetch(`${host}/api/2.2/jobs/list?limit=100&expand_tasks=false`, { headers: { Authorization: `Bearer ${token}` } });
  if (!r.ok) return null;
  const j = (await r.json()) as { jobs?: { job_id: number; settings?: { name?: string } }[] };
  const m = (j.jobs || []).find((x) => (x.settings?.name || '').includes('lakehouse-compass-setup'));
  return m ? m.job_id : null;
}

/** Multi-workspace setup + governed LLM proxy, run as the compass_setup job.
 * POST /api/setup/run {mode: dry_run|apply} (Compass admins only) · GET /api/setup/runs */
export function setupSetupRoutes(appkit: AppKitServer): void {
  appkit.server.extend((app) => {
    app.post('/api/setup/run', async (req: Request, res: Response) => {
      try {
        const actor = userEmail(req);
        if (!(await isAdmin(actor))) {
          res.status(403).json({ error: 'Only Compass admins can run the setup.' });
          return;
        }
        const mode = (req.body || {}).mode === 'apply' ? 'apply' : 'dry_run';
        const host = normHost();
        const token = await getSpToken(host);
        const jobId = await findSetupJobId(host, token);
        if (!jobId) {
          res.status(404).json({ error: 'setup job not found (deploy the bundle with resources/setup_job.yml)' });
          return;
        }
        const r = await fetch(`${host}/api/2.2/jobs/run-now`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ job_id: jobId, job_parameters: undefined, notebook_params: { mode, actor } }),
        });
        if (!r.ok) {
          res.status(502).json({ error: `run-now failed (${r.status}): ${(await r.text()).slice(0, 200)}` });
          return;
        }
        const run = (await r.json()) as { run_id?: number };
        res.json({ ok: true, mode, run_id: run.run_id, job_id: jobId });
      } catch (e) {
        res.status(500).json({ error: (e instanceof Error ? e.message : String(e)).slice(0, 200) });
      }
    });

    app.get('/api/setup/runs', async (_req: Request, res: Response) => {
      try {
        const rows = await runSql(`WITH l AS (SELECT run_id FROM ${CAT}.setup_runs ORDER BY at DESC LIMIT 1)
          SELECT s.run_id, s.mode, s.step, s.workspace_id, s.status, s.detail, s.actor, s.at
          FROM ${CAT}.setup_runs s JOIN l ON s.run_id = l.run_id ORDER BY s.step`);
        res.json({ rows });
      } catch {
        res.json({ rows: [] }); // no setup run yet
      }
    });
  });
}

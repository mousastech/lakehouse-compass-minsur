import type { Application, Request, Response } from 'express';
import { CacheManager } from '@databricks/appkit';
import { userEmail } from '../agent/agent-routes';
import { isAdmin } from '../lib/admins';

interface AppKitServer {
  server: { extend(fn: (app: Application) => void): void };
}

function normHost(): string {
  let h = process.env.DATABRICKS_HOST || '';
  if (h && !h.startsWith('http')) h = `https://${h}`;
  return h.replace(/\/$/, '');
}

// Client-credentials token for the app's own service principal.
async function getSpToken(host: string): Promise<string> {
  const id = process.env.DATABRICKS_CLIENT_ID;
  const secret = process.env.DATABRICKS_CLIENT_SECRET;
  if (!id || !secret) throw new Error('service principal credentials not available');
  const r = await fetch(`${host}/oidc/v1/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: id,
      client_secret: secret,
      scope: 'all-apis',
    }),
  });
  if (!r.ok) throw new Error(`token exchange failed (${r.status})`);
  const j = (await r.json()) as { access_token?: string };
  if (!j.access_token) throw new Error('no access_token in token response');
  return j.access_token;
}

async function findScanJobId(host: string, token: string): Promise<number | null> {
  const r = await fetch(`${host}/api/2.2/jobs/list?limit=100&expand_tasks=false`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!r.ok) return null;
  const j = (await r.json()) as { jobs?: { job_id: number; settings?: { name?: string } }[] };
  // The scan job name contains "lakehouse-compass-scan"; report/digest names differ.
  const match = (j.jobs || []).find((job) =>
    (job.settings?.name || '').includes('lakehouse-compass-scan')
  );
  return match ? match.job_id : null;
}

/**
 * POST /api/scan/run — triggers the compass_scan job on demand (the app SP has
 * CAN_MANAGE_RUN on it). Returns the run id; the scan runs async on serverless
 * and lands its Delta tables in a couple of minutes. No request body needed —
 * the job carries its own workspace/catalog task parameters.
 */
// AppKit's analytics plugin caches every query result for 1 h (not configurable in
// 0.24). When a new scan finishes successfully, clear that cache so the screens show
// the new data right away. Checked via the Jobs API (no SQL warehouse wake-up) on a
// 60 s timer and whenever /api/scan/status is polled.
let lastScanEnd = 0;
async function invalidateOnNewScan(host: string, token: string, jobId: number): Promise<void> {
  const r = await fetch(`${host}/api/2.2/jobs/runs/list?job_id=${jobId}&limit=3&completed_only=true`, { headers: { Authorization: `Bearer ${token}` } });
  if (!r.ok) return;
  const runs = (((await r.json()) as { runs?: { end_time?: number; state?: { result_state?: string } }[] }).runs || []);
  const end = runs.filter((x) => x.state?.result_state === 'SUCCESS').reduce((m, x) => Math.max(m, x.end_time || 0), 0);
  if (!end) return;
  if (lastScanEnd && end > lastScanEnd) {
    try {
      await CacheManager.getInstanceSync().clear();
      console.log(`[compass] new scan finished (${new Date(end).toISOString()}) — query cache cleared`);
    } catch (e) {
      console.log(`[compass] cache clear failed: ${(e instanceof Error ? e.message : String(e)).slice(0, 120)}`);
    }
  }
  lastScanEnd = Math.max(lastScanEnd, end);
}

export function setupScanRoutes(appkit: AppKitServer): void {
  const tick = async () => {
    try {
      const host = normHost();
      const token = await getSpToken(host);
      const jobId = await findScanJobId(host, token);
      if (jobId) await invalidateOnNewScan(host, token, jobId);
    } catch {
      /* credentials not ready yet / transient */
    }
  };
  setTimeout(() => void tick(), 15_000);
  setInterval(() => void tick(), 60_000).unref?.();

  appkit.server.extend((app) => {
    // GET /api/scan/status — is a scan running right now? Drives the global
    // progress indicator. Progress is estimated from the last successful run's
    // duration (capped at 95% until the run actually finishes).
    app.get('/api/scan/status', async (_req: Request, res: Response) => {
      try {
        const host = normHost();
        const token = await getSpToken(host);
        const jobId = await findScanJobId(host, token);
        if (!jobId) return res.json({ available: false });
        const get = async (q: string) => {
          const r = await fetch(`${host}/api/2.2/jobs/runs/list?job_id=${jobId}&limit=5&${q}`, { headers: { Authorization: `Bearer ${token}` } });
          return r.ok ? (((await r.json()) as { runs?: any[] }).runs || []) : []; // eslint-disable-line @typescript-eslint/no-explicit-any
        };
        const [active, done] = await Promise.all([get('active_only=true'), get('completed_only=true')]);
        void invalidateOnNewScan(host, token, jobId);
        const lastOk = done.find((r) => r.state?.result_state === 'SUCCESS');
        const typical = lastOk ? Math.max(60, Math.round((lastOk.end_time - lastOk.start_time) / 1000)) : null;
        const run = active[0];
        const last = done[0];
        const base = {
          available: true,
          typical_seconds: typical,
          last: last
            ? { run_id: last.run_id, result: last.state?.result_state || '', ended_at: last.end_time, url: last.run_page_url }
            : null,
        };
        if (!run) return res.json({ ...base, running: false });
        const elapsed = Math.round((Date.now() - run.start_time) / 1000);
        const lc = String(run.state?.life_cycle_state || '');
        return res.json({
          ...base,
          running: true,
          run_id: run.run_id,
          url: run.run_page_url,
          started_at: run.start_time,
          elapsed_seconds: elapsed,
          phase: lc === 'PENDING' || lc === 'QUEUED' || lc === 'BLOCKED' ? 'starting' : 'running',
          progress: typical ? Math.min(95, Math.round((100 * elapsed) / typical)) : null,
        });
      } catch (e) {
        return res.json({ available: false, error: (e instanceof Error ? e.message : String(e)).slice(0, 160) });
      }
    });

    app.post('/api/scan/run', async (req: Request, res: Response) => {
      try {
        // The scan job runs with its owner's identity: only Compass administrators may trigger it.
        const who = userEmail(req);
        if (!(await isAdmin(who))) {
          return res.status(403).json({ error: `Only Compass administrators can start a scan. ${who} is not one — ask an administrator to add you in Settings.` });
        }
        const host = normHost();
        if (!host) return res.status(500).json({ error: 'DATABRICKS_HOST not set' });
        const token = await getSpToken(host);
        const jobId = await findScanJobId(host, token);
        if (!jobId) return res.status(404).json({ error: 'scan job not found' });

        const runResp = await fetch(`${host}/api/2.2/jobs/run-now`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ job_id: jobId }),
        });
        if (!runResp.ok) {
          const tx = await runResp.text();
          return res.status(502).json({ error: `run-now failed (${runResp.status}): ${tx.slice(0, 160)}` });
        }
        const run = (await runResp.json()) as { run_id?: number };
        return res.json({ ok: true, run_id: run.run_id, job_id: jobId });
      } catch (e) {
        return res.status(500).json({ error: String(e).slice(0, 200) });
      }
    });
  });
}

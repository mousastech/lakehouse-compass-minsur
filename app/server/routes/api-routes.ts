import type { Application, Request, Response } from 'express';
import { meta } from '../demo/fixtures';
import { appVersion, deployHistory, recordDeploy, releaseNotes } from '../lib/releases';
import {
  scoresRows,
  findingsRows,
  costSummaryRows,
  costDetailRows,
  finopsRecommendationsRows,
  genieSpaceInventoryRows,
  complianceRows,
  maintenanceRows,
  workspacesRows,
  trendRows,
  reportsRows,
  aiEstateRows,
  aiGatewayConfigRows,
  endpointUsageSummaryRows,
  governanceMetricsRows,
  tagRollupRows,
  tagInventoryRows,
  sensitiveColumnsRows,
  classificationCoverageRows,
  metadataReadinessDomainsRows,
  perfSummaryRows,
  computeInventoryRows,
  usageSummaryRows,
  usageHeatmapRows,
  usageActiveUsersTrendRows,
  wafScoresRows,
  wafControlsRows,
  digestsRows,
  genieReadinessRows,
  genieReadinessPillarsRows,
  genieCostSummaryRows,
  genieCostByUserRows,
  genieCostTrendRows,
  costTrendRows,
} from '../demo/dbrows';
import { domainReadinessRows, domainReadinessChecksRows, domainReadinessGraphRows } from '../demo/domainReadiness';
import { storageSummaryRows, storageTablesRows } from '../demo/storage';

// AppKit's server plugin exposes `extend` to register extra Express routes.
interface AppKitServer {
  server: {
    extend(fn: (app: Application) => void): void;
  };
}

const DEMO_MODE = process.env.COMPASS_DEMO_MODE === 'true';

/**
 * Read-only fallback API. The client reads live Delta via the analytics plugin
 * (config/queries/*.sql); when a table is empty/absent it falls back to these
 * endpoints, which return rows shaped exactly like the Delta output.
 */
export function setupApiRoutes(appkit: AppKitServer): void {
  appkit.server.extend((app) => {
    app.get('/api/health', (_req: Request, res: Response) => {
      res.json({ status: 'ok', demoMode: DEMO_MODE, ts: new Date().toISOString() });
    });

    // Release notes + deploy history (Help → What's new). Log this deploy once.
    void recordDeploy();
    app.get('/api/releases', async (_req: Request, res: Response) => {
      res.json({ version: appVersion(), releases: releaseNotes(), deploys: await deployHistory() });
    });

    app.get('/api/meta', (_req: Request, res: Response) => {
      res.json({ ...meta, demoMode: DEMO_MODE });
    });

    // The workspace this app runs in (the multi-workspace hub). Databricks Apps inject
    // DATABRICKS_WORKSPACE_ID; the client defaults the selector to it, and flags the
    // hub-only domains (UC metadata, storage, readiness) when a remote ws is selected.
    console.log(`[compass] home workspace: ${process.env.DATABRICKS_WORKSPACE_ID || '(unset)'}`);
    app.get('/api/home', (_req: Request, res: Response) => {
      res.json({ workspaceId: process.env.DATABRICKS_WORKSPACE_ID || '' });
    });

    // Signed-in user for the top-bar identity badge. Databricks Apps inject the
    // caller's identity as x-forwarded-* headers; absent locally → null.
    app.get('/api/me', (req: Request, res: Response) => {
      const email = req.header('x-forwarded-email') || null;
      const user = req.header('x-forwarded-preferred-username') || req.header('x-forwarded-user') || null;
      res.json({ email, user });
    });

    // DB-shaped fallback rows (match config/queries/*.sql output). These are DEMO
    // fixtures and are served ONLY in demo mode. In a real deployment (DEMO_MODE=false,
    // e.g. a customer workspace) they return [] so the UI shows NOT_AVAILABLE — never
    // leaking another environment's sample data (e.g. demo endpoints) to a client.
    const rows = (data: unknown[]) => (_req: Request, res: Response) =>
      res.json(DEMO_MODE ? data : []);

    app.get('/api/rows/scores', rows(scoresRows));
    app.get('/api/rows/waf_scores', rows(wafScoresRows));
    app.get('/api/rows/waf_controls', rows(wafControlsRows));
    app.get('/api/rows/digests', rows(digestsRows));
    app.get('/api/rows/findings', rows(findingsRows));
    app.get('/api/rows/cost_summary', rows(costSummaryRows));
    app.get('/api/rows/cost_detail', rows(costDetailRows));
    app.get('/api/rows/finops_recommendations', rows(finopsRecommendationsRows));
    app.get('/api/rows/genie_space_inventory', rows(genieSpaceInventoryRows));
    app.get('/api/rows/cost_trend', rows(costTrendRows));
    app.get('/api/rows/compliance', rows(complianceRows));
    app.get('/api/rows/maintenance', rows(maintenanceRows));
    app.get('/api/rows/workspaces', rows(workspacesRows));
    app.get('/api/rows/trend', rows(trendRows));
    app.get('/api/rows/reports', rows(reportsRows));
    app.get('/api/rows/ai_estate', rows(aiEstateRows));
    app.get('/api/rows/ai_gateway_config', rows(aiGatewayConfigRows));
    app.get('/api/rows/endpoint_usage_summary', rows(endpointUsageSummaryRows));
    app.get('/api/rows/governance_metrics', rows(governanceMetricsRows));
    app.get('/api/rows/tag_rollup', rows(tagRollupRows));
    app.get('/api/rows/tag_inventory', rows(tagInventoryRows));
    app.get('/api/rows/sensitive_columns', rows(sensitiveColumnsRows));
    app.get('/api/rows/classification_coverage', rows(classificationCoverageRows));
    app.get('/api/rows/metadata_readiness_domains', rows(metadataReadinessDomainsRows));
    app.get('/api/rows/perf_summary', rows(perfSummaryRows));
    app.get('/api/rows/compute_inventory', rows(computeInventoryRows));
    app.get('/api/rows/usage_summary', rows(usageSummaryRows));
    app.get('/api/rows/usage_heatmap', rows(usageHeatmapRows));
    app.get('/api/rows/usage_active_users_trend', rows(usageActiveUsersTrendRows));
    app.get('/api/rows/genie_readiness', rows(genieReadinessRows));
    app.get('/api/rows/genie_readiness_pillars', rows(genieReadinessPillarsRows));
    app.get('/api/rows/domain_readiness', rows(domainReadinessRows));
    app.get('/api/rows/domain_readiness_checks', rows(domainReadinessChecksRows));
    app.get('/api/rows/domain_readiness_graph', rows(domainReadinessGraphRows));
    app.get('/api/rows/genie_cost_summary', rows(genieCostSummaryRows));
    app.get('/api/rows/genie_cost_by_user', rows(genieCostByUserRows));
    app.get('/api/rows/genie_cost_trend', rows(genieCostTrendRows));
    app.get('/api/rows/storage_summary', rows(storageSummaryRows));
    app.get('/api/rows/storage_tables', rows(storageTablesRows));
    app.get('/api/rows/compute_guardrails', rows([]));
    app.get('/api/rows/policy_guardrails', rows([]));
    app.get('/api/rows/usage_rhythm', rows([]));
    app.get('/api/rows/user_segments', rows([]));
    app.get('/api/rows/ont_entities', rows([]));
    app.get('/api/rows/ont_edges', rows([]));
  });
}

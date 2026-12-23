WITH latest AS (SELECT workspace_id, domain, MAX(scan_id) AS scan_id FROM main.lakehouse_compass.domain_readiness GROUP BY workspace_id, domain)
SELECT t.workspace_id, t.workspace_name, t.domain, t.schemas_json, t.kinds_json, t.overall_score, t.reached_layer,
       t.guidance, t.layers_json, t.inventory_json, t.manual_json, t.errors_json, t.available, t.assessed_at, t.scan_id
FROM main.lakehouse_compass.domain_readiness t
JOIN latest l ON t.workspace_id = l.workspace_id AND t.domain = l.domain AND t.scan_id = l.scan_id
WHERE (:p_ws = '' OR t.workspace_id = :p_ws)
ORDER BY t.domain

WITH latest AS (SELECT workspace_id, domain, MAX(scan_id) AS scan_id FROM main.lakehouse_compass.domain_readiness_graph GROUP BY workspace_id, domain)
SELECT t.workspace_id, t.domain, t.nodes_json, t.edges_json
FROM main.lakehouse_compass.domain_readiness_graph t
JOIN latest l ON t.workspace_id = l.workspace_id AND t.domain = l.domain AND t.scan_id = l.scan_id
WHERE (:p_ws = '' OR t.workspace_id = :p_ws)

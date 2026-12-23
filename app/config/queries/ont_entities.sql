WITH latest AS (SELECT workspace_id, MAX(scan_id) AS scan_id FROM main.lakehouse_compass.ont_entities GROUP BY workspace_id)
SELECT t.*
FROM main.lakehouse_compass.ont_entities t
JOIN latest l ON t.workspace_id = l.workspace_id AND t.scan_id = l.scan_id
WHERE (:p_ws = '' OR t.workspace_id = :p_ws)
LIMIT 5000

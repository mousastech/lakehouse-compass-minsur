WITH latest AS (SELECT workspace_id, domain, MAX(scan_id) AS scan_id FROM main.lakehouse_compass.domain_readiness_checks GROUP BY workspace_id, domain)
SELECT t.workspace_id, t.domain, t.check_id, t.layer, t.title, t.status, t.score, t.summary, t.how, t.practice,
       t.fix_kind, t.evidence_json, t.evidence_total, t.fix_json
FROM main.lakehouse_compass.domain_readiness_checks t
JOIN latest l ON t.workspace_id = l.workspace_id AND t.domain = l.domain AND t.scan_id = l.scan_id
WHERE (:p_ws = '' OR t.workspace_id = :p_ws)
ORDER BY t.domain, t.layer, t.check_id

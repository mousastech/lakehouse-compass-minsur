import { runSql } from './dbx';
import { CAT } from '../catalog';

/** A formal, audited acceptance of a known deviation (e.g. AIG-004 on the agent
 * endpoint). It never closes the finding — it only records who accepted the
 * risk, when and why, so the UI can show a quiet badge instead of a warning. */
export interface Acceptance { rule_id: string; scope: string; reason: string; actor: string; at: string }

export async function currentAcceptance(ruleId: string, scope: string): Promise<Acceptance | null> {
  try {
    const rows = await runSql(
      `SELECT rule_id, scope, action, reason, actor, at FROM ${CAT}.risk_acceptances
       WHERE rule_id = :rule AND scope = :scope ORDER BY at DESC LIMIT 1`,
      [{ name: 'rule', value: ruleId }, { name: 'scope', value: scope }],
    );
    const r = rows[0];
    if (!r || String(r.action) !== 'ACCEPT') return null;
    return { rule_id: String(r.rule_id), scope: String(r.scope), reason: String(r.reason ?? ''), actor: String(r.actor ?? ''), at: String(r.at ?? '') };
  } catch {
    return null; // table not created yet (next scan creates it) → no acceptance
  }
}

export async function recordAcceptance(action: 'ACCEPT' | 'REVOKE', ruleId: string, scope: string, reason: string, actor: string): Promise<void> {
  await runSql(
    `INSERT INTO ${CAT}.risk_acceptances (rule_id, scope, action, reason, actor, at) VALUES (:rule, :scope, :action, :reason, :actor, :at)`,
    [
      { name: 'rule', value: ruleId },
      { name: 'scope', value: scope },
      { name: 'action', value: action },
      { name: 'reason', value: reason.slice(0, 1000) },
      { name: 'actor', value: actor },
      { name: 'at', value: new Date().toISOString() },
    ],
  );
}

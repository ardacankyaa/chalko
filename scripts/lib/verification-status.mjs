import { readTaskSnapshot, statusReport } from '../chalko/harness.mjs';
const count = value => (Number.isSafeInteger(value) && value >= 0 ? value : null);
/** Summary only: no commands, finding text, provider sessions, logs or snapshots. */
export async function verificationStatus(root) {
  let task;
  try {
    task = await readTaskSnapshot(root);
  } catch (error) {
    return {
      available: false,
      reason: error.code === 'ENOENT' ? 'no_task' : 'unavailable',
      checkedAt: new Date().toISOString(),
    };
  }
  try {
    const report = await statusReport(task),
      revision = report.gate.revision;
    return {
      available: true,
      checkedAt: new Date().toISOString(),
      status: report.status,
      mode: report.mode,
      gate: {
        status: report.gate.status,
        revision,
        reasons: report.gate.reasons
          .filter(r => typeof r === 'string' && r !== task.stopReason)
          .slice(0, 100)
          .map(r => r.slice(0, 600)),
      },
      files: report.files,
      reviewedScopes: report.reviewedScopes,
      totalScopes: report.totalScopes,
      checks: report.checks.map(({ id, required, evidence: e, current }) => ({
        id,
        required: required !== false,
        status: e?.status || 'not_run',
        exitCode: e?.exitCode ?? null,
        current,
      })),
      findings: {
        open: report.findings.filter(f => f.status === 'open').length,
        pending: report.findings.filter(f => f.status === 'pending_verification').length,
        resolved: report.findings.filter(f => f.status === 'resolved').length,
      },
      metrics: report.metrics,
      usage: {
        totalBudgetTokens: count(report.usage.totalBudgetTokens),
        unknownCalls: count(report.usage.unknownCalls),
        pendingCalls: count(report.pendingUsageCalls),
      },
      agentCalls: count(report.agentCalls),
      repairBatches: count(report.repairs),
    };
  } catch {
    return { available: false, reason: 'unavailable', checkedAt: new Date().toISOString() };
  }
}

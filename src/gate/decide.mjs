// The gate's decision for one Stop: send the agent back with a numbered list, or let it stop with a status for the person.

export const STATUS = Object.freeze({ verified: 'Verified', needsReview: 'Needs review', blocked: 'Blocked' });
const SENDS_BACK = new Set(['critical', 'high', 'medium']);

/** Findings the agent is sent back for. Low-severity findings stay in the report for the person. */
export const blockingFindings = findings => findings.filter(finding => SENDS_BACK.has(finding.severity ?? 'medium'));

/**
 * @param {{ findings: object[], coverage: string[], fingerprint: string }} result evaluate() output
 * @param {{ rounds: number, lastFingerprint: string | null }} cycle the current gate cycle
 * @param {{ maxRounds: number }} options
 * @returns {{ decision: 'continue' | 'allow', status: string, why: string, items: object[] }} items are the findings behind
 *   the decision: the ones sent back, the ones left open, or the ones that blocked it
 */
/** The status of one evaluation on its own, with no rounds: `chalko check` reports this. */
export function finalStatus(result) {
  if (result.findings.some(finding => finding.kind === 'blocked')) return STATUS.blocked;
  return blockingFindings(result.findings).length || result.coverage.length ? STATUS.needsReview : STATUS.verified;
}

export function decide(result, cycle, { maxRounds }) {
  // A check that could not run, or a config that no longer matches its pin, is not something the agent can fix by editing code.
  // The gate could not verify the work, so it goes to the person as Blocked.
  const blocked = result.findings.filter(finding => finding.kind === 'blocked');
  if (blocked.length) return { decision: 'allow', status: STATUS.blocked, why: 'blocked', items: blocked };
  const items = blockingFindings(result.findings);
  if (!items.length) {
    const status = result.coverage.length ? STATUS.needsReview : STATUS.verified;
    return { decision: 'allow', status, why: status === STATUS.verified ? 'verified' : 'coverage', items };
  }
  if (cycle.rounds >= maxRounds) return { decision: 'allow', status: STATUS.needsReview, why: 'round-limit', items };
  if (cycle.rounds > 0 && cycle.lastFingerprint === result.fingerprint)
    return { decision: 'allow', status: STATUS.needsReview, why: 'no-progress', items };
  return { decision: 'continue', status: STATUS.needsReview, why: 'findings', items };
}

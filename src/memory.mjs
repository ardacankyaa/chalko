// Explicit project guidance. These records never grant tool permissions.
function fail(code, message) {
  const error = Error(message);
  error.code = code;
  throw error;
}
export function rememberDecision(state, { topic, rule, source = 'User decision' }, now = Date.now()) {
  if (
    typeof topic !== 'string' ||
    !topic.trim() ||
    topic.length > 160 ||
    typeof rule !== 'string' ||
    !rule.trim() ||
    rule.length > 2000 ||
    typeof source !== 'string' ||
    !source.trim() ||
    source.length > 300
  )
    fail('memoryFields', 'A topic, guidance and source are required.');
  state.decisions ??= [];
  if (state.decisions.length >= 200) fail('memoryLimit', 'The decision record limit has been reached.');
  for (const d of state.decisions) if (d.topic === topic.trim() && d.active) d.active = false;
  const d = {
    id: 'decision-' + now + '-' + state.decisions.length,
    scope: state.runId,
    topic: topic.trim(),
    rule: rule.trim(),
    source: source.trim(),
    active: true,
    recordedAt: new Date(now).toISOString(),
  };
  state.decisions.push(d);
  return d;
}
export function activeDecisions(state) {
  return (state.decisions || []).filter(d => d.active && d.scope === state.runId);
}

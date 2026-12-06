import test from 'node:test';
import assert from 'node:assert/strict';
import { createTaskTimeline, recordTaskPhase, summarizeTaskPhases } from '../scripts/chalko/task-timeline.mjs';
const fixture = () => ({
  id: 'task-a',
  createdAt: new Date(1000).toISOString(),
  status: 'pending',
  taskTimeline: createTaskTimeline('task-a', 1000),
});
test('recorded phase durations conserve elapsed time and never count a later return as execution', () => {
  const s = fixture();
  const update = (status, at, execution = null) => {
    s.status = status;
    s.execution = execution;
    recordTaskPhase(s, at);
  };
  update('running', 2000, {});
  update('waiting_limit', 5000, {});
  update('waiting_limit', 7000, {});
  update('paused', 8000);
  update('needs_review', 10000);
  update('running', 12000, {});
  update('verified', 15000, {});
  const r = summarizeTaskPhases(s, { now: 30000 });
  assert.equal(r.available, true);
  assert.equal(r.completeFromCreation, true);
  assert.deepEqual(r.ms, {
    idle: 1000,
    execution: 6000,
    quota_wait: 3000,
    paused: 2000,
    needs_review: 2000,
    blocked: 0,
    verified: 0,
    unknown: 0,
  });
  assert.equal(
    Object.values(r.ms).reduce((a, b) => a + b, 0),
    14000,
  );
  assert.equal(r.unobservedTailMs, 15000);
  assert.equal(r.lastRecordedPhase, 'verified');
});
test('legacy checkpoints begin observation now without backfilling their unknown past', () => {
  const s = { id: 'task-a', createdAt: new Date(1000).toISOString(), status: 'blocked' };
  assert.equal(summarizeTaskPhases(s, { now: 10000 }).available, false);
  recordTaskPhase(s, 10000);
  const r = summarizeTaskPhases(s, { now: 11000 });
  assert.equal(r.completeFromCreation, false);
  assert.equal(r.missingBeforeMs, 9000);
  assert.equal(r.ms.blocked, 0);
  assert.equal(r.unobservedTailMs, 1000);
});
test('backward wall clock invalidates telemetry without blocking task state', () => {
  const s = fixture();
  recordTaskPhase(s, 2000);
  s.status = 'verified';
  assert.doesNotThrow(() => recordTaskPhase(s, 1500));
  assert.equal(s.status, 'verified');
  assert.deepEqual(summarizeTaskPhases(s, { now: 3000 }), { available: false, reason: 'clock_moved_backwards' });
});
test('foreign, overlapping and malformed histories cannot become trusted timing', () => {
  for (const change of [
    t => (t.taskId = 'another-task'),
    t => (t.intervals = [{ phase: 'execution', startedAt: 900, endedAt: 1000 }]),
    t => (t.current.phase = 'human-away'),
    t => (t.lastObservedAt = Infinity),
  ]) {
    const s = fixture();
    change(s.taskTimeline);
    assert.equal(summarizeTaskPhases(s, { now: 2000 }).available, false);
    assert.doesNotThrow(() => recordTaskPhase(s, 2000));
    assert.equal(s.taskTimeline.invalid, true);
  }
});
test('bounded history becomes explicitly unavailable rather than dropping inconvenient intervals', () => {
  const s = fixture();
  for (let i = 1; i <= 1025; i++) {
    s.status = i % 2 ? 'paused' : 'pending';
    recordTaskPhase(s, 1000 + i);
  }
  const r = summarizeTaskPhases(s, { now: 3000 });
  assert.equal(r.available, false);
  assert.equal(r.reason, 'interval_limit');
  assert.equal(s.taskTimeline.intervals.length, 1024);
  assert.ok(JSON.stringify(s.taskTimeline).length < 200000);
  assert.equal(s.status, 'paused');
});
test('reading timing does not append events or classify an execution-phase crash gap as human waiting', () => {
  const s = fixture();
  s.status = 'running';
  recordTaskPhase(s, 2000);
  const before = JSON.stringify(s.taskTimeline),
    r = summarizeTaskPhases(s, { now: 100000 });
  assert.equal(r.ms.execution, 0);
  assert.equal(r.unobservedTailMs, 98000);
  assert.equal(JSON.stringify(s.taskTimeline), before);
  assert.equal(r.humanAwayWaitMs, undefined);
});

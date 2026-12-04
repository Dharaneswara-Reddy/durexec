const test = require("node:test"), assert = require("node:assert");
const A = require("./static/app.js");
const ev = (event_type, payload, seq) => ({ event_type, payload, seq, created_at: '2026-12-04T05:57:52Z' });
const sch = (k, activity_type, input) => ev('ActivityTaskScheduled', { k, activity_type, input });
const done = (k, result) => ev('ActivityTaskCompleted', { k, result: result || {} });
const states = o => o.steps.map(s => s.state);

test('order progresses only as far as history says', () => {
  const o = A.deriveOrder([sch(0, 'ChargePayment'), done(0), sch(1, 'ReserveInventory')]);
  assert.deepStrictEqual(states(o), ['done', 'active', 'wait', 'wait', 'wait', 'wait']);
  assert.strictEqual(o.outcome, 'running');
});
test('failure names the step and lists real compensations', () => {
  const o = A.deriveOrder([sch(0, 'ChargePayment'), done(0), sch(1, 'ReserveInventory'),
    ev('ActivityTaskFailed', { k: 1, error: 'boom', non_retryable: true }), sch(2, 'RefundPayment'), done(2),
    ev('WorkflowExecutionFailed', { error: 'boom' })]);
  assert.deepStrictEqual(states(o).slice(0, 3), ['done', 'failed', 'wait']);
  assert.deepStrictEqual(o.undo, [{ type: 'RefundPayment', state: 'done' }]);
  assert.strictEqual(o.outcome, 'failed');
});
const turn = (k, thought, tool, args) => [sch(k, 'Plan'), done(k, { thought, tool, args }), sch(k + 1, tool, { tool, args })];
const booked = [...turn(0, 't', 'BookFlight', 'book A'), done(1, { booking_id: 'bk_1' })];
const verdict = (k, v, matched_k) => ev('SemanticDedupEvaluated', { k, verdict: v, matched_k, similarity: 0.95, intent_text: 'reserve a' }, 20);

test('suppressed repeat is not counted as a second seat', () => {
  const t = A.deriveTrip([...booked, ...turn(2, 'again', 'BookFlight', 'reserve A'), verdict(3, 'DUPLICATE', 1), done(3, { booking_id: 'bk_1' })]);
  assert.strictEqual(t.seats, 1);
  assert.deepStrictEqual([t.repeats[0].suppressed, t.repeats[0].first, t.repeats[0].second], [true, 'book A', 'reserve A']);
});
test('a repeat the engine lets through is two seats', () => {
  const t = A.deriveTrip([...booked, ...turn(2, 'again', 'BookFlight', 'reserve A'), verdict(3, 'DISTINCT', 1), done(3, { booking_id: 'bk_1' })]);
  assert.strictEqual(t.seats, 2);
  assert.strictEqual(t.repeats[0].suppressed, false);
});
test('waits for approval only after the planner says done', () => {
  assert.strictEqual(A.deriveTrip(booked).awaiting, false);
  const end = [...booked, sch(2, 'Plan'), done(2, { done: true, answer: 'ok' })];
  assert.strictEqual(A.deriveTrip(end).awaiting, true);
  assert.strictEqual(A.deriveTrip([...end, ev('SignalReceived', { name: 'HumanApproval', payload: { approved: false } })]).awaiting, false);
});
test('node changes become plain sentences', () => {
  const n = (state, healthy, shards) => [{ name: 'node-b', state, healthy, shards }];
  assert.match(A.nodeNews(n('running', true, 5), n('stopped', false, 0))[0], /node-b stopped/);
  assert.match(A.nodeNews(n('running', true, 5), n('paused', false, 0))[0], /frozen/);
  assert.deepStrictEqual(A.nodeNews(n('running', true, 5), n('running', true, 5)), []);
});

test('repeat exposes the compared text and reason, never a score', () => {
  const r = A.deriveTrip([...booked, ...turn(2, 'again', 'BookFlight', 'reserve A'),
    ev('SemanticDedupEvaluated', { k: 3, verdict: 'DUPLICATE', matched_k: 1, similarity: 1, intent_text: 'reserve a', detail: 'same route' }, 20),
    done(3, { booking_id: 'bk_1' })]).repeats[0];
  assert.deepStrictEqual([r.compared, r.detail, 'score' in r], ['reserve a', 'same route', false]);
});

test('a start that errored but reached the engine is not sent twice', async () => {
  let posts = 0;
  await A.startOnce(async (url, body) => {
    if (body) { posts++; throw Object.assign(new Error('bad gateway'), { status: 502 }); }
    return { status: 'RUNNING' };
  }, { workflow_id: 'w1' });
  assert.strictEqual(posts, 1);
});
test('a start the engine never saw is sent again', async () => {
  let posts = 0;
  await A.startOnce(async (url, body) => {
    if (body) { if (++posts === 1) throw Object.assign(new Error('x'), { status: 502 }); return {}; }
    throw Object.assign(new Error('none'), { status: 404 });
  }, { workflow_id: 'w1' });
  assert.strictEqual(posts, 2);
});

test('a verdict journaled before its step is scheduled is still applied', () => {
  const t = A.deriveTrip([...booked, sch(2, 'Plan'), done(2, { tool: 'BookFlight' }),
    verdict(3, 'DUPLICATE', 1), sch(3, 'BookFlight', { args: 'reserve A' }), done(3, { booking_id: 'bk_1' })]);
  assert.deepStrictEqual([t.seats, t.repeats[0].verdict, t.repeats[0].suppressed], [1, 'DUPLICATE', true]);
});

test('a repeat stopped by a person is marked as their decision', () => {
  const t = A.deriveTrip([...booked, sch(2, 'Plan'), done(2, { tool: 'BookFlight' }),
    verdict(3, 'ESCALATE', 1), sch(3, 'BookFlight', { args: 'reserve A' }),
    ev('SignalReceived', { name: '__adjudicate', payload: { k: 3, approved: false } }), done(3, { booking_id: 'bk_1' })]);
  assert.deepStrictEqual([t.repeats[0].suppressed, t.repeats[0].byPerson], [true, true]);
});

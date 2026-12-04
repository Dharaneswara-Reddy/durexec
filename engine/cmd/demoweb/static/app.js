'use strict';

const STEPS = [
  { type: 'ChargePayment', label: 'Payment taken', doing: 'Taking payment', icon: '💳' },
  { type: 'ReserveInventory', label: 'Items reserved', doing: 'Reserving ingredients', icon: '🧺' },
  { type: 'NotifyRestaurant', label: 'Kitchen notified', doing: 'Telling the kitchen', icon: '🔔' },
  { type: 'timer', label: 'Cooking', doing: 'Cooking', icon: '🍳' },
  { type: 'DispatchDriver', label: 'Driver on the way', doing: 'Finding a driver', icon: '🛵' },
  { type: 'end', label: 'Order complete', doing: 'Wrapping up', icon: '✅' },
];
const UNDO = {
  RefundPayment: { done: 'Money refunded', doing: 'Refunding your money', failed: 'Refund failed' },
  ReleaseInventory: { done: 'Ingredients released', doing: 'Releasing ingredients', failed: 'Releasing ingredients failed' },
  CancelRestaurantOrder: { done: 'Kitchen order cancelled', doing: 'Cancelling with the kitchen', failed: 'Kitchen cancellation failed' },
};
const AGENT_BUDGET = 4;

function indexRun(events) {
  const run = { acts: new Map(), timer: null, completed: null, failed: null, signals: [] };
  const verdicts = new Map();
  for (const e of events || []) {
    const p = e.payload || {};
    const act = run.acts.get(p.k);
    switch (e.event_type) {
      case 'ActivityTaskScheduled':
      case 'CompensationScheduled':
        run.acts.set(p.k, { k: p.k, type: p.activity_type, input: p.input || {}, state: 'active', at: e.created_at });
        break;
      case 'ActivityTaskCompleted':
      case 'CompensationCompleted':
        if (act) Object.assign(act, { state: 'done', result: p.result || {} });
        break;
      case 'ActivityTaskFailed':
      case 'CompensationFailed':
        if (act) Object.assign(act, { state: 'failed', error: p.error });
        break;
      case 'SemanticDedupEvaluated':
        verdicts.set(p.k, { verdict: p, verdictAt: e.created_at });
        break;
      case 'TimerStarted': run.timer = 'active'; break;
      case 'TimerFired': run.timer = 'done'; break;
      case 'SignalReceived': run.signals.push(p); break;
      case 'WorkflowExecutionCompleted': run.completed = p.result || {}; break;
      case 'WorkflowExecutionFailed': run.failed = p.error || 'failed'; break;
    }
  }
  // The engine journals a verdict before it schedules the step it judges.
  for (const [k, v] of verdicts) Object.assign(run.acts.get(k) || {}, v);
  return run;
}

function deriveOrder(events) {
  const run = indexRun(events);
  const acts = [...run.acts.values()];
  const outcome = run.completed ? 'done' : run.failed ? 'failed' : 'running';
  const steps = STEPS.map((s) => {
    let state = 'wait';
    if (s.type === 'timer') state = run.timer || 'wait';
    else if (s.type === 'end') state = run.completed ? 'done' : 'wait';
    else {
      const a = acts.find((x) => x.type === s.type);
      if (a) state = a.state;
    }
    return { ...s, state };
  });
  const undo = acts.filter((a) => UNDO[a.type]).map((a) => ({ type: a.type, state: a.state }));
  const broken = steps.some((s) => s.state === 'failed') || undo.length > 0;
  if (outcome === 'running' && !broken && !steps.some((s) => s.state === 'active')) {
    const next = steps.find((s) => s.state === 'wait');
    if (next) next.state = 'active';
  }
  if (outcome === 'failed') steps.forEach((s) => { if (s.state === 'active') s.state = 'wait'; });
  return { steps, undo, outcome, error: run.failed };
}

function deriveTrip(events) {
  const run = indexRun(events);
  const acts = [...run.acts.values()];
  const rejected = new Set(run.signals.filter((s) => s.name === '__adjudicate' && s.payload && !s.payload.approved).map((s) => s.payload.k));
  const approvalSignal = run.signals.find((s) => s.name === 'HumanApproval');
  const trip = { turns: [], repeats: [], seats: 0, held: null, answer: '', error: run.failed };
  let firstBooking = null;
  let planned = null;
  let plans = 0;
  let finished = false;
  for (const a of acts) {
    if (a.type === 'Plan') {
      planned = a;
      if (a.state === 'done') {
        plans++;
        if (a.result.done || !a.result.tool) { finished = true; trip.answer = a.result.answer || ''; }
      }
      continue;
    }
    if (a.type === 'Finalize') continue;
    const v = a.verdict;
    const matched = v && run.acts.get(v.matched_k);
    const reused = Boolean(v && matched && matched.state === 'done' && a.state === 'done' && (v.verdict === 'DUPLICATE' || rejected.has(a.k)));
    const turn = { k: a.k, tool: a.type, args: a.input.args || '', thought: planned && planned.result ? planned.result.thought || '' : '', state: a.state, result: a.result, error: a.error, reused };
    trip.turns.push(turn);
    if (v && v.verdict === 'ESCALATE' && a.state === 'active') trip.held = { k: a.k, at: a.verdictAt };
    if (a.type !== 'BookFlight') continue;
    if (firstBooking) {
      trip.repeats.push({
        k: a.k,
        first: ((matched || firstBooking).input.args) || '',
        second: turn.args,
        suppressed: reused,
        byPerson: rejected.has(a.k),
        pending: a.state === 'active',
        failed: a.state === 'failed',
        verdict: v ? v.verdict : null,
        compared: v ? v.intent_text || '' : '',
        model: v ? v.model : '',
        detail: v ? v.detail || '' : '',
      });
    }
    if (a.state === 'done' && !reused) {
      trip.seats++;
      if (!firstBooking) firstBooking = a;
    }
  }
  const idle = !acts.some((a) => a.state === 'active');
  trip.approval = approvalSignal ? approvalSignal.payload || {} : null;
  trip.awaiting = !run.completed && !run.failed && !approvalSignal && idle && (finished || plans >= AGENT_BUDGET);
  trip.outcome = run.completed ? 'done' : run.failed ? 'failed' : 'running';
  trip.final = run.completed;
  trip.thinking = trip.outcome === 'running' && !trip.awaiting && !trip.held;
  return trip;
}

function nodeNews(prev, next) {
  const news = [];
  for (const n of next) {
    const p = prev.find((x) => x.name === n.name);
    if (!p) continue;
    if (p.state !== n.state) {
      if (n.state === 'stopped') news.push(`${n.name} stopped. Its work should move to the others.`);
      else if (n.state === 'paused') news.push(`${n.name} is frozen. It is alive but cannot do anything.`);
      else if (p.state === 'paused') news.push(`${n.name} is unfrozen.`);
      else news.push(`${n.name} started again.`);
    } else if (p.healthy !== n.healthy && n.state === 'running') {
      news.push(n.healthy ? `${n.name} is answering again.` : `${n.name} is not answering.`);
    } else if (n.healthy && p.healthy && p.shards !== n.shards) {
      news.push(`${n.name} ${n.shards > p.shards ? 'picked up work' : 'handed over work'}: ${p.shards} → ${n.shards} shards.`);
    }
  }
  return news;
}

async function startOnce(call, body) {
  try {
    await call('/api/v1/workflows', body);
  } catch (e) {
    if (e.status && e.status < 500 && e.status !== 409) throw e;
    // A failed POST may still have taken effect, so look before sending again.
    try {
      await call(`/api/v1/workflows/${encodeURIComponent(body.workflow_id)}`);
    } catch (missing) {
      if (missing.status !== 404) throw e;
      await call('/api/v1/workflows', body);
    }
  }
}

if (typeof module !== 'undefined') module.exports = { deriveOrder, deriveTrip, nodeNews, startOnce };
if (typeof document !== 'undefined') boot();

function boot() {
  const DISHES = [
    { sku: 'masala-dosa', name: 'Masala Dosa', note: 'Crisp, potato filling', price: 120, art: '🫓', tint: '#ffe3a8' },
    { sku: 'idli-vada', name: 'Idli Vada', note: 'Two idli, one vada', price: 90, art: '🍘', tint: '#e5f0d0' },
    { sku: 'biryani', name: 'Veg Biryani', note: 'Dum cooked, raita', price: 220, art: '🍛', tint: '#ffd3b0' },
    { sku: 'paneer-tikka', name: 'Paneer Tikka', note: 'Charred, mint chutney', price: 240, art: '🍢', tint: '#ffc9c0' },
    { sku: 'filter-coffee', name: 'Filter Coffee', note: 'Strong and frothy', price: 45, art: '☕', tint: '#ead9c6' },
    { sku: 'gulab-jamun', name: 'Gulab Jamun', note: 'Warm, two pieces', price: 70, art: '🍮', tint: '#f6d5e5' },
  ];
  const FAIL_STEPS = {
    food: [['ChargePayment', 'Payment'], ['ReserveInventory', 'Reserve items'], ['NotifyRestaurant', 'Tell kitchen'], ['DispatchDriver', 'Find driver']],
    flight: [['Plan', 'Agent thinking'], ['SearchFlights', 'Flight search'], ['BookFlight', 'Seat booking']],
  };
  const SUGGESTIONS = [
    'Book me a flight from Bangalore to Delhi on Friday morning',
    'I need one seat from Mumbai to Chennai next Monday evening',
    'Book two tickets from Hyderabad to Kolkata on Saturday afternoon',
  ];
  const NODES = ['node-a', 'node-b', 'node-c'];
  const KEY = 'durexec-demo-v1';

  const $ = (id) => document.getElementById(id);
  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (v !== false && v != null) el.setAttribute(k, v === true ? '' : v);
    }
    el.append(...kids.flat().filter((c) => c != null && c !== false && c !== ''));
    return el;
  }
  const rupees = (n) => '₹' + n.toLocaleString('en-IN');

  let store = { next: 1042, items: [], current: {} };
  try {
    const saved = JSON.parse(localStorage.getItem(KEY));
    if (saved && Array.isArray(saved.items)) store = saved;
  } catch (_) { /* unreadable storage starts fresh */ }
  const save = () => {
    try { localStorage.setItem(KEY, JSON.stringify(store)); } catch (_) { /* private mode */ }
  };

  const live = new Map();
  const cart = new Map();
  const queued = {};
  const drawn = {};
  const feed = [];
  let tab = location.hash === '#flight' ? 'flight' : 'food';
  let nodes = null;
  let sending = false;
  let controlDown = false;

  async function call(url, body, headers) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 12000);
    try {
      const res = await fetch(url, body === undefined ? { signal: ctl.signal, cache: 'no-store' } : {
        method: 'POST', signal: ctl.signal, headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
      });
      const text = await res.text();
      let data = null;
      try { data = text ? JSON.parse(text) : null; } catch (_) { /* non-JSON error body */ }
      if (!res.ok) {
        const err = new Error((data && (data.message || data.error)) || `request failed (${res.status})`);
        err.status = res.status;
        throw err;
      }
      return data;
    } finally {
      clearTimeout(timer);
    }
  }

  function say(text, tone) {
    feed.unshift({ text, tone: tone || 'info', time: new Date().toLocaleTimeString('en-IN', { hour12: false }) });
    feed.length = Math.min(feed.length, 40);
    $('feed').replaceChildren(...feed.map((f) => h('li', { class: f.tone }, h('time', {}, f.time), h('span', {}, f.text))));
  }

  const name = (item) => `${item.kind === 'food' ? 'Order' : 'Trip'} #${item.no}`;
  const current = (kind) => store.items.find((i) => i.id === store.current[kind]);

  async function arm(item, step, mode) {
    const label = FAIL_STEPS[item.kind].find((s) => s[0] === step)[1];
    try {
      await call('/api/v1/admin/fail-step', { workflow_id: item.id, activity_type: step, attempts: 1, non_retryable: mode === 'permanent' });
      item.armed = { ...item.armed, [step]: mode };
      save();
      say(`${name(item)}: "${label}" is set to fail ${mode === 'once' ? 'once (temporary)' : 'permanently'}.`, 'warn');
    } catch (e) {
      say(`Could not set up the failure for "${label}": ${e.message}`, 'bad');
    }
    render();
  }

  async function start(kind, input, extra) {
    if (sending) return false;
    sending = true;
    render();
    const no = store.next;
    const id = `web-${kind}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const body = {
      workflow_id: id,
      workflow_type: kind === 'food' ? 'DeliveryOrder' : 'TravelAgent',
      input: kind === 'food' ? { order_id: id, ...input } : { request_id: id, ...input },
    };
    try {
      await startOnce(call, body);
    } catch (e) {
      say(`That did not go through: ${e.message}`, 'bad');
      $(kind + '-error').textContent = `Could not send: ${e.message}. Please try again.`;
      sending = false;
      render();
      return false;
    }
    $(kind + '-error').textContent = '';
    const item = { id, no, kind, armed: {}, ...extra };
    store.next = no + 1;
    store.items = [item, ...store.items].slice(0, 12);
    store.current[kind] = id;
    save();
    say(`${name(item)} sent to the engine.`);
    const pending = Object.entries(queued).filter(([step]) => FAIL_STEPS[kind].some((s) => s[0] === step));
    for (const [step, mode] of pending) {
      delete queued[step];
      await arm(item, step, mode);
    }
    sending = false;
    render();
    return true;
  }

  async function placeOrder() {
    const lines = DISHES.filter((d) => cart.get(d.sku)).map((d) => ({ sku: d.sku, name: d.name, price: d.price, quantity: cart.get(d.sku) }));
    if (!lines.length) return;
    const total = lines.reduce((sum, l) => sum + l.price * l.quantity, 0);
    const ok = await start('food', {
      customer_id: 'panel-guest', restaurant_id: 'tiffin-lane',
      items: lines.map((l) => ({ sku: l.sku, quantity: l.quantity })),
      amount_cents: total * 100, currency: 'INR', prep_time_ns: 10000000000,
    }, { lines, total });
    if (ok) { cart.clear(); render(); }
  }

  async function sendTrip(goal) {
    const forget = $('forget').checked;
    const ok = await start('flight', { user_id: 'panel-guest', goal, forget_after_booking: forget }, { goal, forget });
    if (ok) $('goal').value = '';
  }

  async function signal(item, signalName, payload) {
    try {
      await call(`/api/v1/workflows/${encodeURIComponent(item.id)}/signals`, { name: signalName, payload });
      say(`${name(item)}: your answer was recorded.`);
    } catch (e) {
      say(`Your answer may not have arrived: ${e.message}. Check the card before pressing again.`, 'bad');
      delete drawn.thread;
    }
  }

  function news(item, view) {
    const out = [];
    if (item.kind === 'food') {
      view.steps.forEach((s) => {
        if (s.state === 'done') out.push([`${s.label}.`, 'good']);
        if (s.state === 'failed') out.push([`The "${s.label}" step failed.`, 'bad']);
      });
      view.undo.forEach((u) => { if (u.state !== 'active') out.push([`${UNDO[u.type][u.state]}.`, u.state === 'done' ? 'warn' : 'bad']); });
      if (view.outcome === 'failed') out.push(['Order stopped.', 'bad']);
    } else {
      view.turns.forEach((t) => {
        if (t.state !== 'done') return;
        if (t.reused) out.push(['Repeat booking recognised and not run again.', 'good']);
        else if (t.tool === 'BookFlight') out.push([`A seat was booked.`, 'warn']);
        else out.push(['Flight search finished.', 'info']);
      });
      if (view.seats > 1) out.push([`${view.seats} seats are booked for one request.`, 'bad']);
      if (view.awaiting) out.push(['Waiting for your approval.', 'warn']);
      if (view.outcome === 'done') out.push(['Trip request finished.', 'good']);
      if (view.outcome === 'failed') out.push(['Trip request failed.', 'bad']);
    }
    return out;
  }

  async function refresh(item) {
    let entry = live.get(item.id);
    if (entry && entry.settled) return;
    try {
      const base = `/api/v1/workflows/${encodeURIComponent(item.id)}`;
      const history = await call(base + '/history');
      const events = history.events || [];
      const view = item.kind === 'food' ? deriveOrder(events) : deriveTrip(events);
      let status = null;
      if (view.outcome === 'failed') status = (await call(base)).status;
      const lines = news(item, view);
      if (entry && entry.view) {
        const seen = entry.seen;
        lines.forEach(([text, tone], i) => {
          const tag = text + '#' + lines.slice(0, i).filter((l) => l[0] === text).length;
          if (!seen.has(tag)) say(`${name(item)}: ${text}`, tone);
        });
      }
      const seen = new Set(lines.map(([text], i) => text + '#' + lines.slice(0, i).filter((l) => l[0] === text).length));
      entry = { view, events, status, seen, history, settled: view.outcome !== 'running' && status !== 'COMPENSATING', misses: 0 };
      live.set(item.id, entry);
    } catch (e) {
      entry = entry || { view: null, seen: new Set() };
      entry.misses = (entry.misses || 0) + 1;
      entry.problem = e.status === 404 ? 'missing' : 'unreachable';
      live.set(item.id, entry);
    }
  }

  function once(slot, data, build) {
    const sig = JSON.stringify(data);
    if (drawn[slot] === sig) return false;
    drawn[slot] = sig;
    $(slot).replaceChildren(...build().filter(Boolean));
    return true;
  }

  function history(kind) {
    const mine = store.items.filter((i) => i.kind === kind).slice(0, 5);
    once(kind + '-history', [mine.map((i) => i.id), store.current[kind]], () => mine.map((i) => h('button', {
      class: i.id === store.current[kind] ? 'chip on' : 'chip', type: 'button',
      onclick: () => { store.current[kind] = i.id; save(); render(); },
    }, '#' + i.no)));
  }

  function renderMenu() {
    once('menu', [...cart], () => DISHES.map((d) => {
      const qty = cart.get(d.sku) || 0;
      const set = (n) => { if (n > 0) cart.set(d.sku, Math.min(n, 9)); else cart.delete(d.sku); render(); };
      return h('article', { class: qty ? 'dish picked' : 'dish' },
        h('div', { class: 'plate', style: `--tint:${d.tint}`, 'aria-hidden': 'true' }, d.art),
        h('div', { class: 'dish-text' }, h('h3', {}, d.name), h('p', {}, d.note), h('strong', {}, rupees(d.price))),
        qty
          ? h('div', { class: 'stepper' },
            h('button', { type: 'button', 'aria-label': `Remove one ${d.name}`, onclick: () => set(qty - 1) }, '−'),
            h('span', {}, String(qty)),
            h('button', { type: 'button', 'aria-label': `Add one ${d.name}`, onclick: () => set(qty + 1) }, '+'))
          : h('button', { type: 'button', class: 'add', onclick: () => set(1) }, 'Add'));
    }));
  }

  function renderCart() {
    once('cart', [[...cart], sending], () => {
      const picked = DISHES.filter((d) => cart.get(d.sku));
      const total = picked.reduce((s, d) => s + d.price * cart.get(d.sku), 0);
      return [
        h('div', { class: 'cart-lines' }, picked.length
          ? picked.map((d) => h('span', {}, `${cart.get(d.sku)} × ${d.name}`))
          : h('em', {}, 'Your basket is empty. Add a dish.')),
        h('button', { type: 'button', class: 'primary', disabled: !picked.length || sending, onclick: placeOrder },
          sending ? 'Sending…' : picked.length ? `Place order · ${rupees(total)}` : 'Place order'),
      ];
    });
  }

  function waitingNote(entry) {
    if (!entry || !entry.view) {
      return entry && entry.misses > 3
        ? (entry.problem === 'missing' ? 'The engine has no record of this one (the database may have been reset).' : 'Cannot reach the engine right now. Still trying…')
        : 'Sending to the kitchen of servers…';
    }
    return entry.misses > 2 ? 'Connection is shaky. Showing the last thing we know.' : '';
  }

  function renderOrder() {
    history('food');
    const item = current('food');
    const entry = item && live.get(item.id);
    once('tracker', [item, entry && entry.view, entry && entry.status, waitingNote(entry)], () => {
      if (!item) return [h('div', { class: 'empty' }, h('div', { class: 'empty-art' }, '🛵'), h('p', {}, 'Your order tracker will appear here.'))];
      const view = entry && entry.view;
      const head = h('header', { class: 'ticket-head' }, h('h3', {}, name(item)), h('strong', {}, rupees(item.total)),
        h('p', {}, item.lines.map((l) => `${l.quantity} × ${l.name}`).join(', ')));
      if (!view) return [head, h('p', { class: 'note' }, waitingNote(entry))];
      const failedStep = view.steps.find((s) => s.state === 'failed');
      const undone = view.undo.length && view.undo.every((u) => u.state === 'done');
      let banner = null;
      if (view.outcome === 'done') banner = h('div', { class: 'banner good' }, 'Done. The driver has your order.');
      else if (entry.status === 'COMPENSATING_FAILED') banner = h('div', { class: 'banner bad' }, 'An undo step failed. A person has to fix this order.');
      else if (view.outcome === 'failed') {
        banner = h('div', { class: 'banner bad' }, `Order cancelled: "${failedStep ? failedStep.label : 'a step'}" failed. `,
          undone ? 'Everything done before it was undone.' : view.undo.length ? '' : 'Nothing had happened yet, so there was nothing to undo.');
      }
      const steps = h('ol', { class: 'steps' }, view.steps.map((s) => {
        const armed = item.armed[s.type];
        let sub = s.state === 'active' ? s.doing + '…' : s.state === 'failed' ? 'This step failed' : '';
        if (armed === 'once' && s.state === 'done') sub = 'A one-time failure was set here. The step still went through.';
        else if (armed && s.state === 'active') sub = `${s.doing}… (set to fail ${armed === 'once' ? 'once' : 'permanently'})`;
        return h('li', { class: s.state }, h('i', {}, s.state === 'failed' ? '✕' : s.icon), h('div', {}, h('b', {}, s.label), sub && h('small', {}, sub)));
      }));
      const undo = view.undo.length > 0 && h('div', { class: 'undo' }, h('h4', {}, 'Undoing what was already done'),
        view.undo.map((u) => h('div', { class: 'undo-row ' + u.state }, h('i', {}, u.state === 'done' ? '↩' : u.state === 'failed' ? '✕' : '…'),
          UNDO[u.type][u.state === 'active' ? 'doing' : u.state])));
      const note = waitingNote(entry);
      return [head, note && h('p', { class: 'note' }, note), banner, steps, undo].filter(Boolean);
    });
  }

  function searchCard(turn) {
    const rows = (turn.result && turn.result.results) || [];
    return h('div', { class: 'results' }, rows.map((r) => h('div', { class: 'flight-row' },
      h('b', {}, r.flight), h('span', {}, `${r.depart} → ${r.arrive}`), h('strong', {}, r.fare))));
  }

  function repeatCard(r) {
    let tone = 'bad';
    let title = 'The engine did NOT stop the repeat. The seat was booked again.';
    if (r.suppressed) { tone = 'good'; title = r.byPerson ? 'The check was unsure, you said it is a repeat. No second seat.' : 'Repeat stopped. The first booking was reused, no second seat.'; }
    else if (r.pending) { tone = 'warn'; title = 'The agent is asking to book again. Waiting for the result…'; }
    else if (r.failed) { tone = 'warn'; title = 'The second booking attempt failed. No second seat.'; }
    const verdict = { DUPLICATE: 'Same request', DISTINCT: 'Different request', ESCALATE: 'Not sure' }[r.verdict] || 'No check recorded';
    return h('div', { class: 'repeat ' + tone }, h('h4', {}, title),
      h('div', { class: 'wordings' },
        h('div', {}, h('small', {}, 'First time'), h('p', {}, '“' + r.first + '”')),
        h('div', {}, h('small', {}, 'Asked again'), h('p', {}, '“' + r.second + '”'))),
      h('dl', {},
        h('dt', {}, 'Duplicate check said'), h('dd', {}, verdict),
        r.compared && h('dt', {}, 'Text it checked'), r.compared && h('dd', {}, '“' + r.compared + '”'),
        r.detail && h('dt', {}, 'Why'), r.detail && h('dd', {}, r.detail),
        r.model && h('dt', {}, 'Model'), r.model && h('dd', {}, r.model)));
  }

  function renderChat() {
    history('flight');
    const item = current('flight');
    const entry = item && live.get(item.id);
    const view = entry && entry.view;
    const held = view && view.held && Date.now() - Date.parse(view.held.at) > 4000;
    const changed = once('thread', [item, view, waitingNote(entry), held], () => {
      const bot = (...kids) => h('div', { class: 'msg bot' }, ...kids);
      if (!item) {
        return [bot(h('p', {}, 'Hi, I am your travel agent. Tell me where you want to go.')),
          h('div', { class: 'suggest' }, SUGGESTIONS.map((s) => h('button', { type: 'button', onclick: () => { $('goal').value = s; $('goal').focus(); } }, s)))];
      }
      const out = [h('div', { class: 'msg me' }, h('p', {}, item.goal), h('small', {}, name(item) + (item.forget ? ' · agent will forget its booking' : '')))];
      const note = waitingNote(entry);
      if (note) out.push(h('p', { class: 'note' }, view ? note : note.replace('kitchen of servers', 'servers')));
      if (!view) return out;
      for (const t of view.turns) {
        if (t.thought) out.push(bot(h('p', { class: 'thought' }, t.thought)));
        const search = t.tool === 'SearchFlights';
        const status = t.state === 'active' ? (search ? 'Searching…' : 'Booking…') : t.state === 'failed' ? (search ? 'Search failed' : 'Booking failed')
          : t.reused ? 'Not booked again' : search ? 'Search results' : 'Seat booked';
        out.push(bot(h('div', { class: `action ${t.state}${t.reused ? ' reused' : ''}` }, h('b', {}, (search ? '🔎 ' : '🎫 ') + status), h('p', {}, '“' + t.args + '”'),
          search && t.state === 'done' && searchCard(t),
          !search && t.state === 'done' && h('span', { class: 'ref' }, `${t.result.flight} · ${t.result.status} · ref ${t.result.booking_id}`),
          t.error && h('p', { class: 'err' }, 'This step failed.'))));
        const repeat = view.repeats.find((r) => r.k === t.k);
        if (repeat) out.push(repeatCard(repeat));
      }
      if (held) {
        out.push(h('div', { class: 'approve' }, h('h4', {}, 'The duplicate check is unsure. Is this a new booking?'),
          h('button', { type: 'button', class: 'yes', onclick: () => signal(item, '__adjudicate', { k: view.held.k, approved: false, reviewer: 'panel' }) }, 'No, it is a repeat'),
          h('button', { type: 'button', class: 'no', onclick: () => signal(item, '__adjudicate', { k: view.held.k, approved: true, reviewer: 'panel' }) }, 'Yes, book it')));
      }
      if (view.answer) out.push(bot(h('p', {}, view.answer)));
      if (view.awaiting) {
        const answer = (approved) => (ev) => {
          ev.target.parentNode.querySelectorAll('button').forEach((b) => { b.disabled = true; });
          signal(item, 'HumanApproval', { approved, reviewer: 'panel' });
        };
        out.push(h('div', { class: 'approve' }, h('h4', {}, 'Your approval is needed'),
          h('p', {}, view.seats ? 'The seat is already booked. Approve to issue the ticket. Rejecting does not cancel the booking.' : 'No seat has been booked yet.'),
          h('button', { type: 'button', class: 'yes', onclick: answer(true) }, 'Approve'),
          h('button', { type: 'button', class: 'no', onclick: answer(false) }, 'Reject')));
      }
      if (view.thinking && !view.turns.some((t) => t.state === 'active')) out.push(bot(h('p', { class: 'typing' }, 'Thinking', h('i'), h('i'), h('i'))));
      if (view.outcome === 'done') {
        if (view.final.approved) {
          const seats = view.turns.filter((t) => t.tool === 'BookFlight' && t.state === 'done' && !t.reused);
          out.push(h('div', { class: 'pass' }, h('header', {}, h('b', {}, '✈ Skylark ticket'), h('span', {}, view.final.confirmation_id || '')),
            seats.map((t) => h('div', { class: 'pass-row' }, h('strong', {}, t.result.flight), h('span', {}, t.result.itinerary || t.args), h('em', {}, t.result.booking_id))),
            !seats.length && h('p', {}, 'No seat was booked.'), h('p', {}, view.final.answer || '')));
        } else {
          out.push(bot(h('p', {}, view.seats ? 'You rejected it, so no ticket was issued. Note: the booked seat was not cancelled.' : 'You rejected it. Nothing was booked.')));
        }
      }
      if (view.outcome === 'failed') out.push(h('div', { class: 'banner bad' }, 'This request failed. Nothing after the failed step was run.'));
      return out;
    });
    if (changed) $('thread').scrollTop = $('thread').scrollHeight;
    const seats = view ? view.seats : 0;
    $('seats').textContent = view ? String(seats) : '–';
    $('seat-box').className = 'seat-box' + (seats > 1 ? ' bad' : seats === 1 ? ' good' : '');
    $('send').disabled = sending;
  }

  function renderBreak() {
    const item = current(tab);
    const entry = item && live.get(item.id);
    const view = entry && entry.view;
    const running = view && view.outcome === 'running';
    const open = (step) => running && (tab === 'food'
      ? view.steps.some((s) => s.type === step && (s.state === 'wait' || s.state === 'active'))
      : !view.awaiting);
    once('failures', [tab, item && item.id, FAIL_STEPS[tab].map(([s]) => [open(s), queued[s], item && item.armed[s]])], () => FAIL_STEPS[tab].map(([step, label]) => {
      const now = open(step);
      const state = now ? item.armed[step] : queued[step];
      const button = (mode, text) => h('button', {
        type: 'button', class: state === mode ? 'on' : '', 'aria-pressed': String(state === mode),
        onclick: () => {
          if (now) { arm(item, step, mode); return; }
          if (queued[step] === mode) delete queued[step]; else queued[step] = mode;
          render();
        },
      }, text);
      return h('div', { class: 'fail-row' }, h('span', {}, label, h('small', {}, now ? 'on this ' + (tab === 'food' ? 'order' : 'trip') : 'on the next one')), button('once', 'Once'), button('permanent', 'Permanent'));
    }));
  }

  function renderNodes() {
    once('nodes', [nodes, controlDown], () => NODES.map((nodeName) => {
      const n = nodes && nodes.find((x) => x.name === nodeName);
      const state = !n || controlDown ? 'unknown' : n.state === 'running' && !n.healthy ? 'silent' : n.state;
      const label = { running: 'Running', paused: 'Frozen', stopped: 'Stopped', silent: 'Not answering', unknown: 'Unknown' }[state] || state;
      const act = (action, text, enabled) => h('button', { type: 'button', disabled: !enabled, onclick: () => control(nodeName, action, text) }, text);
      return h('div', { class: 'server ' + state },
        h('div', { class: 'server-top' }, h('i'), h('b', {}, nodeName), h('span', {}, label)),
        h('div', { class: 'server-load' }, state === 'running' ? `${n.shards} shards` : '—'),
        h('div', { class: 'server-actions' },
          act('kill', 'Crash', n && n.state !== 'stopped'),
          n && n.state === 'paused' ? act('unpause', 'Unfreeze', true) : act('pause', 'Freeze', n && n.state === 'running'),
          act('start', 'Start', n && n.state === 'stopped')));
    }));
  }

  async function control(nodeName, action, text) {
    say(`You pressed ${text} on ${nodeName}.`, 'warn');
    try {
      await call(`/control/nodes/${nodeName}/${action}`, {}, { 'X-Demo': '1' });
    } catch (e) {
      say(`${text} on ${nodeName} did not work: ${e.message}`, 'bad');
    }
  }

  function renderTech() {
    if (!$('tech').open) return;
    const item = current(tab);
    const entry = item && live.get(item.id);
    const text = entry && entry.history
      ? [`workflow_id  ${item.id}`, `run_id       ${entry.history.run_id}`, `shard_id     ${entry.history.shard_id}`, '',
        ...entry.events.map((e) => `${String(e.seq).padStart(3)}  ${e.event_type}  ${JSON.stringify(e.payload)}`)].join('\n')
      : 'Nothing to show yet.';
    if ($('tech-body').textContent !== text) $('tech-body').textContent = text;
  }

  function render() {
    for (const t of ['food', 'flight']) {
      $('view-' + t).hidden = t !== tab;
      $('tab-' + t).setAttribute('aria-selected', String(t === tab));
    }
    renderMenu();
    renderCart();
    renderOrder();
    renderChat();
    renderBreak();
    renderNodes();
    renderTech();
  }

  async function pollItems() {
    const wanted = new Set([current('food'), current('flight'), ...store.items.slice(0, 4)].filter(Boolean));
    await Promise.all([...wanted].map(refresh));
    render();
    setTimeout(pollItems, 1000);
  }

  async function pollNodes() {
    try {
      const data = await call('/control/nodes');
      if (controlDown) say('Server controls are back.');
      controlDown = false;
      if (nodes) nodeNews(nodes, data.nodes).forEach((t) => say(t, /stopped|frozen|not answering/.test(t) ? 'bad' : 'info'));
      nodes = data.nodes;
    } catch (e) {
      if (!controlDown) say('Cannot read server states right now.', 'bad');
      controlDown = true;
    }
    renderNodes();
    setTimeout(pollNodes, 1000);
  }

  for (const t of ['food', 'flight']) {
    $('tab-' + t).addEventListener('click', () => { tab = t; location.hash = t; render(); });
  }
  $('composer').addEventListener('submit', (e) => {
    e.preventDefault();
    const goal = $('goal').value.trim();
    if (goal) sendTrip(goal);
  });
  $('tech').addEventListener('toggle', renderTech);
  say('Watching the servers.');
  render();
  pollItems();
  pollNodes();
}

'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  TARGETS, probeTarget, checkTargets, emptyState, prepareState, sendPending, sendResend, parseState,
} = require('./monitor.cjs');

const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json', ...headers },
});
const find = (id) => TARGETS.find((target) => target.id === id);
const uuid = (sequence) => `00000000-0000-4000-8000-${String(sequence).padStart(12, '0')}`;
const readout = (observations = {}) => Object.fromEntries(TARGETS.map(({ id }) => [
  id, observations[id] || { ok: true, status: 200 },
]));

test('probes are fixed public HTTPS routes without redirect following or credentials', async () => {
  assert.deepEqual(TARGETS.map(({ url }) => url), [
    'https://fiinvest.net/health',
    'https://ladob.fiinvest.net/health',
    'https://fiinvest.net:8443/resgate-health',
  ]);
  const fetchImpl = async (url, request) => {
    assert.equal(url, 'https://fiinvest.net/health');
    assert.equal(request.method, 'GET');
    assert.equal(request.redirect, 'error');
    assert.equal(request.credentials, 'omit');
    assert.deepEqual(request.headers, { accept: 'application/json' });
    assert.ok(request.signal instanceof AbortSignal);
    return json({ ok: true, ignored: 'untrusted field' });
  };
  assert.deepEqual(await probeTarget(find('principal'), { fetchImpl }), { ok: true, status: 200 });
});

test('probe errors retain only HTTP status when known', async () => {
  const responses = [
    [() => json({ ok: true }, 503), { ok: false, status: 503 }],
    [() => json({ ok: 'true' }), { ok: false, status: 200 }],
    [() => json(null), { ok: false, status: 200 }],
    [() => new Response('<html>secret body</html>'), { ok: false, status: 200 }],
    [() => new Response('unparseable', { headers: { 'content-type': 'application/json' } }), { ok: false, status: 200 }],
    [() => { throw new Error('TLS, timeout, or redirect error with untrusted details'); }, { ok: false, status: null }],
  ];
  for (const [fetchImpl, expected] of responses) {
    assert.deepEqual(await probeTarget(find('principal'), { fetchImpl }), expected);
  }
});

test('health response size is bounded by header and streamed bytes', async () => {
  const oversized = json({ ok: true }, 200, { 'content-length': '5000' });
  assert.deepEqual(await probeTarget(find('principal'), { fetchImpl: async () => oversized }), {
    ok: false, status: 200,
  });

  let cancelled = false;
  const streaming = new Response(new ReadableStream({
    pull(controller) { controller.enqueue(new Uint8Array(600)); },
    cancel() { cancelled = true; },
  }), { headers: { 'content-type': 'application/json' } });
  assert.deepEqual(await probeTarget(find('principal'), { fetchImpl: async () => streaming }), {
    ok: false, status: 200,
  });
  assert.equal(cancelled, true);
});

test('only first failures are retried after one 30-second wait', async () => {
  let phase = 'initial';
  const probes = [];
  const wait = async (delay) => {
    assert.equal(delay, 30_000);
    assert.equal(probes.length, 3);
    phase = 'confirmation';
  };
  const fetchImpl = async (url) => {
    const target = TARGETS.find((entry) => entry.url === url);
    probes.push([target.id, phase]);
    if (target.id === 'principal') return json({ ok: true });
    if (target.id === 'lado-b' && phase === 'confirmation') return json({ ok: true });
    return json({ ok: false }, 503);
  };
  assert.deepEqual(await checkTargets({ fetchImpl, wait }), readout({ rescue: { ok: false, status: 503 } }));
  assert.deepEqual(probes, [
    ['principal', 'initial'], ['lado-b', 'initial'], ['rescue', 'initial'],
    ['lado-b', 'confirmation'], ['rescue', 'confirmation'],
  ]);
});

test('healthy run takes one sample and creates no notification', async () => {
  const results = await checkTargets({
    fetchImpl: async () => json({ ok: true }),
    wait: () => assert.fail('healthy probes must finish without retry'),
  });
  const state = prepareState(emptyState(), results, () => assert.fail('no transition needs an ID'));
  assert.equal(state.targets.principal.ok, true);
  assert.equal(state.targets.principal.pending, null);
});

test('confirmed outage and recovery each alert once across persisted runs', async () => {
  const sent = [];
  const send = async (target, event) => {
    sent.push([target.id, event.type, event.id]);
    return true;
  };
  const down = readout({ rescue: { ok: false, status: 503 } });
  const outage = prepareState(emptyState(), down, () => uuid(1));
  const afterOutage = (await sendPending(outage, send)).state;
  const repeated = prepareState(parseState(JSON.stringify(afterOutage)), down, () => assert.fail('duplicate outage'));
  assert.deepEqual(await sendPending(repeated, send), { state: repeated, delivered: [], failed: [] });
  const recovery = prepareState(repeated, readout(), () => uuid(2));
  const afterRecovery = (await sendPending(recovery, send)).state;
  const stable = prepareState(parseState(JSON.stringify(afterRecovery)), readout(), () => assert.fail('duplicate recovery'));
  await sendPending(stable, send);
  assert.deepEqual(sent, [['rescue', 'outage', uuid(1)], ['rescue', 'recovery', uuid(2)]]);
});

test('pending notification retains its original ID after an ambiguous delivery failure', async () => {
  const start = prepareState(emptyState(), readout({ rescue: { ok: false, status: null } }), () => uuid(1));
  const failed = await sendPending(start, async () => { throw new Error('untrusted provider message'); });
  assert.deepEqual(failed.failed, [{ target: 'rescue', type: 'outage' }]);
  const observedRecovery = prepareState(parseState(JSON.stringify(failed.state)), readout());
  assert.deepEqual(observedRecovery.targets.rescue.pending, { type: 'outage', id: uuid(1) });
  const retried = await sendPending(observedRecovery, async (_target, event) => event.id === uuid(1));
  assert.deepEqual(retried.delivered, [{ target: 'rescue', type: 'outage' }]);
  const next = prepareState(retried.state, readout(), () => uuid(2));
  assert.deepEqual(next.targets.rescue.pending, { type: 'recovery', id: uuid(2) });
});

test('state accepts only public health results and fixed-schema notification metadata', () => {
  const normal = emptyState();
  assert.deepEqual(parseState(JSON.stringify(normal)), normal);
  for (const input of ['null', 'not json', ' '.repeat(5000), '{"version":2}']) assert.throws(() => parseState(input));
  const contaminated = structuredClone(normal);
  contaminated.targets.rescue.body = 'unsafe collected payload';
  assert.throws(() => parseState(JSON.stringify(contaminated)));
  const fabricated = structuredClone(normal);
  fabricated.targets.rescue = { ok: false, status: 504, alertedDown: true, pending: { type: 'outage', id: uuid(1) } };
  assert.throws(() => parseState(JSON.stringify(fabricated)));
});

test('Resend uses fixed addresses, idempotency, and ignores the provider body', async () => {
  let invoked = false;
  const fetchImpl = async (url, request) => {
    invoked = true;
    assert.equal(url, 'https://api.resend.com/emails');
    assert.equal(request.method, 'POST');
    assert.equal(request.redirect, 'error');
    assert.equal(request.headers.authorization, 'Bearer fixture-placeholder');
    assert.equal(request.headers['Idempotency-Key'], `fi-health-v1/rescue/outage/${uuid(1)}`);
    const body = JSON.parse(request.body);
    assert.equal(body.from, 'F.I Invest <suporte@fiinvest.net>');
    assert.deepEqual(body.to, ['suporte@fiinvest.net']);
    assert.match(body.subject, /Indisponibilidade/);
    assert.match(body.html, /Painel de resgate/);
    assert.match(body.text, /duas verificações/);
    return { ok: true, body: { cancel: async () => {} }, json: () => assert.fail('provider body is not used') };
  };
  assert.equal(await sendResend(find('rescue'), { type: 'outage', id: uuid(1) }, 'fixture-placeholder', { fetchImpl }), true);
  assert.equal(invoked, true);
  assert.equal(await sendResend(find('rescue'), { type: 'outage', id: uuid(1) }, '', {
    fetchImpl: () => assert.fail('cannot send with no key'),
  }), false);
});

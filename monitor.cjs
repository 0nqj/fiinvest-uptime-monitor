'use strict';

const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const { dirname, join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const TARGETS = [
  { id: 'principal', label: 'Principal', url: 'https://fiinvest.net/health' },
  { id: 'lado-b', label: 'Lado B', url: 'https://ladob.fiinvest.net/health' },
  { id: 'rescue', label: 'Painel de resgate', url: 'https://fiinvest.net:8443/resgate-health' },
];
const REQUEST_TIMEOUT = 8_000;
const CONFIRM_AFTER = 30_000;
const HEALTH_MAX_BYTES = 1_024;
const STATE_MAX_BYTES = 4_096;
const STATE_PATH = join(__dirname, '.monitor-state', 'state.json');
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

async function discardBody(response) {
  if (response.body) await response.body.cancel().catch(() => {});
}

async function probeTarget(target, { fetchImpl = fetch } = {}) {
  let status = null;
  try {
    const response = await fetchImpl(target.url, {
      method: 'GET',
      redirect: 'error',
      credentials: 'omit',
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT),
    });
    status = response.status;
    const type = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
    const length = Number(response.headers.get('content-length'));
    if (!response.ok || type !== 'application/json' || length > HEALTH_MAX_BYTES || !response.body) {
      await discardBody(response);
      return { ok: false, status };
    }

    let size = 0;
    const chunks = [];
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > HEALTH_MAX_BYTES) return { ok: false, status };
      chunks.push(chunk);
    }
    const parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
    return { ok: parsed?.ok === true, status };
  } catch {
    return { ok: false, status };
  }
}

async function checkTargets({ fetchImpl = fetch, wait = delay } = {}) {
  const probe = (target) => probeTarget(target, { fetchImpl });
  let results = await Promise.all(TARGETS.map(probe));
  if (results.some(({ ok }) => !ok)) {
    await wait(CONFIRM_AFTER);
    results = await Promise.all(TARGETS.map((target, index) =>
      results[index].ok ? results[index] : probe(target)));
  }
  return Object.fromEntries(TARGETS.map(({ id }, index) => [id, results[index]]));
}

function emptyState() {
  const targets = Object.fromEntries(TARGETS.map(({ id }) => [
    id, { ok: null, status: null, alertedDown: false, pending: null },
  ]));
  return { version: 1, targets };
}

function hasKeys(value, keys) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function parseState(source) {
  if (Buffer.byteLength(source, 'utf8') > STATE_MAX_BYTES) throw new Error('Invalid monitor state');
  const state = JSON.parse(source);
  if (!hasKeys(state, ['version', 'targets']) || state.version !== 1
      || !hasKeys(state.targets, TARGETS.map(({ id }) => id))) {
    throw new Error('Invalid monitor state');
  }
  for (const { id } of TARGETS) {
    const entry = state.targets[id];
    if (!hasKeys(entry, ['ok', 'status', 'alertedDown', 'pending'])) throw new Error('Invalid monitor state');
    const { ok, status, alertedDown, pending } = entry;
    const validStatus = status === null || (Number.isInteger(status) && status >= 100 && status <= 599);
    if (!validStatus || typeof alertedDown !== 'boolean'
        || (ok !== null && typeof ok !== 'boolean')
        || (ok === null && (status !== null || alertedDown || pending !== null))
        || (ok === true && (status === null || status < 200 || status > 299))) {
      throw new Error('Invalid monitor state');
    }
    const pendingType = alertedDown ? 'recovery' : 'outage';
    if (pending !== null && (!hasKeys(pending, ['type', 'id']) || pending.type !== pendingType
        || typeof pending.id !== 'string' || !UUID_V4.test(pending.id))) {
      throw new Error('Invalid monitor state');
    }
  }
  return state;
}

function prepareState(previous, results, createId = randomUUID) {
  const targets = {};
  for (const { id } of TARGETS) {
    const { ok, status } = results[id];
    const entry = previous.targets[id];
    const down = !ok;
    const pendingType = down ? 'outage' : 'recovery';
    let pending = entry.pending;
    if (pending === null && down !== entry.alertedDown) pending = { type: pendingType, id: createId() };
    targets[id] = { ok, status, alertedDown: entry.alertedDown, pending };
  }
  return { version: 1, targets };
}

async function sendPending(previous, send) {
  const state = { ...previous, targets: { ...previous.targets } };
  const delivered = [];
  const failed = [];
  for (const target of TARGETS) {
    const entry = previous.targets[target.id];
    const event = entry.pending;
    if (!event) continue;
    const outcome = { target: target.id, type: event.type };
    let sent = false;
    try {
      sent = await send(target, event);
    } catch {
      // Keep the same pending event and idempotency key for the next run.
    }
    if (sent === true) {
      state.targets[target.id] = { ...entry, alertedDown: event.type === 'outage', pending: null };
      delivered.push(outcome);
    } else {
      failed.push(outcome);
    }
  }
  return { state, delivered, failed };
}

const MESSAGES = {
  outage: {
    title: 'Indisponibilidade confirmada',
    text: 'O serviço falhou em duas verificações públicas consecutivas, com intervalo mínimo de 30 segundos.',
  },
  recovery: {
    title: 'Disponibilidade restabelecida',
    text: 'O serviço voltou a responder à verificação pública.',
  },
  test: {
    title: 'Teste de notificação',
    text: 'Esta mensagem simula um alerta. O teste não altera a disponibilidade registrada.',
  },
};

async function sendResend(target, event, apiKey, { fetchImpl = fetch } = {}) {
  if (!apiKey) return false;
  const { title, text } = MESSAGES[event.type];
  const subject = `${title} | ${target.label}`;
  const body = {
    from: 'F.I Invest <suporte@fiinvest.net>',
    to: ['suporte@fiinvest.net'],
    subject: `[F.I Invest] ${subject}`,
    text: `${subject}\n\n${text}`,
    html: `<main style="max-width:560px;margin:24px auto;padding:24px;background:#fff;color:#242321;font:16px Arial,sans-serif;border-top:4px solid #9d7523"><p style="color:#795b16;font-weight:bold">F.I Invest</p><h1 style="font-size:22px">${title}</h1><p><strong>${target.label}</strong></p><p>${text}</p></main>`,
  };
  try {
    const response = await fetchImpl('https://api.resend.com/emails', {
      method: 'POST',
      redirect: 'error',
      credentials: 'omit',
      headers: {
        authorization: `Bearer ${apiKey}`,
        'content-type': 'application/json',
        'Idempotency-Key': `fi-health-v1/${target.id}/${event.type}/${event.id}`,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT),
    });
    await discardBody(response);
    return response.ok;
  } catch {
    return false;
  }
}

async function loadState() {
  let file;
  try {
    file = await fs.open(STATE_PATH, 'r');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  try {
    const data = Buffer.alloc(STATE_MAX_BYTES + 1);
    const { bytesRead } = await file.read(data, 0, data.length, 0);
    return parseState(new TextDecoder('utf-8', { fatal: true }).decode(data.subarray(0, bytesRead)));
  } finally {
    await file.close();
  }
}

async function writeState(state) {
  await fs.mkdir(dirname(STATE_PATH), { recursive: true, mode: 0o700 });
  const temporary = `${STATE_PATH}.tmp`;
  try {
    await fs.writeFile(temporary, JSON.stringify(state), { mode: 0o600 });
    await fs.rename(temporary, STATE_PATH);
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

async function writeOutputs(outputs) {
  if (!process.env.GITHUB_OUTPUT) return;
  const values = Object.entries(outputs).map(([name, value]) => `${name}=${value}\n`);
  await fs.appendFile(process.env.GITHUB_OUTPUT, values.join(''));
}

async function run(args) {
  if (args.length !== 1) throw new Error('Invalid monitor operation');
  const [operation] = args;
  if (operation === '--check-only' || operation === '--prepare') {
    const results = await checkTargets();
    for (const [id, { ok, status }] of Object.entries(results)) {
      const code = status === null ? '' : ` (HTTP ${status})`;
      console.log(`${id}: ${ok ? 'healthy' : 'failure confirmed'}${code}`);
    }
    if (operation === '--check-only') return Object.values(results).some(({ ok }) => !ok) ? 1 : 0;

    const cached = await loadState();
    const next = prepareState(cached || emptyState(), results);
    const changed = JSON.stringify(cached) !== JSON.stringify(next);
    if (changed) await writeState(next);
    await writeOutputs({ changed, pending: Object.values(next.targets).some(({ pending }) => pending !== null) });
    return 0;
  }

  if (operation === '--send-pending') {
    const cached = await loadState();
    if (cached === null) throw new Error('Missing prepared monitor state');
    const send = (target, event) => sendResend(target, event, process.env.RESEND_API_KEY);
    const result = await sendPending(cached, send);
    const changed = result.delivered.length > 0;
    if (changed) await writeState(result.state);
    await writeOutputs({ changed });
    for (const { target, type } of result.delivered) console.log(`${target}: ${type} accepted by mail provider`);
    for (const { target, type } of result.failed) console.error(`${target}: ${type} delivery failed`);
    return result.failed.length ? 1 : 0;
  }

  if (operation === '--simulate-alert') {
    const runId = process.env.GITHUB_RUN_ID;
    const id = /^[0-9]{1,24}$/.test(runId || '') ? runId : randomUUID();
    const sent = await sendResend(TARGETS[2], { type: 'test', id }, process.env.RESEND_API_KEY);
    console.log(sent ? 'test accepted by mail provider' : 'test delivery failed');
    return sent ? 0 : 1;
  }

  throw new Error('Invalid monitor operation');
}

module.exports = { TARGETS, probeTarget, checkTargets, emptyState, prepareState, sendPending, sendResend, parseState };

if (require.main === module) {
  run(process.argv.slice(2)).then((code) => { process.exitCode = code; }).catch(() => {
    console.error('Monitor could not complete the requested operation.');
    process.exitCode = 1;
  });
}

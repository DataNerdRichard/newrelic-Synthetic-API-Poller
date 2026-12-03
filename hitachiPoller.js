const https = require('https');

// ---- Logging ----
const DEBUG = false; // true = also mirror every log line to the script log (console), false = silent (default)
const LOG_LEVEL = 'INFO'; // minimum level sent to New Relic: DEBUG | INFO | WARN | ERROR | FATAL

const LEVELS = { DEBUG: 0, INFO: 1, WARN: 2, ERROR: 3, FATAL: 4 };
const logBuffer = []; // log events are batched and sent once at the end of the run

function log(level, step, message, attributes = {}) {
  if (LEVELS[level] < LEVELS[LOG_LEVEL]) return;
  if (DEBUG) console.log(`[${level}] ${step}: ${message}`);
  logBuffer.push({ level, step, message, ...attributes });
}

// Runs fn, logging start (DEBUG) and completion with duration (INFO). Failures are rethrown; the caller logs them at the right level.
async function step(name, fn, attributes = {}) {
  log('DEBUG', name, 'start', attributes);
  const start = Date.now();
  const result = await fn();
  log('INFO', name, 'done', { ...attributes, durationMs: Date.now() - start });
  return result;
}

// ---- Configuration ----
const NEW_RELIC_INGEST_KEY = $secure.NEW_RELIC_INGEST_KEY;
const NR_ACCOUNT_ID = $secure.NR_ACCOUNT_ID;

const HITACHI_BASE_URL = String($secure.HITACHI_BASE_URL).replace(/\/+$/, ''); // e.g. https://192.0.2.100:23451/ConfigurationManager
const HITACHI_BASIC_AUTH = Buffer.from(`${$secure.HITACHI_USERNAME}:${$secure.HITACHI_PASSWORD}`).toString('base64');
const SESSION_ALIVE_SECONDS = 60;

const NR_URL = `https://insights-collector.newrelic.com/v1/accounts/${NR_ACCOUNT_ID}/events`; // US default — do not change unless told to use EU or FedRAMP
const NR_EVENT_TYPE = 'HitachiEvents'; // one event per storage system
const NR_LOG_EVENT_TYPE = 'SyntheticEvents'; // log events
const NR_SOURCE = 'Hitachi Configuration Manager';

// ---- New Relic Event API ----
function sendEvent(attributes = {}, eventType = NR_EVENT_TYPE) {
  return new Promise((resolve, reject) => {
    const events = [].concat(attributes).map((a) => ({ eventType, source: NR_SOURCE, ...a }));
    const req = https.request(
      NR_URL,
      { method: 'POST', headers: { 'Api-Key': NEW_RELIC_INGEST_KEY, 'Content-Type': 'application/json' } },
      (res) => {
        res.on('data', () => {});
        res.on('end', () => resolve(res.statusCode));
      }
    );
    req.on('error', reject);
    req.write(JSON.stringify(events));
    req.end();
  });
}

// ---- Hitachi REST API ----
function parseBody(body) {
  if (typeof body !== 'string') return body;
  try {
    return JSON.parse(body);
  } catch (e) {
    return body;
  }
}

function request(method, url, options = {}) {
  return new Promise((resolve, reject) =>
    $http[method](url, options, (err, response, body) => {
      const res = response || (err && err.response);
      if (!res) return reject(err);
      resolve({ statusCode: res.statusCode, body: parseBody(body !== undefined ? body : res.body) });
    })
  );
}

function expectOk(res, what) {
  if (res.statusCode >= 200 && res.statusCode < 300) return res.body;
  const detail = res.body && typeof res.body.message === 'string' ? `: ${res.body.message}` : '';
  throw new Error(`${what} failed with HTTP ${res.statusCode}${detail}`);
}

const sessionHeaders = (token) => ({ Authorization: `Session ${token}`, Accept: 'application/json' });

async function openSession(id) {
  const res = await request('post', `${HITACHI_BASE_URL}/v1/objects/storages/${id}/sessions`, {
    headers: { Authorization: `Basic ${HITACHI_BASIC_AUTH}`, Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ aliveTime: SESSION_ALIVE_SECONDS }),
  });
  return expectOk(res, 'Session creation'); // { token, sessionId }
}

// Sessions are limited (64 per storage system), so always discard ours.
async function closeSession(id, session) {
  try {
    const res = await request('delete', `${HITACHI_BASE_URL}/v1/objects/storages/${id}/sessions/${session.sessionId}`, {
      headers: sessionHeaders(session.token),
    });
    expectOk(res, 'Session discard');
  } catch (e) {
    log('WARN', 'close session', e.message, { storageDeviceId: id });
  }
}

// Event attributes must be scalars, so arrays and objects are flattened to strings.
function flatten(obj) {
  const out = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value === null || value === undefined) continue;
    if (key === 'communicationModes' && Array.isArray(value)) {
      out.communicationModes = value.map((m) => m.communicationMode).join(',');
      const proxies = value.flatMap((m) => m.proxies || []);
      if (proxies.length) out.proxies = proxies.map((p) => `${p.proxyIp}:${p.proxyPort}`).join(',');
    } else if (typeof value === 'object') {
      out[key] = JSON.stringify(value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

// Builds the single HitachiEvents event for one storage system: list info + detail + summary.
async function pollDevice(listItem) {
  const id = listItem.storageDeviceId;
  const attrs = { storageDeviceId: id };
  const event = { ...flatten(listItem), entityName: `${listItem.model} ${listItem.serialNumber}`, pollStatus: 'ok' };
  const problems = [];

  let session;
  try {
    session = await step('open session', () => openSession(id), attrs);
  } catch (e) {
    log('ERROR', 'open session', e.message, attrs);
    return { ...event, pollStatus: 'auth_failed', pollError: e.message };
  }

  try {
    const base = `${HITACHI_BASE_URL}/v1/objects/storages/${id}`;
    const parts = [
      ['get detail', `${base}?detailInfoType=version,compressionAcceleration`],
      ['get summary', `${base}/storage-summaries/instance?detailInfoType=parityGroupCapacity`],
    ];
    for (const [name, url] of parts) {
      try {
        const body = await step(name, async () => expectOk(await request('get', url, { headers: sessionHeaders(session.token) }), name), attrs);
        Object.assign(event, flatten(body));
      } catch (e) {
        log('WARN', name, e.message, attrs); // not every model supports every call, so keep going with what we have
        problems.push(e.message);
      }
    }
  } finally {
    await closeSession(id, session);
  }

  if (problems.length) {
    event.pollStatus = 'partial';
    event.pollError = problems.join('; ');
  }
  return event;
}

// ---- Script body ----
let failure;
try {
  log('INFO', 'run', 'poll started');

  const list = await step('get storage list', async () => {
    const res = await request('get', `${HITACHI_BASE_URL}/v1/objects/storages`, { headers: { Accept: 'application/json' } });
    return expectOk(res, 'Storage list').data || [];
  });
  log('INFO', 'get storage list', `found ${list.length} storage systems`, { deviceCount: list.length });
  if (list.length === 0) log('WARN', 'get storage list', 'no storage systems returned');

  const events = [];
  for (const item of list) events.push(await pollDevice(item));

  if (events.length) {
    await step('send device events', async () => {
      const status = await sendEvent(events);
      if (status !== 200) throw new Error(`New Relic Event API returned HTTP ${status}`);
    }, { eventCount: events.length });
  }

  const ok = events.filter((e) => e.pollStatus === 'ok').length;
  const partial = events.filter((e) => e.pollStatus === 'partial').length;
  log('INFO', 'run', 'poll finished', { deviceCount: list.length, ok, partial, failed: events.length - ok - partial });
  if (events.length > 0 && ok + partial === 0) throw new Error('No storage system could be polled');
} catch (e) {
  log('FATAL', 'run', e.message);
  failure = e;
} finally {
  try {
    if (logBuffer.length) await sendEvent(logBuffer, NR_LOG_EVENT_TYPE);
  } catch (e) {
    console.log(`Failed to send log events: ${e.message}`); // never mask the real failure
  }
}
if (failure) throw failure;

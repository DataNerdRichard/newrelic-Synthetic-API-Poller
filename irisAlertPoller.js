// CAUTION: Only one thing should be polling alerts. Using this could break other processes that are using /api/monitor/alerts.
// Each call to /api/monitor/alerts returns only the alerts raised since the previous call, so a second consumer (Prometheus, SAM, another
// script, a person with a browser) takes alerts away from this one, and this script takes them away from theirs.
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

const IRIS_BASE_URL = String($secure.IRIS_BASE_URL).replace(/\/+$/, ''); // web server in front of the instance, e.g. http://iris-host:52773 (the script adds /api/monitor/alerts)
const IRIS_INSTANCE_NAME = $secure.IRIS_INSTANCE_NAME || IRIS_BASE_URL.replace(/^https?:\/\//, ''); // label for this instance in New Relic
const IRIS_BASIC_AUTH =
  $secure.IRIS_USERNAME ? Buffer.from(`${$secure.IRIS_USERNAME}:${$secure.IRIS_PASSWORD}`).toString('base64') : null; // /api/monitor is unauthenticated by default; set IRIS_USERNAME/IRIS_PASSWORD only if it was secured

const MAX_ATTRIBUTE_LENGTH = 4096; // Event API limit for an attribute value
// Log Monitor severities (Monitoring Guide, "Using Log Monitor"). By default only 2 and 3 are raised; ^MONMGR "Set Alert Level" changes that.
// If Log Monitor email is enabled, notifications are emailed instead of written to the alerts log, and this endpoint returns nothing.
const SEVERITY_NAMES = { 0: 'info', 1: 'warning', 2: 'severe', 3: 'fatal' };

const NR_URL = `https://insights-collector.newrelic.com/v1/accounts/${NR_ACCOUNT_ID}/events`; // US default — do not change unless told to use EU or FedRAMP
const NR_EVENT_TYPE = 'IRISAlertEvents'; // one event per alert
const NR_LOG_EVENT_TYPE = 'SyntheticEvents'; // log events
const NR_SOURCE = 'InterSystems IRIS';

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

// ---- IRIS REST API ----
function request(method, url, options = {}) {
  return new Promise((resolve, reject) =>
    $http[method](url, options, (err, response, body) => {
      const res = response || (err && err.response);
      if (!res) return reject(err);
      resolve({ statusCode: res.statusCode, body: body !== undefined ? body : res.body });
    })
  );
}

// The docs show alert objects ({"time":...,"severity":...,"message":...}) without saying whether several come back as an array or one per line, so accept both.
function parseAlerts(body) {
  if (body && typeof body === 'object') return [].concat(body);
  const text = String(body || '').trim();
  if (!text) return [];
  try {
    return [].concat(JSON.parse(text));
  } catch (e) {
    return text.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
  }
}

async function getAlerts() {
  const headers = { Accept: 'application/json' };
  if (IRIS_BASIC_AUTH) headers.Authorization = `Basic ${IRIS_BASIC_AUTH}`;
  const res = await request('get', `${IRIS_BASE_URL}/api/monitor/alerts`, { headers });
  if (res.statusCode < 200 || res.statusCode >= 300) throw new Error(`Alerts request failed with HTTP ${res.statusCode}`);
  return parseAlerts(res.body);
}

function toEvent(alert) {
  const timeMs = Date.parse(alert.time);
  const message = typeof alert.message === 'string' ? alert.message.slice(0, MAX_ATTRIBUTE_LENGTH) : alert.message;
  const event = {
    entityName: IRIS_INSTANCE_NAME,
    instance: IRIS_INSTANCE_NAME,
    alertTime: alert.time,
    alertTimeMs: Number.isNaN(timeMs) ? undefined : timeMs,
    severity: alert.severity,
    severityName: SEVERITY_NAMES[alert.severity] || 'unknown',
    message,
  };
  for (const key of Object.keys(event)) if (event[key] === undefined || event[key] === null) delete event[key];
  return event;
}

// ---- Script body ----
let failure;
try {
  log('INFO', 'run', 'poll started', { instance: IRIS_INSTANCE_NAME });

  const alerts = await step('get alerts', getAlerts);
  const events = alerts.map(toEvent);

  if (events.length) {
    try {
      await step('send alert events', async () => {
        const status = await sendEvent(events);
        if (status !== 200) throw new Error(`New Relic Event API returned HTTP ${status}`);
      }, { eventCount: events.length });
    } catch (e) {
      // The alerts were already consumed on IRIS and cannot be fetched again, so keep a copy in the script log.
      console.log(`Alerts not delivered to New Relic: ${JSON.stringify(events)}`);
      throw e;
    }
  }

  const bySeverity = {};
  for (const e of events) bySeverity[e.severityName] = (bySeverity[e.severityName] || 0) + 1;
  log('INFO', 'run', 'poll finished', {
    alertCount: events.length,
    fatalCount: bySeverity.fatal || 0,
    severeCount: bySeverity.severe || 0,
    warningCount: bySeverity.warning || 0,
  });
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

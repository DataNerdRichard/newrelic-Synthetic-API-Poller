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

const COHESITY_BASE_URL = String($secure.COHESITY_BASE_URL).replace(/\/+$/, ''); // cluster VIP or DNS name, e.g. https://cohesity.example.com
const COHESITY_USERNAME = $secure.COHESITY_USERNAME;
const COHESITY_PASSWORD = $secure.COHESITY_PASSWORD;
const COHESITY_DOMAIN = $secure.COHESITY_DOMAIN || 'LOCAL'; // LOCAL, or the Active Directory domain of the user

const POLL_INTERVAL_MINUTES = 5; // set to this monitor's period; alerts first raised within one interval are flagged newSinceLastPoll
const MAX_ALERTS = 1000; // upper bound on open alerts fetched per run
const MAX_ATTRIBUTE_LENGTH = 4096; // Event API limit for an attribute value

const NR_URL = `https://insights-collector.newrelic.com/v1/accounts/${NR_ACCOUNT_ID}/events`; // US default — do not change unless told to use EU or FedRAMP
const NR_EVENT_TYPE = 'CohesityAlertEvents'; // one event per open alert, each run
const NR_LOG_EVENT_TYPE = 'SyntheticEvents'; // log events
const NR_SOURCE = 'Cohesity Cluster';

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

// ---- Cohesity REST API ----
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

async function getToken() {
  const res = await request('post', `${COHESITY_BASE_URL}/irisservices/api/v1/public/accessTokens`, {
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: COHESITY_USERNAME, password: COHESITY_PASSWORD, domain: COHESITY_DOMAIN }),
  });
  return expectOk(res, 'Access token request').accessToken;
}

async function getOpenAlerts(token) {
  const res = await request('get', `${COHESITY_BASE_URL}/irisservices/api/v1/public/alerts?alertStateList=kOpen&maxAlerts=${MAX_ALERTS}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
  });
  const body = expectOk(res, 'Open alerts');
  return Array.isArray(body) ? body : [];
}

const truncate = (value) => (typeof value === 'string' && value.length > MAX_ATTRIBUTE_LENGTH ? value.slice(0, MAX_ATTRIBUTE_LENGTH) : value);
const usecsToMs = (usecs) => (typeof usecs === 'number' ? Math.floor(usecs / 1000) : undefined);

// Builds one CohesityAlertEvents event from an alert. Event attributes must be scalars, so the property list becomes one string.
function toEvent(alert, nowMs) {
  const doc = alert.alertDocument || {};
  const firstMs = usecsToMs(alert.firstTimestampUsecs);
  const properties = (alert.propertyList || []).map((p) => `${p.key}=${p.value}`).join('; ');
  const event = {
    entityName: alert.clusterName || COHESITY_BASE_URL,
    alertId: alert.id,
    alertCode: alert.alertCode,
    alertName: doc.alertName,
    alertDescription: truncate(doc.alertDescription),
    alertCause: truncate(doc.alertCause),
    alertHelpText: truncate(doc.alertHelpText),
    alertCategory: alert.alertCategory,
    alertType: alert.alertType,
    alertTypeBucket: alert.alertTypeBucket,
    severity: alert.severity,
    alertState: alert.alertState,
    clusterId: alert.clusterId,
    clusterName: alert.clusterName,
    dedupCount: alert.dedupCount,
    firstTimestampMs: firstMs,
    latestTimestampMs: usecsToMs(alert.latestTimestampUsecs),
    ageMinutes: firstMs === undefined ? undefined : Math.max(0, Math.round((nowMs - firstMs) / 60000)),
    newSinceLastPoll: firstMs !== undefined && nowMs - firstMs <= POLL_INTERVAL_MINUTES * 60000,
    properties: truncate(properties),
  };
  for (const key of Object.keys(event)) if (event[key] === undefined || event[key] === null || event[key] === '') delete event[key];
  return event;
}

// ---- Script body ----
let failure;
try {
  log('INFO', 'run', 'poll started');

  const token = await step('get access token', getToken);
  const alerts = await step('get open alerts', () => getOpenAlerts(token));
  if (alerts.length >= MAX_ALERTS) log('WARN', 'get open alerts', `alert list hit the ${MAX_ALERTS} limit, some open alerts are not reported`);

  const nowMs = Date.now();
  const events = alerts.map((a) => toEvent(a, nowMs));
  const bySeverity = {};
  for (const e of events) bySeverity[e.severity || 'unknown'] = (bySeverity[e.severity || 'unknown'] || 0) + 1;

  if (events.length) {
    await step('send alert events', async () => {
      const status = await sendEvent(events);
      if (status !== 200) throw new Error(`New Relic Event API returned HTTP ${status}`);
    }, { eventCount: events.length });
  }

  log('INFO', 'run', 'poll finished', {
    openAlertCount: events.length,
    criticalCount: bySeverity.kCritical || 0,
    warningCount: bySeverity.kWarning || 0,
    infoCount: bySeverity.kInfo || 0,
    newCount: events.filter((e) => e.newSinceLastPoll).length,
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

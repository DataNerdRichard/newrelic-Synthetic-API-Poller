// NOTE: The on-premises Citrix Monitor OData API documents NTLM authentication (see "How to access On-Premises Monitor OData API").
// This script sends HTTP Basic auth. If the Delivery Controller only accepts NTLM/Negotiate it will answer 401, and the run fails with a
// message saying so. Using NTLM needs additional support (a script-side NTLM handshake, Basic enabled in IIS, or a proxy in front).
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

const CITRIX_BASE_URL = String($secure.CITRIX_BASE_URL).replace(/\/+$/, ''); // Delivery Controller running the Monitor Service, e.g. https://ddc01.example.com
const CITRIX_ODATA_URL = `${CITRIX_BASE_URL}/Citrix/Monitor/OData/v4/Data`;
const CITRIX_BASIC_AUTH = Buffer.from(`${$secure.CITRIX_USERNAME}:${$secure.CITRIX_PASSWORD}`).toString('base64'); // CITRIX_USERNAME as domain\username
const CITRIX_SITE_NAME = $secure.CITRIX_SITE_NAME || CITRIX_BASE_URL.replace(/^https?:\/\//, ''); // label for this site in New Relic

// Query limits. The Monitor database can be very large, so every query is bounded by a date window and a row cap.
const POLL_INTERVAL_MINUTES = 15; // set to this monitor's period (5 to 60). Each run reports exactly the window of this length, so consecutive runs do not overlap
const DATA_LAG_MINUTES = 2; // the window ends this long before now, because the Monitor Service consolidates summaries a little behind real time
const SUMMARY_GRANULARITY_MINUTES = 1; // summary tables hold minute, hour and day rows; reading one granularity avoids double counting
const MAX_ROWS_PER_QUERY = 5000; // cap on rows read from any summary query
const LATENCY_SAMPLE_LIMIT = 2000; // cap on sessions sampled for latency per run
const MAX_PAGES_PER_QUERY = 50; // cap on @odata.nextLink pages followed per query

const NR_URL = `https://insights-collector.newrelic.com/v1/accounts/${NR_ACCOUNT_ID}/events`; // US default — do not change unless told to use EU or FedRAMP
const NR_EVENT_TYPE = 'CitrixEvents'; // one event per delivery group, plus one for the whole site
const NR_LOG_EVENT_TYPE = 'SyntheticEvents'; // log events
const NR_SOURCE = 'Citrix Monitor Service';

// Names for codes, from the Monitor Service enums page (https://developer-docs.citrix.com/us/en/monitor-service-odata-api/monitor-service-enums.html).
const CONNECTION_FAILURES = {
  0: 'Unknown', 1: 'None', 2: 'SessionPreparation', 3: 'RegistrationTimeout', 4: 'ConnectionTimeout', 5: 'Licensing', 6: 'Ticketing', 7: 'Other',
  8: 'GeneralFail', 9: 'MaintenanceMode', 10: 'ApplicationDisabled', 11: 'LicenseFeatureRefused', 12: 'NoDesktopAvailable', 13: 'SessionLimitReached',
  14: 'DisallowedProtocol', 15: 'ResourceUnavailable', 16: 'ActiveSessionReconnectDisabled', 17: 'NoSessionToReconnect', 18: 'SpinUpFailed', 19: 'Refused',
  20: 'ConfigurationSetFailure', 21: 'MaxTotalInstancesExceeded', 22: 'MaxPerUserInstancesExceeded', 23: 'CommunicationError',
  24: 'MaxPerMachineInstancesExceeded', 25: 'MaxPerEntitlementInstancesExceeded', 26: 'UserCancellation', 27: 'NetworkGatewayFail', 28: 'NetworkVdaFail',
  29: 'HdxHandshakeFail', 30: 'LaunchCancellationOther', 100: 'NoMachineAvailable', 101: 'MachineNotFunctional',
};
const FAILURE_CATEGORIES = { 1: 'Connection', 2: 'Machine' }; // FailureCategory enum
const DELIVERY_TYPES = { 0: 'DesktopsOnly', 1: 'AppsOnly', 2: 'DesktopsAndApps' };
const SESSION_SUPPORT = { 1: 'SingleSession', 2: 'MultiSession' };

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

// ---- Monitor Service OData API ----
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
      resolve({ statusCode: res.statusCode, headers: res.headers || {}, body: parseBody(body !== undefined ? body : res.body) });
    })
  );
}

function odataError(res, what) {
  if (res.statusCode === 401) {
    const challenge = String(res.headers['www-authenticate'] || '');
    if (/ntlm|negotiate/i.test(challenge) && !/basic/i.test(challenge)) {
      return new Error(`${what} failed with HTTP 401: the controller only offers ${challenge.trim()}, not Basic. NTLM needs additional support (see the note at the top of this script)`);
    }
    return new Error(`${what} failed with HTTP 401: check CITRIX_USERNAME (domain\\username) and CITRIX_PASSWORD`);
  }
  const detail = res.body && res.body.error && res.body.error.message ? `: ${res.body.error.message}` : '';
  return new Error(`${what} failed with HTTP ${res.statusCode}${detail}`);
}

// Reads an entity set with OData query options, following @odata.nextLink until maxRows is reached. Returns { rows, truncated }.
async function query(entity, params, maxRows) {
  const qs = Object.entries({ ...params, $top: maxRows }).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
  let url = `${CITRIX_ODATA_URL}/${entity}?${qs}`;
  const rows = [];
  let truncated = false;
  for (let page = 0; url; page++) {
    if (page >= MAX_PAGES_PER_QUERY) {
      truncated = true;
      break;
    }
    const res = await request('get', url, { headers: { Authorization: `Basic ${CITRIX_BASIC_AUTH}`, Accept: 'application/json' } });
    if (res.statusCode < 200 || res.statusCode >= 300) throw odataError(res, entity);
    if (!res.body || !Array.isArray(res.body.value)) throw new Error(`${entity} returned an unexpected response`);
    rows.push(...res.body.value);
    url = res.body['@odata.nextLink'];
    if (url && rows.length >= maxRows) {
      truncated = true;
      break;
    }
  }
  if (rows.length > maxRows) {
    rows.length = maxRows;
    truncated = true;
  }
  return { rows, truncated: truncated || rows.length >= maxRows };
}

// ---- Helpers ----
const isoNoMs = (d) => d.toISOString().replace(/\.\d{3}Z$/, 'Z');
const enumName = (map, v) => (typeof v === 'number' ? map[v] || String(v) : v);
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const sum = (xs) => xs.reduce((a, b) => a + b, 0);
const round = (v, places = 1) => (v === undefined ? undefined : Math.round(v * 10 ** places) / 10 ** places);
const avg = (xs) => (xs.length ? sum(xs) / xs.length : undefined);

function percentile(sorted, p) {
  if (!sorted.length) return undefined;
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

function latencyStats(prefix, values) {
  const v = values.filter((x) => num(x) !== undefined).sort((a, b) => a - b);
  if (!v.length) return {};
  return { [`${prefix}AvgMs`]: round(avg(v)), [`${prefix}P95Ms`]: round(percentile(v, 95)), [`${prefix}MaxMs`]: round(v[v.length - 1]) };
}

const clean = (obj) => {
  for (const k of Object.keys(obj)) if (obj[k] === undefined || obj[k] === null || Number.isNaN(obj[k])) delete obj[k];
  return obj;
};

// ---- Queries ----
const getGroups = () => query('DesktopGroups', { $select: 'Id,Name,DeliveryType,SessionSupport,IsInMaintenanceMode' }, MAX_ROWS_PER_QUERY);

const getSessionSummaries = (from, to) =>
  query(
    'SessionActivitySummaries',
    {
      $filter: `Granularity eq ${SUMMARY_GRANULARITY_MINUTES} and SummaryDate ge ${isoNoMs(from)} and SummaryDate lt ${isoNoMs(to)}`,
      $select: 'SummaryDate,DesktopGroupId,ConnectedSessionCount,DisconnectedSessionCount,ConcurrentSessionCount,TotalLogOnDuration,TotalLogOnCount,ClientLogOnDuration,ClientLogOnCount',
      $orderby: 'SummaryDate',
    },
    MAX_ROWS_PER_QUERY
  );

const getFailureSummaries = (from, to) =>
  query(
    'FailureLogSummaries',
    {
      $filter: `Granularity eq ${SUMMARY_GRANULARITY_MINUTES} and SummaryDate ge ${isoNoMs(from)} and SummaryDate lt ${isoNoMs(to)}`,
      $select: 'SummaryDate,DesktopGroupId,FailureCategory,FailureCode,FailureCount',
    },
    MAX_ROWS_PER_QUERY
  );

// Latest per-session HDX metrics for sessions updated during the window, with the session's delivery group reached through Session -> Machine.
const getLatency = (from, to) =>
  query(
    'SessionMetricsLatest',
    {
      $filter: `ModifiedDate ge ${isoNoMs(from)} and ModifiedDate lt ${isoNoMs(to)}`,
      $select: 'SessionKey,IcaRttMS,ClientL7Latency,ServerL7Latency',
      $expand: 'Session($select=SessionKey;$expand=Machine($select=DesktopGroupId))',
    },
    LATENCY_SAMPLE_LIMIT
  );

// ---- Aggregation ----
// Session counts and logon durations for one set of summary rows (one group, or every group for the site rollup).
function summariseSessions(rows) {
  if (!rows.length) return {};
  const minutes = {};
  for (const r of rows) {
    const m = (minutes[r.SummaryDate] = minutes[r.SummaryDate] || { concurrent: 0, connected: 0, disconnected: 0 });
    m.concurrent += num(r.ConcurrentSessionCount) || 0;
    m.connected += num(r.ConnectedSessionCount) || 0;
    m.disconnected += num(r.DisconnectedSessionCount) || 0;
  }
  const keys = Object.keys(minutes).sort();
  const latest = minutes[keys[keys.length - 1]];
  const logonCount = sum(rows.map((r) => num(r.TotalLogOnCount) || 0));
  const logonMs = sum(rows.map((r) => num(r.TotalLogOnDuration) || 0));
  const clientCount = sum(rows.map((r) => num(r.ClientLogOnCount) || 0));
  const clientMs = sum(rows.map((r) => num(r.ClientLogOnDuration) || 0));
  return {
    concurrentSessions: latest.concurrent,
    connectedSessions: latest.connected,
    disconnectedSessions: latest.disconnected,
    concurrentSessionsMax: Math.max(...keys.map((k) => minutes[k].concurrent)),
    logonCount,
    avgLogonMs: logonCount ? round(logonMs / logonCount) : undefined,
    avgClientLogonMs: clientCount ? round(clientMs / clientCount) : undefined,
  };
}

function summariseFailures(rows) {
  const out = { connectionFailureCount: 0, machineFailureCount: 0 };
  const byCode = {};
  for (const r of rows) {
    const count = num(r.FailureCount) || 0;
    const category = enumName(FAILURE_CATEGORIES, r.FailureCategory);
    if (category === 'Connection') {
      out.connectionFailureCount += count;
      const name = enumName(CONNECTION_FAILURES, r.FailureCode);
      byCode[name] = (byCode[name] || 0) + count;
    } else if (category === 'Machine') {
      out.machineFailureCount += count;
    }
  }
  out.failureCount = out.connectionFailureCount + out.machineFailureCount;
  const top = Object.entries(byCode).sort((a, b) => b[1] - a[1])[0];
  if (top) {
    out.topConnectionFailure = top[0];
    out.topConnectionFailureCount = top[1];
  }
  for (const [name, count] of Object.entries(byCode)) out[`connectionFailure_${name}`] = count;
  return out;
}

function summariseLatency(rows) {
  if (!rows.length) return { latencySessions: 0 };
  return {
    latencySessions: rows.length,
    ...latencyStats('icaRtt', rows.map((r) => r.IcaRttMS)),
    ...latencyStats('clientL7Latency', rows.map((r) => r.ClientL7Latency)),
    ...latencyStats('serverL7Latency', rows.map((r) => r.ServerL7Latency)),
  };
}

const groupIdOf = (metricRow) => metricRow.Session && metricRow.Session.Machine && metricRow.Session.Machine.DesktopGroupId;
const groupRows = (rows, id) => rows.filter((r) => r.DesktopGroupId === id);

// ---- Script body ----
let failure;
try {
  log('INFO', 'run', 'poll started', { site: CITRIX_SITE_NAME });
  if (POLL_INTERVAL_MINUTES < 5 || POLL_INTERVAL_MINUTES > 60) log('WARN', 'run', `POLL_INTERVAL_MINUTES is ${POLL_INTERVAL_MINUTES}; this script is intended for monitors that run every 5 to 60 minutes`);

  const windowEnd = new Date(Math.floor((Date.now() - DATA_LAG_MINUTES * 60000) / 60000) * 60000);
  const windowStart = new Date(windowEnd.getTime() - POLL_INTERVAL_MINUTES * 60000);
  const windowAttrs = { windowStart: isoNoMs(windowStart), windowEnd: isoNoMs(windowEnd), windowMinutes: POLL_INTERVAL_MINUTES };

  const problems = [];
  const truncated = [];
  // The delivery group list is required; each of the other queries may fail alone and the run continues with a partial event.
  let groups;
  try {
    const result = await step('get delivery groups', getGroups);
    groups = result.rows;
    if (result.truncated) truncated.push('DesktopGroups');
  } catch (e) {
    log('ERROR', 'get delivery groups', e.message);
    const status = /HTTP 401/.test(e.message) ? 'auth_failed' : 'failed';
    await step('send site event', async () => {
      const code = await sendEvent({ entityName: CITRIX_SITE_NAME, scope: 'site', site: CITRIX_SITE_NAME, pollStatus: status, pollError: e.message, ...windowAttrs });
      if (code !== 200) throw new Error(`New Relic Event API returned HTTP ${code}`);
    });
    throw e;
  }

  const optional = async (name, fn) => {
    try {
      const result = await step(name, fn, windowAttrs);
      if (result.truncated) {
        truncated.push(name);
        log('WARN', name, `row limit reached; results cover only part of the window (MAX_ROWS_PER_QUERY=${MAX_ROWS_PER_QUERY}, LATENCY_SAMPLE_LIMIT=${LATENCY_SAMPLE_LIMIT})`);
      }
      return result.rows;
    } catch (e) {
      log('WARN', name, e.message);
      problems.push(e.message);
      return null;
    }
  };

  const sessionRows = await optional('get session summaries', () => getSessionSummaries(windowStart, windowEnd));
  const failureRows = await optional('get failure summaries', () => getFailureSummaries(windowStart, windowEnd));
  const latencyRows = await optional('get session latency', () => getLatency(windowStart, windowEnd));

  const common = {
    site: CITRIX_SITE_NAME,
    ...windowAttrs,
    pollStatus: problems.length ? 'partial' : 'ok',
    pollError: problems.length ? problems.join('; ').slice(0, 4000) : undefined,
    truncatedQueries: truncated.length ? truncated.join(',') : undefined,
  };

  const events = groups.map((g) =>
    clean({
      entityName: g.Name,
      scope: 'desktopGroup',
      desktopGroupId: g.Id,
      desktopGroupName: g.Name,
      deliveryType: enumName(DELIVERY_TYPES, g.DeliveryType),
      sessionSupport: enumName(SESSION_SUPPORT, g.SessionSupport),
      inMaintenanceMode: g.IsInMaintenanceMode,
      ...(sessionRows && summariseSessions(groupRows(sessionRows, g.Id))),
      ...(failureRows && summariseFailures(groupRows(failureRows, g.Id))),
      ...(latencyRows && summariseLatency(latencyRows.filter((r) => groupIdOf(r) === g.Id))),
      ...common,
    })
  );
  events.push(
    clean({
      entityName: CITRIX_SITE_NAME,
      scope: 'site',
      desktopGroupCount: groups.length,
      ...(sessionRows && summariseSessions(sessionRows)),
      ...(failureRows && summariseFailures(failureRows)),
      ...(latencyRows && summariseLatency(latencyRows)),
      ...common,
    })
  );

  await step('send events', async () => {
    const code = await sendEvent(events);
    if (code !== 200) throw new Error(`New Relic Event API returned HTTP ${code}`);
  }, { eventCount: events.length });

  const site = events[events.length - 1];
  log('INFO', 'run', 'poll finished', {
    pollStatus: common.pollStatus,
    desktopGroupCount: groups.length,
    concurrentSessions: site.concurrentSessions,
    failureCount: site.failureCount,
    latencySessions: site.latencySessions,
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

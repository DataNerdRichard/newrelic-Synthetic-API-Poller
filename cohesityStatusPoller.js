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

const NR_URL = `https://insights-collector.newrelic.com/v1/accounts/${NR_ACCOUNT_ID}/events`; // US default — do not change unless told to use EU or FedRAMP
const NR_EVENT_TYPE = 'CohesityEvents'; // one event per cluster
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

async function get(token, path, what) {
  const res = await request('get', `${COHESITY_BASE_URL}${path}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
  });
  return expectOk(res, what);
}

const pct = (part, whole) => (whole > 0 ? Math.round((part / whole) * 10000) / 100 : undefined);

// Builds the single CohesityEvents event for the cluster: cluster info and stats + service states + storage domains.
async function pollCluster() {
  let token;
  try {
    token = await step('get access token', getToken);
  } catch (e) {
    log('ERROR', 'get access token', e.message);
    return { entityName: COHESITY_BASE_URL, pollStatus: 'auth_failed', pollError: e.message };
  }

  let cluster;
  try {
    cluster = await step('get cluster', () => get(token, '/irisservices/api/v1/public/cluster?fetchStats=true', 'Cluster info'));
  } catch (e) {
    log('ERROR', 'get cluster', e.message);
    return { entityName: COHESITY_BASE_URL, pollStatus: 'failed', pollError: e.message };
  }

  const usage = (cluster.stats && cluster.stats.usagePerfStats) || {};
  const hw = cluster.hardwareInfo || {};
  const dataIn = usage.dataInBytes;
  const event = {
    entityName: cluster.name || COHESITY_BASE_URL,
    clusterId: cluster.id,
    clusterName: cluster.name,
    clusterType: cluster.clusterType,
    hardwareModel: (hw.hardwareModels || []).join(','),
    hardwareVendor: (hw.hardwareVendors || []).join(','),
    nodeCount: cluster.nodeCount,
    softwareVersion: cluster.clusterSoftwareVersion,
    targetSoftwareVersion: cluster.targetSoftwareVersion,
    upgradePending: cluster.clusterSoftwareVersion !== cluster.targetSoftwareVersion,
    currentOperation: cluster.currentOperation,
    licenseState: cluster.licenseState && cluster.licenseState.state,
    encryptionEnabled: cluster.encryptionEnabled,
    usedMetadataSpacePct: cluster.usedMetadataSpacePct,
    physicalCapacityBytes: usage.physicalCapacityBytes,
    physicalUsageBytes: usage.totalPhysicalUsageBytes,
    physicalUsedPercent: pct(usage.totalPhysicalUsageBytes, usage.physicalCapacityBytes),
    systemCapacityBytes: usage.systemCapacityBytes,
    systemUsageBytes: usage.systemUsageBytes,
    dataInBytes: dataIn,
    dataInBytesAfterReduction: usage.dataInBytesAfterReduction,
    dataReductionRatio: usage.dataInBytesAfterReduction > 0 ? Math.round((dataIn / usage.dataInBytesAfterReduction) * 100) / 100 : undefined,
    readIos: usage.readIos,
    writeIos: usage.writeIos,
    readLatencyMsecs: usage.readLatencyMsecs,
    writeLatencyMsecs: usage.writeLatencyMsecs,
    pollStatus: 'ok',
  };
  const problems = [];

  try {
    const states = await step('get service states', () => get(token, '/irisservices/api/v1/public/clusters/services/states', 'Service states'));
    const down = (Array.isArray(states) ? states : []).filter((s) => s.state !== 'kServiceRunning');
    event.serviceCount = Array.isArray(states) ? states.length : 0;
    event.servicesNotRunning = down.length;
    if (down.length) {
      event.servicesNotRunningNames = down.map((s) => `${s.service}=${s.state}`).join(',');
      log('WARN', 'get service states', `${down.length} services not running`, { services: event.servicesNotRunningNames });
    }
  } catch (e) {
    log('WARN', 'get service states', e.message);
    problems.push(e.message);
  }

  try {
    const domains = await step('get storage domains', () => get(token, '/v2/storage-domains', 'Storage domains'));
    event.storageDomainCount = (domains.storageDomains || []).length;
  } catch (e) {
    log('WARN', 'get storage domains', e.message);
    problems.push(e.message);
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

  const event = await pollCluster();

  await step('send cluster event', async () => {
    const status = await sendEvent(event);
    if (status !== 200) throw new Error(`New Relic Event API returned HTTP ${status}`);
  });

  log('INFO', 'run', 'poll finished', { pollStatus: event.pollStatus });
  if (event.pollStatus === 'auth_failed' || event.pollStatus === 'failed') throw new Error(`Cluster could not be polled: ${event.pollError}`);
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

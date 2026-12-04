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

const IRIS_BASE_URL = String($secure.IRIS_BASE_URL).replace(/\/+$/, ''); // web server in front of the instance, e.g. http://iris-host:52773 (the script adds /api/monitor/metrics)
const IRIS_INSTANCE_NAME = $secure.IRIS_INSTANCE_NAME || IRIS_BASE_URL.replace(/^https?:\/\//, ''); // label for this instance in New Relic
const IRIS_BASIC_AUTH =
  $secure.IRIS_USERNAME ? Buffer.from(`${$secure.IRIS_USERNAME}:${$secure.IRIS_PASSWORD}`).toString('base64') : null; // /api/monitor is unauthenticated by default; set IRIS_USERNAME/IRIS_PASSWORD only if it was secured

const NR_URL = `https://insights-collector.newrelic.com/v1/accounts/${NR_ACCOUNT_ID}/events`; // US default — do not change unless told to use EU or FedRAMP
const NR_EVENT_TYPE = 'IRISEvents'; // one event per IRIS instance
const NR_LOG_EVENT_TYPE = 'SyntheticEvents'; // log events
const NR_SOURCE = 'InterSystems IRIS';

// ---- Metrics to collect ----
// Names are exactly as listed in the "Metric Descriptions" table of the InterSystems IRIS 2023.1 documentation, without the {labels}:
//   https://docs.intersystems.com/iris20231/csp/docbook/DocBook.UI.Page.cls?KEY=GCM_rest
// The interoperability metrics (iris_interop_*) are further down that page; they are off until
// ##class(Ens.Util.Statistics).EnableSAMForNamespace() is run in the production's namespace (see "Interoperability Metrics").
//
// To add a metric: put its name in EXTRA_METRICS below. To see exactly what this instance returns (and its spelling), open
//   <IRIS_BASE_URL>/api/monitor/metrics
// Custom application metrics (a class extending %SYS.Monitor.SAM.Abstract) appear there with their PRODUCT prefix, e.g. myapp_my_gauge.
//
// Labeled metrics return one series per label value. Each becomes its own attribute named <metric>_<label value>,
// e.g. iris_db_free_space{id="USER"} -> iris_db_free_space_USER. A metric the instance does not return (for example the mirror
// metrics on a non-mirrored instance, or an OS metric not available on this platform) is skipped and reported in the run log.
// The Event API allows 255 attributes per event, so keep this list to what you will actually chart.
const COMMON_METRICS = [
  // System health
  'iris_system_state', // system monitor health state (see "System Monitor Health State" in the Monitoring Guide)
  'iris_system_alerts', // alerts posted since startup
  'iris_system_alerts_log', // alerts currently in the alerts log
  'iris_system_alerts_new', // 1 when new alerts are waiting on /api/monitor/alerts
  'iris_process_count',
  // CPU and memory
  'iris_cpu_usage',
  'iris_phys_mem_percent_used',
  'iris_page_space_percent_used',
  'iris_smh_total',
  'iris_smh_total_percent_full',
  // Databases and storage (labeled by database)
  'iris_db_size_mb',
  'iris_db_max_size_mb',
  'iris_db_free_space',
  'iris_db_latency',
  'iris_disk_percent_full',
  'iris_directory_space',
  // Journal (labeled WIJ / primary / secondary)
  'iris_jrn_free_space',
  'iris_jrn_size',
  'iris_jrn_block_per_sec',
  // Database throughput and cache
  'iris_glo_ref_per_sec',
  'iris_glo_update_per_sec',
  'iris_glo_seize_per_sec',
  'iris_log_reads_per_sec',
  'iris_phys_reads_per_sec',
  'iris_phys_writes_per_sec',
  'iris_cache_efficiency',
  // Write daemon
  'iris_wd_cycle_time',
  'iris_wd_write_time',
  'iris_wd_buffer_write',
  'iris_wij_writes_per_sec',
  // Licensing
  'iris_license_percent_used',
  'iris_license_available',
  'iris_license_consumed',
  // Web gateway
  'iris_csp_sessions',
  'iris_csp_activity',
  'iris_csp_actual_connections',
  'iris_csp_in_use_connections',
  // Transactions
  'iris_trans_open_count',
  'iris_trans_open_secs_max',
  // SQL (labeled by namespace)
  'iris_sql_active_queries',
  'iris_sql_queries_per_second',
  'iris_sql_queries_avg_runtime',
  // Mirroring (backup failover member only)
  'iris_mirror_database_latency_time',
  'iris_mirror_journal_latency_time',
  // ECP (ECP application / data servers only)
  'iris_ecp_conn',
  'iris_ecp_latency',
];
const EXTRA_METRICS = []; // add more metric names here, e.g. 'iris_obj_hit_per_sec', 'iris_interop_queued', 'myapp_my_gauge'

const METRICS = [...new Set([...COMMON_METRICS, ...EXTRA_METRICS])];
const MAX_METRIC_ATTRIBUTES = 230; // leaves room under the Event API's 255-attribute limit for the descriptive attributes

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

async function getMetricsText() {
  const headers = { Accept: 'text/plain' };
  if (IRIS_BASIC_AUTH) headers.Authorization = `Basic ${IRIS_BASIC_AUTH}`;
  const res = await request('get', `${IRIS_BASE_URL}/api/monitor/metrics`, { headers });
  if (res.statusCode < 200 || res.statusCode >= 300) throw new Error(`Metrics request failed with HTTP ${res.statusCode}`);
  if (typeof res.body !== 'string' || !res.body.includes('iris_')) throw new Error('Metrics response was not Prometheus text');
  return res.body;
}

// Parses Prometheus text ("name{label="v"} value") into [{ name, labels, value }]. Comment lines and non-numeric values are skipped.
function parseMetrics(text) {
  const samples = [];
  for (const line of text.split('\n')) {
    if (!line || line.startsWith('#')) continue;
    const m = line.trim().match(/^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{(.*)\})?\s+(\S+)(?:\s+\S+)?$/);
    if (!m) continue;
    const value = Number(m[3]);
    if (!Number.isFinite(value)) continue;
    const labels = [];
    if (m[2]) for (const l of m[2].matchAll(/[a-zA-Z_][a-zA-Z0-9_]*="((?:[^"\\]|\\.)*)"/g)) labels.push(l[1]);
    samples.push({ name: m[1], labels, value });
  }
  return samples;
}

const attributeName = (name, labels) => [name, ...labels.slice(0, 1)].join('_').replace(/[^A-Za-z0-9_]/g, '_'); // first label is the id: database, namespace, journal type...

// ---- Script body ----
let failure;
try {
  log('INFO', 'run', 'poll started', { instance: IRIS_INSTANCE_NAME });

  let event;
  try {
    const text = await step('get metrics', getMetricsText);
    const samples = await step('parse metrics', async () => parseMetrics(text), { bytes: text.length });

    const wanted = new Set(METRICS);
    const found = new Set();
    const attrs = {};
    for (const s of samples) {
      if (!wanted.has(s.name)) continue;
      found.add(s.name);
      attrs[attributeName(s.name, s.labels)] = s.value;
    }

    const missing = METRICS.filter((n) => !found.has(n));
    if (missing.length) log('INFO', 'select metrics', `${missing.length} of ${METRICS.length} metrics not returned by this instance`, { missingMetrics: missing.join(',').slice(0, 4000) });

    const keys = Object.keys(attrs);
    if (keys.length > MAX_METRIC_ATTRIBUTES) {
      log('WARN', 'select metrics', `${keys.length} metric attributes exceed the limit of ${MAX_METRIC_ATTRIBUTES}; the rest are dropped`, { dropped: keys.length - MAX_METRIC_ATTRIBUTES });
      for (const k of keys.slice(MAX_METRIC_ATTRIBUTES)) delete attrs[k];
    }

    event = { entityName: IRIS_INSTANCE_NAME, instance: IRIS_INSTANCE_NAME, metricCount: Object.keys(attrs).length, pollStatus: 'ok', ...attrs };
  } catch (e) {
    log('ERROR', 'get metrics', e.message);
    event = { entityName: IRIS_INSTANCE_NAME, instance: IRIS_INSTANCE_NAME, pollStatus: 'failed', pollError: e.message };
  }

  await step('send instance event', async () => {
    const status = await sendEvent(event);
    if (status !== 200) throw new Error(`New Relic Event API returned HTTP ${status}`);
  });

  log('INFO', 'run', 'poll finished', { pollStatus: event.pollStatus, metricCount: event.metricCount });
  if (event.pollStatus === 'failed') throw new Error(`Instance could not be polled: ${event.pollError}`);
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

# New Relic Selenium Script Standards

Reference for building New Relic Synthetics scripts (scripted browser monitors and scripted API monitors).

## 1. Selenium, not Playwright

New Relic's current default runtime ("Latest Chrome runtime", Node.js 22) drives **scripted browser monitors** with **Selenium WebDriver 4.1**. There is no Playwright-based option in New Relic Synthetics — do not use `page`, `$browser.newPage()`, or any Playwright API. Use `$webDriver` / `$selenium` as documented below.

Source: [Introduction to scripted browser monitors](https://docs.newrelic.com/docs/synthetics/synthetic-monitoring/scripting-monitors/introduction-scripted-browser-monitors/), [Scripted browser reference (Latest Chrome runtime)](https://docs.newrelic.com/docs/synthetics/synthetic-monitoring/scripting-monitors/synthetic-scripted-browser-reference-monitor-versions-chrome-100/).

## 2. Natively available globals, by script type

New Relic injects different globals depending on monitor type. Don't `require()` or redeclare any of these — they're already in scope.

### Browser scripts (scripted browser monitor)

| Global | Type | Purpose |
|---|---|---|
| `$webDriver` | Selenium `WebDriver` instance | Navigate (`.get(url)`), find elements (`.findElement()`), wait (`.wait()`), manage cookies/timeouts/window (`.manage()`) |
| `$selenium` | Selenium WebDriver module exports | Locators (`$selenium.By.id/css/xpath/...`), conditions (`$selenium.until.elementLocated/elementIsVisible/...`), `ActionSequence`, `Key`, `WebElement` |
| `$secure` | Object | Secure credentials via dot notation only, e.g. `$secure.MY_CREDENTIAL` |
| `$headers` | Object | Add/remove/inspect outgoing request headers (`.add()`, `.getAll()`, `.clear()`, ...) |
| `$urlFilter` | Object | Allow/deny list specific domains (`.addToAllowList()`, `.addToDenyList()`) |
| `console` | Node console | `console.log()` etc. — appears in the script log |
| `require` | Node `require` | All Node.js core modules are available (Chrome 100+ / Node 16.10+ runtimes). Third-party module support varies by runtime version — check the [Import Node.js modules](https://docs.newrelic.com/docs/synthetics/synthetic-monitoring/scripting-monitors/import-nodejs-modules/) doc before assuming one is available. |

Note: `$http` is **not** available in browser scripts — that's API-monitor only. If a browser script needs to make an HTTP call (e.g. to send a custom event), use Node's core `https` module via `require`. Always use `https`, never plain `http` — every New Relic ingest endpoint requires TLS.

### API scripts (scripted API monitor)

| Global | Type | Purpose |
|---|---|---|
| `$http` | `got`-based request client | `$http.get(url, options, callback)`, also post/put/etc. Gives timing details automatically. |
| `$har` | Object | Report custom timing details for requests not covered by `$http` |
| `$secure` | Object | Same as browser scripts |
| `console` | Node console | Same as browser scripts |
| `require` | Node `require` | Same core-module availability as browser scripts |

Source: [Write synthetic API tests](https://docs.newrelic.com/docs/synthetics/synthetic-monitoring/scripting-monitors/write-synthetic-api-tests/), [Import Node.js modules](https://docs.newrelic.com/docs/synthetics/synthetic-monitoring/scripting-monitors/import-nodejs-modules/).

## 3. Standard logging mode

Every script gets a `DEBUG` flag at the top. Default is `false` (silent — no log noise in normal runs). When `true`, every action logs its start and stop.

```javascript
const DEBUG = false; // true = verbose start/stop logging for every action, false = silent (default)

function log(action, status) {
  if (DEBUG) console.log(`[${status}] ${action}`);
}

async function step(name, fn) {
  log(name, 'START');
  const result = await fn();
  log(name, 'END');
  return result;
}
```

Wrap each meaningful action in `step()`:

```javascript
await step('navigate to signin page', () => $webDriver.get('https://yourwebsite.com/signin'));

const emailField = await step('locate email field', () =>
  $webDriver.findElement($selenium.By.id('userEmail'))
);
await step('enter email', () => emailField.sendKeys($secure.USER_EMAIL));
```

## 4. Sending custom events to New Relic (Event API)

**Purpose:** New Relic Synthetics only reports pass/fail and total duration for the monitor run as a whole — it doesn't break out how long each step of a multi-step script took. If a script logs in, then performs action A, then performs action B, you can't see from the monitor result alone whether login was slow or action B was slow. The Event API fills that gap: report a duration per step so you can graph and alert on step-level timing in New Relic.

Requires two secure credentials on the monitor: `NEW_RELIC_INGEST_KEY` (a license/ingest key) and `NR_ACCOUNT_ID`.

Since `$http` is not available in browser scripts, use Node's core `https` module (available in all runtimes) rather than `$http`, so the same helper works in both browser and API scripts.

Scripts report under the event type `SyntheticEvents` by default; a script may set its own `NR_EVENT_TYPE` when its data needs a dedicated type. Events are distinguished by a per-script `source` attribute (e.g. `"yourwebsite.com Login Check"`). Set `NR_SOURCE` once at the top of each script — it identifies the check, or the system it polls, that produced the event.

```javascript
const https = require('https');

const NEW_RELIC_INGEST_KEY = $secure.NEW_RELIC_INGEST_KEY;
const NR_ACCOUNT_ID = $secure.NR_ACCOUNT_ID;

// This is the Events API for New Relic, you should not have to change it
const NR_URL = `https://insights-collector.newrelic.com/v1/accounts/${NR_ACCOUNT_ID}/events`;
// EU region:      `https://insights-collector.eu01.nr-data.net/v1/accounts/${NR_ACCOUNT_ID}/events`
// FedRAMP region: `https://gov-insights-collector.newrelic.com/v1/accounts/${NR_ACCOUNT_ID}/events`

const NR_EVENT_TYPE = 'SyntheticEvents'; // default; change only if the script needs its own event type
const NR_SOURCE = 'yourwebsite.com Login Check'; // change per script to identify this check

function sendEvent(attributes = {}) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify([{ eventType: NR_EVENT_TYPE, source: NR_SOURCE, ...attributes }]);
    const req = https.request(
      NR_URL,
      {
        method: 'POST',
        headers: {
          'Api-Key': NEW_RELIC_INGEST_KEY,
          'Content-Type': 'application/json',
        },
      },
      (res) => {
        res.on('data', () => {});
        res.on('end', () => resolve(res.statusCode));
      }
    );
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}
```

Call it with just the extra attributes — `eventType` and `source` are already baked in:

```javascript
await sendEvent({ outcome: 'success', durationMs: 842 });
```

### Reporting per-step duration in a multi-step script

Build a `checkpoint()` helper on top of `sendEvent()` to time and report each major phase of a script. Unlike `step()` (section 3, which is debug-only logging), `checkpoint()` always reports — it's structured telemetry, not debug noise, so it isn't gated by `DEBUG`.

```javascript
async function checkpoint(name, fn) {
  log(name, 'START');
  const start = Date.now();
  const result = await fn();
  const durationMs = Date.now() - start;
  log(name, 'END');
  await sendEvent({ step: name, durationMs });
  return result;
}
```

Wrap each phase of the flow — login, action A, action B — in its own `checkpoint()`. Use `step()` for the fine-grained actions inside each phase if you want debug-mode visibility into them too:

```javascript
await checkpoint('login', async () => {
  await step('navigate to signin page', () => $webDriver.get('https://yourwebsite.com/signin'));
  const emailField = await step('locate email field', () => $webDriver.findElement($selenium.By.id('userEmail')));
  await step('enter email', () => emailField.sendKeys($secure.USER_EMAIL));
  const passwordField = await step('locate password field', () => $webDriver.findElement($selenium.By.id('userPassword')));
  await step('enter password', () => passwordField.sendKeys($secure.USER_PASSWORD));
  const submitButton = await step('locate submit button', () => $webDriver.findElement($selenium.By.css('button[type="submit"]')));
  await step('click submit', () => submitButton.click());
});

await checkpoint('action A', async () => {
  // ... perform action A ...
});

await checkpoint('action B', async () => {
  // ... perform action B ...
});
```

This produces one `SyntheticEvents` record per checkpoint, each with `source` (which script), `step` (which phase), and `durationMs` — enough to build a New Relic dashboard showing where time goes across a multi-step flow.

Only switch to the EU or FedRAMP URL when explicitly told the account is in that region — the US endpoint is the default for all others.

Source: [Introduction to the Event API](https://docs.newrelic.com/docs/data-apis/ingest-apis/event-api/introduction-event-api/), [FedRAMP-compliant endpoints](https://docs.newrelic.com/docs/security/security-privacy/compliance/fedramp-compliant-endpoints/).

## 5. Full skeleton

```javascript
const https = require('https');

// ---- Logging ----
const DEBUG = false; // true = verbose start/stop logging for every action, false = silent (default)

function log(action, status) {
  if (DEBUG) console.log(`[${status}] ${action}`);
}

async function step(name, fn) {
  log(name, 'START');
  const result = await fn();
  log(name, 'END');
  return result;
}

// ---- Optional: New Relic Event API ----
const NEW_RELIC_INGEST_KEY = $secure.NEW_RELIC_INGEST_KEY;
const NR_ACCOUNT_ID = $secure.NR_ACCOUNT_ID;
const NR_URL = `https://insights-collector.newrelic.com/v1/accounts/${NR_ACCOUNT_ID}/events`; // US default — do not change unless told to use EU or FedRAMP
const NR_EVENT_TYPE = 'SyntheticEvents'; // default; change only if the script needs its own event type
const NR_SOURCE = 'yourwebsite.com Login Check'; // change per script to identify this check

function sendEvent(attributes = {}) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify([{ eventType: NR_EVENT_TYPE, source: NR_SOURCE, ...attributes }]);
    const req = https.request(
      NR_URL,
      { method: 'POST', headers: { 'Api-Key': NEW_RELIC_INGEST_KEY, 'Content-Type': 'application/json' } },
      (res) => {
        res.on('data', () => {});
        res.on('end', () => resolve(res.statusCode));
      }
    );
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

// Reports per-step duration for multi-step scripts (always runs, not gated by DEBUG)
async function checkpoint(name, fn) {
  log(name, 'START');
  const start = Date.now();
  const result = await fn();
  const durationMs = Date.now() - start;
  log(name, 'END');
  await sendEvent({ step: name, durationMs });
  return result;
}

// ---- Script body ----
await checkpoint('login', async () => {
  await step('navigate to target page', () => $webDriver.get('https://yourwebsite.com'));
  // ... locate elements, interact, assert ...
});

await checkpoint('action A', async () => {
  // ...
});

await checkpoint('action B', async () => {
  // ...
});
```

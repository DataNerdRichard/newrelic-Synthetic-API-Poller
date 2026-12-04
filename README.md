# New Relic Synthetic API Pollers

Scripts for New Relic Synthetics **scripted API monitors** that poll a system's own API on a schedule and send the results to New Relic as custom events. They are for systems that have an API but no New Relic integration, and that the infrastructure agent doesn't cover.

Each script:
- reads its settings from Synthetics secure credentials (`$secure`),
- calls the target API,
- sends one event per device, group or alert to the New Relic Event API,
- writes its own step and error logs, tagged by level (DEBUG, INFO, WARN, ERROR, FATAL), to the `SyntheticEvents` event type,
- fails the monitor run if the target can't be polled, so a broken poller is visible (every script except the demo).

## Files

| File | Polls | Events sent |
|---|---|---|
| `demoPoller.js` | New Relic status page (a minimal example; predates the logging standard) | `externalStatusPages` |
| `hitachiPoller.js` | Hitachi Ops Center API Configuration Manager: storage systems, details and capacity | `HitachiEvents` |
| `cohesityStatusPoller.js` | Cohesity cluster: capacity, performance, services, licence, software version | `CohesityEvents` |
| `cohesityAlertPoller.js` | Cohesity open alerts | `CohesityAlertEvents` |
| `irisStatusPoller.js` | InterSystems IRIS `/api/monitor/metrics` (allowlist of metrics, easy to extend) | `IRISEvents` |
| `irisAlertPoller.js` | InterSystems IRIS `/api/monitor/alerts` | `IRISAlertEvents` |
| `citrixSessionPoller.js` | Citrix Monitor Service OData API: session counts, failures, latency, per delivery group | `CitrixEvents` |
| `newrelic-selenium-script-standards.md` | The standard these scripts follow: logging, event sending, script skeleton | |
| `docs-index.md` | Index of the vendor docs used (stored locally in `docs/`, which is git-ignored) | |

Script logs from every poller go to `SyntheticEvents`. The pollers other than the demo have only been tested against mocks, not against live systems; see "Known limitations" for what is unverified.

## Creating a monitor in New Relic

1. **Create a *Scripted API* monitor** (Synthetic monitoring, Create monitor). Not a ping, a browser, or a scripted browser monitor. Use the latest runtime and paste in the script.
2. **Run it from a private location only.** These APIs are on internal networks, so the monitor needs an internal (private) location that can reach the target. Select exactly **one** location: every selected location runs the script on every period, which duplicates events, and for the IRIS alert poller steals alerts from itself (see below).
3. **Add the secure credentials** the script reads (below). Never put credentials in the script.
4. **Set the frequency (period) deliberately.** See the next section.
5. Run the monitor once and check the result: the script log should end normally, and the events should appear (for example `SELECT * FROM HitachiEvents SINCE 10 minutes ago`). Look at `SyntheticEvents` for `WARN` and `ERROR` entries.

### Frequency matters

The period is part of how several scripts work, not only a schedule:

- **`citrixSessionPoller.js`** reads exactly the last `POLL_INTERVAL_MINUTES` of data and ends the window `DATA_LAG_MINUTES` before now. Set `POLL_INTERVAL_MINUTES` to the monitor's period (5 to 60 minutes). A mismatch leaves gaps or double-counts.
- **`cohesityAlertPoller.js`** sets `POLL_INTERVAL_MINUTES` to the monitor's period to flag alerts first raised within the last interval (`newSinceLastPoll`). It re-sends all open alerts every run, so query with `uniques(alertId)` or `latest()`.
- **`irisAlertPoller.js`**: IRIS returns only the alerts raised since the last call to `/api/monitor/alerts`. Only one thing should poll it, with one monitor on one location. If a run fails after reading, those alerts are gone; the script writes the undelivered alerts to the script log.
- **`hitachiPoller.js`** polls devices one after another and opens a session on each, so many arrays mean a long run. Scripted monitors have a maximum run time, so keep the period comfortably above the run duration, and split arrays across monitors if needed.
- All scripts: a run that takes longer than the period will overlap the next one. Check `durationMs` in the logs.
- Splitting status and alert pollers into separate monitors is deliberate: alerts can run more often than the heavier status polls.

### Secure credentials

All scripts need `NEW_RELIC_INGEST_KEY` (an ingest licence key) and `NR_ACCOUNT_ID`. Add:

| Script | Additional secure credentials |
|---|---|
| `hitachiPoller.js` | `HITACHI_BASE_URL` (e.g. `https://host:23451/ConfigurationManager`), `HITACHI_USERNAME`, `HITACHI_PASSWORD` |
| Cohesity scripts | `COHESITY_BASE_URL`, `COHESITY_USERNAME`, `COHESITY_PASSWORD`, optional `COHESITY_DOMAIN` (default `LOCAL`) |
| IRIS scripts | `IRIS_BASE_URL`, optional `IRIS_USERNAME` and `IRIS_PASSWORD` (only if the service is secured), optional `IRIS_INSTANCE_NAME` |
| `citrixSessionPoller.js` | `CITRIX_BASE_URL`, `CITRIX_USERNAME` (`domain\username`), `CITRIX_PASSWORD`, optional `CITRIX_SITE_NAME` |

The scripts send to the US Event API endpoint by default. Change the URL constant in the script for EU or FedRAMP accounts.

## Known limitations

- **TLS:** certificate checks are not disabled. Targets with self-signed certificates (common for Hitachi and Cohesity) fail until the private location trusts the CA or the target gets a trusted certificate.
- **Citrix on-premises uses NTLM** in Citrix's documentation. The script sends Basic auth and fails with an explicit message if the controller offers only NTLM. NTLM needs additional support.
- **Unverified API details:** Cohesity alert fields (the Postman collection has no alert example), the Citrix nested `$expand` used for per-group latency, IRIS on AIX (no OS restriction is documented, but OS-level metrics were not seen on AIX), and the exact `$http` call style on a live monitor.
- **HPE NonStop Measure** was investigated and has no poller: it is a command and procedure interface on the NonStop itself, not an HTTP API. See `docs-index.md`.

## Adding a poller

Follow `newrelic-selenium-script-standards.md`: `LOG_LEVEL` logging with `step()`, `sendEvent()` with `NR_SOURCE` and `NR_EVENT_TYPE`, secrets from `$secure`, and a script that fails the run when the target can't be polled. Copy the structure of an existing poller (`cohesityStatusPoller.js` is a compact reference) and record the vendor docs in `docs-index.md`.

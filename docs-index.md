# Reference docs index

**Claude: check that the `docs/` folder exists before using this index** (for example `ls docs`). `docs/` is git-ignored, so it exists only on the machine where the docs were downloaded and is missing from a fresh clone. If it is missing, do not assume the file names below exist: either re-fetch what you need using the "Real content via" method in each section, or ask the user. The summaries in this index stay valid either way, but verify anything important against the source.

Vendor documentation downloaded while building the pollers in this repo. Read this index first; open a raw file under `docs/` only for detail not recorded here. All folder and file paths below are relative to `docs/`.
Fetched 2026-12-03 and 2026-12-04. Vendor docs change, so check the "published" date before trusting an old copy.

| Folder | Source | Poller built from it |
|---|---|---|
| `hv_docs/` | Hitachi Ops Center API Configuration Manager REST API | `hitachiPoller.js` |
| `cohesity/` | Cohesity Postman workspace (cluster REST API) | `cohesityStatusPoller.js`, `cohesityAlertPoller.js` |
| `iris/` | InterSystems IRIS 2023.1 documentation | `irisStatusPoller.js`, `irisAlertPoller.js` |
| `hpe/` | HPE NonStop Measure Reference Manual | none (not an HTTP API, see below) |
| `citrix/` | Citrix Monitor Service OData API | `citrixSessionPoller.js` |
| `nrdot_*.md` | New Relic NRDOT collector READMEs | none (Prometheus/collector discussion) |

Not documentation, ignore: `zeb_def_ipc_987` (an unrelated socket file), `hpe/out.tmp` (a 404 response), `hv_docs/ids.json` (empty).
`cohesity_test/` holds the mock-test harnesses for the Cohesity, IRIS and Citrix pollers (`run.js`, `iris.js`, `irisalert.js`, `citrix.js`). They hardcode the script paths under `/Users/rmanion/Code/synthetic_API_poller/` and the Hitachi harness was not kept.

Most doc portals below are JavaScript apps that return an empty shell to `curl`. Each section says which API returns the real content.

---

## hv_docs/ — Hitachi Ops Center API Configuration Manager REST API (v10.9.x)

- **Portal:** https://docs.hitachivantara.com/r/en-us/mk-99cfm000/latest/ (Fluid Topics, JS-rendered)
- **Real content via:** `https://docs.hitachivantara.com/api/khub/maps/Ht6EBoA45mbWCazuGe~8RA/topics/<topicId>/content` (map id `Ht6EBoA45mbWCazuGe~8RA` is the Configuration Manager REST API Reference Guide).
- **Files:**
  - `list.txt`, `specific.txt`, `summary.txt`: readable text of the three topics below.
  - `list.html`, `specific.html`, `summary.html`: the same as HTML. `gen.html` = generating sessions, `del.html` = discarding sessions.
  - `getting-*.html` (three files, 2.8 KB each): the JS shell pages, useless.
  - `topics.json` (570 topics of this map, with `contentApiEndpoint` and `readerUrl`), `maps.json` (208 manuals on the portal), `search.json` (search result used to find the maps).
- **Topic ids (append to `/api/khub/maps/Ht6EBoA45mbWCazuGe~8RA/topics/`, then `/content`):**
  - List of storage systems: `uzBrWCf9gBtxpcXz6dIuQw`
  - A specific storage system: `c~fQCWD_z6632sjRQ0IvUQ`
  - Summary information: `qDzVbxtfF_wqJuOvtmgSfw`
  - Generating sessions: `agDfv3LNfoE4DAJ30fX3Yw`; discarding sessions: `bkvfA~dj_WWHQEHZfZ0oRA`; session management: `9qppQzYRry1~LLUTCCCrsA`
  - Getting a list of sessions: `K~hBC7PD479wMmALAm0EFw`; a specific session: `QrrdZsUIDfvMmj5tXkeR~w`
- **Other maps in `maps.json`** (ids, for other Hitachi products): Ops Center Analyzer `WS2PEvYrVRSyhgvFA2w7sw`, Administrator `jK4dyO5jwLu9lZVu0zM9DQ`, Protector `VQy6YMb2Uvimeyo8iZwVXg`, Automator `G7E8h_X3EhPUXK~WRNfllw`, Common Services `3rpzQHluvfL30CRZTNjfqQ`, VSP block storage REST `RmHRySNpY5NQ5lhWbA74Yw`, VSP One SDS Block/Cloud REST `FHzIrU19gDXKuyibQTz~oA`, VSP 360 REST `GSlPT2pmeXU~GFZXZqsJlQ`, NAS File Storage REST `m2bsQZ825q~DvbNZeUj3PA`.
- **Key facts:**
  - Base URL `https://<host>:23451/ConfigurationManager`.
  - `GET /v1/objects/storages` needs no auth. It returns `storageDeviceId`, `model`, `serialNumber`, plus IP fields that depend on model (`ip`; `ctl1Ip`/`ctl2Ip`/`targetCtl`; `svpIp`).
  - Detail and summary calls need a session token: `POST .../storages/{id}/sessions` with Basic auth returns `{token, sessionId}`; use `Authorization: Session <token>`; `DELETE .../sessions/{sessionId}` when done. Maximum 64 sessions per storage system.
  - `GET .../storages/{id}?detailInfoType=...` and `GET .../storages/{id}/storage-summaries/instance?detailInfoType=...`. Response fields differ by model.

## cohesity/ — Cohesity Postman collections

- **Portal:** https://www.postman.com/cohesity/cohesity/collection/vu0bi3a/cohesity-reporting (JS app; `page.html` is the empty shell).
- **Real content via:** `POST https://www.postman.com/_api/ws/proxy` with JSON `{"service":"sync","method":"GET","path":"/collection/<id>?populate=true"}`. Workspace lookup uses `{"service":"workspaces","method":"GET","path":"/workspaces?handle=cohesity&slug=cohesity"}`. Without `populate=true` the requests are missing.
- **Ids:**
  - Workspace `db6ad610-dcb7-417c-92f0-8c139ad130b5` (Cohesity).
  - Cohesity-Reporting `14330502-bacfbfb7-a958-4a4b-bd27-1dc5940244e7`.
  - Cohesity-Cluster-OnPrem `14330502-1da0ff9d-2469-4949-8d2f-9185db751346`.
  - Cohesity-Cloud-Services `14330502-18e980ae-a047-45f5-bd6e-8357d37db08b`.
  - Cohesity-VCD-Integration `14330502-aa39d9bf-f895-4182-b753-86965236ec5d`.
  - Cohesity Community `14330502-7ee050b2-4469-455a-9433-165265c9aeb1`.
- **Files:**
  - `onprem_p.json` (5 MB, 507 requests, 45 folders): the full on-prem cluster collection. Requests are under `data.requests`, with `url`, `method`, `headerData`, `rawModeData` and saved `responses`.
  - `rep_p.json` (12 requests): Cohesity-Reporting. Mostly Helios (SaaS) `heliosreporting` calls, plus one cluster call.
  - `rep.json`, `onprem.json`: collection metadata only, no requests.
  - `wse.json` (workspace elements, the list of collection ids), `ws2.json` (workspace details), `ws.json` (a 400 error), `page.html` (empty shell).
- **Key facts:**
  - The C5066 is hardware in the C5000 series. The API belongs to the cluster software, not the model.
  - Token: `POST /irisservices/api/v1/public/accessTokens` or `POST /v2/access-tokens`, body `{username, password, domain}` (domain `LOCAL` for local users). Use `Authorization: Bearer <accessToken>`.
  - Cluster and stats: `GET /irisservices/api/v1/public/cluster?fetchStats=true`. Example fields are in `onprem_p.json`; `hardwareInfo.hardwareModels` returns e.g. `C5026`.
  - Service states: `GET /irisservices/api/v1/public/clusters/services/states`. Storage domains: `GET /v2/storage-domains` (key `storageDomains`).
  - Open alerts: `GET /irisservices/api/v1/public/alerts?alertStateList=kOpen&maxAlerts=N`. **The collection has no example alert response**, so the alert field names in `cohesityAlertPoller.js` are unverified.
  - `GET /irisservices/api/v1/public/node/status` describes only the node you connect to.

## iris/ — InterSystems IRIS Data Platform 2023.1 documentation

- **Portal:** https://docs.intersystems.com/iris20231/csp/docbook/DocBook.UI.Page.cls?KEY=<key>. Plain `curl -L` returns the full page; `*.txt` files are the same pages as text.
- **Files:**
  - `rest.html`, `rest.txt`, `body.txt`: `KEY=GCM_rest`, "Monitoring InterSystems IRIS via REST". `body.txt` is the article only, without the navigation tree. Start there.
  - `mon.html`: `KEY=GCM_monitor` ("Using Log Monitor", HTML only, no text copy).
  - `ISP_platforms.*`, `ISP_technologies.*`: `KEY=ISP_platforms` and `KEY=ISP_technologies`, both return the Supported Platforms page.
- **Key facts:**
  - `/api/monitor/metrics`: Prometheus text, one metric per line, `iris_` prefix; labeled metrics such as `iris_db_free_space{id="USER"}`. Full metric table, including interoperability metrics (off until `Ens.Util.Statistics.EnableSAMForNamespace()` is run per namespace), is in `body.txt`. Custom metrics use the class's `PRODUCT` prefix.
  - `/api/monitor/alerts`: JSON `{"time","severity","message"}`. **Each call returns only the alerts raised since the previous call, so only one consumer may poll it.**
  - Default access is unauthenticated. The page does not state a port.
  - Log Monitor severities: 0 info, 1 warning, 2 severe, 3 fatal. Default alert level raises 2 and 3. If Log Monitor email is on, alerts go to email and not the alerts log.
  - Supported platforms for 2023.1 list AIX 7.2 and 7.3. The REST page has no OS restrictions.

## hpe/ — HPE NonStop Measure Reference Manual (a00045533en_us, Sept 2025)

- **Portal:** https://support.hpe.com/hpesc/public/docDisplay?docId=a00045533en_us&page=GUID-D7147C7F-2016-0901-02C2-000000003086.html (JS shell, `page.html`).
- **Real content via:** `https://support.hpe.com/hpesc/public/api/document/a00045533en_us` (front matter, `doc.html`); `...?page=GUID-<id>.html` returns one topic (`topic.html`); `.../a00045533en_us/toc` returns the full outline (`toc.json`, whose `topicLink` values point at `/render?page=GUID-...`).
- **Files:** `topic.html` (Measure Callable Procedures), `toc.json` (outline with a link per topic), and short text extracts of MEASCOM topics: `ADD_MEASUREMENT.txt`, `START_MEASUREMENT.txt`, `LISTACTIVE_entity_type.txt`, `OUT.txt`, `LOG.txt`, `Measure_Data_File_Tool_MEASFT_.txt`, `The_Three_Steps_of_Measurement.txt`. These are summaries only; some are the raw `/render` JSON wrapper. The detail topics are not saved.
- **Key facts:**
  - Measure is not an HTTP API. It is a command interface (MEASCOM) and callable procedures (`MEASOPEN`, `MEASREADACTIVE`, ...) for programs on the NonStop. A Synthetics monitor cannot call it.
  - `START MEASUREMENT <data-file>` writes counters to a disk data file (file code 175, 1024 MB default). `LIST*` commands print to the terminal; `OUT <file>` redirects them (appends); `LOG TO <file>` logs the session.
  - The manual says printed report layouts cannot be parsed and points to `SET REPORT FORMAT STRUCTURED`. That section was not read.

## citrix/ — Citrix Monitor Service OData API

- **Portal:** https://developer-docs.citrix.com/us/en/monitor-service-odata-api/<page>.html. Plain `curl` returns the content; `*.txt` are text extracts (the `.html` files are large and mostly page chrome). Pages last published 2026-11-09.
- **Files:**
  - `how-to-access-on-prem-odata-api.*`: on-premises access.
  - `monitor-service-schema.*`: the table groups (resource utilization, session and application usage, process utilization, failures).
  - `monitor-service-enums.*`: 28 enums with numeric codes.
  - `monitor-model.*` (257 KB text): 113 entity sets with their properties.
- **Key facts:**
  - On-prem URL: `http[s]://{MonitorServiceHost}/Citrix/Monitor/OData/v4/Data/{Entity}` plus OData query options. **Authentication is NTLM** (`domain\username` and password). The poller sends Basic auth and fails with a clear message if the controller offers only NTLM or Negotiate.
  - Entity sets used: `DesktopGroups`, `SessionActivitySummaries` (counts, logons; fields `SummaryDate`, `Granularity`, `Concurrent/Connected/DisconnectedSessionCount`, `TotalLogOnDuration`, `TotalLogOnCount`), `FailureLogSummaries` (`FailureCategory`, `FailureCode`, `FailureCount`), `SessionMetricsLatest` (`IcaRttMS`, `ClientL7Latency`, `ServerL7Latency`, navigation `Session` then `Machine`).
  - Summary tables mix minute, hour and day rows, so queries must filter on `Granularity`.
  - Other entity sets noted but not used: `Machines` (registration, power and fault state), `Notifications` (fired Director alerts), `ConnectionFailureLogs`, `MachineFailureLogs`, `LhcReport`, `VdaHealthMetrics`, `Probe*`, `LoadIndexes`, `ResourceUtilization`, `Sessions`, `Connections`.
  - Enums: RegistrationState 1 Registered, 2 Unregistered; PowerStateCode 2 Off, 3 On; MachineFaultStateCode 1 None, 2 FailedToStart, 3 StuckOnBoot, 4 Unregistered; ConnectionFailureEnumValue 0 to 30 plus 100, 101 (names are in the poller). Which enum a machine `FailureCode` maps to is not stated.

## nrdot_general.md, nrdot_readme.md — New Relic NRDOT collector

- Source: GitHub `newrelic/opentelemetry-collector-releases`, files `distributions/README.md` (`nrdot_general.md`) and `distributions/nrdot-collector/README.md` (`nrdot_readme.md`). The docs.newrelic.com NRDOT URLs tried returned 404.
- **Key facts:** the `nrdot-collector` image is `newrelic/nrdot-collector`; env vars `NEW_RELIC_LICENSE_KEY`, `NEW_RELIC_MEMORY_LIMIT_MIB`, `OTEL_EXPORTER_OTLP_ENDPOINT`; custom config with `--config`; healthcheck on port 13133. The host and k8s distributions were merged into `nrdot-collector`, which includes `prometheusreceiver`.

# Portal Service — Infrastructure Observability API

Backend-for-frontend (BFF) for the developer portal. Federates the fleet's health, Docker container stats and logs, object storage, web analytics (GA4 + first-party sessions), external-API usage, and repository metadata behind one API — and turns the health polling into Discord alerts (watchdog).

**Port:** `4001` · **Runtime:** Node.js 26, TypeScript run directly via type stripping (`node src/boot.ts`) · **Framework:** Express 5 · **DB:** MongoDB

Consumers: `portal-client` (the dashboard) and `tools-service` (`PortalFetcher`, for agent tools).

## Architecture

```
src/
├── boot.ts          # vault secrets → process.env, registry → config, then index.ts
├── index.ts         # Express app, timers, graceful shutdown
├── config.ts        # env + registry hydration (PROJECTS / INFRASTRUCTURE / DEVICES)
├── vault.ts         # the process's vault client
├── routes/          # one router per mount; helpers/ holds pure request logic
├── services/        # registry health, Docker, MinIO, GA, Cloud Monitoring, watchdog…
├── utils/           # errors, request helpers, deduped TTL cache, logger
└── wrappers/        # Docker Engine API, GitHub, Mongo
```

- **Registry** comes from vault at boot, is re-fetched every 5 minutes (any change to projects, infrastructure or devices hot-reloads), and on `POST /services/reload`.
- **Health**: each minute every entry that can be checked is probed, at most eight at once, and concurrent callers share one round. MongoDB and MinIO are asked through this service's own connections (`MONGO_URI`, `MINIO_ENDPOINT`), everything else over HTTP at its registered address. Never probed, and so `unmonitored`: an entry without an address (a library, a tool), an address that isn't a valid URL, a `localhost` on another machine, infrastructure of a type nothing here can check, and a MongoDB or MinIO whose connection isn't configured.
- **What an entry shows** is a `status` (`healthy`, `down`, `unmonitored` or `unknown`) with a `statusReason`, judged from its probe and its container together; whether the container is still starting is in `container.health`. A healthy service must fail two rounds to show as down, a stopped container shows at once. Where another project's container holds the entry's address, its answers and failures say nothing of the entry: one with a deployment of its own is `down`, one without is `unmonitored`, and where it can't be told which of two entries is there, `unknown` (or `down`, for one with a deployment whose address fails). `metadata`, `responseTimeMs` and the probe's own `error` are given only where the response is known to be the entry's: a stopped container has its `statusReason` as `error` and nothing else. What the address gave back before the entry's container came to it, or was replaced by another, isn't the entry's either: it is `unknown` until the next round has asked it. An entry with its alerts off and no container is `unmonitored` while it doesn't answer. A container list that is minutes old (`container.stale`) no longer overrides an address that answers.
- **Watchdog**: a 30 s pass turns sustained health transitions into Discord alerts, and so do push heartbeats that report a failure or stop. What is due in a pass goes out as one batch, with one line for a whole device when more than half of it fails together, and at 09:00 America/Vancouver a daily digest lists what has been down for over a day; either is split into several posts when it is long. A recovery, and a failure reported (`/fail`) by the only thing watched on its device, go out at once; where more is watched on the device, the failure is recorded at once and told by a later pass, together with what failed beside it: once everything polled there has been checked after the report, at least 10 s and at most 90 s later. Where something else there has begun to fail but isn't confirmed yet, it waits for that to be confirmed or to recover, five minutes at the most. An alert counts as given once Discord confirmed it, and stays due until then for as long as it applies: before each post, of alerts and of the digest alike, the registry and the states are read again, so nothing is told of what was switched off or has recovered; without `WATCHDOG_DISCORD_WEBHOOK_URL` alerts only go to the log, and count as given there. The state is saved in Mongo (`portal_watchdog_state`) after each post and at shutdown, so a restart repeats nothing that was saved; while Mongo can't be read or written, alerting goes on without that memory and a restart may repeat an alert. `watchdog: "off"` in the registry: still probed and shown, never alerted on.
- **External API usage**: Google's calls are counted by Cloud Monitoring and by our own records (prism, tools-service), which only know the host of a call. An API that both name is shown from the one that counted more, never both. Our calls at `maps.googleapis.com` and `www.googleapis.com` may be of any of several APIs, so they are shown only in place of Cloud Monitoring's rows for those, when that makes for more calls. Each row and chart names its `source`; a chart that Cloud Monitoring doesn't answer comes from our own records with a `reason`, and has `source: "local-shared"` where they only have the shared host's calls, all APIs together. Spend is what prism priced: `pricedRequests` counts the calls with a price on record (0 is one), and `costKnown` is true when that is all of them. The summary's `coverage` says which sources and Google projects answered, and that Google's counts are partial when one refused.
- **Repository insights** cover the registry's public GitHub repositories. Without a token GitHub answers 60 calls an hour, which `GitHubBudget` counts for all of them together. A list per owner gives sizes and push dates; it ends after 1,000 repositories, and registered ones beyond that are asked for by name, up to five after each list and the longest unasked first; languages are asked for only after a push, at most 30 an hour; the topology's analysis reads a repository's `package.json` and config only after a push, with the calls the other two leave, so after a first start it takes some hours to have read them all. The last good answers are kept in Mongo (`portal_repository_insights`, `portal_repository_files`).
- **Errors** are always `{ "error": "<message>" }`. Unexpected 5xx errors answer `"Internal server error"`, and their detail stays in the log.

## API Endpoints

| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/` · `/health` | Service info (gated) · liveness (open: the container's health check) |
| `GET` | `/services` | Health of all services + infrastructure with the reason and the container (`?refresh=true` re-probes, at most once in 15 s), with dependency edges and watchdog state |
| `POST` | `/services/check` | Re-probe everything (same body as `?refresh=true`) |
| `POST` | `/services/reload` | Re-fetch the vault registry |
| `POST` | `/services/:id/restart` · `stop` · `start` | Lifecycle action on a registry project's container (refusals below) |
| `GET` / `POST` | `/services/:id/rollback-status` · `/services/:id/rollback` | Whether there is a `:previous` image (kept from a background reading) · swap `:latest` ↔ `:previous` and recreate the container; the original goes only once the replacement stays up and, where it has a health check, passes it, else it is put back. Can take minutes |
| `GET` | `/services/sizes` · `/services/languages` · `/services/analysis` | GitHub repo size with the date of the last push (`pushedAt`, ISO or null), Linguist languages, detected import/API edges, each with how many projects were `measured` of the `total` |
| `POST` | `/containers/:name/restart` · `stop` · `start` `?device=` | Lifecycle action on a container by name (refusals below) |
| `GET` | `/containers/previews/:domain` | Cached screenshot of a registered client domain |
| `GET` | `/devices` | Hosts with their services and infrastructure (health as in `/services`) and live hardware specs |
| `GET` | `/stats/containers` · `/stats/containers/history` · `/stats/containers/metrics` | Every container with its state and figures, and how fresh each Docker host's reading is (`devices`) · the latest samples in memory · persisted 30 s samples (7-day TTL). Memory is as `docker stats` counts it: without the file cache that is not in active use. The machines' own figures are in `/stats/host` |
| `GET` | `/stats/host` | The machine this service runs on: processor, load, memory, swap and volume. Any other Docker host: core count and total memory only, as Docker tells them; the used part, load, swap and volume are `null` |
| `GET` | `/stats/system` · `/stats/storage` | Docker disk usage, walked in the background soon after the start and every 6 h (`collectedAt`) · MinIO bucket totals |
| `POST` | `/stats/invalidate` | Read the container lists anew |
| `GET` | `/logs` · `/logs/:container` | Loggable containers · SSE log stream (`?tail&follow=1&level&search&since&device`) |
| `GET` | `/integrations` | Configured third-party keys (configured flag + 8-hex SHA-256 fingerprint only) |
| `GET` / `DELETE` | `/object-store/…` | Buckets (+ SSE stream), objects, stat, download (Range), search, delete |
| `GET` | `/google-analytics/…` | GA4 reports per registry property |
| `GET` | `/session-analytics/{projects,report,live,sessions,heatmap}`, `/session-analytics/sessions/:id[/replay]` | Proxy to sessions-service `/stats/*` (adds the stats secret) |
| `GET` | `/external-apis` | Third-party API usage by API (Cloud Monitoring + prism + tools-service), with each source's `coverage` |
| `GET` | `/external-apis/timeseries` | One API's daily calls (`?service=&period=&source=`; `source` is the card's, `cloud` or `local`, so that the chart stays its card's when the choice has turned since), with the `source` they were counted from (`cloud`, `local` or `local-shared`) and a `reason` where that isn't its card's |
| `POST` / `GET` | `/watchdog/heartbeat/:token/:projectId[/fail]` · `/watchdog` | Healthchecks.io-compatible push heartbeat · watchdog state |

A stop, restart or rollback of the portal's own container answers `409`, since
nothing would be left to finish it. So does any action on a container that
another action is still working on.

No `GET` of these figures waits for Docker. Each answers from the last reading
and says how old it is; a device that was never read is named with "Docker has
not been read yet.", and one whose containers were changed since is `stale`. An
action waits up to 1.5 s for the new readings before it answers, as does
`/stats/invalidate`, so the next `GET` shows its result. Before the first walk
of the disk `/stats/system` answers `503` with a `Retry-After`. Only `/logs`
and a health round wait as long, for a device that was never read: the one's
list cannot name it, and the other's verdicts would know none of its containers.

## Access

Every route answers only a caller that sends portal-service's API secret
(`x-api-secret: $PORTAL_SERVICE_API_SECRET`, from the vault's config), and
anything else gets `401` (owner, 2026-11-16: api.portal.rod.dev should require
the admin sign-in, "Yes"). Two callers hold it, both on servers: portal-client,
whose pages reach this service through its own `/api/portal/*`, which checks
the admin for every request and adds the secret there, and tools-service, for
its analytics tools. A browser never holds it.

Open to anyone: `GET /health` (the container's health check) and the
watchdog's push heartbeats (`/watchdog/heartbeat/:token/...`), which carry a
token of their own. With no secret configured, every other route answers
`503` rather than answer open (`src/middleware/ApiSecretMiddleware.ts`, held by
`src/__tests__/ApiSecretMiddleware.test.ts`, which also requires the gate to
stand before the first route in `index.ts`).

## Docker Integration

Container lifecycle, stats and logs go through the **Docker Engine API**: the mounted socket (`/var/run/docker.sock`) on the NAS and `tcp://` endpoints for remote hosts, both taken from the registry's `devices`.

## Development

```bash
pnpm install
pnpm dev             # node --watch src/boot.ts (needs vault reachable, or the env it would provide)
pnpm typecheck       # tsc --noEmit
pnpm lint            # oxlint
pnpm test            # vitest
pnpm deploy          # build + deploy to the NAS via ../deploy-kit
```

Every host, port and URL comes from vault (`vault-service/projects.json`). Nothing is hardcoded here.

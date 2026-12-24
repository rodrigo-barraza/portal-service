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
- **Health**: every project and infrastructure entry is probed every 60 s. Concurrent callers share one round; a healthy service must fail two consecutive rounds to show as down.
- **Watchdog**: a 30 s pass turns sustained health transitions and push-heartbeat silence into Discord alerts — one message per pass, however many targets changed. State is in memory; a restart re-pages still-down services after the confirm window (deliberate).
- **Errors** are always `{ "error": "<message>" }`. Unexpected 5xx errors answer `"Internal server error"`, and their detail stays in the log.

## API Endpoints

| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/` · `/health` | Service info (gated) · liveness (open: the container's health check) |
| `GET` | `/services` | Health of all services + infrastructure (`?refresh=true` re-probes), with dependency edges and watchdog state |
| `POST` | `/services/check` | Re-probe everything (same body as `?refresh=true`) |
| `POST` | `/services/reload` | Re-fetch the vault registry |
| `POST` | `/services/:id/restart` · `stop` · `start` | Lifecycle action on a registry project's container (refusals below) |
| `GET` / `POST` | `/services/:id/rollback-status` · `/services/:id/rollback` | Whether there is a `:previous` image (kept from a background reading) · swap `:latest` ↔ `:previous` and recreate the container; the original goes only once the replacement stays up and, where it has a health check, passes it, else it is put back. Can take minutes |
| `GET` | `/services/sizes` · `/services/languages` · `/services/analysis` | GitHub repo size, Linguist languages, detected import/API edges |
| `POST` | `/containers/:name/restart` · `stop` · `start` `?device=` | Lifecycle action on a container by name (refusals below) |
| `GET` | `/containers/previews/:domain` | Cached screenshot of a registered client domain |
| `GET` | `/devices` | Hosts with their services, infrastructure and live hardware specs |
| `GET` | `/stats/containers` · `/stats/containers/history` · `/stats/containers/metrics` | Every container with its state and figures, and how fresh each Docker host's reading is (`devices`) · the latest samples in memory · persisted 30 s samples (7-day TTL). Memory is as `docker stats` counts it: without the file cache that is not in active use. The machines' own figures are in `/stats/host` |
| `GET` | `/stats/host` | The machine this service runs on: processor, load, memory, swap and volume. Any other Docker host: core count and total memory only, as Docker tells them; the used part, load, swap and volume are `null` |
| `GET` | `/stats/system` · `/stats/storage` | Docker disk usage, walked in the background soon after the start and every 6 h (`collectedAt`) · MinIO bucket totals |
| `POST` | `/stats/invalidate` | Read the container lists anew |
| `GET` | `/logs` · `/logs/:container` | Loggable containers · SSE log stream (`?tail&follow=1&level&search&since&device`) |
| `GET` | `/integrations` | Configured third-party keys (configured flag + 8-hex SHA-256 fingerprint only) |
| `GET` / `DELETE` | `/object-store/…` | Buckets (+ SSE stream), objects, stat, download (Range), search, delete |
| `GET` | `/google-analytics/…` | GA4 reports per registry property |
| `GET` | `/session-analytics/{projects,report,live,sessions,heatmap}`, `/session-analytics/sessions/:id[/replay]` | Proxy to sessions-service `/stats/*` (adds the stats secret) |
| `GET` | `/external-apis` · `/external-apis/timeseries` | Third-party API usage (Cloud Monitoring + prism + tools-service) |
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
waits as long, for a device that was never read, since its list cannot name one.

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

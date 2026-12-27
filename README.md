# WakeUp

A small website hosted on Render. Every 3-9 minutes at random it sends an
authenticated request to each configured service so those services do not
sleep. WakeUp itself is kept awake by periodic inbound requests from one of
the configured services, so the keep-alive works in both directions.

Target URLs and passwords are configured only as environment variables /
secrets on the host. They are never hardcoded, logged, or shown on the
public pages. No GitHub Actions workflow is used for the pings themselves
(the workflow in this repo only runs a syntax check and tests).

## Configuration

Set these environment variables on the host:

| Variable | Required | Purpose |
| --- | --- | --- |
| `WAKEUP_ENABLED` | yes, to ping | On/off switch: `true`/`1`/`on`/`yes` sends pings; unset or any other value is OFF and sends nothing. Flip it and restart to resume |
| `SERVICE_1_WAKEUP_URL` | yes | HTTPS endpoint of the first service |
| `SERVICE_2_WAKEUP_URL` | yes | HTTPS endpoint of the second service |
| `WAKEUP_PASSWORD` | unless both per-service passwords are set | Shared password, sent as the `X-WakeUp-Password` header |
| `SERVICE_1_PASSWORD` | no | Per-service password for service 1 (overrides the shared one) |
| `SERVICE_2_PASSWORD` | no | Per-service password for service 2 (overrides the shared one) |
| `SERVICE_1_EXPECTED_TEXT` | no | Non-secret marker the service 1 response body must contain |
| `SERVICE_2_EXPECTED_TEXT` | no | Non-secret marker the service 2 response body must contain |
| `PORT` | no | Port to listen on (default `3000`, set by the host) |

Rules enforced at startup (environment variables do not change while the
process runs):

- Both services must be configured for the detailed status to be healthy.
  With a partial or invalid configuration, the usable target is still
  pinged, but `/status` reports `degraded` instead of staying silent.
- Target URLs must be valid `https://` URLs without embedded credentials
  and without a query string, so the password is never sent in clear text
  and never rides in a URL.
- Redirects are never followed, so the password header cannot be forwarded
  to a different origin. A redirect response counts as a failed ping.
- The password is sent by header only, never in a URL or query string.
  A per-service password variable that is present (even blank or unusable)
  overrides the shared one, so a half-finished migration to distinct
  passwords shows up as `degraded` instead of silently falling back.
- If an expected-text marker is set, a `2xx` response only counts as
  healthy when the marker appears in the first 16 KiB of the body. This
  distinguishes the real authenticated endpoint from a catch-all `200`
  (login page, SPA fallback, intermediary cache). The marker is not a
  secret; use a stable word from the endpoint's normal response. Without
  a marker, health is judged on HTTP status alone.
- Only the generic variable names above are supported. If both slots
  point at the same URL, that is refused as a complete configuration
  (a copy-paste error would leave the other service asleep while status
  claimed 2/2): the duplicated URL is pinged once, `/status` reports
  `degraded`, and the startup log says so.
- Passwords and expected-text markers are trimmed of edge whitespace
  before use (header normalisation would strip it from a password in
  transit anyway, and a pasted trailing newline in a marker would
  otherwise mismatch forever). A password longer than 1024 characters
  is treated as unusable at startup, visible in the config log and in
  `/status`, instead of failing later as an auth error.

### Activating per-service passwords and markers (recommended)

Per-service passwords and markers are optional and off until set on the
host; nothing in this repository activates them. To activate:

1. Choose a distinct password for each service. Set it on the receiving
   service first (it must accept that exact value in the
   `X-WakeUp-Password` header), then set the matching
   `SERVICE_1_PASSWORD` / `SERVICE_2_PASSWORD` on WakeUp. The two sides
   must match per service; a mismatch shows up as a failed ping
   (`HTTP_401`/`HTTP_403` in the log) and a `degraded` `/status`.
2. Pick each marker as a short, stable word that appears at the very
   start of that service's normal successful response (it is searched
   in the first 16 KiB, decoded as UTF-8). Set
   `SERVICE_1_EXPECTED_TEXT` / `SERVICE_2_EXPECTED_TEXT` on WakeUp.
   No change is needed on the receiving service for a marker, as long
   as its normal response already contains that word.
3. Redeploy/restart WakeUp and confirm `/status` is healthy (200,
   2/2) and the startup log shows `password source=per-service` and
   `expected-text=set` for both slots.
4. Once both per-service passwords are active and healthy, delete the
   shared `WAKEUP_PASSWORD` from WakeUp's environment so no extra valid
   credential remains, then restart and re-confirm `/status`.

## Endpoints

Liveness and detailed status are deliberately separate:

- `GET /healthz` is liveness for the hosting platform: `200` with
  `{"ok": true, "service": "WakeUp", "status": "up"}` whenever the process
  can answer, whatever the targets are doing. This is the Render health
  check path, so a target outage can never block a deployment or
  restart-loop WakeUp itself. `GET /WakeUp` returns the same liveness
  signal for the external keep-alive caller (the inbound request itself is
  the wake-up; it never triggers a ping).
- `GET /status` is the honest detailed status an external monitor should
  watch. It returns a coarse summary only (overall status and counts, no
  per-service detail, timestamps, or error messages): `200` with
  `"ok": true` when the configuration is complete, the last ping cycle is
  fresh, and both services answered successfully; `503` with
  `"ok": false` and `"status": "degraded"` (or `"starting"` before the
  first cycle completes) otherwise.
- `GET /` shows the same coarse status as a web page (always `200`; use
  `/status` for monitoring). Any other path is a `404`, and only
  `GET`/`HEAD` are accepted. The public pages publish only the overall
  status, the configured/healthy counts, and the age of the last cycle
  in minutes (never the next ping time, per-service detail, timestamps,
  or errors); that coarse oracle is accepted because external
  monitoring needs it.

Each ping cycle pings both services in parallel, retries a transient
failure (network error, `5xx`, or expected-text mismatch) once after a few
seconds, and schedules the next cycle sooner after a failure than after a
success.

## Deployment

The live service runs on Render as a free Node web service in the Oregon
region, one instance, deploying automatically from the `main` branch of
this repository, with `/healthz` (liveness, above) as the health check
path. There are no dependencies to install, so the intended build is a
no-op and the intended start command is `node server.js` on Node 22
(`NODE_VERSION` in `render.yaml`).

`render.yaml` describes that intended configuration (plan, region,
branch, auto-deploy, health check path, build/start commands, and the
environment variable names, including the optional per-service
passwords and markers declared with `sync: false` so a blueprint
application does not drop them). The live service is managed on
Render, so review the file before applying it as a blueprint: applying
it can change live settings. All environment values stay as secrets on
Render (`sync: false`), never in this repository.

Auto-deploy is not gated by CI: Render deploys `main` as soon as it
changes, while the GitHub Actions workflow runs in parallel. A commit
that breaks the ping logic can therefore deploy and stay live, with
`/healthz` still answering 200 (liveness) and only `/status` turning
503. Two mitigations, in order of importance:

1. Point an external uptime monitor at `/status` (not `/healthz`) and
   alert on any non-200 response, checking every few minutes. Any
   free-tier uptime service that can poll an HTTPS URL and notify on
   failure works; creating that account is the owner's decision.
2. Optionally gate merges: protect `main` so changes land only through
   a pull request with the CI workflow required, or disable auto-deploy
   and deploy manually after CI is green. Until one of those is set
   up, treat a red CI run on `main` as a deployed regression to fix or
   revert immediately.

To rotate a password: set the new value on the target service and on
WakeUp (shared `WAKEUP_PASSWORD`, or the per-service variable), then
redeploy/restart both sides and confirm `/status` returns to healthy.
Per-service passwords are preferred, so one service's password never
unlocks the other.

## Development

Requires Node 20, 22, or 24 (the versions CI tests and `engines` allows; the live service runs Node 22).

```sh
node --check server.js
npm test   # smoke + unit tests, no real targets or secrets
```

## License

Proprietary. Copyright (c) 2026 Mr_3242. All rights reserved. No copying,
modification, distribution, or use of this software is permitted without
the author's prior written permission. See the `LICENSE` file.

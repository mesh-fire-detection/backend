# Changelog

Notable changes to the backend, by release. How releases are cut is in
[RELEASING.md](RELEASING.md). Entries that add a database migration say so.

## Unreleased

Adds a database migration (`0018`, a new table). Rolling back to 0.11.0 by
redeploying is safe, but first take `_session.qo` out of the Notehub route:
0.11.0 answers it with 400.

### Added

- **Gateway signal strength** (#72): a Notecard gateway's cellular or Wi-Fi
  signal (bars, a word, RSSI, RSRP, RSRQ, SINR) and when it was measured, as an
  optional `signal` on its connection in the node, path and gateway status
  responses. It comes from Notehub's `_session.qo` events, so **nothing shows
  until that file is added to the gateway's Notehub route**, after this version
  is deployed ([NOTEHUB.md](NOTEHUB.md#signal-strength)).

## 0.11.0 — 2026-12-11

No migrations; rolling back to 0.10.0 by redeploying is safe, but 0.10.0 has
no mirror CLI: if the mirror timer has been enabled, disable it first with
`systemctl disable --now mesh-register-mirror.timer`, or every run fails.
Nothing changes in production on deploy: the deploy installs no mirror unit,
and the mirror runs only once an operator sets it up by hand
([REGISTER-MIRROR.md](REGISTER-MIRROR.md)).

### Added

- **Node register mirror** (#86): `node dist/shared/db/mirror/run.js export`
  writes node IDs, mesh numbers, types, enablement and power source, plus
  gateway node IDs and enablement, from one read-only SQLite snapshot to
  `node-register.json` on a private Git branch, and commits only when that file
  changes. Locations, names, credentials, readings and raw database data stay
  out. `restore` rebuilds those rows into a new, migrated database with gateway
  delivery disabled. The nightly systemd timer is documented, not installed.

## 0.10.0 — 2026-12-10

No migrations; rolling back to 0.8.1 by redeploying is safe (0.9.0 was never
deployed on its own; this release ships it too, so read its section below).
The 0.9.0 changes take effect on deploy. The scoped event feed starts only once
`DISCORD_ALERT_FEED_TOKEN_FILE` is set, and Discord summaries are sent only
once the forwarder is also enabled by hand ([DISCORD-ALERTS.md](DISCORD-ALERTS.md)).

### Added

- **Discord operations alerts** (#84): an optional systemd forwarder on the
  droplet applies fixed rules (MQTT disconnect or subscribe failure, gateway
  silence, a single rejection tally for one gateway reaching 10, three failing
  local `/health` probes) and posts rate-limited summaries of fixed labels and
  counts to one private Discord channel through a webhook.
- **Scoped event feed**: when `DISCORD_ALERT_FEED_TOKEN_FILE` is set, the
  backend serves a loopback-only listener at `127.0.0.1:3001/events` that
  returns qualifying event IDs, types and a cursor to that token's bearer, and
  nothing else.

## 0.9.0 — 2026-12-10

Never published as its own release; it ships in 0.10.0.

No migrations; rolling back to 0.8.1 by redeploying is safe, but a gateway
running packing firmware then gets 400 for its version 2 Notes.

### Added

- **Packed Notehub Notes** (#81): `POST /v1/ingest/notehub` accepts a version 2
  Note body, `{ "version": 2, "envelopes": [...] }`, with up to 64 envelopes, so
  a cellular gateway can send its whole queue as one Notehub event. A packet in
  it that does not decode, or whose sender is not enabled, or whose packet ID
  was reused, is skipped and counted; the rest are stored, oldest first. The
  response adds `rejected`. Version 1 Notes are unchanged.

### Changed

- **Live window for Notehub readings is 60 minutes**, up from 5: a reading
  heard up to an hour before it arrives still updates the live battery value
  and live alerts. A gateway that sends every 30 minutes would otherwise make
  nearly every reading history-only.

## 0.8.1 — 2026-12-04

No migrations; rolling back to 0.8.0 by redeploying is safe. Nothing changes
in production until `FIRMWARE_DIR` and `FIRMWARE_BUILD` are set and the
release UF2 is copied there (DEPLOYMENT.md). Release the website's node setup
after that: its Firmware page no longer bundles a UF2.

### Added

- **Node setup from the website**: `GET /v1/firmware` describes the published
  firmware build (version, commit, size, SHA-256) and
  `GET /v1/firmware/:fileName` serves its UF2, both public. `GET /v1/me/joining`
  gives a signed-in member the private channel and radio settings to write to
  a node; 503 until the deployment has a private key, and logged without it.
- **Settings**: `MESH_CHANNEL_NAME` (default `MFD`), `FIRMWARE_DIR` (default
  `data/firmware`) and `FIRMWARE_BUILD`.

### Security

- Updated `ws` and `ip-address` for published advisories.

## 0.8.0 — 2026-12-04

No migrations; rolling back to 0.7.0 by redeploying is safe. Release the
website's 0.12.0 after this: it shows the trend.

### Added

- **A node's battery trend**: `power.trendPctPerHour`, how fast the charge
  moves in percent an hour, rising or falling, from the voltages of the last
  hour. It is the slope of a least-squares line through their charge
  estimates, so one noisy reading does not swing it. Null with too few
  readings, under half an hour of them, or while plugged in.
- **Where the latest power reading came from**: `power.via`, `mesh` or
  `browser`. A browser reading does not make a node heard, so an offline node
  can carry a newer battery level than its last heard time.

## 0.7.0 — 2026-12-04

No migrations; rolling back to 0.6.0 by redeploying is safe, though nodes
given a new type would then fail to load. Release the website's 0.11.0 after
this: it offers the new types.

### Added

- **Three node types**: `satellite`, a gateway over a commercial satellite
  network; `orbital`, an experimental node relaying between ground nodes
  through low-orbit satellites, with no internet of its own; and `test`, the
  company's bench and trial nodes. Until a node shows otherwise, `satellite`
  counts as `gateway`, `orbital` as `base`, and `test` has no role.

## 0.6.0 — 2026-12-04

No migrations; rolling back to 0.5.1 by redeploying is safe. Release the
website's 0.9.0 after this: it offers the new type.

### Added

- **A `wifi` node type**: a gateway that forwards the mesh to the server over
  its own Wi-Fi MQTT connection. Like `cellular`, it counts as `gateway` until
  the node shows something else.

## 0.5.1 — 2026-11-25

No migrations; rolling back to 0.5.0 by redeploying is safe.

### Changed

- Dependencies updated: Hono, `@hono/node-server`, `hono-openapi`, Better
  Auth, `better-sqlite3`, the Scalar API reference, and the lint, test and
  type tooling. `eslint-plugin-unicorn` stays on 75.
- Validation refinements use Zod's `error` option in place of the deprecated
  `message`; the messages are unchanged.

## 0.5.0 — 2026-11-19

No migrations; rolling back to 0.4.0 by redeploying is safe. Release the
website's 0.6.0 after this: it reads `expected` and the `Date` header.

### Changed

- **Each node has its own late and offline lines**, from when it is expected:
  its configured interval, or how often it actually reports when that
  disagrees, plus its cellular gateway's usual delay. Late after 2.5 intervals
  plus the delay, offline after 6. `/v1/nodes` gives them as `expected`.
  Offline alerts and the map follow them.
- Without a known interval, a node is **late** after 75 minutes without a packet and **offline** after
  180, up from 30 and 120, sized for nodes reporting every 30 minutes so one
  slow packet does not mark a healthy node. Offline alerts and silent-gateway
  events follow the new offline time. The setting `STATUS_DEGRADED_MIN` is now
  `STATUS_LATE_MIN`; production sets neither, so the new defaults apply.
- A low battery alert clears only once the battery is 5 points above the line,
  or the node is plugged in, so a level stepping around the line no longer
  opens and clears alerts in turn.

### Added

- The `Date` header is exposed to the website, which reads the server's clock
  from it so ages do not depend on the visitor's.
- `/v1/gateways/status` gives each Notecard path a `delay`: the latest and
  median seconds from the Notecard capturing a packet to the server receiving
  it over the last 24 hours, and how many.

## 0.4.0 — 2026-11-18

**Migration 0017** adds two columns to `nodes`: `browser_heard_at` and
`power_source`. Nothing is backfilled. It runs on deploy after `release.sh`
takes its pre-release copy. Rolling back to 0.3.1 by redeploying is not safe
across it; restore that copy instead. Release the website's 0.5.0 after this:
it reads `late`, `heardVia` and `power`.

### Changed

- Node status is about connection only: `online`, `late` (was `degraded`) and
  `offline`, by when the node was last heard by any path. A low battery no
  longer makes a node late. **Breaking** for clients that check `degraded`.
- A browser uploading a node's readings counts as hearing it, and `heardVia`
  on `/v1/nodes` says how it was last heard: through a gateway (named), a
  gateway's own Wi-Fi or Notecard, or a browser (only for its people and
  admins).
- The battery level is stored as the firmware sends it: 101, which means
  plugged in or no battery, is no longer saved as 100.

### Added

- `power` on `/v1/nodes`: plugged in, charging, battery percentage and whether
  the battery is ok, low, missing or unknown. A battery is low only when the
  node is not plugged in, and low battery alerts follow that.
- `powerSource` (`battery`, `solar`, `mains`) for a node's people to set. `mains`
  means always plugged in, for boards that cannot detect USB.

## 0.3.1 — 2026-11-17

Fixes for the field test. No migrations; rolling back to 0.3.0 by redeploying
is safe.

### Fixed

- Notehub readings are timed by when the gateway heard them, its `rx_time`,
  falling back to the Notecard's capture time when the gateway had no clock,
  and never later than the server received them. The sensor's own clock no
  longer decides anything: a node without GPS often has none, and its readings
  were stored in 1970 or refused. It is still kept as `measuredAt`. A late or
  out-of-order packet now moves last-heard forward too. No migration.
- A node's path times each route by that node's own packets, per gateway and
  per way in (MQTT or Notehub), instead of by whatever else the gateway
  forwarded. A route the node never took is left out. No migration.

### Changed

- A node's path, and the nodes around it, look back 30 days instead of 7.
  Roles and connections on `/v1/nodes` stay at 7.

## 0.3.0 — 2026-11-09

Gateways and the paths readings take. **Four migrations, 0013–0016:** new
tables, columns and indexes, and 0014 also labels existing packets. They run
on deploy after `release.sh` takes its pre-release copy. Rolling back to
0.2.1 by redeploying is not safe across them; restore that copy instead.

### Added

- An event log (#36): a short, structured record of the system's health,
  read by admins at `GET /v1/events`. Rejected packets and failures are
  counted rather than repeated, silent gateways are noticed, and events are
  kept for 90 days. **Migration 0013** adds the `events` table and indexes
  on when each gateway last delivered.
- `DELETE /v1/gateways/:nodeId` stops a node being a gateway, so a Notecard
  can move to another board. No migration.
- `GET /v1/gateways/status` (#37): each gateway's paths, MQTT and Notecard,
  when each last delivered, refusals in the last 24 hours, and the broker's
  state. **Migration 0014** records which path delivered each packet and labels
  earlier ones exactly.
- `roles` and `connections` on `/v1/nodes` (#51): what a node does, from what it
  has shown in the last 7 days (`base`, `gateway`, `sensor`, `vision`), and how
  its data reaches the backend (MQTT, Notecard with its network, browser).
  **Migration 0015** keeps Notehub's `transport` per event. `type` is unchanged
  for now.
- A node's path to the server, `GET /v1/nodes/:id/path`: which gateways
  delivered its packets and over how many hops, the gateway's signal when it
  heard the node directly, how each gateway reaches the server, and the nodes
  around it. `connections` now includes `mesh`, one per delivering gateway.
  **Migration 0016** records the hops each packet took.

### Changed

- `createAdmin` no longer writes the new admin's email address to the log.

### Fixed

- A gateway shows as offline while it forwards readings (#37). Any delivery it
  makes now counts as hearing it, so its status, the map and offline alerts
  agree.
- A node with a Notecard on its gateway is shown as `cellular`, not the type
  it was first registered with (often `sensor`, from the firmware's default
  name). Moving the Notecard moves the type with it.

## 0.2.1 — 2026-11-08

### Changed

- Dependencies updated within their major versions (#38), including
  better-auth 1.7.18, drizzle-orm 0.45.4, hono 4.13.17 and zod 4.6.7.
  TypeScript 7, `@types/node` 26 and eslint-plugin-unicorn 79 are held,
  with reasons in #47. No migrations.

## 0.2.0 — 2026-11-08

The first tagged release. Until now every merge to `main` deployed, so most of
this already ran in production while `/health` still said 0.1.1. Only the
account changes and migration 0012 are new to the server.

### Added

- Your sessions on `/v1/me/sessions`: see where you are signed in, end one
  session, or sign out everywhere. Tokens never leave the server.
- Your sign-in methods on `/v1/me/sign-in-methods`: the emailed code, which
  cannot be removed, and Google, which can.
- Deleting your own account, `DELETE /v1/me` (SPEC, Leaving). **Migration
  0012** adds `users.deleted_at`; it is additive.
- Sign in and join with Google (#41).
- Membership: sign in with an emailed code, join by invitation or with a node
  you connected, and project updates (#31, #32).
- Members register nodes and are listed on them; approximate positions for
  everyone else; a browser's copy of a node's readings is accepted.

### Changed

- Deploys run when a GitHub Release is published, not on every merge to `main`
  (#42). Running Deploy by hand with an earlier tag rolls back to it.
- Sessions last seven days from last use, set explicitly (#15 Q18).

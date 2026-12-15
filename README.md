# Mesh Fire Detection Backend

Node 24 / TypeScript backend for the Meshtastic fire-detection mesh. It stores
MQTT uplink packets in SQLite, serves the network map, and evaluates alert rules.
An opt-in Notehub HTTPS adapter stores telemetry forwarded by Blues gateways;
the Notecard gateway firmware and real hardware verification are still pending.

## Local development

Use Node 24 (`nvm use` if you have nvm), then:

```sh
npm ci
npm run prepare
cp config/.env.example .env
```

`.npmrc` sets `ignore-scripts=true`, so dependency install scripts do not run.
`better-sqlite3` ships prebuilt binaries for every platform but declares no
install script, so npm would otherwise fall back to `node-gyp rebuild` and
demand a C++ toolchain to rebuild what is already there — which fails on
Windows, where that toolchain is not a normal prerequisite. Nothing here needs
those scripts. The trade-off is that `npm ci` no longer installs the Git hooks,
so run `npm run prepare` once after cloning.

Set `AUTH_SECRET` in `.env` to a random value of at least 32 characters. Generate
one with:

```sh
node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))"
```

Keep `MQTT_URL` empty to develop without a broker. The other local defaults use
`127.0.0.1:3000`, the website origin `http://localhost:5173`, and `data/mesh.db`.
SQLite migrations run automatically when the app opens the database.

```sh
npm run dev
```

Public endpoints: `GET /health` and `GET /api/network.json`. A fresh database
returns an empty network. Accounts are created by invite; there is no open signup.
To create the first admin, build and run:

```sh
npm run build
npm run user:create-admin -- --email you@example.org --name 'Your Name'
```

The CLI prompts for a password of 12–128 characters.

## Load the synthetic demo

From the repo root, create a fresh SQLite database with the normal migrations:

```sh
npm run db:seed -- data/demo.db
```

The command takes an explicit new `.db` path and publishes the file only
after seeding succeeds. It refuses existing database files and SQLite
sidecars. It seeds fictional nodes, gateways and map links, about 23
hours of staggered telemetry including temperature (°C), relative humidity
(%), and PM2.5 (µg/m³), and battery, voltage and uptime history. The alerts
include a sustained PM2.5 rise, a temperature excursion that cleared, offline
nodes and a low battery. History and freshness are relative to when you seed.

Point your local `.env` at `DATABASE_PATH=data/demo.db`, set
`DEV_CONSOLE=true`, leave `MQTT_URL` and `RESEND_API_KEY` empty and keep
`NOTEHUB_ENABLED=false`. Run `npm run dev` and open
<http://localhost:3000/api/network.json> for the public map feed or
<http://localhost:3000/dev> for the API console.

To browse readings and alerts in the console, request a sign-in code with
`POST /v1/auth/email-otp/send-verification-otp` and the body
`{"email":"observer@example.test","type":"sign-in"}`. Read the code at
<http://localhost:3000/dev/mail> and submit it as `otp` with the same email to
`POST /v1/auth/sign-in/email-otp`. The demo member has no password. For admin
access, use the existing `user:create-admin` flow against the demo database.

To reset or refresh the demo, stop the local app, run
`npm run db:seed -- data/demo-reset.db` with a new filename and update
`DATABASE_PATH` before restarting. Previous files and changes stay in place.

## Try it

Set `DEV_CONSOLE=true` in `.env`, start the app, then open
<http://127.0.0.1:3000/dev>:

```sh
cp config/.env.example .env     # then set AUTH_SECRET and DEV_CONSOLE=true
npm run dev
```

The flag goes in `.env` rather than in front of the command, so this works the
same in PowerShell and in a POSIX shell.

The console lists every route with its request shape taken from the same Zod
schemas that validate the requests, so it cannot drift from the code. It is
served from the API's own origin, so signing in through it authenticates
everything you send afterwards. In order:

1. `GET /health` answers anonymously.
2. `GET /v1/nodes` returns 401.
3. `POST /v1/auth/sign-in/email` with the admin created above.
4. `GET /v1/nodes` now answers, carrying the session cookie.

`DEV_CONSOLE` defaults to false and the console is absent unless it is set. Leave
it unset in production: the console maps the whole admin surface.

## Checks and production build

```sh
npm run check
npm run check:runtime
```

`check` runs type checks, formatting, structure checks, ESLint, Knip, Vitest, and
the build. `check:runtime` starts the compiled app with an isolated temporary
database and a free loopback port, checks health and the network feed, then checks
shutdown with SIGTERM. It does not load `.env` or connect to MQTT.

To check the API types against a local checkout of the website:

```sh
npm run check:contract -- ../web
```

The path defaults to `../web`. This checks the actual `MeshNode` and `MeshLink`
types in both repositories, including field names, nullability, and optional
fields; installing the website's dependencies is not required. Backend CI runs
this against the website's `main` branch as well as the runtime check.

```sh
npm run build
npm start
```

The build uses `config/build/tsconfig.build.json` and writes `dist/`. Imports use
the native `#src/*` alias in `package.json`: `src/*.ts` in development and
`dist/*.js` in production. Node types track the runtime's major version, 24.

## Documentation

- [Requirements and decisions](docs/SPEC.md)
- [Architecture and API](docs/ARCHITECTURE.md)
- [Deployment and backups](docs/DEPLOYMENT.md)
- [Private Git register mirror and restore](docs/REGISTER-MIRROR.md)
- [Releasing](docs/RELEASING.md) and the [changelog](docs/CHANGELOG.md)
- [MQTT and gateway setup](docs/MQTT.md)
- [Blues Notecard / Notehub API and setup](docs/NOTEHUB.md)
- [Notecard implementation checklist and remaining dependencies](docs/plans/notecard-ingest.md)
- [Code quality standards](AGENTS.md)
- [Cross-repository audit and proposed priorities (October 4, 2026)](docs/reviews/2026-10-04.md)
- [Backend audit findings and acceptance criteria](docs/reviews/backend-2026-10-04.md)

# SPEC — Mesh Fire Detection Backend

What the backend must do, and the decisions behind it. `ARCHITECTURE.md`
covers how. Items marked **Open** are not decided; do not build past them
without asking.

## Context

Mesh Fire Detection is a wildfire-detection network of Meshtastic (LoRa) nodes.
The website (`mesh-fire-detection/web`, React on GitHub Pages) currently shows
sample data and is built to switch to a live feed at `/api/network.json`. This
repo is that live backend.

Node types, from the site: `base`, `cellular` (gateway with LTE backhaul),
`sensor`, `vision` (low-rate camera), `wifi` (gateway with Wi-Fi MQTT backhaul),
`satellite` (gateway over a commercial satellite network), `orbital`
(experimental: relays between ground nodes through low-orbit satellites, with no
internet of its own) and `test` (the company's bench and trial nodes).

## Goals

1. Receive data from the mesh and store it.
2. Accept data only from registered nodes.
3. Let admins register and manage nodes.
4. Serve the network map and sensor data to the website.
5. Let users define their own alert rules and see the alerts they trigger.
6. Run as cheaply as possible.

## Non-goals (for now)

- Sending notifications (email, SMS, push). Design for it; do not build it.
- Camera image upload and storage. See Open questions.
- Controlling or configuring nodes from the server (no MQTT downlink).
- Multi-server or high-availability deployment.
- Derived metrics such as AQI. See Sensor metrics.

## Scale

- About 100 nodes in the first year.
- Fewer than 100 user accounts.
- Assume each node reports telemetry every 15 minutes or so. That is roughly
  10,000 messages a day, which a single small server handles easily.

## Decisions

| Topic               | Decision                                                                                                             |
| ------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Runtime             | Node 24, TypeScript, ESM                                                                                             |
| Repo                | New repo, same conventions as the web repo                                                                           |
| Hosting             | One Hetzner VPS (~$5/month). GitHub is not the live backend.                                                         |
| Database            | SQLite, continuously backed up off-server                                                                            |
| Register mirror     | Optional one-way export to an operator-selected private Git repository (#14)                                         |
| Ingest              | Meshtastic MQTT uplink; opt-in authenticated Notehub HTTPS adapter for Blues gateways (see Ingest)                   |
| Retention           | Keep all data indefinitely. Nothing is deleted automatically, except event log entries after 90 days (Event log).    |
| Accounts            | A code emailed to a member; two roles, `admin` and `user`. Members join by invitation, or with a node they connected |
| Map feed            | `/api/network.json` is public and read-only                                                                          |
| Sensor metrics      | Generic: stored under the name the sensor reports; no fixed list                                                     |
| Link RSSI           | Nullable; real values only, never estimated                                                                          |
| Firmware version    | Entered by admins at registration                                                                                    |
| Alerts              | User-defined rules plus system alerts; stored with a status; no notifications yet                                    |
| Website origin      | `https://meshfiredetection.org`; API at `api.meshfiredetection.org`                                                  |
| Transactional email | Resend, behind a provider interface. See Email.                                                                      |
| API docs            | OpenAPI generation deferred; routes validate with Zod so it can be added later                                       |

## Ingest

Nodes do not talk to the internet directly. A gateway node (e.g. `cel-01`)
has internet access through an LTE router and forwards mesh packets to our
MQTT broker using Meshtastic's built-in MQTT module.

- Packets arrive as Meshtastic protobuf `ServiceEnvelope` messages. Current
  firmware (2.8+) no longer publishes JSON, so the server decodes protobufs.
- The public broker (`mqtt.meshtastic.org`) is never used.
- MQTT encryption is enabled; the server decrypts with the private channel key.
  Plaintext packets are dropped, and the server refuses to start with a
  default (1-byte) channel key.
- The gateway named in the envelope must be a registered, enabled gateway.
- Packets used:
    - Telemetry, device metrics: battery, voltage, uptime.
    - Telemetry of any kind (environment, air quality, power, health, …):
      every numeric field the sensor sets (see Sensor metrics).
    - NeighborInfo: which nodes hear each other, with SNR.
    - Position and NodeInfo: location and names, stored as "reported" values.
      Registered values win on the map.
    - Anything else still counts as hearing from the node.
- Meshtastic delivers duplicate packets. The server stores a packet once per
  sender node number and packet ID within 24 hours. Packet IDs are random
  32-bit numbers and eventually repeat, so they are not unique forever.
- For MQTT, receive time is the server's clock, not the node's.

### Blues Notecard / Notehub integration

The backend provides an opt-in `POST /v1/ingest/notehub` adapter for cellular
gateways using Blues Notecard and Notehub. Gateway firmware must queue the
original encrypted Meshtastic ServiceEnvelope in an untemplated `mesh.qos`
Note's body using the [version 1 contract](NOTEHUB.md), or pack its queue into
one Note with version 2: many envelopes in one Notehub event, since Notehub
charges per event (#81).

The following decisions were approved on October 23, 2026:

- Authenticate Notehub delivery over HTTPS with a separate high-entropy bearer
  credential per gateway. Store only its SHA-256 hash. Trust Notehub to supply
  the Notecard UID; require that UID and the envelope gateway node number to
  match the registered, enabled gateway. Sender nodes must also be registered
  and enabled. Browser sessions cannot authorize this endpoint.
- Keep the original channel encryption and existing telemetry metric names.
  Accept telemetry only in this first adapter. MQTT behavior for other packet
  types remains unchanged.
- Keep each clock apart. A reading's `recordedAt` is when the gateway heard the
  packet: the gateway's own `rx_time`, or Notehub capture time when the gateway
  had no clock or its time is more than five minutes after capture, and never
  later than backend receipt. The sensor's own clock is kept only as
  `measuredAt`; it is often unset or wrong on a node without GPS, so it decides
  neither status nor liveness, and a wrong one is not a reason to reject.
  Notehub capture time and backend receipt time stay in the delivery record.
  Reject capture times more than five minutes into the future. (Changed on
  November 9, 2026: `recordedAt` was the sensor's time, and a node without one
  was never marked heard.)
- A browser's copy of what it saw on `/connect` (`POST /v1/nodes/:id/upload`, for
  a node's people and admins) is stored with `source = browser`, never live: no
  alerts, and the node is not marked as heard. A reading the server already holds
  is skipped: the same sensor time, or the same value within two minutes, which is
  how one packet heard by a gateway too looks when the node's clock is unset. Times
  in the future or over a year old are skipped too. Each row records who sent it.
- Readings heard more than 60 minutes before receipt, and readings older than
  the sender's last-heard time, are history-only. (Changed on December 10, 2026
  from five minutes: a gateway that sends its queue every 30 minutes (#81,
  firmware under test on n-0006) makes a current reading routinely arrive up to half an hour after it was heard. An
  hour matches the longest cellular delay the status lines allow.) They cannot change the live
  battery value or live alerts, including later rule duration calculations.
  Every accepted packet moves last-heard to when it was heard, if that is
  later; last-heard never moves backward.
- Accept one event or an atomic batch of up to 16, with a 64 KiB request limit
  and at most 4096 decoded bytes per envelope. A 200 response follows commit
  and reports inserted packets, duplicates and rejected packets. Invalid
  batches write nothing. Inside a version 2 Note (up to 64 envelopes), a packet
  that does not decode, or whose sender is unknown or disabled, or whose packet
  ID was reused with different content, is skipped and counted as rejected so it cannot hold back the
  rest of the mesh; an envelope naming another gateway rejects the whole
  delivery, whatever its payload. A packed Note's packets are stored oldest
  first. A retried Note reports its packets as duplicates, including any that
  were skipped the first time; the `notehub.rejected` tally from the first
  delivery is the record of those.
  Database failures return a retryable 503. Store before evaluating alerts.
- Keep event IDs and content hashes permanently. Reuse of an event ID with
  changed content returns 409, except a session event, whose first reading is
  kept. For timestamped telemetry, fingerprint the
  sender, packet ID, and original decrypted Data bytes, retaining that identity
  indefinitely across Notehub and newly decoded MQTT traffic. Same sender and
  packet ID with changed content inside MQTT's 24-hour window returns 409 on
  Notehub delivery. Legacy MQTT rows and clockless packets have only the
  24-hour cross-path packet check; repeating the same Notehub event is always
  idempotent. The limitations are explicit in the runbook.

Gateway records can carry an MQTT username, a unique Notecard UID, or both.
Notecard registration and credential provisioning are explicit admin actions;
an MQTT username is not required for Notecard gateways. No cloud resources are
created automatically. See [setup and failure handling](NOTEHUB.md) and the
[implementation plan](plans/notecard-ingest.md) for outstanding firmware and
hardware work.

### Signal strength

Each link on a node's path carries its latest measured strength and when that
was measured (#72). Nothing is estimated: a link nobody measured has none.

| Link                          | What is measured                                                       |
| ----------------------------- | ---------------------------------------------------------------------- |
| Node → gateway, over LoRa     | SNR and RSSI when the gateway heard the node directly; otherwise hops  |
| Node ↔ neighbour              | SNR, from NeighborInfo                                                 |
| Notecard gateway → internet   | Bars, RSSI, RSRP, RSRQ and SINR when the Notecard last opened a session |
| MQTT gateway → internet       | Nothing: Meshtastic does not send it. Only when it last delivered      |

- Every measurement is kept, like all data here; responses give the latest.
- A Notecard's signal gets one word from its bars, which already take the worst
  of its power, quality and noise. Cellular, of 4: good from 3, fair at 2, weak
  at 1. Wi-Fi, of 5: good from 4, fair from 2, weak at 1. LoRa's words stay with
  the website, which already has them for `/connect`: good from -7 dB SNR, fair
  from -15 dB, weak below.
- A Notecard session is not a sign the gateway works: it says nothing about the
  board that hears the mesh, so it never changes last-heard or delivery times.

## Sensor metrics

Nodes carry different sensors, so the backend does not define a list of
metrics. Each numeric telemetry field a node sets is stored as one reading
named `<telemetry type>.<field>`, for example:

- `environmentMetrics.temperature`
- `environmentMetrics.relativeHumidity`
- `airQualityMetrics.pm25Standard`
- `deviceMetrics.batteryLevel`

New sensors and firmware fields are picked up without code changes. Fields a
sensor does not set are not stored. Float sensor values are rounded to
float32 precision. No derived values (such as US EPA AQI) are computed; add
them only by a decision here.

## Node identity

Every node must be registered before its data is accepted.

- A node has an ID and a mesh ID (`!a1b2c3d4`, the text form of its node
  number, which Meshtastic calls its node ID). Both are unique. The server
  assigns the ID (`n-0001` and up) when a member registers a node, and never
  changes or reuses it; an admin may choose one instead (`cel-01`). The name
  is separate and editable.
- A node may also carry its hardware ID, Meshtastic's `MyNodeInfo.device_id`,
  which survives a reflash. When a firmware upgrade changes the node number,
  the hardware ID moves the node to its new number, keeping its ID and history.
  Only someone already on the node can do that (docs/plans/nodes.md).
- Packets from unregistered or disabled node numbers are dropped and logged.
- Network security has three parts:
    1. A private channel key shared only by our nodes.
    2. Separate broker credentials per gateway, with topic ACLs.
    3. The registered-node allowlist above (for senders and gateways).
- Known limitation: standard Meshtastic channel packets are not signed per
  node, so someone holding the channel key could impersonate a mesh ID.
  Per-node message signing is deferred. Direct node HTTP ingest, if added,
  requires timestamped HMAC-SHA256 signatures. Notehub delivery is the approved
  exception: its per-gateway HTTPS credential authenticates the cloud service,
  with identity binding and durable deduplication as described above.

## Node register Git mirror (#14)

SQLite remains the source of truth. The mirror keeps versioned copies of
node IDs, mesh node numbers, types, enablement and power sources, and gateway
membership and enablement. A scheduled export adds a commit only when the
snapshot changes.

The destination must be private and explicitly configured by an operator.
Live export is off by default. Locations, MQTT usernames, and credentials are
excluded. The mirror supports explicit recovery into a new database, with
gateway delivery disabled until an admin reconfigures and enables it. Recover
the excluded fields separately. Litestream remains the full database backup.
See the [mirror runbook](REGISTER-MIRROR.md).

## Users and roles

| Role              | Can                                                                       |
| ----------------- | ------------------------------------------------------------------------- |
| public (no login) | View the network map and `/health`                                        |
| `user`            | Everything public, plus sensor history, own alert rules, alerts           |
| `admin`           | Everything, plus node registration, gateways, users, all rules and alerts |

### Signing in

A person types their address and receives a six-digit code, good for ten
minutes and three attempts.

**A code and no link.** A link saves one tap when mail and browser share a
device, and costs three things: the code appears in a URL and so in browser
history, a landing page is needed to stop mail security scanners spending the
token before the person arrives, and it helps not at all when someone reads
mail on a phone and browses on a laptop. Phones offer codes straight from the
notification now, which was most of the argument for links in the first place.

Adding one later is small, and the token design does not change: whatever
carries the code, there is one code, one expiry and one attempt counter.

Only a member receives anything. Every person is one row with a status:
a `subscriber` can never sign in, a `member` can unless disabled. An address
that is not a member gets a byte-identical response and no email, so the
endpoint cannot be used to discover who has an account. A session held by
anyone who is not a member counts as signed out.

**Or Google.** Google is a second way in for the same people, not a way to
make an account (backend#10). A member who chooses it lands on their existing
account when Google reports the same, verified address, and keeps the code as
well. Someone who may join (invited, or joining with a node they connected)
can join through Google instead of a code; Google has then proven the address.
Everyone else (subscribers, banned members, unknown addresses, and any
address Google has not verified) is sent back to sign-in with the same
answer, and nothing is stored. The account picker always shows, so nobody is
signed in silently as whichever Google account the browser had.

A member adds or removes Google on `/account`. Only a Google account with the
same address can be added. The emailed code cannot be removed, since every
member has an address, so removing Google can never take away the last way in.

**Sessions last seven days from last use** (#15 Q18). Using the site renews
one, at most once a day, so someone who visits weekly is never asked for a
code. Rolling means there is no absolute limit: a session ends when the person
signs out, ends it from `/account`, signs out everywhere, or is disabled.
Longer would mean a stolen cookie lasts longer; shorter would spend more of the
daily email allowance on sign-in codes.

### Joining

Two ways in (backend#9): an address an admin has invited, or a person whose
browser has connected a node on the website.

**With a node** is the way the website offers. Nodes connected on `/connect`
stay in the browser, never sent anywhere, until the person joins: the request
says only that the browser has connected one. The website cannot prove that,
and the claim is accepted on purpose so a builder can join at their bench;
the address is still proven with a code. Once a member, the website sends the
nodes the browser connected, and each is registered with the member on it, or,
if already registered, the member is added to it. Two members can bring the
same node, and are equals on it.

### Nodes and the people on them

- Every registered node is visible to every signed-in person, except disabled
  ones, which only their people and admins see. Only a node's people and admins
  see who is on it, by display name, never by email or account ID. Everyone else
  sees only whether a node is theirs (#15 Q10).
- Only identity is required to register. Type, position, elevation, antenna
  height and deployment date are a deployment record, filled in later by the
  people on the node, who may edit it; none of it is read from the node.
  Firmware is not editable: it is recorded when a browser that connected the
  node reports it. Changing the mesh ID or enabling is for admins.
- **Positions are approximate** to everyone but a node's people and admins:
  the centre of a fixed grid cell about 1 km across, with elevation to the
  nearest 50 m, on `/nodes` and on the public map alike. A node in someone's
  home must not be findable, and one outdoors must not be easy to steal. Its
  people may choose to show it exactly (`exactPosition`), for a node on public
  land or where the owner agreed. What a node reports about its own position
  is shown only with the exact one.

**An invitation** puts an address on the allowlist and sends nothing; the role
it names is the role the person joins with.

Either way the person gives their address and name and receives a six-digit
code, the same kind as for signing in. Entering it makes them a member, marks
any invite used, subscribes them to updates already confirmed (unless they had
unsubscribed), and signs them in. One transaction does all of it, and it runs
on Better Auth's own verification step, so there is no route to a verified
address that skips it.

Asking to join answers every address the same way. An eligible address gets a
join code; a member gets a sign-in code instead, so they are not stuck; anyone
else gets nothing, and nothing about them is stored. An invite withdrawn while
its code is unused makes the code worthless.

### Leaving

A member deletes their own account on `/account` (web#8). Decided November 7,
2026: their details go and their nodes stay.

- **Gone:** their name and address, every session, Google if linked, any code
  in flight, and their notification targets. They can never sign in as that
  account again.
- **Stopped:** their updates, which are marked unsubscribed, and their alert
  rules, which are soft-deleted like any removed rule.
- **Left standing:** their nodes, even with nobody left on them, and everything
  those nodes reported. Readings belong to the network, which keeps data
  indefinitely; an admin can still edit or disable such a node.
- **Kept, unnamed:** the row itself, because readings, node events and alert
  history point at it. The invite they joined with stays as the record of how
  someone joined, without their address.

The address is free afterwards: it may join again, as a new person, by the
usual routes. The only admin cannot leave, since nobody could then run the
project from the website; they make someone else an admin first. The person
leaving is choosing this, so it is not the automatic deletion the retention
rule forbids.

### Updates

Occasional project news by email (backend#29). One row per person in
`subscriptions`, recording when and where they agreed and the words they saw.

- The website's footer asks for an address and sends a confirmation link, and
  nothing else, until it is used. The link opens a page on the website whose
  button confirms, so a mail scanner fetching it confirms nothing. Asking again
  within a day sends nothing new; a link works once, for a week.
- **Members get updates by default**, however the account was made: joining,
  the bootstrap admin, or an account an admin created. The record says which
  (`source: default` for anyone who never saw the join form).
- Subscribing never makes anyone eligible to join.
- A member turns updates on or off on their account page, without a
  confirmation email, since joining proved the address.
- Unsubscribed stands, including when someone joins later.
- Writing and sending updates is not built. Before the first one, each will
  need an unsubscribe link and the `List-Unsubscribe` headers bulk senders are
  required to carry.

Requests for a code are rate limited more tightly than the rest of the API,
because each one spends from a daily email allowance shared by everybody.

- Passwords remain enabled but unadvertised, for the bootstrap admin created
  with `npm run user:create-admin` on a fresh server. The website never offers
  them, and they are expected to go once that script no longer needs them.
- There is no open sign-up: only an invitation or a connected node makes someone
  a member.
- Admins can change a user's role or disable them; disabling signs them out
  everywhere. Admins cannot change their own role or access.

## Email

The backend sends transactional email: sign-in codes now, and alert
notifications when those are built. Marketing email is not in scope.

**Provider: Resend.** Chosen for a free tier that covers our volume, a small
Node API, and domain setup we can complete ourselves. The runner-up is Amazon
SES, which is cheaper per message at volume but needs an AWS account and
production-access approval. Prices and allowances were compared in issue #15
on 2026-10-14; recheck before relying on them.

The provider sits behind an interface in the backend, so switching is a config
change and a new adapter, not a rewrite. Nothing outside that module knows
which provider is in use.

**Volume and the daily cap.** Resend's free tier allows 3,000 messages a month
but no more than 100 a day. With fewer than 100 accounts that is comfortable
for sign-in codes, but the daily cap is the limit that would bite first: a
hundred people signing in on the same day, plus resends, would reach it. When
the system sends notifications as well, the cap is reached sooner.

Rules that follow from this:

- The backend never silently stops sending. If the provider rejects a message
  because an allowance is exhausted, that is logged as an error and surfaced
  on `/health`, because a sign-in code that never arrives looks like a broken
  login.
- Review usage before enabling notifications, and move to a paid plan or to
  SES rather than letting codes fail.

**Failure handling.** A send is retried once, and only when the request never
completed, using the provider's idempotency key so a timed-out request that was
in fact accepted cannot deliver twice. A rejection is not retried: it is our
mistake or an exhausted allowance, and repeating it only burns more of what is
left. There is no queue surviving a restart, because a code expires in minutes
and delivering it afterwards is worthless.

**Local development.** Without an API key the backend writes messages to
`EMAIL_PREVIEW_DIR` and lists them at `/dev/mail`, which exists only when
`DEV_CONSOLE` is on. Logs record that a message was sent and under which
template, never the recipient and never the code: a code in a log file is a
code anyone with the log can use.

**Privacy.** Email addresses are personal data and leave our server when a
message is sent. Send only what the message needs, never log an address or a
code, and keep the provider's own logs in mind when deciding what to put in a
message body.

## Node status

Derived at read time from when the node was last heard, by any path: a mesh
packet through a gateway, a gateway's own link, or a browser passing on its
readings from `/connect`. Never stored, and about connection only:

- `online`: heard within its late line.
- `late`: heard within its offline line.
- `offline`: not heard since its offline line, or never heard.

Each node has its own lines, from when it is **expected** (`expected` on
`/v1/nodes`):

- **Interval.** The shortest interval its last reported settings enable
  (`configured`), or how often it actually reported over the last 24 hours
  (`observed`: the median gap between reports of each kind, taking the most
  frequent). When both are known and agree within 50 %, the settings; when they
  disagree, the reports, since settings are only as fresh as the last time a
  browser connected. Neither: the server's defaults (`default`).
- **Delay.** When the node's newest packet came through a Notecard, that
  gateway's usual cellular delay: the median over 24 hours of deliveries that
  took under 2 hours (longer is an outage, not the path's pace), from at least
  3, at most 60 minutes. Wi-Fi delivers on arrival and adds none.
- **Lines.** Late after 2.5 intervals plus the delay; offline after 6 intervals
  plus the delay. Defaults are late 75 and offline 180 minutes, plus the delay:
  a 30-minute interval.

So a node set to report every 5 minutes is late after 13, and one set to every
2 hours is not late until 5 hours. Offline alerts and the map use the same
lines.

`heardVia` names the path it was last heard by. A browser is shown only to the
node's people and admins, since it says someone is with the node.

## Node power

Power is its own field, separate from status. Plugged in and a battery level
can both be true:

- **Plugged in** when the firmware reports 101 (it found no battery, or USB is
  holding the battery above 4.2 V), or the node's people set its power source
  to `mains`. Some boards cannot see USB at all; a worn-out battery on USB never
  reaches 4.2 V, so only the setting can say so.
- **Battery** `ok`, `low` (below `LOW_BATTERY_PCT` and not plugged in), `none`
  (under 2.6 V) or `unknown`. On 101 the percentage is estimated from voltage.
- **Charging** when not plugged in and the voltage rose 0.03 V or more over at
  least half an hour: USB the board cannot see, or solar.
- **Trend** (`trendPctPerHour`): how fast the charge moves, in percent an hour,
  rising or falling. It is the slope of a least-squares line through the charge
  estimated from each voltage of the last hour, so one noisy reading does not
  swing it. Null with fewer than three readings, under half an hour of them, or
  while plugged in, where a charger holds the voltage still.
- **Via**: whether the latest reading came over the mesh or from a browser
  connected to the node by USB or Bluetooth. A browser reading does not make a
  node heard, so an offline node can carry a newer battery level than its last
  heard time.

Thresholds live in config (`STATUS_LATE_MIN`, `STATUS_OFFLINE_MIN`,
`LOW_BATTERY_PCT`). A low battery alert clears only once the battery is 5
points above the line, or the node is plugged in, so a level stepping around
the line does not open and clear alerts in turn.

Every API response carries the server's clock in its `Date` header, exposed to
the website, so the ages it shows do not depend on the visitor's clock.

## Alerts

Two kinds of alert, one table:

- **System alerts**, created by the server: node offline, low battery.
  Visible to all users. A node must have been heard at least once before it
  can raise an offline alert.
- **Rule alerts**, created by a user's rule. Visible to that user and admins.

A user alert rule has:

- Owner
- Target: one node, or all nodes
- Metric: any metric name (see Sensor metrics)
- Comparison: `above` or `below` (strictly)
- Threshold
- Duration: how long the condition must hold before firing (default 0: the
  first matching reading)
- Cooldown: minimum time after an alert opens before the same rule can open
  another for the same node (default 15 minutes)
- Enabled flag

Example: a firefighter creates "temperature above 60°C at `sen-07` for 10
minutes."

Deleting a rule stops it firing but keeps it, so its alerts keep their
history and owner.

Alert lifecycle: `open` → `acknowledged` → `resolved`, or `open` → `resolved`.
An alert resolves automatically when the condition clears (the node comes
back, the reading no longer matches, the node is disabled), and can also be
resolved by hand. Every change is recorded with who made it (or the system),
when, and an optional note.

Notifications are future work, but the data model includes a notification
channel table so adding them later needs no restructuring.

## Event log

A short, structured record of system health (#36) for admins and the optional
Discord operations forwarder. Fire-rule alerts for the people on a node belong
to a separate, future notification feature.

Two logs, each for one job. The **process log** (journald on the server) keeps
every occurrence in detail, stack traces included, and is read over SSH to find
out why something happened. The **event log** says that it happened: a few
events, each a fixed type, a severity, the gateway, node or user it is about,
how many occurrences it stands for, and a few facts.

**Recorded:** the server starting (with its version) and stopping; the MQTT
broker disconnecting and reconnecting; rejected and undecodable packets,
counted per gateway and reason; a gateway that delivers nothing for as long as
a node takes to go offline, and its return; nodes going offline or low on
battery, and recovering; Notehub deliveries refused or not stored; failed jobs,
alert evaluation, email, and requests, by route; and an audit trail of people
joining and leaving, invites, role changes, disabling, and nodes and gateways
registered.

**Never recorded:** secrets of any kind; email addresses, names, IP addresses
or exact positions (IDs instead); readings or packet contents; anything that
happens all the time, such as accepted packets and duplicates; and any text a
stranger controls, such as node names or MQTT topics. Only codes and IDs are
written so the feed can be read safely by other tools.

Things that repeat are counted and written as one event per kind every five
minutes, so a misconfigured gateway sending thousands of packets is one row,
not thousands.

**Events are kept for 90 days** (decided November 8, 2026), then deleted by the
scheduled job: the one exception to keeping everything, made because the
droplet's disk is small and an old health event has no use. At a few hundred
events a day that is about 10 MB.

### Discord operations alerts

The optional droplet-local forwarder applies fixed rules to a read-only
projection of the event log and the local `/health` status. It uses a
credential scoped to the projection and a webhook scoped to one private
Discord channel. The channel receives fixed labels and aggregate counts.
See the [operator runbook](DISCORD-ALERTS.md) for signals and delivery behavior.

## Website contract

`GET /api/network.json` returns nodes and links shaped exactly like
`MeshNode` and `MeshLink` in the web repo
(`src/core/content/network/network.ts`):

- `MeshNode`: `id`, `name`, `type`, `status`, `position` as
  `[longitude, latitude]`, `elevationM`, `antennaHeightM`, `batteryPct`
  (null if never reported), `lastHeartbeatMin` (null if never heard),
  `firmware`, `deployedOn`, optional `note`. Only enabled nodes with all of
  these filled in appear, at the positions anyone may see (see Nodes and the
  people on them).
- `MeshLink`: `from`, `to`, `rssi` (dBm, **nullable**), `snr` (dB),
  `distanceKm`.

`MeshLink.rssi` is `number | null` in both repositories. RSSI is only known when
the gateway hears a node directly; NeighborInfo reports SNR only. Backend CI
checks the exported network types against the web repo at a commit pinned in
`ci.yml`.

### Changing the shape

The two repositories deploy separately, so no single merge can change both at
once. Change the shape in three steps rather than two, so that every state in
between is valid:

1. Add the new field to the backend as optional, and merge. The website does
   not know about it yet, which is fine.
2. Adopt it on the website, and merge. In the same pull request on the backend,
   bump the pinned commit so CI compares against the website that uses it.
3. Tighten or remove the old field once nothing reads it.

Renaming a field in place is the one move to avoid: it requires both
repositories to merge simultaneously, and they cannot. Add, migrate, remove.

The site is hosted on a different origin, so the API sets CORS for the site's
domain. Both share `meshfiredetection.org`, so session cookies are same-site.

## Open questions

- **Camera nodes.** How vision nodes connect, and whether images are sent at
  all. LoRa packets hold only about 200 bytes. Deferred.
- **Status thresholds.** See Node status.
- **Notecard field verification.** Implement the gateway firmware transport and
  capture a real Notehub event to verify the [adapter contract](NOTEHUB.md).
  Measure latency, durable queue behavior, and event costs before fleet rollout.
  Direct gateway HTTP fallback remains undecided.
- **Gateway TLS.** Test MQTT over TLS on the real gateway hardware before
  switching the broker's field listener to TLS.
- **Real-packet check.** Decryption and decoding are tested against packets
  built to the Meshtastic spec. Confirm with a packet captured from real
  hardware before relying on alerts.

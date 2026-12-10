# Discord operations alerts

[Discussions #13](https://github.com/mesh-fire-detection/discussions/issues/13)
proposed that an OpenClaw agent read the backend event log and decide which
events to send through a Discord bot account. This implementation uses fixed
rules in a small systemd service on the droplet and an incoming webhook in one
private channel. The droplet keeps polling when laptops are off, and the rules
and message content are reproducible in tests. [Channel proposal #8](https://github.com/mesh-fire-detection/discussions/issues/8),
[rules proposal #9](https://github.com/mesh-fire-detection/discussions/issues/9),
[access review #10](https://github.com/mesh-fire-detection/discussions/issues/10),
[event log PR #46](https://github.com/mesh-fire-detection/backend/pull/46).

## Signals

| Signal | When the forwarder queues it |
| --- | --- |
| MQTT disconnect or subscribe failure | The backend records `broker.disconnected` or `broker.subscribe_failed`. A disconnect event follows a previously established connection. |
| Gateway silence | The backend records `gateway.silent` for an enabled gateway that has delivered before. MQTT and Notehub deliveries both count. The existing threshold is `STATUS_OFFLINE_MIN` (default 180 minutes), checked every five minutes. |
| Repeated rejections | A single `ingest.rejected` or `notehub.rejected` tally for one gateway reaches 10 in a backend flush (normally every five minutes). The tally groups by transport, gateway and rejection details. For Notehub, the units can be skipped packets or refused deliveries. |
| Backend health | Three consecutive local `/health` probes fail to return HTTP 200, including 503, refused connections and timeouts. One HTTP 200 rearms this rule. |

The forwarder polls immediately and then waits 30 seconds after each cycle.
Each HTTP request has a five-second timeout. A first health incident typically
queues after about a minute. The health rule also covers an MQTT connection
that never comes up if `/health` stays degraded. An initial outage can queue
even before the first successful event-feed read.

The probe uses `http://127.0.0.1:3000/health`, matching the standard backend
deployment with `PORT=3000`. The forwarder does not load the backend's
environment, so changing `PORT` does not move the probe. Use the standard
backend port when enabling the unit.

The rejection threshold is a starting point to suppress isolated failures. It
uses individual tallies because the backend already groups occurrences when it
flushes them. Counts across reasons or flushes, ordinary duplicates, and
undecodable MQTT traffic (`ingest.dropped`, with identity inferred from a topic)
are outside that rule. A rejected MQTT envelope can identify an unregistered
or unverified gateway. The channel message reports the number of qualifying
tallies, with no gateway identity or attributed packet total.

The event producer can record silence again after a backend restart because its
silence tracking is in memory. A gateway that has never delivered, gateway
recovery, node status, fire alerts, audit entries, and generic application errors
are outside this forwarder's rules. A local probe cannot see a Caddy or public
network failure when the backend still responds locally. Disk and backup
monitoring, detecting loss of the whole droplet, and checking the forwarder's
own availability require independent monitoring.

## Access and delivery

- The backend serves a separate read-only projection on `127.0.0.1:3001`
  when configured. It requires the scoped bearer and returns a fixed event
  type, numeric ID and cursor. The admin `/v1/events` route still requires an
  admin session. Keep port 3001 out of Caddy and the firewall's public rules.
- The service runs under a dynamic unprivileged systemd user. It receives the
  projection credential and the channel webhook from systemd's credential
  store, and can read the existing loopback `/health` status. It has its own
  writable state directory. Its unit hides the application database and app
  environment file. It needs no SSH login, backend admin account, Discord
  bot account, or Discord read permission.
- The webhook receives fixed labels and aggregate numbers, with all mentions
  disabled. Logs show status codes or fixed diagnostics. Request headers,
  secret URLs, response bodies, event details, identities, and logs never go
  to the channel or the forwarder's diagnostics.
- On the first successful event read, the service saves the current tail and
  starts from there. After restart it resumes from its saved cursor, so it
  catches up on events since the last scan, within the feed's 90-day retention.
  Events that have already been counted survive a failed POST and a service
  restart in `/var/lib/mesh-discord-alerts/state.json`.
- The service saves the cursor with pending counts before posting. It clears
  those counts only after Discord confirms success (`wait=true`). New signals
  are coalesced during retry and cooldown. A successful message starts a
  15-minute cooldown. Failures retry after one minute, or later if Discord's
  429 `Retry-After` asks for more time. If writing the confirmation fails, the
  running service clears the delivered counts and starts the cooldown in
  memory. A failed checkpoint also keeps probe transitions and longer retry
  delays in memory. Later cycles retry the save even when there are no new
  signals. The event cursor advances only when the associated counts are saved.
  A timeout or a crash after Discord accepts a message and before the
  confirmation is saved can cause a duplicate.

## Enable after an approved release deploys

Have the other backend code owner review the manual production setup before
activating the optional unit.

1. In Discord, create a private text channel such as `#mfd-ops-alerts`. In
   **Edit Channel → Permissions**, grant **View Channel** only to the intended
   operators and review all inherited role permissions. Have each operator
   choose the channel's **All Messages** notification setting if they want
   notifications without mentions. In **Edit Channel → Integrations → Webhooks**,
   create an incoming webhook for that channel and copy its URL into a password
   manager. [Discord webhook setup](https://support.discord.com/hc/en-us/articles/228383668-Intro-to-Webhooks).
2. Follow the [normal release procedure](RELEASING.md) to publish and deploy
   an approved release containing the forwarder. The release includes the
   compiled entry point. Install its optional service manually in step 6.
3. On the droplet, run the following from a root Bash shell. Use the hidden
   prompt to paste the actual webhook URL. The CLI and shell history need no
   webhook URL or token. Turn off shell tracing first if it is enabled.

    ```sh
    set +x
    umask 077
    openssl rand -hex 32 > /etc/mesh-backend/discord-feed-token
    chown root:mesh /etc/mesh-backend/discord-feed-token
    chmod 0640 /etc/mesh-backend/discord-feed-token
    IFS= read -r -s -p 'Paste the Discord webhook URL: ' mfd_discord_webhook
    printf '\n'
    printf '%s\n' "$mfd_discord_webhook" > /etc/mesh-backend/discord-webhook
    unset mfd_discord_webhook
    chown root:root /etc/mesh-backend/discord-webhook
    chmod 0600 /etc/mesh-backend/discord-webhook
    ```

4. Use `sudoedit /etc/mesh-backend/env` to add only the path below. Keep the app
   environment file owned by `root:mesh` with mode `0640`. The webhook stays
   in its root-only file. At runtime the forwarder reads it as the `webhook`
   file under systemd's `CREDENTIALS_DIRECTORY`. Restart the backend with
   `sudo systemctl restart mesh-backend` to enable the listener.

    ```dotenv
    DISCORD_ALERT_FEED_TOKEN_FILE=/etc/mesh-backend/discord-feed-token
    ```

5. Run this smoke check. It validates the deployed entry point, systemd
   credentials, local feed access, and health without posting, advancing an
   event cursor, or writing state. Expect `Discord forwarder configuration and
   local probes verified` and exit status zero. The check validates the webhook
   URL format locally. The first actual operations alert confirms delivery.

    ```sh
    sudo systemd-run --wait --collect --pipe \
        -p DynamicUser=yes \
        -p WorkingDirectory=/opt/mesh-backend/current \
        -p LoadCredential=feed-token:/etc/mesh-backend/discord-feed-token \
        -p LoadCredential=webhook:/etc/mesh-backend/discord-webhook \
        /usr/bin/node dist/health/discord/run.js --check
    ```

6. Use `sudoedit /etc/systemd/system/mesh-discord-alerts.service` to create
   the unit below. The unit uses the deployed `current` symlink. After future
   approved releases, restart it to load the released code.

    ```ini
    [Unit]
    Description=Mesh Fire Detection Discord operations alerts
    After=network-online.target mesh-backend.service
    Wants=network-online.target

    [Service]
    Type=simple
    DynamicUser=true
    StateDirectory=mesh-discord-alerts
    StateDirectoryMode=0700
    LoadCredential=feed-token:/etc/mesh-backend/discord-feed-token
    LoadCredential=webhook:/etc/mesh-backend/discord-webhook
    WorkingDirectory=/opt/mesh-backend/current
    ExecStart=/usr/bin/node dist/health/discord/run.js
    Restart=on-failure
    RestartSec=30
    TimeoutStopSec=20
    NoNewPrivileges=true
    ProtectSystem=strict
    ProtectHome=true
    PrivateTmp=true
    RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6
    InaccessiblePaths=/var/lib/mesh-backend /etc/mesh-backend/env

    [Install]
    WantedBy=multi-user.target
    ```

    Verify and enable the unit. Its journal should show `Discord event feed
    verified`. A repeated `queued for retry` means the alert is still pending.
    A 401 or 404 from Discord warrants checking whether the channel's webhook
    was deleted or replaced.

    ```sh
    sudo systemd-analyze verify /etc/systemd/system/mesh-discord-alerts.service
    sudo systemctl daemon-reload
    sudo systemctl enable --now mesh-discord-alerts
    sudo systemctl is-active mesh-discord-alerts
    sudo journalctl -u mesh-discord-alerts -n 30 --no-pager
    ```

For an offline smoke test from the checkout, run
`npm test -- tests/health/discord`. These tests drive the feed and Discord
requests through mocks and an in-memory event log.

## Disable, rotate, or roll back

Run `sudo systemctl disable --now mesh-discord-alerts` to stop deliveries and
leave the checkpoint available for resuming. Remove `DISCORD_ALERT_FEED_TOKEN_FILE`
from `/etc/mesh-backend/env` with `sudoedit`, then restart `mesh-backend` to
close the listener. Disable the unit before rolling back to a release without
the forwarder. Use the [release rollback procedure](RELEASING.md) if the
backend release also needs reverting.

If a webhook URL is exposed, delete the old webhook in Discord and create a
replacement for the private channel. Replace the protected file using the
hidden prompt above, rerun the smoke check, and restart the forwarder to load
it. If the feed bearer is exposed, generate a fresh token at the same protected
path and restart both the backend and the forwarder. Clear the clipboard after
provisioning or rotating the URL.

On a database restore that rolls event IDs back, stop the forwarder and move
its state file to a root-only backup outside the service's state directory
before re-enabling. Otherwise the previous cursor can skip events until event
IDs catch up. Starting without the file intentionally establishes a fresh
baseline and leaves any pending counts in the backup for operator review.

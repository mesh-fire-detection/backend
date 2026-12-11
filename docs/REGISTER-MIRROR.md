# Private Git mirror of the node register

The mirror adds history for slow-changing register data. Litestream remains
the full SQLite backup. The backend server, deploy workflow, and release script
have no mirror job. Keep the timer off until the private destination, branch,
credential, and server setup are approved and verified.

## Stored data

The root file `node-register.json` has format `version: 1` and two lists,
sorted by their register IDs. The SQL projection and a strict schema allow
these fields:

| List       | Fields                                            |
| ---------- | ------------------------------------------------- |
| `nodes`    | `id`, `nodeNum`, `type`, `enabled`, `powerSource` |
| `gateways` | `nodeId`, `enabled`                               |

Treat the identifiers and disabled records as private too. Locations and
altitudes (registered or reported), elevation, antenna height, names, hardware
and firmware, free-form notes, settings, memberships, accounts, and timestamps
are excluded. Gateway MQTT usernames, broker passwords, channel keys,
Notecard UIDs and token hashes, Git credentials, readings, metrics, packet
history, and raw database files stay outside the mirror and its history.

## Run once

Build with `npm run build`. Supply the path of an existing SQLite database and
an operator-selected, initialized private Git repository and branch. Use an
absolute local Git path for fixture testing or an `ssh://` URL for remote Git.
The `--private-destination` switch records the operator's confirmation. The
CLI does not query repository visibility or create a branch.

```sh
node dist/shared/db/mirror/run.js export \
    --database "$MIRROR_DATABASE" \
    --destination "$MIRROR_DESTINATION" \
    --branch "$MIRROR_BRANCH" \
    --private-destination
```

For a remote run, use a dedicated system account and an SSH credential with
write access scoped to the approved destination. Keep the credential outside
Git and the backend environment file. Configure the account's `~/.ssh/config`
using the actual approved host and key path in place of these examples:

```sshconfig
Host register-mirror
    HostName git.example.org
    User git
    IdentityFile ~/.ssh/register-mirror
    IdentitiesOnly yes
    BatchMode yes
    StrictHostKeyChecking yes
    UserKnownHostsFile ~/.ssh/known_hosts
```

Use the configured `Host` alias in the operator-supplied SSH URL. Verify the
server's host key fingerprint against an authoritative source independently
of the SSH connection before adding the key to the account's `known_hosts`.
The CLI enforces `BatchMode yes` and `StrictHostKeyChecking yes` while OpenSSH
still reads the account's SSH configuration for the host, identity, and
known-hosts file. The CLI intentionally ignores `GIT_SSH_COMMAND` and global
and system Git configuration to prevent ambient SSH overrides and URL
rewrites.

Export reads the two lists from one SQLite snapshot and closes the database
before constructing a Git commit. It opens an existing database read-only
without migrations. A run builds on the destination's current branch tip in a
temporary bare clone. Identical bytes leave the history alone, including after
changes only to excluded columns. A failing operation exits nonzero. If another
writer changes the target tip before the push, the push fails. Rerun from the
current destination tip after checking the failure. If a connection drops at
the end of a successful push, a rerun compares against the remote file again.

## Nightly schedule

An operator can install these two units manually in `/etc/systemd/system/`
after approval. The service account, Node path, and file paths must match the
host. Configure `MIRROR_DATABASE`, `MIRROR_DESTINATION`, and `MIRROR_BRANCH`
in a separate, root-owned `/etc/mesh-register-mirror.env`. The file contains
paths and a branch, with SSH secrets supplied separately through the identity
described above. Leave the units uninstalled during development.

`mesh-register-mirror.service`

```ini
[Unit]
Description=Mirror the mesh node register to private Git
Wants=network-online.target
After=network-online.target

[Service]
Type=oneshot
User=mesh-register-mirror
WorkingDirectory=/opt/mesh-backend/current
EnvironmentFile=/etc/mesh-register-mirror.env
ExecStart=/usr/bin/node dist/shared/db/mirror/run.js export --database ${MIRROR_DATABASE} --destination ${MIRROR_DESTINATION} --branch ${MIRROR_BRANCH} --private-destination
NoNewPrivileges=true
ProtectSystem=strict
PrivateTmp=true
TimeoutStartSec=8min
```

`mesh-register-mirror.timer`

```ini
[Unit]
Description=Run the private node register mirror nightly

[Timer]
OnCalendar=*-*-* 03:15:00 UTC
Persistent=true

[Install]
WantedBy=timers.target
```

After approval, initialize a dedicated branch with an initial commit before
export. Keep independent writers and data-publishing automation off that
branch. Give the service account read access to the SQLite file and its
existing WAL and SHM sidecars, with directory traversal access. This gives
the account read access to the entire database file, including data the CLI
excludes from the mirror.

Reload systemd and run the approved first export while the backend is running
and writing to SQLite. Check the service journal and branch history. Enable
the timer with `systemctl enable --now mesh-register-mirror.timer` only after
the service's first run and an unchanged rerun succeed.

## Restore into a disposable database

Review the expected snapshot commit in a trusted checkout. In a separate
private recovery directory, write its snapshot to a file and restore to an
unused path:

```sh
git -C "$MIRROR_CHECKOUT" show "$MIRROR_COMMIT:node-register.json" > register-recovery.json
node "$BACKEND/dist/shared/db/mirror/run.js" restore \
    --snapshot register-recovery.json \
    --new-database recovered.sqlite
```

The command validates the version and exact fields and uses the normal
migrations. It inserts nodes and gateway rows in one transaction in a
temporary directory beside the requested path. It then links the completed
database to that path without overwriting any existing file. Before linking,
the command verifies that SQLite has left WAL mode and saved the committed
changes into the main file. If this fails, the recovery path stays unused
and the snapshot can be used for a retry. Use a local filesystem that
supports hard links. Invalid data, duplicate IDs or mesh
numbers, and gateway references to missing nodes fail without publishing a
database. Repeat a recovery with a different unused path.

The restored database has each node's ID as its initial display name. Nodes
can be looked up by their original mesh numbers. Location data is empty,
so nodes stay off the map until positions and other required fields are
recovered. Gateway rows are restored disabled and without any delivery
identities or credentials. Use the selected snapshot to see which gateways
were enabled, recover positions and other excluded data from approved private
sources, and configure broker usernames, Notecard identities, and newly
provisioned credentials before enabling delivery through the admin gateway
API. For MQTT, have the Mosquitto operator reconcile the password file and
publish ACL for the recovered mesh ID with the approved broker username.
Remove superseded credentials and ACL grants, then verify that only the
intended publisher has access before enabling the gateway. See the
[MQTT setup runbook](MQTT.md).

Recover users and node memberships separately. If a full database is needed,
use the normal Litestream restore procedure.

The command creates only a recovery database. Keep it disposable while
checking node and gateway rows and running `PRAGMA foreign_key_check`.
Selecting a recovery database for service use is a separate operator action.

## Fixture verification

`npm test -- tests/shared/db/mirror.test.ts` uses temporary local Git
repositories and synthetic SQLite rows. It exercises the export and restore
CLI, an initial commit, an unchanged rerun after excluded fields change, a
second commit after an included field changes, refusal of a stale push, and a
restore from Git into a new database.

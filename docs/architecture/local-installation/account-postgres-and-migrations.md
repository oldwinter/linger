# Local Installation Account Provisioning, PostgreSQL, and Migrations

Verbatim reference extracted from `packages/local-installation/AGENTS.md` covering local account provisioning, `inspectSetup`, home/targetHome resolution, Native PostgreSQL initdb, bundled TeamHub binaries, and schema baseline/migrations.

The account file records provisioning history, not current database readiness
or a promise that its saved password is still current. While collaboration
services wait for HTTP readiness (strictly after every service spawn settles),
`preProvisionLocalAccount` creates or loads `local-account.json` and runs the
local owner command directly against PostgreSQL whenever `provisioned` is
`false` (never sending passwords over HTTP, never skipping origin verification,
and never marking `provisioned: true`), draining or aborting on readiness
failure before rollback stops services; `ensureLocalAccount` then runs under the
`account` stage, proves the origin, confirms login (hitting HTTP 200 on its
first request when pre-provisioning succeeded), and marks `provisioned: true`.
On HTTP 401, the existing idempotent owner command establishes whether this
email owns the deployment and can recreate a missing owner without resetting a
password. Confirm login after it: a provisioned owner whose password was
deliberately changed remains ready when the owner command succeeded and login
still returns 401. This grants no session and does not replace saved
credentials. A failed owner command, other login errors, or an unprovisioned
account whose login fails must not be treated as a changed password.

`inspectSetup` keeps tool downloads and state in `home`; `targetHome`, when
provided, selects the installation paths to inspect independently of that cache.
Setup inspection, model pricing, and pre-enrollment download/load go through
the stateless Go CLI `linger-computer-daemon localmodels setup-inspect`,
`setup-check`, and `prepare` (`daemon-setup.ts`). `setup-inspect` runs one
`localmodels setup inspect --include-models` Python fork on kits that support
it and falls back to `setup inspect` plus `library status` plus `stack hardware`
on older kits. When no current daemon can run `setup-inspect` (none installed, or an older
binary that does not know the command), `inspectSetup` reports local models
unavailable and still returns the other runtime choices, so a standalone
installer page can open before the Computer release is built.
Those commands never create `operation.sqlite`. `prepare`
acquires Go's offline lifecycle lock and fences when a live Daemon owns the
state directory. Kit staging (`ensureLocalmodelsTool`) and OS folder reveal
stay in TypeScript.
During setup (`inspectSetup`), runtime preparation (`installNativeRuntime`,
`prepareRuntime`), and runtime sign-in checks (`inspectRuntime`), CLI Runtime
discovery, minimum-version verification, and authentication status are owned by
the Go `local-daemon` via `linger-computer-daemon probe-runtimes --json`
(`daemon-runtime-probe.ts`, locating the binary through explicit
`daemonExecutable`, `LINGER_COMPUTER_DAEMON`, or `PATH`), while `localmodels`
owns hardware/memory evaluation, local-model stack admission/lifecycle, and
local Pi installation when a bundled runtime is unavailable. BYOK binds
bundled Pi or a compatible installed Pi. Subscription installs use the
daemon's native installer. Neither workflow starts a Kit or downloads Python.
Computer binding reads selected and linked executable paths and private
profile hints from disk before the daemon is available. Byte
progress carries `subject` (`bundled` for files copied from the package,
`dependency`, `kit`, `harness` with `name`, `gateway`, `model`, `engine`) so
callers word only real downloads as downloads. `managedRuntimeEnvironment`
uses the same bindings with daemon discovery when available.
Cross-version updates pass `reuseInstalledIfCompatible: true`. Subscription
reuse follows the daemon probe's status and required version. Preserve profile
directories and resolve the install environment lazily for repairs. Computer ships Pi and Node together. Subscription artifact versions and checksums
ship with the daemon under `internal/runtimesetup/subscription-lock.json`.
Local bundled `.tar.gz` native
dependencies and cold `localmodels` kit unpacks compute per-file SHA-256 hashes
in memory during streaming extraction, verifying archive checksums before stage
promotion and retaining warm on-disk integrity verification.

The home is `LINGER_HOME`, else `~/.simplexai` (`home.ts`). Installs from
before the product was renamed Linger convert once in
`legacy-migration.ts`, which the installer runs before it opens the home (except
inspection and stop modes) and
the desktop runs through `installer.js --migrate`. Under each instance's lock
it stops the instance's Computer and native services, renames `SIMPLEX_*`
keys in the generated env files, and gives the instance its
`linger-<name>-<hash>` project name. The legacy project name in
`instance.json` marks an instance as not yet converted, so it is written last
and a rerun after a crash converges. A damaged record is skipped. An
instance that fails keeps its legacy names and is returned with its reason;
it does not stop the others or the installer, and the next start tries it
again. `loadInstance` refuses such an instance with an error that says so.
Only something still running keeps an instance unconverted: work its
Computer reports, or a native service that will not stop. A stop that fails
because its program or runtime left with the earlier app (an unreadable
Computer status, a failed idle stop, a recorded PID now owned by another
program, an old gateway's tools) counts as stopped. A Docker-mode record
(`mode` "source" or "release") is never converted or counted as pending:
`loadInstance` refuses it, and its compose project name removes its
containers. The
cache markers `.simplex-files.json` and `.simplex-model-package.json` keep
their names.

Native PostgreSQL runs `initdb --no-sync` in `native/postgres-data.partial` and
moves it to `native/postgres-data` only once it succeeds, so a killed `initdb`
never leaves a directory that later attempts treat as initialized. A
`postgres-data` with `PG_VERSION` but no `postmaster.opts` (which only a started
server writes) never served a connection, holds no data, and is initialized
again. Skipping `initdb` fsync trades a narrow unrecoverable-cluster window on
OS crash or power loss before kernel writeback (if `postmaster.opts` survives
while base catalog files are torn) for faster cold setup; normal process
crashes or kills before `postgres` starts remain self-healing via `.partial`
and the `postmaster.opts` guard. On a freshly initialized cluster (`!initialized`), `prepareNativeDatabase`
starts `postgres` and runs a single `psql` readiness-and-create loop against
`postgres` (`CREATE DATABASE simplexai ... \gexec`, up to 60 s per attempt
bounded by the 120 s deadline, retrying only on `psql` exit code `2`,
`COMMAND_STDIN_UNAVAILABLE`, or `COMMAND_TIMEOUT`, failing immediately on other
exits or spawn errors with password redaction or if `postgres` stops), skipping
`pg_isready`, `createdb`, and `preLingerSchema`.
A running PostgreSQL whose configuration changed restarts like LiveKit and
TeamHub: a release that repins the PostgreSQL archive unpacks it into a new
component folder, so the server an earlier release left running differs in
its executable path and must not stop the install. On an already-initialized
cluster (`PG_VERSION` 17 with `postmaster.opts`), `prepareNativeDatabase` first
runs one combined `psql` probe against `simplexai` (`\gset` + `\if`) that
proves server readiness, database existence, and whether a pre-Linger schema is
present in a single subprocess, falling back transparently to the `pg_isready`
loop, database check/`createdb`, and `preLingerSchema` whenever the probe fails
or returns unexpected output. Cold startup readiness waits up
to 120 seconds (logging elapsed progress every 15 seconds) while `postgres`
stays alive so slow disks and Windows antivirus scanning do not time out during
initial data-directory fsync, while still failing immediately if `postgres`
exits.

The desktop's bundled TeamHub binaries (`teamhub-binaries.ts`) and native
dependency caches (`native-dependencies.ts`) record `[size, mtimeMs, ctimeMs]`
stamps keyed by the manifest SHA-256 digest (`STAMP_SETTLE_MS = 2_000`) via
`verified-stamps.ts` in `<dir>.verified.json` (`prebuilt.verified.json` beside
`prebuilt`, and `<component>.verified.json` beside extracted component trees).
Warm restarts and resumes reuse the verified manifest without re-hashing every
file once every recorded stamp is at least 2 seconds past coarse filesystem
clock resolution and matches `[size, mtimeMs, ctimeMs]`; any missing stamp,
unsettled timestamp (`< 2s`), or size/`mtimeMs`/`ctimeMs` mismatch triggers full
SHA-256 verification against the manifest (and missing or damaged TeamHub
binaries are copied again from the bundle before falling back to Go
compilation). Native dependency `.simplex-files.json` manifests also preserve
`readdir` traversal key order so older installers comparing serialized manifests
directly still match.

Every Linger release creates TeamHub's schema from the 852 baseline
migration, which refuses a database that already holds one. A database from
the desktop app before the rename has `public.accounts` but no applied 852
row in `goose_db_version`, so it can never migrate (`legacy-database.ts`).
Once the database is up, Native checks for that; for such a database it
stops PostgreSQL, marks `local-account.json` as not provisioned (so private
login/enrollment reads refuse it until the account step confirms the owner in
the replacement database) and
moves `data/agent`, `data/artifacts`, `computer-enrollment.token` and, last,
`native/postgres-data` into `simplex-backup-<UTC time>` in the instance,
deleting nothing. The database moves last so that a run stopped partway
still finds it and finishes the move, into the same folder when nothing
there would be overwritten. It then opens a
fresh cluster and logs where the data went. The desktop finds the newest backup folder
after the job, enrolls its Computer again once (the old Computer ID is
unknown to the fresh database) and shows the folder on its ready screen.

# Always-On Daemon & Headless VPS Service

Use `linger-computer service` to run the Local Computer Daemon under the host
operating system's user service supervisor so it starts automatically on boot
or sign-in and restarts automatically on crash.

## Commands

```bash
linger-computer service install [--dry-run] [--json] [--label <id>] [--force] [--state-dir <path>] [--keep-awake]
linger-computer service status [--json] [--label <id>]
linger-computer service restart [--json] [--label <id>]
linger-computer service uninstall [--json] [--label <id>]
```

- `install` validates the daemon binary path, config, and state directory,
  renders an escaped OS service definition, writes it atomically with private
  user permissions (`0600`), and enables/starts it. Pass `--dry-run` to inspect
  the generated manifest without writing files or calling the OS supervisor.
  Pass `--force` to overwrite and reload an existing unit.
- `status` reports whether the unit file is installed, whether the service is
  loaded and active, its PID, configured binary health, restart policy, and
  Linux systemd lingering readiness.
- `restart` gracefully restarts the supervised daemon (`launchctl kickstart -k`
  on macOS, `systemctl --user restart` on Linux).
- `uninstall` stops, unloads/disables, and removes the service definition. It is
  idempotent when the service is already removed.

## macOS (LaunchAgent)

On macOS, `linger-computer service install` writes a user LaunchAgent property
list to:

```text
~/Library/LaunchAgents/com.lingerx.computer-daemon.plist
```

Key properties:

- `RunAtLoad`: starts the daemon automatically when the user session starts.
- `KeepAlive` (`SuccessfulExit: false`) with `ThrottleInterval: 5`: restarts
  automatically on unexpected exit without tight crash loops.
- `StandardOutPath` and `StandardErrorPath`: write to `<state-dir>/daemon.log`,
  so `linger-computer daemon logs` works identically under LaunchAgent
  supervision.
- Optional `--keep-awake`: wraps the daemon with `/usr/bin/caffeinate -i -s` to
  prevent idle sleep and AC-powered system sleep on always-on Macs.

## Linux Headless VPS (systemd User Service)

On Linux, `linger-computer service install` writes a systemd user service to:

```text
~/.config/systemd/user/linger-computer.service
```

(or `$XDG_CONFIG_HOME/systemd/user/linger-computer.service` when
`XDG_CONFIG_HOME` is set), then runs `systemctl --user daemon-reload` and
`systemctl --user enable --now linger-computer.service`.

Key properties:

- `Restart=on-failure`, `RestartSec=5`, `StartLimitBurst=5`,
  `StartLimitIntervalSec=60`.
- `StandardOutput=append:<state-dir>/daemon.log` and
  `StandardError=append:<state-dir>/daemon.log`.

### Surviving SSH Logout on Headless Servers

By default, systemd stops user services when the last SSH session closes.
`linger-computer service install`, `linger-computer service status`, and
`linger-computer doctor` check `loginctl show-user <user> --property=Linger`
and warn when lingering is disabled. Enable it once on the VPS:

```bash
sudo loginctl enable-linger "$USER"
```

After enabling lingering, the daemon starts at system boot and remains online
after you disconnect from SSH.

## Windows

Automatic live service registration is currently supported on macOS and Linux.
On Windows, `linger-computer service install --dry-run` validates your paths and
renders a Windows Task Scheduler XML manifest (`LogonTrigger`,
`RestartOnFailure`, `ExecutionTimeLimit=PT0S`) that you can save and import with
`schtasks`:

```powershell
linger-computer service install --dry-run
schtasks /Create /TN "LingerComputerDaemon" /XML "C:\path\to\task.xml" /F
```

## Multi-Profile Isolation & Security

- Use `--label <id>` with `--config <path>` and `--state-dir <path>` to run
  isolated service profiles side by side.
- `--label` is restricted to safe reverse-DNS and slug characters
  (`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`, rejecting `..`, slashes, whitespace,
  control characters, XML metacharacters, and `%` specifiers).
- All XML values and systemd directives are escaped against injection, and
  atomic writes refuse symlink targets.
- Credentials and API keys are never written into LaunchAgent plists, systemd
  units, or Task Scheduler XML files; only safe operational variables (`HOME`,
  `PATH`, and `XDG_*` / `LANG`) are preserved. The daemon continues to read its
  gateway token from its owner-only `token_file`.

## Diagnostics

`linger-computer doctor` includes a non-intrusive `service` check:

- `INFO` when no always-on OS service is installed.
- `PASS` when the service is installed, active, and healthy (including Linux
  user lingering).
- `WARN` when the unit file exists but its binary path is missing, the service
  is inactive, or Linux user lingering is disabled.

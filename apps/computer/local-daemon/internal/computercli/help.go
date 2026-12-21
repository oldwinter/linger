package computercli

import "strings"

const runtimePathOptions = `  --codex-path <path>          Use this Codex executable
  --claude-path <path>         Use this Claude Code executable
  --pi-path <path>             Use this Pi executable
  --antigravity-path <path>    Use this Antigravity (agy) executable
  --gemini-path <path>         Use this Gemini CLI executable
  --cursor-path <path>         Use this Cursor CLI executable
  --opencode-path <path>       Use this OpenCode executable
  --hermes-path <path>         Use this Hermes executable
  --dsh-path <path>            Use this DeepSeek Harness executable`

const configOption = `  --config <path>              Use another Computer config file`

var commandHelp = map[string]string{
	"login": `Usage:
  linger-computer login [options]

Authorize this computer in your browser, save its credential, and start the
daemon. When it finishes, the computer is connected.

Options:
  --web-url <origin>           Linger site to sign in to
  --name <name>                Computer name (default: host name)
  --enabled-runtime <type>     Enable only this Runtime; repeat for a subset (default: all)
  --token-stdin                Read the server connection token from standard input (hidden prompt in a terminal)
  --gateway-url <wss-url>      Override the Gateway URL
  --codex-auth <path>          Use this Codex auth.json
  --localmodels-python <path>  Run the localmodels tool with this Python; give
                               all four --localmodels-* options together
  --localmodels-module-dir <path>
                               The localmodels tool directory
  --localmodels-state <path>   The localmodels state directory
  --localmodels-base-dir <path>
                               The localmodels model base directory
` + runtimePathOptions + "\n" + configOption + "\n",
	"auth": `Usage:
  linger-computer auth status [--json]

Commands:
  status                       Show the site, Computer, and authorization saved on this computer
`,
	"auth status": `Usage:
  linger-computer auth status [--json] [--config <path>]

Show the site, Computer, workspace, and Gateway this computer is authorized for.
`,
	"daemon": `Usage:
  linger-computer daemon <command>

Commands:
  start                        Start the background daemon
  stop [--if-idle] [--stop-models]
                               Stop the background daemon
  drain (--enter | --exit) [--reason <reason>] [--json]
                               Toggle the reversible update drain fence
  restart                      Restart the background daemon
  status [--json]              Show the process, connection, and runtime status
  logs [-f] [-n <lines>]       Show daemon logs
  runners [--json]             List Agent runners
  runners inspect <agent-id>   Show one Agent runner
  runners stop <agent-id>      Stop one Agent runner
  service list [--json]        List managed services
  service start <name> -- <command> [args...]
                               Start a managed service
  service stop <name>          Stop a managed service
`,
	"daemon start": `Usage:
  linger-computer daemon start [--config <path>]

Start the background daemon and wait for the server to confirm the connection.
`,
	"daemon stop": `Usage:
  linger-computer daemon stop [--if-idle] [--stop-models] [--config <path>]

Options:
  --if-idle                    Stop only when no Operation is running
  --stop-models                Also stop loaded local models and voice sidecars
`,
	"daemon drain": `Usage:
  linger-computer daemon drain (--enter | --exit) [--reason <reason>] [--json] [--config <path>]

Toggle a reversible admission drain fence so in-flight work finishes cleanly
while new Runs pause without failing.
`,
	"daemon restart": `Usage:
  linger-computer daemon restart [--config <path>]
`,
	"daemon status": `Usage:
  linger-computer daemon status [--json] [--config <path>]

Show the daemon process, the server connection, and the runtime summary.
`,
	"daemon logs": `Usage:
  linger-computer daemon logs [-f] [-n <lines>] [--config <path>]

Options:
  -f, --follow                 Keep printing new log lines
  -n <lines>                   Number of lines to show (default: 200)
`,
	"daemon runners": `Usage:
  linger-computer daemon runners [--json]
  linger-computer daemon runners inspect <agent-id>
  linger-computer daemon runners stop <agent-id>
`,
	"daemon service": `Usage:
  linger-computer daemon service list [--json]
  linger-computer daemon service start <name> -- <command> [args...]
  linger-computer daemon service stop <name>
`,
	"runtime": `Usage:
  linger-computer runtime check [codex|claude|pi|antigravity|gemini|cursor|opencode|hermes|dsh] [options]
  linger-computer runtime login <codex|claude|antigravity|gemini|cursor|opencode|hermes|dsh> [options]

Commands:
  check                        Check Codex, Claude Code, Pi, Antigravity, Gemini CLI, Cursor CLI, OpenCode, Hermes, and DeepSeek Harness on this computer
  login                        Open a subscription runtime here so you can sign in to it
`,
	"runtime login": `Usage:
  linger-computer runtime login <codex|claude|antigravity|gemini|cursor|opencode|hermes|dsh> [options]

Open a subscription runtime on this terminal so you can sign in to it. The
runtime starts the way the daemon starts it: its native entry point and, on
Windows, the Node runtime this Computer ships rather than the Node on your
PATH. When the runtime exits, this command checks it again. Pi is managed by
Linger for local models and BYOK (configure it in Settings > Models).

Options:
` + runtimePathOptions + "\n" + configOption + "\n",
	"runtime check": `Usage:
  linger-computer runtime check [codex|claude|pi|antigravity|gemini|cursor|opencode|hermes|dsh] [options]

Check whether each runtime is installed, signed in, and compatible.
Works without login and without a running daemon.

Statuses:
  READY                        Install, version, sign-in, and protocol checks passed
  NOT_INSTALLED                No usable executable was found
  AUTH_REQUIRED                The runtime needs sign-in or credentials
  INCOMPATIBLE                 The version or protocol is not supported
  ERROR                        The check failed; the reason is shown

Exit code: 0 when at least one checked runtime is READY. A single-runtime
check returns 13 for NOT_INSTALLED, 11 for AUTH_REQUIRED, 14 for
INCOMPATIBLE, and 1 for ERROR.

Options:
  --live                       Also ask each READY runtime for a model reply
  --json                       Print machine-readable results
` + runtimePathOptions + "\n" + configOption + "\n",
	"doctor": `Usage:
  linger-computer doctor [--json] [--prune] [options]

Check the installation, configuration, connection, and runtimes.

Options:
  --json                       Print machine-readable results
  --prune                      Remove this computer's local enrollment
` + runtimePathOptions + "\n" + configOption + "\n",
	"bot-import": `Usage:
  linger-computer bot-import preview [--source all|openclaw|hermes|orca] [--home <dir>] [--json]
  linger-computer bot-import apply --candidate <id> --confirm [--source all|openclaw|hermes|orca] [--home <dir>] [--json]

Commands:
  preview                      Inspect external OpenClaw/Hermes/Orca bots with secret blocking and redaction
  apply                        Prepare a confirmed Linger Agent import payload for one discovered candidate
`,
	"bot-import preview": `Usage:
  linger-computer bot-import preview [--source all|openclaw|hermes|orca] [--home <dir>] [--json]

Discover non-sensitive Bot files (SOUL.md, MEMORY.md, skills/*.md) without reading credentials, keys, or databases.
`,
	"bot-import apply": `Usage:
  linger-computer bot-import apply --candidate <id> --confirm [--source all|openclaw|hermes|orca] [--home <dir>] [--json]

Require explicit --confirm after preview to emit a sanitized Linger Agent payload.
`,
	"service": `Usage:
  linger-computer service <command> [options]

Commands:
  install                      Install and start the always-on OS daemon service
  uninstall                    Stop, disable, and remove the OS daemon service
  status                       Show installation, active status, PID, and headless readiness
  restart                      Restart the installed OS daemon service
`,
	"service install": `Usage:
  linger-computer service install [--dry-run] [--json] [--label <id>] [--force] [--state-dir <path>] [--binary <path>] [--keep-awake] [--config <path>]

Install a user-level macOS LaunchAgent or Linux systemd user unit so the
daemon starts automatically and restarts on failure. On Windows, --dry-run
renders a Task Scheduler XML manifest.

Options:
  --dry-run                    Render and print the manifest without writing files or invoking the OS supervisor
  --json                       Print machine-readable results
  --label <id>                 Use a custom service identifier (validated reverse-DNS or slug)
  --force                      Overwrite and reload an existing service definition
  --state-dir <path>           Override the daemon state and log directory
  --binary <path>              Override the linger-computer-daemon executable path
  --keep-awake                 Wrap the macOS LaunchAgent with /usr/bin/caffeinate -i -s
` + configOption + "\n",
	"service uninstall": `Usage:
  linger-computer service uninstall [--json] [--label <id>] [--config <path>]

Stop, unload or disable, and remove the OS daemon service definition.
Idempotent when the service is already removed.

Options:
  --json                       Print machine-readable results
  --label <id>                 Target a custom service identifier
` + configOption + "\n",
	"service status": `Usage:
  linger-computer service status [--json] [--label <id>] [--state-dir <path>] [--config <path>]

Report installation status, unit path, active state, PID, restart policy, and
Linux systemd lingering readiness (loginctl).

Options:
  --json                       Print machine-readable results
  --label <id>                 Inspect a custom service identifier
  --state-dir <path>           Override the daemon state directory
` + configOption + "\n",
	"service restart": `Usage:
  linger-computer service restart [--json] [--label <id>] [--config <path>]

Gracefully restart the installed OS daemon service.

Options:
  --json                       Print machine-readable results
  --label <id>                 Target a custom service identifier
` + configOption + "\n",
	"google": `Usage:
  linger-computer google <command> [options]

Manage local Direct Google OAuth credentials (Gmail, Calendar, Drive without Composio).

Commands:
  status                       Show local Direct Google OAuth connection and token health
  connect                      Authorize a Google account via local PKCE loopback OAuth
  disconnect                   Revoke and remove stored local Google OAuth credentials
  scopes                       List selectable minimal least-privilege Google scopes
`,
	"google status": `Usage:
  linger-computer google status [--json] [--config <path>]

Show redacted local Direct Google OAuth configuration, granted scopes, and token health.
`,
	"google scopes": `Usage:
  linger-computer google scopes [--json] [--config <path>]

List the supported least-privilege Google scopes and highlight which ones are currently granted.
`,
	"google connect": `Usage:
  linger-computer google connect [--client-id <id>] [--client-secret-stdin] [--scopes <csv>] [--no-browser] [--save-only] [--timeout <sec>] [--json] [--config <path>]

Authorize Gmail, Google Calendar, or Google Drive locally using RFC 7636 PKCE and
an ephemeral 127.0.0.1 loopback callback. Client secrets are accepted only via
--client-secret-stdin and stored encrypted on disk.
`,
	"google disconnect": `Usage:
  linger-computer google disconnect [--no-revoke] [--json] [--config <path>]

Revoke the stored Google OAuth token (unless --no-revoke is passed) and delete the
local encrypted credential file.
`,
	"version": `Usage:
  linger-computer version
`,
}

const generalHelp = `Linger Computer connects this computer to Linger so agents can run here.

Usage:
  linger-computer <command> [options]

Commands:
  login                        Authorize and connect this computer
  auth status                  Show the site, Computer, and authorization
  daemon start|stop|restart    Manage the background daemon
  daemon status                Show the connection and runtime summary
  daemon logs [-f]             Show daemon logs
  service install|status       Manage the always-on OS service
  runtime check [name]         Check Codex, Claude Code, Pi, Antigravity, Gemini CLI, Cursor CLI, OpenCode, Hermes, and DeepSeek Harness
  runtime login <name>         Open a runtime here to sign in to it
  bot-import preview|apply     Safely preview and import OpenClaw/Hermes/Orca bots
  google status|connect|scopes Manage local Direct Google OAuth (Gmail/Calendar/Drive)
  doctor                       Check installation, connection, and runtimes
  version                      Show the CLI version

Get started:
  linger-computer login

Run "linger-computer <command> --help" for options.
`

// usage renders help naming this environment's own command.
func usage(topic, commandName string) string {
	text := generalHelp
	if topic != "" {
		text = commandHelp[topic]
	}
	return strings.ReplaceAll(text, "linger-computer ", commandName+" ")
}

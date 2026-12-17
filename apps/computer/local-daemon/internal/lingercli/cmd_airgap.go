package lingercli

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
)

type airgapCommand struct{}

func (*airgapCommand) Name() string { return "airgap" }
func (*airgapCommand) Summary() string {
	return "Inspect or toggle local Air-Gap (offline flight) mode"
}
func (*airgapCommand) Usage() string {
	return strings.TrimSpace(`
Usage:
  linger airgap status [--json]
  linger airgap on [--json]
  linger airgap off [--json]

Controls the Local Computer Daemon Air-Gap state via the owner-only control
socket (GET/PUT /airgap).
`)
}

func (c *airgapCommand) Run(ctx context.Context, rt *Runtime, args []string) int {
	if len(args) == 0 || hasHelpFlag(args) {
		_, _ = fmt.Fprintln(rt.Stdout, c.Usage())
		return 0
	}
	sub, rest := splitCommand(args)
	action := strings.ToLower(strings.TrimSpace(sub))
	if action == "help" {
		_, _ = fmt.Fprintln(rt.Stdout, c.Usage())
		return 0
	}
	asJSON := hasJSONFlag(rest)
	switch action {
	case "status", "on", "off":
	default:
		return failCLI(rt, asJSON, "INVALID_ARGS", fmt.Sprintf("unknown airgap action %q (expected status, on, or off)", action))
	}
	afterDoubleDash := false
	for _, arg := range rest {
		if afterDoubleDash {
			return failCLI(rt, asJSON, "INVALID_ARGS", fmt.Sprintf("unexpected argument %q", arg))
		}
		if arg == "--" {
			afterDoubleDash = true
			continue
		}
		if arg != "--json" {
			return failCLI(rt, asJSON, "INVALID_FLAG", fmt.Sprintf("unknown flag %q", arg))
		}
	}

	var (
		resp ControlResponse
		err  error
	)
	switch action {
	case "status":
		resp, err = rt.Control.Call(ctx, http.MethodGet, "/airgap", nil)
	case "on":
		resp, err = rt.Control.Call(ctx, http.MethodPut, "/airgap", map[string]any{
			"enabled": true,
			"source":  "cli",
		})
	case "off":
		resp, err = rt.Control.Call(ctx, http.MethodPut, "/airgap", map[string]any{
			"enabled": false,
			"source":  "cli",
		})
	default:
		return failCLI(rt, asJSON, "INVALID_ARGS", fmt.Sprintf("unknown airgap action %q (expected status, on, or off)", action))
	}
	if err != nil {
		return failCLI(rt, asJSON, "DAEMON_UNREACHABLE", formatControlError(err))
	}
	if resp.Status == http.StatusNotFound {
		msg := "Air-Gap control (/airgap) is not enabled on this Local Computer Daemon build yet. Update LingerX to enable Air-Gap mode."
		if asJSON {
			_ = writeJSON(rt.Stdout, map[string]any{
				"ok":      false,
				"status":  "unavailable",
				"code":    "AIRGAP_UNAVAILABLE",
				"message": msg,
			})
			return 1
		}
		_, _ = fmt.Fprintln(rt.Stderr, msg)
		return 1
	}
	if resp.Status < 200 || resp.Status >= 300 {
		code, msg := parseControlErrorBody(resp.Status, resp.Body)
		if code == "" {
			code = "AIRGAP_ERROR"
		}
		return failCLI(rt, asJSON, code, msg)
	}

	var parsed map[string]any
	if json.Unmarshal(resp.Body, &parsed) != nil {
		parsed = map[string]any{}
	}
	if asJSON {
		parsed["ok"] = true
		return writeJSON(rt.Stdout, parsed)
	}
	enabled, _ := parsed["enabled"].(bool)
	stateText := "OFF (online)"
	if enabled {
		stateText = "ON (air-gapped)"
	}
	_, _ = fmt.Fprintf(rt.Stdout, "Air-Gap mode: %s\n", stateText)
	return 0
}

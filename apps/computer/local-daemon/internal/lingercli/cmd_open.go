package lingercli

import (
	"context"
	"errors"
	"fmt"
	"net/url"
	"os/exec"
	"runtime"
	"strings"
	"time"

	proc "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

type openCommand struct{}

func (*openCommand) Name() string    { return "open" }
func (*openCommand) Summary() string { return "Open LingerX Desktop or jump to an Agent/Helper" }
func (*openCommand) Usage() string {
	return strings.TrimSpace(`
Usage:
  linger open [agent] [--print-url] [--json]

Opens LingerX Desktop via the linger:// protocol. If an agent handle, ID, or
name is given, navigates directly to that Agent or Helper.
`)
}

func (c *openCommand) Run(ctx context.Context, rt *Runtime, args []string) int {
	if hasHelpFlag(args) {
		_, _ = fmt.Fprintln(rt.Stdout, c.Usage())
		return 0
	}
	var (
		asJSON          = hasJSONFlag(args)
		printURL        bool
		target          string
		afterDoubleDash bool
	)
	for _, arg := range args {
		if afterDoubleDash {
			if target != "" {
				return failCLI(rt, asJSON, "INVALID_ARGS", "expected at most one agent argument")
			}
			target = strings.TrimSpace(arg)
			continue
		}
		switch arg {
		case "--":
			afterDoubleDash = true
		case "--json":
			continue
		case "--print-url":
			printURL = true
		default:
			if strings.HasPrefix(arg, "-") {
				return failCLI(rt, asJSON, "INVALID_FLAG", fmt.Sprintf("unknown flag %q", arg))
			}
			if target != "" {
				return failCLI(rt, asJSON, "INVALID_ARGS", "expected at most one agent argument")
			}
			target = strings.TrimSpace(arg)
		}
	}
	if containsControlChars(target) {
		return failInvalidAgentRef(rt, asJSON)
	}

	uri := "linger://open"
	if target != "" {
		uri = "linger://agent/" + url.PathEscape(target)
	}
	if !printURL {
		if err := rt.OpenURI(ctx, uri); err != nil {
			return failOpenURI(rt, asJSON, uri, err)
		}
	}
	if asJSON {
		return writeJSON(rt.Stdout, map[string]any{
			"ok":     true,
			"uri":    uri,
			"opened": !printURL,
		})
	}
	if printURL {
		_, _ = fmt.Fprintln(rt.Stdout, uri)
	} else {
		_, _ = fmt.Fprintf(rt.Stdout, "Opened %s\n", uri)
	}
	return 0
}

func openExternalURI(ctx context.Context, uri string) error {
	if !strings.HasPrefix(uri, "linger://") && !strings.HasPrefix(uri, "lingerx://") {
		return errors.New("refusing to open non-linger URI")
	}
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "darwin":
		cmd = exec.CommandContext(ctx, "/usr/bin/open", uri)
	case "windows":
		cmd = exec.CommandContext(ctx, "rundll32.exe", "url.dll,FileProtocolHandler", uri)
	default:
		cmd = exec.CommandContext(ctx, "xdg-open", uri)
	}
	return proc.RunWindowed(ctx, cmd, 2*time.Second)
}

func containsControlChars(s string) bool {
	for _, r := range s {
		if r < 0x20 || r == 0x7f {
			return true
		}
	}
	return false
}

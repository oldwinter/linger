package lingercli

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"path/filepath"
	"strconv"
	"strings"

	lv "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localvault"
)

type vaultResolvedFile = lv.ResolvedFileResult

type vaultCommand struct{}

func (*vaultCommand) Name() string { return "vault" }
func (*vaultCommand) Summary() string {
	return "Manage and search mounted Obsidian Vaults and Markdown folders"
}
func (*vaultCommand) Usage() string {
	return strings.TrimSpace(`
Usage:
  linger vault list [--json]
  linger vault status <vault-id-or-name> [--json]
  linger vault reindex <vault-id-or-name> [--json]
  linger vault search <query> [--vault <id-or-name>] [--tag <tag>] [--limit <n>] [--json]
  linger vault mount <path> [--name <label>] [--mode read_only|append_inbox] [--inbox <relpath>] [--json]
  linger vault unmount <vault-id-or-name> [--json]

Talks directly to the Local Computer Daemon control socket (works offline).
`)
}

func (c *vaultCommand) Run(ctx context.Context, rt *Runtime, args []string) int {
	if len(args) == 0 {
		_, _ = fmt.Fprintln(rt.Stdout, c.Usage())
		return 0
	}
	name, rest := splitCommand(args)
	sub := strings.ToLower(strings.TrimSpace(name))
	switch sub {
	case "-h", "--help", "help":
		_, _ = fmt.Fprintln(rt.Stdout, c.Usage())
		return 0
	case "list":
		if hasHelpFlag(rest) {
			_, _ = fmt.Fprintln(rt.Stdout, c.Usage())
			return 0
		}
		return c.runList(ctx, rt, rest)
	case "status":
		if hasHelpFlag(rest) {
			_, _ = fmt.Fprintln(rt.Stdout, c.Usage())
			return 0
		}
		return c.runStatus(ctx, rt, rest)
	case "reindex":
		if hasHelpFlag(rest) {
			_, _ = fmt.Fprintln(rt.Stdout, c.Usage())
			return 0
		}
		return c.runReindex(ctx, rt, rest)
	case "search":
		if hasHelpFlag(rest, "--vault", "--tag", "--limit") {
			_, _ = fmt.Fprintln(rt.Stdout, c.Usage())
			return 0
		}
		return c.runSearch(ctx, rt, rest)
	case "mount":
		if hasHelpFlag(rest, "--name", "--label", "--mode", "--inbox") {
			_, _ = fmt.Fprintln(rt.Stdout, c.Usage())
			return 0
		}
		return c.runMount(ctx, rt, rest)
	case "unmount":
		if hasHelpFlag(rest) {
			_, _ = fmt.Fprintln(rt.Stdout, c.Usage())
			return 0
		}
		return c.runUnmount(ctx, rt, rest)
	default:
		if hasHelpFlag(rest) {
			_, _ = fmt.Fprintln(rt.Stdout, c.Usage())
			return 0
		}
		return failCLI(rt, hasJSONFlag(rest), "INVALID_ARGS", fmt.Sprintf("unknown vault subcommand %q", sub))
	}
}

func (c *vaultCommand) listVaults(ctx context.Context, rt *Runtime) ([]lv.VaultStatus, string, string) {
	resp, err := rt.Control.Call(ctx, http.MethodGet, "/vaults", nil)
	if err != nil {
		return nil, "DAEMON_UNREACHABLE", formatControlError(err)
	}
	if resp.Status < 200 || resp.Status >= 300 {
		code, msg := parseControlErrorBody(resp.Status, resp.Body)
		return nil, code, msg
	}
	var payload struct {
		Items []lv.VaultStatus `json:"items"`
	}
	if err := json.Unmarshal(resp.Body, &payload); err != nil {
		return nil, "DECODE_ERROR", fmt.Sprintf("invalid vault list response: %v", err)
	}
	return payload.Items, "", ""
}

func (c *vaultCommand) resolveVaultID(ctx context.Context, rt *Runtime, ref string) (string, string, string) {
	ref = strings.TrimSpace(ref)
	if ref == "" {
		return "", "INVALID_ARGS", "vault identifier or name is required"
	}
	if lv.VaultIDPattern.MatchString(ref) {
		return ref, "", ""
	}
	items, code, msg := c.listVaults(ctx, rt)
	if msg != "" {
		return "", code, msg
	}
	var matches []lv.VaultStatus
	for _, item := range items {
		if strings.EqualFold(item.Label, ref) || (item.VaultName != "" && strings.EqualFold(item.VaultName, ref)) {
			matches = append(matches, item)
		}
	}
	if len(matches) == 0 {
		return "", "VAULT_NOT_FOUND", fmt.Sprintf("mounted vault %q not found", ref)
	}
	if len(matches) > 1 {
		return "", "VAULT_AMBIGUOUS", fmt.Sprintf("vault name %q matches multiple mounted vaults; pass the vault_id", ref)
	}
	return matches[0].VaultID, "", ""
}

func (c *vaultCommand) runList(ctx context.Context, rt *Runtime, args []string) int {
	asJSON := hasJSONFlag(args)
	afterDoubleDash := false
	for _, arg := range args {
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
	items, code, msg := c.listVaults(ctx, rt)
	if msg != "" {
		return failCLI(rt, asJSON, code, msg)
	}
	if asJSON {
		return writeJSON(rt.Stdout, map[string]any{"ok": true, "items": items})
	}
	if len(items) == 0 {
		_, _ = fmt.Fprintln(rt.Stdout, "No local vaults mounted.")
		return 0
	}
	_, _ = fmt.Fprintf(rt.Stdout, "%-24s %-12s %-10s %-8s %s\n", "VAULT ID", "MODE", "OBSIDIAN", "NOTES", "NAME / PATH")
	for _, item := range items {
		obs := "no"
		if item.IsObsidianVault {
			obs = "yes"
		}
		_, _ = fmt.Fprintf(rt.Stdout, "%-24s %-12s %-10s %-8d %s (%s)\n",
			item.VaultID, item.AccessMode, obs, item.NoteCount, item.Label, item.RootPath)
	}
	return 0
}

func (c *vaultCommand) runStatus(ctx context.Context, rt *Runtime, args []string) int {
	asJSON := hasJSONFlag(args)
	var ref string
	afterDoubleDash := false
	for _, arg := range args {
		if !afterDoubleDash {
			if arg == "--" {
				afterDoubleDash = true
				continue
			}
			if arg == "--json" {
				continue
			}
			if strings.HasPrefix(arg, "-") {
				return failCLI(rt, asJSON, "INVALID_FLAG", fmt.Sprintf("unknown flag %q", arg))
			}
		}
		if ref == "" {
			ref = arg
		} else {
			return failCLI(rt, asJSON, "INVALID_ARGS", "expected exactly one vault identifier")
		}
	}
	vaultID, code, msg := c.resolveVaultID(ctx, rt, ref)
	if msg != "" {
		return failCLI(rt, asJSON, code, msg)
	}
	resp, err := rt.Control.Call(ctx, http.MethodGet, "/vaults/status?vault="+url.QueryEscape(vaultID), nil)
	if err != nil {
		return failCLI(rt, asJSON, "DAEMON_UNREACHABLE", formatControlError(err))
	}
	if resp.Status < 200 || resp.Status >= 300 {
		cErr, mErr := parseControlErrorBody(resp.Status, resp.Body)
		return failCLI(rt, asJSON, cErr, mErr)
	}
	var st lv.VaultStatus
	if err := json.Unmarshal(resp.Body, &st); err != nil {
		return failCLI(rt, asJSON, "DECODE_ERROR", err.Error())
	}
	if asJSON {
		return writeJSON(rt.Stdout, map[string]any{"ok": true, "vault": st})
	}
	_, _ = fmt.Fprintf(rt.Stdout, "Vault:      %s (%s)\n", st.Label, st.VaultID)
	_, _ = fmt.Fprintf(rt.Stdout, "Path:       %s\n", st.RootPath)
	_, _ = fmt.Fprintf(rt.Stdout, "Obsidian:   %v", st.IsObsidianVault)
	if st.VaultName != "" {
		_, _ = fmt.Fprintf(rt.Stdout, " (%s)", st.VaultName)
	}
	_, _ = fmt.Fprintln(rt.Stdout)
	_, _ = fmt.Fprintf(rt.Stdout, "Access:     %s", st.AccessMode)
	if st.WritableSubpath != "" {
		_, _ = fmt.Fprintf(rt.Stdout, " (inbox: %s)", st.WritableSubpath)
	}
	_, _ = fmt.Fprintln(rt.Stdout)
	_, _ = fmt.Fprintf(rt.Stdout, "Status:     %s\n", st.Status)
	_, _ = fmt.Fprintf(rt.Stdout, "Notes:      %d (%d chunks, %d links, %d bytes index)\n",
		st.NoteCount, st.ChunkCount, st.LinkCount, st.IndexSizeBytes)
	if st.IndexedAt != "" {
		_, _ = fmt.Fprintf(rt.Stdout, "Indexed at: %s\n", st.IndexedAt)
	}
	return 0
}

func (c *vaultCommand) runReindex(ctx context.Context, rt *Runtime, args []string) int {
	asJSON := hasJSONFlag(args)
	var ref string
	afterDoubleDash := false
	for _, arg := range args {
		if !afterDoubleDash {
			if arg == "--" {
				afterDoubleDash = true
				continue
			}
			if arg == "--json" {
				continue
			}
			if strings.HasPrefix(arg, "-") {
				return failCLI(rt, asJSON, "INVALID_FLAG", fmt.Sprintf("unknown flag %q", arg))
			}
		}
		if ref == "" {
			ref = arg
		} else {
			return failCLI(rt, asJSON, "INVALID_ARGS", "expected exactly one vault identifier")
		}
	}
	vaultID, code, msg := c.resolveVaultID(ctx, rt, ref)
	if msg != "" {
		return failCLI(rt, asJSON, code, msg)
	}
	resp, err := rt.Control.Call(ctx, http.MethodPost, "/vaults/reindex", map[string]any{
		"vault": vaultID,
		"full":  false,
	})
	if err != nil {
		return failCLI(rt, asJSON, "DAEMON_UNREACHABLE", formatControlError(err))
	}
	if resp.Status < 200 || resp.Status >= 300 {
		cErr, mErr := parseControlErrorBody(resp.Status, resp.Body)
		return failCLI(rt, asJSON, cErr, mErr)
	}
	var payload struct {
		Results []lv.ReindexResult `json:"results"`
	}
	if err := json.Unmarshal(resp.Body, &payload); err != nil {
		return failCLI(rt, asJSON, "DECODE_ERROR", err.Error())
	}
	if asJSON {
		return writeJSON(rt.Stdout, map[string]any{"ok": true, "results": payload.Results})
	}
	for _, r := range payload.Results {
		_, _ = fmt.Fprintf(rt.Stdout, "Reindexed %s (%s): %d notes, %d chunks in %dms.\n",
			r.VaultName, r.VaultID, r.NoteCount, r.ChunkCount, r.DurationMs)
	}
	return 0
}

func (c *vaultCommand) runSearch(ctx context.Context, rt *Runtime, args []string) int {
	var (
		asJSON          = hasJSONFlag(args, "--vault", "--tag", "--limit")
		vaultRef        string
		tags            []string
		limit           = 10
		query           string
		afterDoubleDash bool
	)
	for i := 0; i < len(args); i++ {
		arg := args[i]
		if afterDoubleDash {
			if query != "" {
				query += " " + arg
			} else {
				query = arg
			}
			continue
		}
		switch arg {
		case "--":
			afterDoubleDash = true
		case "--json":
			continue
		case "--vault":
			if i+1 >= len(args) {
				return failCLI(rt, asJSON, "INVALID_ARGS", "--vault requires a value")
			}
			i++
			vaultRef = strings.TrimSpace(args[i])
		case "--tag":
			if i+1 >= len(args) {
				return failCLI(rt, asJSON, "INVALID_ARGS", "--tag requires a value")
			}
			i++
			tags = append(tags, strings.TrimSpace(args[i]))
		case "--limit":
			if i+1 >= len(args) {
				return failCLI(rt, asJSON, "INVALID_ARGS", "--limit requires a number")
			}
			i++
			n, err := strconv.Atoi(strings.TrimSpace(args[i]))
			if err != nil || n <= 0 || n > 50 {
				return failCLI(rt, asJSON, "INVALID_ARGS", "--limit must be between 1 and 50")
			}
			limit = n
		default:
			if strings.HasPrefix(arg, "-") {
				return failCLI(rt, asJSON, "INVALID_FLAG", fmt.Sprintf("unknown flag %q", arg))
			}
			if query != "" {
				query += " " + arg
			} else {
				query = arg
			}
		}
	}
	if strings.TrimSpace(query) == "" && len(tags) == 0 {
		return failCLI(rt, asJSON, "INVALID_ARGS", "search query or --tag is required")
	}

	var vaultSelector string
	if vaultRef != "" {
		vid, code, msg := c.resolveVaultID(ctx, rt, vaultRef)
		if msg != "" {
			return failCLI(rt, asJSON, code, msg)
		}
		vaultSelector = vid
	}

	resp, err := rt.Control.Call(ctx, http.MethodPost, "/vaults/search", lv.SearchRequest{
		Query: query,
		Vault: vaultSelector,
		Tags:  tags,
		Limit: limit,
	})
	if err != nil {
		return failCLI(rt, asJSON, "DAEMON_UNREACHABLE", formatControlError(err))
	}
	if resp.Status < 200 || resp.Status >= 300 {
		cErr, mErr := parseControlErrorBody(resp.Status, resp.Body)
		return failCLI(rt, asJSON, cErr, mErr)
	}
	var result lv.SearchResponse
	if err := json.Unmarshal(resp.Body, &result); err != nil {
		return failCLI(rt, asJSON, "DECODE_ERROR", err.Error())
	}
	if asJSON {
		return writeJSON(rt.Stdout, map[string]any{
			"ok":          true,
			"query":       result.Query,
			"duration_ms": result.DurationMs,
			"hits":        result.Hits,
		})
	}
	if len(result.Hits) == 0 {
		_, _ = fmt.Fprintln(rt.Stdout, "No matching notes found.")
		return 0
	}
	for i, hit := range result.Hits {
		loc := hit.RelPath
		if hit.HeadingPath != "" {
			loc += " > " + hit.HeadingPath
		}
		_, _ = fmt.Fprintf(rt.Stdout, "%d. [%s] %s (L%d-L%d)\n", i+1, hit.VaultName, loc, hit.StartLine, hit.EndLine)
		if hit.Snippet != "" {
			_, _ = fmt.Fprintf(rt.Stdout, "   %s\n", hit.Snippet)
		}
	}
	return 0
}

func (c *vaultCommand) runMount(ctx context.Context, rt *Runtime, args []string) int {
	var (
		asJSON          = hasJSONFlag(args, "--name", "--label", "--mode", "--inbox")
		rootPath        string
		label           string
		mode            = lv.AccessReadOnly
		writableSubpath string
		afterDoubleDash bool
	)
	for i := 0; i < len(args); i++ {
		arg := args[i]
		if afterDoubleDash {
			if rootPath != "" {
				return failCLI(rt, asJSON, "INVALID_ARGS", "expected exactly one vault directory path")
			}
			rootPath = arg
			continue
		}
		switch arg {
		case "--":
			afterDoubleDash = true
		case "--json":
			continue
		case "--name", "--label":
			if i+1 >= len(args) {
				return failCLI(rt, asJSON, "INVALID_ARGS", arg+" requires a value")
			}
			i++
			label = strings.TrimSpace(args[i])
		case "--mode":
			if i+1 >= len(args) {
				return failCLI(rt, asJSON, "INVALID_ARGS", "--mode requires read_only or append_inbox")
			}
			i++
			mode = lv.AccessMode(strings.TrimSpace(args[i]))
		case "--inbox":
			if i+1 >= len(args) {
				return failCLI(rt, asJSON, "INVALID_ARGS", "--inbox requires a relative subpath")
			}
			i++
			writableSubpath = strings.TrimSpace(args[i])
		default:
			if strings.HasPrefix(arg, "-") {
				return failCLI(rt, asJSON, "INVALID_FLAG", fmt.Sprintf("unknown flag %q", arg))
			}
			if rootPath != "" {
				return failCLI(rt, asJSON, "INVALID_ARGS", "expected exactly one vault directory path")
			}
			rootPath = arg
		}
	}
	if strings.TrimSpace(rootPath) == "" {
		return failCLI(rt, asJSON, "INVALID_ARGS", "vault directory path is required")
	}
	if absPath, err := filepath.Abs(rootPath); err == nil {
		rootPath = absPath
	}

	resp, err := rt.Control.Call(ctx, http.MethodPost, "/vaults/mount", lv.MountRequest{
		RootPath:        rootPath,
		Label:           label,
		AccessMode:      mode,
		WritableSubpath: writableSubpath,
	})
	if err != nil {
		return failCLI(rt, asJSON, "DAEMON_UNREACHABLE", formatControlError(err))
	}
	if resp.Status < 200 || resp.Status >= 300 {
		cErr, mErr := parseControlErrorBody(resp.Status, resp.Body)
		return failCLI(rt, asJSON, cErr, mErr)
	}
	var st lv.VaultStatus
	if err := json.Unmarshal(resp.Body, &st); err != nil {
		return failCLI(rt, asJSON, "DECODE_ERROR", err.Error())
	}
	if asJSON {
		return writeJSON(rt.Stdout, map[string]any{"ok": true, "vault": st})
	}
	_, _ = fmt.Fprintf(rt.Stdout, "Mounted %s (%s) — %d notes indexed (%s)\n", st.Label, st.VaultID, st.NoteCount, st.AccessMode)
	return 0
}

func (c *vaultCommand) runUnmount(ctx context.Context, rt *Runtime, args []string) int {
	asJSON := hasJSONFlag(args)
	var ref string
	afterDoubleDash := false
	for _, arg := range args {
		if !afterDoubleDash {
			if arg == "--" {
				afterDoubleDash = true
				continue
			}
			if arg == "--json" {
				continue
			}
			if strings.HasPrefix(arg, "-") {
				return failCLI(rt, asJSON, "INVALID_FLAG", fmt.Sprintf("unknown flag %q", arg))
			}
		}
		if ref == "" {
			ref = arg
		} else {
			return failCLI(rt, asJSON, "INVALID_ARGS", "expected exactly one vault identifier")
		}
	}
	vaultID, code, msg := c.resolveVaultID(ctx, rt, ref)
	if msg != "" {
		return failCLI(rt, asJSON, code, msg)
	}
	resp, err := rt.Control.Call(ctx, http.MethodPost, "/vaults/unmount", map[string]any{
		"vault": vaultID,
	})
	if err != nil {
		return failCLI(rt, asJSON, "DAEMON_UNREACHABLE", formatControlError(err))
	}
	if resp.Status < 200 || resp.Status >= 300 {
		cErr, mErr := parseControlErrorBody(resp.Status, resp.Body)
		return failCLI(rt, asJSON, cErr, mErr)
	}
	if asJSON {
		return writeJSON(rt.Stdout, map[string]any{"ok": true, "vault_id": vaultID, "unmounted": true})
	}
	_, _ = fmt.Fprintf(rt.Stdout, "Unmounted vault %s (original files untouched).\n", vaultID)
	return 0
}

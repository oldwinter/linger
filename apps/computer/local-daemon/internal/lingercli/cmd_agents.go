package lingercli

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"text/tabwriter"
)

type agentsCommand struct{}

func (*agentsCommand) Name() string    { return "agents" }
func (*agentsCommand) Summary() string { return "List Agents and Helpers in the current workspace" }
func (*agentsCommand) Usage() string {
	return strings.TrimSpace(`
Usage:
  linger agents list [--purpose one_time_goal|ongoing_help|on_demand_qa] [--status active|archived|all] [--query <text>] [--json]

Lists visible Agents and Helpers from your local LingerX TeamHub instance.
`)
}

type tenantAgentItem struct {
	Actor struct {
		ID          string  `json:"id"`
		DisplayName string  `json:"display_name"`
		Handle      *string `json:"handle,omitempty"`
	} `json:"actor"`
	AgentType     string  `json:"agent_type"`
	Description   string  `json:"description"`
	DirectRoomID  *string `json:"direct_room_id,omitempty"`
	HelperPurpose *string `json:"helper_purpose,omitempty"`
	Status        *string `json:"status,omitempty"`
}

func (c *agentsCommand) Run(ctx context.Context, rt *Runtime, args []string) int {
	if len(args) == 0 {
		_, _ = fmt.Fprintln(rt.Stdout, c.Usage())
		return 0
	}
	sub, rest := splitCommand(args)
	if sub == "-h" || sub == "--help" || sub == "help" {
		_, _ = fmt.Fprintln(rt.Stdout, c.Usage())
		return 0
	}
	if sub != "list" {
		if hasHelpFlag(rest) {
			_, _ = fmt.Fprintln(rt.Stdout, c.Usage())
			return 0
		}
		return failCLI(rt, hasJSONFlag(rest), "INVALID_ARGS", fmt.Sprintf("unknown agents subcommand %q (expected 'list')", sub))
	}
	if hasHelpFlag(rest, "--purpose", "--status", "--query", "-q") {
		_, _ = fmt.Fprintln(rt.Stdout, c.Usage())
		return 0
	}
	var (
		purpose         string
		status          string
		query           string
		asJSON          = hasJSONFlag(rest, "--purpose", "--status", "--query", "-q")
		afterDoubleDash bool
	)
	for i := 0; i < len(rest); i++ {
		arg := rest[i]
		if afterDoubleDash {
			return failCLI(rt, asJSON, "INVALID_ARGS", fmt.Sprintf("unexpected argument %q", arg))
		}
		switch arg {
		case "--":
			afterDoubleDash = true
		case "--json":
			continue
		case "--purpose":
			if i+1 >= len(rest) {
				return failCLI(rt, asJSON, "INVALID_ARGS", "--purpose requires a value")
			}
			i++
			purpose = strings.TrimSpace(rest[i])
		case "--status":
			if i+1 >= len(rest) {
				return failCLI(rt, asJSON, "INVALID_ARGS", "--status requires a value")
			}
			i++
			status = strings.TrimSpace(rest[i])
		case "--query", "-q":
			if i+1 >= len(rest) {
				return failCLI(rt, asJSON, "INVALID_ARGS", "--query requires a value")
			}
			i++
			query = strings.TrimSpace(rest[i])
		default:
			return failCLI(rt, asJSON, "INVALID_FLAG", fmt.Sprintf("unknown flag %q", arg))
		}
	}

	cfg, err := DiscoverServerConfig(rt.Env)
	if err != nil {
		return failCLI(rt, asJSON, "CONFIG_ERROR", err.Error())
	}
	sess, err := OpenAPISession(ctx, cfg, rt.HTTPClient)
	if err != nil {
		return failCLI(rt, asJSON, "AUTH_ERROR", err.Error())
	}
	defer func() { _ = sess.Close(context.Background()) }()

	items, err := fetchTenantAgents(ctx, sess, purpose, status, query)
	if err != nil {
		return failCLI(rt, asJSON, "API_ERROR", err.Error())
	}
	if asJSON {
		return writeJSON(rt.Stdout, map[string]any{
			"ok":        true,
			"tenant_id": sess.TenantID,
			"items":     items,
		})
	}
	if len(items) == 0 {
		_, _ = fmt.Fprintln(rt.Stdout, "No agents found.")
		return 0
	}
	tw := tabwriter.NewWriter(rt.Stdout, 0, 0, 2, ' ', 0)
	_, _ = fmt.Fprintln(tw, "ID\tHANDLE\tPURPOSE\tSTATUS\tNAME")
	for _, item := range items {
		handle := "-"
		if item.Actor.Handle != nil && *item.Actor.Handle != "" {
			handle = *item.Actor.Handle
		}
		p := "-"
		if item.HelperPurpose != nil && *item.HelperPurpose != "" {
			p = *item.HelperPurpose
		}
		st := "active"
		if item.Status != nil && *item.Status != "" {
			st = *item.Status
		}
		_, _ = fmt.Fprintf(tw, "%s\t%s\t%s\t%s\t%s\n", item.Actor.ID, handle, p, st, item.Actor.DisplayName)
	}
	_ = tw.Flush()
	return 0
}

func fetchTenantAgents(ctx context.Context, sess *APISession, purpose, status, query string) ([]tenantAgentItem, error) {
	params := url.Values{}
	params.Set("limit", "100")
	if purpose != "" {
		params.Set("purpose", purpose)
	}
	if status != "" {
		params.Set("status", status)
	}
	if query != "" {
		params.Set("q", query)
	}
	var all []tenantAgentItem
	cursor := ""
	for range 10 {
		if cursor != "" {
			params.Set("cursor", cursor)
		}
		reqPath := fmt.Sprintf("/v0/tenants/%s/agents?%s", escapePathSegment(sess.TenantID), params.Encode())
		code, body, err := sess.DoJSON(ctx, http.MethodGet, reqPath, nil, nil)
		if err != nil {
			return nil, fmt.Errorf("list agents: %w", err)
		}
		if code != http.StatusOK {
			_, msg := parseControlErrorBody(code, body)
			return nil, fmt.Errorf("list agents failed (%d): %s", code, msg)
		}
		var page struct {
			Items []tenantAgentItem `json:"items"`
			Page  struct {
				NextCursor *string `json:"next_cursor"`
			} `json:"page"`
		}
		if err := json.Unmarshal(body, &page); err != nil {
			return nil, fmt.Errorf("decode agents response: %w", err)
		}
		all = append(all, page.Items...)
		if page.Page.NextCursor == nil || *page.Page.NextCursor == "" {
			break
		}
		cursor = *page.Page.NextCursor
	}
	return all, nil
}

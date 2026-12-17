package lingercli

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
)

type askCommand struct{}

func (*askCommand) Name() string { return "ask" }
func (*askCommand) Summary() string {
	return "Ask an Agent/Helper from the terminal or prefill Desktop"
}
func (*askCommand) Usage() string {
	return strings.TrimSpace(`
Usage:
  linger ask <agent> "<prompt>" [--vault <id-or-name>] [--file <relpath>] [--open] [--no-wait] [--timeout <sec>] [--json]

Sends a question directly to an Agent's Direct Room and waits for its reply
(or opens LingerX Desktop with a prefilled safe preview when --open is given).
When --file is specified, --vault is required and the path is verified against
the mounted vault registry before use.
`)
}

func (c *askCommand) Run(ctx context.Context, rt *Runtime, args []string) int {
	if len(args) == 0 || hasHelpFlag(args, "--vault", "--file", "--timeout") {
		_, _ = fmt.Fprintln(rt.Stdout, c.Usage())
		return 0
	}
	var (
		agentRef        string
		prompt          string
		vaultRef        string
		fileRef         string
		openGUI         bool
		noWait          bool
		timeoutS        = 60
		asJSON          = hasJSONFlag(args, "--vault", "--file", "--timeout")
		afterDoubleDash bool
	)
	var positionals []string
	for i := 0; i < len(args); i++ {
		arg := args[i]
		if afterDoubleDash {
			positionals = append(positionals, arg)
			continue
		}
		switch arg {
		case "--":
			afterDoubleDash = true
		case "--json":
			continue
		case "--open":
			openGUI = true
		case "--no-wait":
			noWait = true
		case "--vault":
			if i+1 >= len(args) {
				return failCLI(rt, asJSON, "INVALID_ARGS", "--vault requires a value")
			}
			i++
			vaultRef = strings.TrimSpace(args[i])
		case "--file":
			if i+1 >= len(args) {
				return failCLI(rt, asJSON, "INVALID_ARGS", "--file requires a relative path inside the mounted vault")
			}
			i++
			fileRef = strings.TrimSpace(args[i])
		case "--timeout":
			if i+1 >= len(args) {
				return failCLI(rt, asJSON, "INVALID_ARGS", "--timeout requires seconds")
			}
			i++
			sec, err := strconv.Atoi(strings.TrimSpace(args[i]))
			if err != nil || sec <= 0 || sec > 600 {
				return failCLI(rt, asJSON, "INVALID_ARGS", "--timeout must be between 1 and 600 seconds")
			}
			timeoutS = sec
		default:
			if strings.HasPrefix(arg, "-") {
				return failCLI(rt, asJSON, "INVALID_FLAG", fmt.Sprintf("unknown flag %q", arg))
			}
			positionals = append(positionals, arg)
		}
	}
	if len(positionals) < 2 {
		return failCLI(rt, asJSON, "INVALID_ARGS", "usage: linger ask <agent> \"<prompt>\" [options]")
	}
	agentRef = strings.TrimSpace(positionals[0])
	prompt = strings.TrimSpace(strings.Join(positionals[1:], " "))
	if agentRef == "" || prompt == "" {
		return failCLI(rt, asJSON, "INVALID_ARGS", "both <agent> and <prompt> must be non-empty")
	}
	if containsControlChars(agentRef) {
		return failInvalidAgentRef(rt, asJSON)
	}

	var resolvedVaultID string
	var resolvedRelPath string
	if fileRef != "" && vaultRef == "" {
		return failCLI(rt, asJSON, "VAULT_REQUIRED", "--file requires --vault so the file path can be verified inside a mounted vault")
	}
	if vaultRef != "" {
		if fileRef != "" {
			resp, err := rt.Control.Call(ctx, http.MethodPost, "/vaults/resolve-file", map[string]string{
				"vault":         vaultRef,
				"relative_path": fileRef,
			})
			if err != nil {
				return failCLI(rt, asJSON, "DAEMON_UNREACHABLE", formatControlError(err))
			}
			if resp.Status < 200 || resp.Status >= 300 {
				code, msg := parseControlErrorBody(resp.Status, resp.Body)
				return failCLI(rt, asJSON, code, msg)
			}
			var resolved vaultResolvedFile
			if err := json.Unmarshal(resp.Body, &resolved); err != nil {
				return failCLI(rt, asJSON, "DECODE_ERROR", err.Error())
			}
			resolvedVaultID = resolved.VaultID
			resolvedRelPath = resolved.RelPath
		} else {
			vc := &vaultCommand{}
			vid, code, msg := vc.resolveVaultID(ctx, rt, vaultRef)
			if msg != "" {
				return failCLI(rt, asJSON, code, msg)
			}
			resolvedVaultID = vid
		}
	}

	if openGUI {
		q := url.Values{}
		q.Set("agent", agentRef)
		q.Set("q", prompt)
		if resolvedVaultID != "" {
			q.Set("vault", resolvedVaultID)
		}
		if resolvedRelPath != "" {
			q.Set("file", resolvedRelPath)
		}
		uri := "linger://ask?" + q.Encode()
		if err := rt.OpenURI(ctx, uri); err != nil {
			return failOpenURI(rt, asJSON, uri, err)
		}
		if asJSON {
			return writeJSON(rt.Stdout, map[string]any{
				"ok":     true,
				"uri":    uri,
				"opened": true,
			})
		}
		_, _ = fmt.Fprintf(rt.Stdout, "Opened prefill preview in LingerX Desktop: %s\n", uri)
		return 0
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

	agents, err := fetchTenantAgents(ctx, sess, "", "active", "")
	if err != nil {
		return failCLI(rt, asJSON, "API_ERROR", err.Error())
	}
	target, err := resolveAgentRef(agents, agentRef)
	if err != nil {
		return failCLI(rt, asJSON, "AGENT_NOT_FOUND", err.Error())
	}

	roomID := ""
	if target.DirectRoomID != nil {
		roomID = strings.TrimSpace(*target.DirectRoomID)
	}
	if roomID == "" {
		openPath := fmt.Sprintf("/v0/tenants/%s/direct-rooms", escapePathSegment(sess.TenantID))
		code, body, err := sess.DoJSON(ctx, http.MethodPost, openPath, map[string]string{
			"peer_actor_id": target.Actor.ID,
		}, nil)
		if err != nil {
			return failCLI(rt, asJSON, "API_ERROR", fmt.Sprintf("open direct room: %v", err))
		}
		if code < 200 || code >= 300 {
			cErr, mErr := parseControlErrorBody(code, body)
			return failCLI(rt, asJSON, cErr, mErr)
		}
		var room struct {
			ID string `json:"id"`
		}
		if err := json.Unmarshal(body, &room); err != nil || room.ID == "" {
			return failCLI(rt, asJSON, "DECODE_ERROR", "invalid direct room response")
		}
		roomID = room.ID
	}

	messageText := prompt
	if resolvedVaultID != "" {
		if resolvedRelPath != "" {
			messageText = fmt.Sprintf("[Local Vault Reference: vault_id=%s path=%s]\n\n%s", resolvedVaultID, resolvedRelPath, prompt)
		} else {
			messageText = fmt.Sprintf("[Local Vault Reference: vault_id=%s]\n\n%s", resolvedVaultID, prompt)
		}
	}

	msgPath := fmt.Sprintf("/v0/rooms/%s/messages", escapePathSegment(roomID))
	code, body, err := sess.DoJSON(ctx, http.MethodPost, msgPath, map[string]any{
		"raw_message": messageText,
		"segments": []map[string]string{
			{"type": "text", "content": messageText},
		},
	}, map[string]string{
		"Idempotency-Key": uuid.NewString(),
	})
	if err != nil {
		return failCLI(rt, asJSON, "API_ERROR", fmt.Sprintf("send message: %v", err))
	}
	if code < 200 || code >= 300 {
		cErr, mErr := parseControlErrorBody(code, body)
		return failCLI(rt, asJSON, cErr, mErr)
	}
	var sent struct {
		ID      string `json:"id"`
		RoomSeq *int64 `json:"room_seq"`
	}
	if err := json.Unmarshal(body, &sent); err != nil {
		return failCLI(rt, asJSON, "DECODE_ERROR", fmt.Sprintf("decode sent message: %v", err))
	}

	if noWait {
		if asJSON {
			return writeJSON(rt.Stdout, map[string]any{
				"ok":         true,
				"agent_id":   target.Actor.ID,
				"agent_name": target.Actor.DisplayName,
				"room_id":    roomID,
				"message_id": sent.ID,
				"vault_id":   resolvedVaultID,
				"file":       resolvedRelPath,
			})
		}
		_, _ = fmt.Fprintf(rt.Stdout, "Sent to %s (room %s, message %s).\n", target.Actor.DisplayName, roomID, sent.ID)
		return 0
	}

	var sentSeq int64
	if sent.RoomSeq != nil {
		sentSeq = *sent.RoomSeq
	}
	replyMsg, timedOut, err := waitForAgentReply(ctx, sess, roomID, target.Actor.ID, sent.ID, sentSeq, time.Duration(timeoutS)*time.Second)
	var runErr *askRunError
	if err != nil && !errors.As(err, &runErr) {
		return failCLI(rt, asJSON, "POLL_ERROR", err.Error())
	}
	if asJSON {
		out := map[string]any{
			"ok":         !timedOut && runErr == nil,
			"agent_id":   target.Actor.ID,
			"agent_name": target.Actor.DisplayName,
			"room_id":    roomID,
			"message_id": sent.ID,
			"timed_out":  timedOut,
		}
		if resolvedVaultID != "" {
			out["vault_id"] = resolvedVaultID
		}
		if resolvedRelPath != "" {
			out["file"] = resolvedRelPath
		}
		if replyMsg != nil {
			out["reply_message_id"] = replyMsg.ID
			out["reply"] = replyMsg.RawMessage
		}
		if runErr != nil {
			out["error"] = runErr
		}
		rc := writeJSON(rt.Stdout, out)
		if timedOut || runErr != nil {
			return 1
		}
		return rc
	}
	if runErr != nil {
		return failCLI(rt, false, runErr.Code, runErr.Error())
	}
	if timedOut {
		_, _ = fmt.Fprintf(rt.Stderr, "Timed out after %ds waiting for %s to reply (message %s).\n", timeoutS, target.Actor.DisplayName, sent.ID)
		return 1
	}
	_, _ = fmt.Fprintln(rt.Stdout, replyMsg.RawMessage)
	return 0
}

type polledMessage struct {
	ID          string `json:"id"`
	ReplyTo     string `json:"reply_to_message_id"`
	MessageKind string `json:"message_kind"`
	RawMessage  string `json:"raw_message"`
	RoomSeq     *int64 `json:"room_seq"`
	Author      struct {
		ID string `json:"id"`
	} `json:"author"`
}

func waitForAgentReply(ctx context.Context, sess *APISession, roomID, agentActorID, sentMessageID string, sentSeq int64, timeout time.Duration) (*polledMessage, bool, error) {
	waitCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	pollPath := fmt.Sprintf("/v0/rooms/%s/messages?limit=20", escapePathSegment(roomID))
	runPath := fmt.Sprintf("/v0/rooms/%s/runtime-presentation-runs?message_id=%s", escapePathSegment(roomID), url.QueryEscape(sentMessageID))
	checkRuns := sentMessageID != ""
	ticker := time.NewTicker(askPollInterval)
	defer ticker.Stop()

	for {
		// Check messages after the status snapshot so a posted reply wins even
		// if the run subsequently stopped.
		var runErr *askRunError
		if checkRuns {
			runErr, checkRuns = pollAskRun(waitCtx, sess, runPath, roomID, agentActorID)
		}
		code, body, err := sess.DoJSON(waitCtx, http.MethodGet, pollPath, nil, nil)
		if waitCtx.Err() != nil {
			err := ctx.Err()
			return nil, err == nil, err
		}
		if err != nil {
			return nil, false, fmt.Errorf("poll room messages: %w", err)
		}
		if code == http.StatusOK {
			var page struct {
				Items []polledMessage `json:"items"`
			}
			if json.Unmarshal(body, &page) == nil {
				seenSent := sentSeq > 0
				for i := range page.Items {
					m := &page.Items[i]
					if m.ID == sentMessageID {
						seenSent = true
						if m.RoomSeq != nil && *m.RoomSeq > sentSeq {
							sentSeq = *m.RoomSeq
						}
						continue
					}
					if m.Author.ID != agentActorID || (m.ReplyTo != "" && m.ReplyTo != sentMessageID) {
						continue
					}
					if m.MessageKind != "" && m.MessageKind != "conversation" {
						continue
					}
					if sentSeq > 0 && m.RoomSeq != nil && *m.RoomSeq > sentSeq {
						return m, false, nil
					}
					if sentSeq == 0 && seenSent {
						return m, false, nil
					}
				}
				if runErr != nil {
					return nil, false, runErr
				}
			}
		}
		select {
		case <-waitCtx.Done():
			err := ctx.Err()
			return nil, err == nil, err
		case <-ticker.C:
		}
	}
}

func resolveAgentRef(agents []tenantAgentItem, ref string) (tenantAgentItem, error) {
	ref = strings.TrimSpace(ref)
	stripped := strings.TrimPrefix(ref, "@")
	for _, a := range agents {
		if a.Actor.ID == ref {
			return a, nil
		}
	}
	var handleMatches []tenantAgentItem
	if stripped != "" {
		for _, a := range agents {
			if a.Actor.Handle == nil {
				continue
			}
			normalizedHandle := strings.TrimPrefix(strings.TrimSpace(*a.Actor.Handle), "@")
			if normalizedHandle != "" && strings.EqualFold(normalizedHandle, stripped) {
				handleMatches = append(handleMatches, a)
			}
		}
	}
	if len(handleMatches) == 1 {
		return handleMatches[0], nil
	}
	var nameMatches []tenantAgentItem
	for _, a := range agents {
		if strings.EqualFold(a.Actor.DisplayName, ref) {
			nameMatches = append(nameMatches, a)
		}
	}
	if len(nameMatches) == 1 {
		return nameMatches[0], nil
	}
	if len(handleMatches) > 1 || len(nameMatches) > 1 {
		return tenantAgentItem{}, fmt.Errorf("agent reference %q is ambiguous; pass the exact actor ID from 'linger agents list'", ref)
	}
	return tenantAgentItem{}, fmt.Errorf("agent %q not found; run 'linger agents list' to see available agents", ref)
}

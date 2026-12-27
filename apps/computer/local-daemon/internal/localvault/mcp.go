package localvault

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"

	proxy "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/mcpproxy"
	mcptransport "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/transport"
)

type mcpToolSpec struct {
	Name        string         `json:"name"`
	Description string         `json:"description"`
	InputSchema map[string]any `json:"inputSchema"`
}

// MCP tool names exposed by a per-run scoped local vault bridge.
const (
	ToolVaultSearch      = "vault_search"
	ToolVaultRead        = "vault_read"
	ToolVaultBacklinks   = "vault_backlinks"
	ToolVaultOutline     = "vault_outline"
	ToolVaultAppendInbox = "vault_append_inbox"
)

func readOnlyMCPTools() []mcpToolSpec {
	return []mcpToolSpec{
		{
			Name:        ToolVaultSearch,
			Description: "Search mounted Obsidian / Markdown local vaults using fast local full-text search (CJK + English), tag filters, and frontmatter filters. Returns compact line-numbered snippets rather than whole files.",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"query": map[string]any{"type": "string", "description": "Search query (supports Chinese/CJK and English)."},
					"vault": map[string]any{"type": "string", "description": "Optional vault ID or vault name to scope the search."},
					"tags":  map[string]any{"type": "array", "items": map[string]any{"type": "string"}, "description": "Optional tag filters (without leading #)."},
					"frontmatter": map[string]any{
						"type":                 "object",
						"additionalProperties": map[string]any{"type": "string"},
						"description":          "Optional YAML frontmatter key/value filters.",
					},
					"path_prefix": map[string]any{"type": "string", "description": "Optional relative folder prefix inside the vault."},
					"limit":       map[string]any{"type": "integer", "minimum": 1, "maximum": MaxSearchLimit, "description": "Maximum number of snippet hits (default 8)."},
				},
				"additionalProperties": false,
			},
		},
		{
			Name:        ToolVaultRead,
			Description: "Read a bounded section or line range of a note from a mounted local vault by relative path or [[wikilink]]. Always cite relative path, heading, and line numbers in answers.",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"vault":      map[string]any{"type": "string", "description": "Vault ID or name (optional if only one vault is mounted)."},
					"path":       map[string]any{"type": "string", "description": "Vault-relative POSIX path to the Markdown note."},
					"wikilink":   map[string]any{"type": "string", "description": "Obsidian [[wikilink]], note title, or alias to resolve."},
					"heading":    map[string]any{"type": "string", "description": "Optional heading text to read just that section."},
					"start_line": map[string]any{"type": "integer", "minimum": 1, "description": "Optional 1-based start line."},
					"end_line":   map[string]any{"type": "integer", "minimum": 1, "description": "Optional 1-based end line."},
					"max_chars":  map[string]any{"type": "integer", "minimum": 200, "maximum": MaxReadCharsCeiling},
				},
				"additionalProperties": false,
			},
		},
		{
			Name:        ToolVaultBacklinks,
			Description: "List incoming backlinks (notes linking to a target note via [[wikilinks]]) and optionally outgoing links.",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"vault":            map[string]any{"type": "string"},
					"path":             map[string]any{"type": "string"},
					"wikilink":         map[string]any{"type": "string"},
					"include_outgoing": map[string]any{"type": "boolean"},
				},
				"additionalProperties": false,
			},
		},
		{
			Name:        ToolVaultOutline,
			Description: "Inspect a compact directory tree, top tags, and recent notes of a mounted local vault without reading full files.",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"vault":       map[string]any{"type": "string"},
					"path_prefix": map[string]any{"type": "string"},
					"max_depth":   map[string]any{"type": "integer", "minimum": 1, "maximum": 5},
				},
				"additionalProperties": false,
			},
		},
	}
}

func appendInboxMCPTool() mcpToolSpec {
	return mcpToolSpec{
		Name:        ToolVaultAppendInbox,
		Description: "Append or create a Markdown note strictly inside a vault's user-authorized writable inbox folder (append_inbox mode only). Refuses read_only vaults and paths outside the authorized inbox.",
		InputSchema: map[string]any{
			"type":     "object",
			"required": []string{"vault", "relative_path", "content"},
			"properties": map[string]any{
				"vault":         map[string]any{"type": "string", "description": "Target vault ID or name (must be authorized for append_inbox)."},
				"relative_path": map[string]any{"type": "string", "description": "Relative .md path inside the authorized inbox subfolder."},
				"content":       map[string]any{"type": "string", "description": "Markdown text to write or append."},
				"mode":          map[string]any{"type": "string", "enum": []string{"append", "create_only"}},
				"heading":       map[string]any{"type": "string", "description": "Optional level-2 heading to prepend before the appended content."},
			},
			"additionalProperties": false,
		},
	}
}

type vaultMCPServer struct {
	service    *Service
	allowedIDs []string
	tools      []mcpToolSpec
	path       string
	url        string
	server     *http.Server
	ctx        context.Context
	cancel     context.CancelFunc
	ready      chan struct{}
	closeOnce  sync.Once
}

// BindOperation attaches a per-operation loopback MCP server ("vault") to set
// ONLY for vaults explicitly attached to the Helper and verified in the host registry.
// When no authorized vaults exist for this operation, it is a no-op (zero tool overhead).
func (s *Service) BindOperation(
	ctx context.Context,
	tenantID, ownerActorID string,
	requestedVaultIDs []string,
	set *proxy.Set,
) error {
	if s == nil || set == nil || len(requestedVaultIDs) == 0 {
		return nil
	}
	authorized := s.IntersectAuthorizedVaults(tenantID, ownerActorID, requestedVaultIDs)
	if len(authorized) == 0 {
		return nil
	}
	allowedIDs := make([]string, len(authorized))
	hasWritable := false
	for i, v := range authorized {
		allowedIDs[i] = v.VaultID
		if v.AccessMode == AccessAppendInbox && v.WritableSubpath != "" {
			hasWritable = true
		}
	}
	tools := readOnlyMCPTools()
	if hasWritable {
		tools = append(tools, appendInboxMCPTool())
	}

	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return err
	}
	srvCtx, cancel := context.WithCancel(ctx)
	srv := &vaultMCPServer{
		service:    s,
		allowedIDs: allowedIDs,
		tools:      tools,
		path:       "/mcp/" + rand.Text(),
		ctx:        srvCtx,
		cancel:     cancel,
		ready:      make(chan struct{}),
	}
	srv.url = "http://" + listener.Addr().String() + srv.path
	srv.server = &http.Server{
		Handler:           http.HandlerFunc(srv.handle),
		ReadHeaderTimeout: 5 * time.Second,
	}
	close(srv.ready)
	go func() { _ = srv.server.Serve(listener) }()

	toolNames := make([]string, len(tools))
	for i, t := range tools {
		toolNames[i] = t.Name
	}
	if err := set.AddLocal(proxy.LocalBinding{
		Name:      "vault",
		URL:       srv.url,
		ToolNames: toolNames,
		WaitReady: func(waitCtx context.Context) error {
			select {
			case <-srv.ready:
				return nil
			case <-waitCtx.Done():
				return waitCtx.Err()
			}
		},
		Close: srv.close,
		Allowed: func(tool string, _ json.RawMessage) bool {
			// Read-only vault tools operate exclusively on user-mounted vaults
			// with kernel-enforced os.OpenRoot containment; allow without noisy
			// confirmation prompts. Controlled writes remain reviewable/scoped.
			return tool == ToolVaultSearch || tool == ToolVaultRead || tool == ToolVaultBacklinks || tool == ToolVaultOutline
		},
	}); err != nil {
		_ = srv.close()
		return err
	}
	return nil
}

func (m *vaultMCPServer) close() error {
	var closeErr error
	m.closeOnce.Do(func() {
		m.cancel()
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		closeErr = m.server.Shutdown(shutdownCtx)
	})
	return closeErr
}

func (m *vaultMCPServer) handle(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if r.URL.EscapedPath() != m.path || r.Header.Get("Origin") != "" {
		http.Error(w, "Invalid local vault tool authority", http.StatusForbidden)
		return
	}
	if r.Method != http.MethodPost {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	if m.ctx.Err() != nil {
		http.Error(w, "Operation is no longer active", http.StatusGone)
		return
	}
	if r.Body == nil {
		http.Error(w, "Invalid MCP request", http.StatusBadRequest)
		return
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, 1024*1024+1))
	if err != nil {
		http.Error(w, "Invalid MCP request", http.StatusBadRequest)
		return
	}
	if len(body) > 1024*1024 {
		http.Error(w, "MCP request exceeds size limit", http.StatusRequestEntityTooLarge)
		return
	}
	var req struct {
		JSONRPC string          `json:"jsonrpc"`
		ID      json.RawMessage `json:"id"`
		Method  string          `json:"method"`
		Params  json.RawMessage `json:"params"`
	}
	if json.Unmarshal(body, &req) != nil || req.JSONRPC != "2.0" {
		http.Error(w, "Invalid MCP envelope", http.StatusBadRequest)
		return
	}
	trimmedID := bytes.TrimSpace(req.ID)
	// Per JSON-RPC 2.0 section 4, omitted "id" is always a notification (HTTP 202).
	// Also tolerate MCP clients sending explicit "id": null strictly on notifications/* methods,
	// while still dispatching regular requests (e.g. tools/list) with explicit "id": null normally.
	if len(trimmedID) == 0 || (bytes.Equal(trimmedID, []byte("null")) && strings.HasPrefix(req.Method, "notifications/")) {
		w.WriteHeader(http.StatusAccepted)
		return
	}

	var result any
	var rpcErr error
	rpcErrCode := -32602
	switch req.Method {
	case "initialize":
		result = map[string]any{
			"protocolVersion": "2025-03-26",
			"capabilities":    map[string]any{"tools": map[string]any{"listChanged": false}},
			"serverInfo":      map[string]string{"name": "linger-local-vault", "version": mcptransport.ReleaseVersion},
		}
	case "ping":
		result = map[string]any{}
	case "tools/list":
		result = map[string]any{"tools": m.tools}
	case "tools/call":
		var params struct {
			Name      string          `json:"name"`
			Arguments json.RawMessage `json:"arguments"`
		}
		if json.Unmarshal(req.Params, &params) != nil {
			rpcErr = errors.New("invalid vault tool arguments")
			break
		}
		if len(params.Arguments) == 0 {
			params.Arguments = json.RawMessage(`{}`)
		}
		payload, callErr := m.dispatchTool(r.Context(), params.Name, params.Arguments)
		if callErr != nil {
			errText := "[" + ErrCodeInternal + "] Local vault operation failed."
			var ve *VaultError
			if errors.As(callErr, &ve) {
				errText = fmt.Sprintf("[%s] %s", ve.Code, ve.Message)
			}
			result = map[string]any{
				"isError": true,
				"content": []map[string]any{{"type": "text", "text": errText}},
			}
		} else {
			encoded, _ := json.Marshal(payload)
			result = map[string]any{
				"content": []map[string]any{{"type": "text", "text": string(encoded)}},
			}
		}
	default:
		rpcErrCode = -32601
		rpcErr = fmt.Errorf("unsupported MCP method: %s", req.Method)
	}

	w.Header().Set("Content-Type", "application/json")
	if rpcErr != nil {
		_ = json.NewEncoder(w).Encode(map[string]any{
			"jsonrpc": "2.0",
			"id":      req.ID,
			"error":   map[string]any{"code": rpcErrCode, "message": rpcErr.Error()},
		})
		return
	}
	_ = json.NewEncoder(w).Encode(map[string]any{
		"jsonrpc": "2.0",
		"id":      req.ID,
		"result":  result,
	})
}

func decodeStrictToolArgs(raw json.RawMessage, dst any) error {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return nil
	}
	dec := json.NewDecoder(bytes.NewReader(trimmed))
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		return err
	}
	var extra any
	if err := dec.Decode(&extra); err != io.EOF {
		return errors.New("unexpected trailing JSON data")
	}
	return nil
}

func (m *vaultMCPServer) dispatchTool(ctx context.Context, name string, rawArgs json.RawMessage) (any, error) {
	if strings.TrimSpace(name) == "" {
		return nil, newVaultError(ErrCodeInvalidInput, "Tool name is required.", http.StatusBadRequest)
	}
	allowedTool := false
	for _, t := range m.tools {
		if t.Name == name {
			allowedTool = true
			break
		}
	}
	if !allowedTool {
		return nil, newVaultError(ErrCodeReadOnly, fmt.Sprintf("Tool %q is not authorized for this operation.", name), http.StatusForbidden)
	}

	switch name {
	case ToolVaultSearch:
		var args SearchRequest
		if err := decodeStrictToolArgs(rawArgs, &args); err != nil {
			return nil, newVaultError(ErrCodeInvalidInput, "Invalid vault_search arguments.", http.StatusBadRequest)
		}
		return m.service.Search(ctx, args, m.allowedIDs)
	case ToolVaultRead:
		var args ReadRequest
		if err := decodeStrictToolArgs(rawArgs, &args); err != nil {
			return nil, newVaultError(ErrCodeInvalidInput, "Invalid vault_read arguments.", http.StatusBadRequest)
		}
		return m.service.Read(ctx, args, m.allowedIDs)
	case ToolVaultBacklinks:
		var args BacklinksRequest
		if err := decodeStrictToolArgs(rawArgs, &args); err != nil {
			return nil, newVaultError(ErrCodeInvalidInput, "Invalid vault_backlinks arguments.", http.StatusBadRequest)
		}
		return m.service.Backlinks(ctx, args, m.allowedIDs)
	case ToolVaultOutline:
		var args OutlineRequest
		if err := decodeStrictToolArgs(rawArgs, &args); err != nil {
			return nil, newVaultError(ErrCodeInvalidInput, "Invalid vault_outline arguments.", http.StatusBadRequest)
		}
		return m.service.Outline(ctx, args, m.allowedIDs)
	case ToolVaultAppendInbox:
		var args AppendInboxRequest
		if err := decodeStrictToolArgs(rawArgs, &args); err != nil {
			return nil, newVaultError(ErrCodeInvalidInput, "Invalid vault_append_inbox arguments.", http.StatusBadRequest)
		}
		return m.service.AppendInbox(ctx, args, m.allowedIDs)
	default:
		return nil, newVaultError(ErrCodeInvalidInput, fmt.Sprintf("Unknown vault tool: %s", name), http.StatusBadRequest)
	}
}

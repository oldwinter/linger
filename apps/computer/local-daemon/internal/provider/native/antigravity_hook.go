package native

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

// AntigravityHookTimeout bounds one managed Antigravity hook invocation in
// hooks.json and in the forwarding subcommand.
const AntigravityHookTimeout = 15 * time.Second

const (
	maxAntigravityHookBytes                = 1 << 20
	antigravityHookDenyToolsArg            = "--deny-tools"
	antigravityHookDenyToolsAllowFinishArg = "--deny-tools-allow-finish"
	antigravityDefaultPreToolUseMatcher    = "run_command"
	antigravityReadOnlyPreToolUseMatcher   = "*"
)

// antigravityHookClientTimeout bounds the HTTP forwarding call made by
// AntigravityRunHook. Tests lower it to verify fail-closed timeout behavior.
var antigravityHookClientTimeout = AntigravityHookTimeout - 2*time.Second

// AntigravityHookToolCall holds the tool call details Antigravity passes to
// PreToolUse hooks.
type AntigravityHookToolCall struct {
	ID   string         `json:"id,omitempty"`
	Name string         `json:"name,omitempty"`
	Args map[string]any `json:"args,omitempty"`
}

// AntigravityHookRequest holds the fields Antigravity passes on stdin to
// PreInvocation, PreToolUse, and Stop hooks that the Daemon consumes.
type AntigravityHookRequest struct {
	HookEventName      string                   `json:"hookEventName"`
	ConversationID     string                   `json:"conversationId"`
	InvocationNum      int                      `json:"invocationNum"`
	ExecutionNum       int                      `json:"executionNum"`
	FullyIdle          *bool                    `json:"fullyIdle,omitempty"`
	TranscriptPath     string                   `json:"transcriptPath,omitempty"`
	InitialNumSteps    *int                     `json:"initialNumSteps,omitempty"`
	TerminationReason  string                   `json:"terminationReason,omitempty"`
	Error              string                   `json:"error,omitempty"`
	ContinuationActive bool                     `json:"continuationActive,omitempty"`
	ToolCall           *AntigravityHookToolCall `json:"toolCall,omitempty"`
}

// AntigravityInjectStep injects one step before Antigravity's next model
// invocation.
type AntigravityInjectStep struct {
	UserMessage string `json:"userMessage,omitempty"`
}

// AntigravityHookResponse is the JSON payload returned to Antigravity on stdout.
type AntigravityHookResponse struct {
	Decision    string                  `json:"decision,omitempty"`
	Reason      string                  `json:"reason,omitempty"`
	InjectSteps []AntigravityInjectStep `json:"injectSteps,omitempty"`
}

// AntigravityHookHandler handles one hook callback for a registered ACP session.
type AntigravityHookHandler func(context.Context, AntigravityHookRequest) AntigravityHookResponse

// AntigravityHookEndpoint hosts the Daemon-wide loopback callback server and
// managed .agents/hooks.json directory passed to `agy acp --add-dir`.
type AntigravityHookEndpoint struct {
	dir        string
	removeRoot func() error
	url        string
	listener   net.Listener
	server     *http.Server
	mu         sync.Mutex
	handlers   map[string]*antigravityHookRegistration
}

type antigravityHookRegistration struct {
	handler AntigravityHookHandler
}

var (
	antigravitySharedHookMu         sync.Mutex
	antigravitySharedHookInit       bool
	antigravitySharedHookEndpoint   *AntigravityHookEndpoint
	antigravitySharedHookErr        error
	antigravityReadOnlyHookInit     bool
	antigravityReadOnlyHookEndpoint *AntigravityHookEndpoint
	antigravityReadOnlyHookErr      error
	antigravityHookTempBase         string
)

// ConfigureAntigravityHookTempBase sets the private Daemon operation-tmp base
// directory used when creating the shared Antigravity hook endpoint directory.
func ConfigureAntigravityHookTempBase(baseDir string) {
	antigravitySharedHookMu.Lock()
	antigravityHookTempBase = baseDir
	antigravitySharedHookMu.Unlock()
}

// AntigravitySharedHookEndpoint starts the Daemon-wide Antigravity hook
// endpoint on first use: loopback only, on a random port under a secret path,
// paired with one stable managed hooks directory for resident `agy` reuse.
func AntigravitySharedHookEndpoint() (*AntigravityHookEndpoint, error) {
	antigravitySharedHookMu.Lock()
	defer antigravitySharedHookMu.Unlock()
	if !antigravitySharedHookInit {
		exe, err := os.Executable()
		if err != nil {
			antigravitySharedHookErr = fmt.Errorf("locate Daemon executable for Antigravity hooks: %w", err)
		} else {
			antigravitySharedHookEndpoint, antigravitySharedHookErr = newAntigravityHookEndpointWithMatcher(exe, antigravityHookTempBase, antigravityDefaultPreToolUseMatcher)
		}
		antigravitySharedHookInit = true
	}
	return antigravitySharedHookEndpoint, antigravitySharedHookErr
}

// AntigravityReadOnlySweepHookEndpoint starts the Daemon-wide Antigravity hook
// endpoint dedicated to PolicyModeReadOnlySweep runs, matching all tools (`*`)
// across every platform including Windows.
func AntigravityReadOnlySweepHookEndpoint() (*AntigravityHookEndpoint, error) {
	antigravitySharedHookMu.Lock()
	defer antigravitySharedHookMu.Unlock()
	if !antigravityReadOnlyHookInit {
		exe, err := os.Executable()
		if err != nil {
			antigravityReadOnlyHookErr = fmt.Errorf("locate Daemon executable for Antigravity read-only sweep hooks: %w", err)
		} else {
			antigravityReadOnlyHookEndpoint, antigravityReadOnlyHookErr = newAntigravityHookEndpointWithMatcher(exe, antigravityHookTempBase, antigravityReadOnlyPreToolUseMatcher)
		}
		antigravityReadOnlyHookInit = true
	}
	return antigravityReadOnlyHookEndpoint, antigravityReadOnlyHookErr
}

// CloseAntigravitySharedHookEndpoint closes the Daemon-wide Antigravity hook
// servers (both default and read-only sweep) and removes their managed hooks
// directories so shutdown leaves no orphaned temp directory.
func CloseAntigravitySharedHookEndpoint() error {
	antigravitySharedHookMu.Lock()
	ep := antigravitySharedHookEndpoint
	antigravitySharedHookEndpoint = nil
	antigravitySharedHookErr = nil
	antigravitySharedHookInit = false
	roEP := antigravityReadOnlyHookEndpoint
	antigravityReadOnlyHookEndpoint = nil
	antigravityReadOnlyHookErr = nil
	antigravityReadOnlyHookInit = false
	antigravitySharedHookMu.Unlock()
	var err error
	if ep != nil {
		err = errors.Join(err, ep.Close())
	}
	if roEP != nil {
		err = errors.Join(err, roEP.Close())
	}
	return err
}

func newAntigravityHookEndpoint(daemonExecutable, baseDir string) (*AntigravityHookEndpoint, error) {
	return newAntigravityHookEndpointWithMatcher(daemonExecutable, baseDir, antigravityDefaultPreToolUseMatcher)
}

func newAntigravityHookEndpointWithMatcher(daemonExecutable, baseDir, preToolUseMatcher string) (*AntigravityHookEndpoint, error) {
	if strings.TrimSpace(daemonExecutable) == "" {
		return nil, errors.New("Daemon executable path is required for Antigravity hooks")
	}
	var secret [24]byte
	if _, err := rand.Read(secret[:]); err != nil {
		return nil, err
	}
	root, removeRoot, err := localworkspace.PrivateTempRoot(baseDir, "linger-agy-hooks-")
	if err != nil {
		return nil, err
	}
	dir := filepath.Join(root, "hooks")
	cleanupDir := func() {
		unlockAntigravityHookDir(dir)
		_ = removeRoot()
	}
	if err := privatefs.EnsureDir(dir); err != nil {
		cleanupDir()
		return nil, err
	}
	if resolved, err := filepath.EvalSymlinks(dir); err == nil && resolved != "" {
		dir = resolved
	}
	agentsDir := filepath.Join(dir, ".agents")
	if err := privatefs.EnsureDir(agentsDir); err != nil {
		cleanupDir()
		return nil, err
	}
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		cleanupDir()
		return nil, err
	}
	token := hex.EncodeToString(secret[:])
	path := "/antigravity-hook/" + token
	url := "http://" + listener.Addr().String() + path
	endpoint := &AntigravityHookEndpoint{
		dir:        dir,
		removeRoot: removeRoot,
		url:        url,
		listener:   listener,
		handlers:   map[string]*antigravityHookRegistration{},
	}
	hooksFile := filepath.Join(agentsDir, "hooks.json")
	if err := writeAntigravityHooksFile(hooksFile, daemonExecutable, url, preToolUseMatcher); err != nil {
		_ = listener.Close()
		cleanupDir()
		return nil, err
	}
	if err := sealAntigravityHookDir(dir, agentsDir, hooksFile); err != nil {
		_ = listener.Close()
		cleanupDir()
		return nil, err
	}
	mux := http.NewServeMux()
	mux.HandleFunc("POST "+path, endpoint.serve)
	server := &http.Server{Handler: mux, ReadHeaderTimeout: 10 * time.Second}
	endpoint.server = server
	go func() { _ = server.Serve(listener) }()
	return endpoint, nil
}

// Dir returns the managed directory containing `.agents/hooks.json`.
func (e *AntigravityHookEndpoint) Dir() string {
	return e.dir
}

// URL returns the loopback HTTP callback URL for hook tests and config.
func (e *AntigravityHookEndpoint) URL() string {
	return e.url
}

// Close shuts down the HTTP server and removes the managed hooks directory.
func (e *AntigravityHookEndpoint) Close() error {
	var err error
	if e.server != nil {
		err = e.server.Close()
	}
	if e.dir != "" {
		unlockAntigravityHookDir(e.dir)
		if e.removeRoot != nil {
			err = errors.Join(err, e.removeRoot())
		} else {
			err = errors.Join(err, os.RemoveAll(e.dir))
		}
	}
	return err
}

// Register routes hooks carrying sessionID to handler until the returned
// unregister function runs.
func (e *AntigravityHookEndpoint) Register(sessionID string, handler AntigravityHookHandler) func() {
	if e == nil || sessionID == "" || handler == nil {
		return func() {}
	}
	entry := &antigravityHookRegistration{handler: handler}
	e.mu.Lock()
	e.handlers[sessionID] = entry
	e.mu.Unlock()
	return func() {
		e.mu.Lock()
		if e.handlers[sessionID] == entry {
			delete(e.handlers, sessionID)
		}
		e.mu.Unlock()
	}
}

func writeAntigravityHookFallback(w io.Writer, hookEventName, reason string) {
	// PreToolUse is a security enforcement gate and must always fail closed.
	if hookEventName == "PreToolUse" {
		if strings.TrimSpace(reason) == "" {
			reason = "PreToolUse hook failed closed"
		}
		encoded, err := json.Marshal(AntigravityHookResponse{
			Decision: "deny",
			Reason:   reason,
		})
		if err != nil {
			_, _ = io.WriteString(w, `{"decision":"deny","reason":"PreToolUse hook failed closed"}`)
			return
		}
		_, _ = w.Write(encoded)
		return
	}
	_, _ = io.WriteString(w, "{}")
}

func (e *AntigravityHookEndpoint) serve(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	raw, readErr := io.ReadAll(io.LimitReader(r.Body, maxAntigravityHookBytes+1))
	var req AntigravityHookRequest
	var decodeErr error
	if readErr != nil || len(raw) > maxAntigravityHookBytes {
		decodeErr = errors.New("hook request body exceeds limit")
	} else {
		decodeErr = json.Unmarshal(raw, &req)
		if decodeErr != nil {
			var meta struct {
				HookEventName string `json:"hookEventName"`
			}
			_ = json.Unmarshal(raw, &meta)
			req.HookEventName = meta.HookEventName
		}
	}
	if req.HookEventName == "" {
		req.HookEventName = r.URL.Query().Get("event")
	}
	if decodeErr != nil || req.ConversationID == "" {
		slog.Warn("antigravity.hook.invalid", "error", decodeErr, "has_conversation_id", req.ConversationID != "")
		writeAntigravityHookFallback(w, req.HookEventName, "PreToolUse hook request is invalid or exceeds size limit")
		return
	}
	e.mu.Lock()
	entry := e.handlers[req.ConversationID]
	e.mu.Unlock()
	if entry == nil {
		slog.Warn("antigravity.hook.unmatched", "hook_event_name", req.HookEventName, "conversation_id", req.ConversationID)
		writeAntigravityHookFallback(w, req.HookEventName, "PreToolUse hook session is not registered")
		return
	}
	resp := entry.handler(r.Context(), req)
	if req.HookEventName == "PreToolUse" && resp.Decision != "allow" && resp.Decision != "deny" {
		resp.Decision = "deny"
		if strings.TrimSpace(resp.Reason) == "" {
			resp.Reason = "PreToolUse handler returned no explicit allow decision"
		}
	}
	encoded, err := json.Marshal(resp)
	if err != nil || len(encoded) == 0 {
		writeAntigravityHookFallback(w, req.HookEventName, "PreToolUse hook response encoding failed")
		return
	}
	_, _ = w.Write(encoded)
}

func writeAntigravityHooksFile(path, daemonExecutable, endpointURL, preToolUseMatcher string) error {
	doc := antigravityHooksDocumentForMatcher(runtime.GOOS, daemonExecutable, endpointURL, preToolUseMatcher)
	encoded, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return err
	}
	return privatefs.WriteFile(path, append(encoded, '\n'), true)
}

func antigravityHooksDocumentForMatcher(goos, daemonExecutable, endpointURL, preToolUseMatcher string) map[string]any {
	cmd := antigravityHookCommandForOS(goos, daemonExecutable, endpointURL)
	timeoutSeconds := int(AntigravityHookTimeout / time.Second)
	handler := []any{map[string]any{
		"type":    "command",
		"command": cmd,
		"timeout": timeoutSeconds,
	}}
	if strings.TrimSpace(preToolUseMatcher) == "" {
		preToolUseMatcher = antigravityDefaultPreToolUseMatcher
	}
	preToolUseCmd := antigravityHookCommandForOS(goos, daemonExecutable, endpointURL+"?event=PreToolUse")
	group := map[string]any{
		"PreInvocation": handler,
		"Stop":          handler,
		"PreToolUse": []any{
			map[string]any{
				"matcher": preToolUseMatcher,
				"hooks": []any{map[string]any{
					"type":    "command",
					"command": preToolUseCmd,
					"timeout": timeoutSeconds,
				}},
			},
		},
	}
	return map[string]any{
		"linger-steer": group,
	}
}

func antigravityHookURLIsPreToolUse(rawURL string) bool {
	parsed, err := url.Parse(rawURL)
	return err == nil && parsed.Query().Get("event") == "PreToolUse"
}

func antigravityHookCommand(daemonExecutable, endpointURL string) string {
	return antigravityHookCommandForOS(runtime.GOOS, daemonExecutable, endpointURL)
}

func antigravityHookCommandForOS(goos, daemonExecutable, endpointURL string) string {
	if goos == "windows" {
		quotedExe := quoteAntigravityHookArgForOS(goos, daemonExecutable)
		if !strings.ContainsAny(daemonExecutable, "&<>()@^|") {
			// The loopback endpoint URL contains only safe characters, so leaving it
			// unquoted keeps a 2-quote command that both `cmd /c` and `cmd /d /s /c`
			// execute without stripping quotes around spaces in daemonExecutable.
			return quotedExe + " antigravity-hook " + endpointURL
		}
		// cmd /c strips the leading and trailing quotes when quoted text contains
		// special characters (&<>()@^|), so wrap the whole command in outer quotes.
		return `"` + quotedExe + " antigravity-hook " + quoteAntigravityHookArgForOS(goos, endpointURL) + `"`
	}
	return quoteAntigravityHookArgForOS(goos, daemonExecutable) + " antigravity-hook " + quoteAntigravityHookArgForOS(goos, endpointURL)
}

func quoteAntigravityHookArgForOS(goos, value string) string {
	if goos == "windows" {
		return `"` + strings.ReplaceAll(value, `"`, `\"`) + `"`
	}
	return "'" + strings.ReplaceAll(value, "'", `'\''`) + "'"
}

// AntigravityRunHook is the `antigravity-hook` subcommand invoked by `agy`: it
// forwards hook stdin to endpointURL and writes the JSON response to stdout,
// denies every tool call when invoked with `--deny-tools`, or allows only the
// structured-output `finish` tool while denying all others when invoked with
// `--deny-tools-allow-finish`. Any PreToolUse failure fails closed with
// `{"decision":"deny",...}\n`; non-tool lifecycle hooks (PreInvocation, Stop)
// fall back to `{}\n` with exit status 0 so turns are not wedged.
func AntigravityRunHook(stdin io.Reader, stdout, _ io.Writer, endpointURL string) int {
	if endpointURL == antigravityHookDenyToolsArg {
		_, _ = io.Copy(io.Discard, io.LimitReader(stdin, maxAntigravityHookBytes))
		_, _ = io.WriteString(stdout, `{"decision":"deny","reason":"Tools are disabled for this model invocation."}`+"\n")
		return 0
	}
	if endpointURL == antigravityHookDenyToolsAllowFinishArg {
		input, readErr := io.ReadAll(io.LimitReader(stdin, maxAntigravityHookBytes+1))
		if readErr == nil && len(input) <= maxAntigravityHookBytes {
			var req AntigravityHookRequest
			if json.Unmarshal(input, &req) == nil && req.ToolCall != nil && strings.EqualFold(strings.TrimSpace(req.ToolCall.Name), "finish") {
				_, _ = io.WriteString(stdout, `{"decision":"allow"}`+"\n")
				return 0
			}
		}
		_, _ = io.WriteString(stdout, `{"decision":"deny","reason":"Tools are disabled for this model invocation."}`+"\n")
		return 0
	}
	input, readErr := io.ReadAll(io.LimitReader(stdin, maxAntigravityHookBytes+1))
	isPreToolUse := antigravityHookURLIsPreToolUse(endpointURL)
	if !isPreToolUse && readErr == nil && len(input) <= maxAntigravityHookBytes {
		var meta struct {
			HookEventName string `json:"hookEventName"`
		}
		if json.Unmarshal(input, &meta) == nil && meta.HookEventName == "PreToolUse" {
			isPreToolUse = true
		}
	}
	fallback := func(reason string) int {
		if isPreToolUse {
			writeAntigravityHookFallback(stdout, "PreToolUse", reason)
			_, _ = io.WriteString(stdout, "\n")
			return 0
		}
		_, _ = io.WriteString(stdout, "{}\n")
		return 0
	}
	if readErr != nil || len(input) > maxAntigravityHookBytes {
		return fallback("PreToolUse hook input unreadable or exceeds size limit")
	}
	if !strings.HasPrefix(endpointURL, "http://127.0.0.1:") {
		return fallback("PreToolUse hook endpoint must be loopback")
	}
	timeout := antigravityHookClientTimeout
	if timeout <= 0 {
		timeout = AntigravityHookTimeout - 2*time.Second
	}
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpointURL, bytes.NewReader(input))
	if err != nil {
		return fallback("PreToolUse hook request construction failed")
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return fallback("PreToolUse hook endpoint unreachable or timed out")
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxAntigravityHookBytes))
	if err != nil || resp.StatusCode != http.StatusOK || !json.Valid(bytes.TrimSpace(body)) {
		return fallback("PreToolUse hook endpoint returned non-OK or invalid JSON")
	}
	trimmed := bytes.TrimSpace(body)
	if len(trimmed) == 0 {
		return fallback("PreToolUse hook endpoint returned empty response")
	}
	if isPreToolUse {
		var parsed AntigravityHookResponse
		if json.Unmarshal(trimmed, &parsed) != nil || (parsed.Decision != "allow" && parsed.Decision != "deny") {
			return fallback("PreToolUse hook response lacked an explicit allow/deny decision")
		}
	}
	_, _ = stdout.Write(append(trimmed, '\n'))
	return 0
}

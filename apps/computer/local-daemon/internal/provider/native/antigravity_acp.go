package native

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"unicode"
	"unicode/utf8"

	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

// Antigravity speaks the Agent Client Protocol (ACP): JSON-RPC 2.0, one
// object per line, over the stdio of `agy acp`.
const (
	acpProtocolVersion = 1
	// acpAuthRequired is the error code ACP reserves for a request that needs
	// the client to authenticate first.
	acpAuthRequired = -32000
	// acpResourceNotFound is the JSON-RPC / ACP server error code used when a
	// requested session or resource does not exist.
	acpResourceNotFound = -32002
	// acpInvalidParams is the JSON-RPC invalid-params error code Antigravity
	// returns when a requested model or thinking level is unknown or rejected.
	acpInvalidParams = -32602
	// acpMethodNotFound is the JSON-RPC method-not-found error code returned
	// when an ACP server does not implement an optional method such as
	// session/load or session/resume.
	acpMethodNotFound = -32601
	// defaultACPLabel identifies Antigravity when an ACP connection or error
	// does not carry a BYOR provider display name.
	defaultACPLabel = "Antigravity"
)

var (
	errACPClosed               = errors.New("Antigravity ACP stream closed")
	errACPProtocolIncompatible = errors.New("ACP protocol version is unsupported")
)

type acpClosedError struct {
	label string
}

func (e acpClosedError) Error() string {
	label := strings.TrimSpace(e.label)
	if label == "" {
		label = defaultACPLabel
	}
	return label + " ACP stream closed"
}

func (e acpClosedError) Is(target error) bool {
	return target == errACPClosed
}

// acpError is a JSON-RPC error object.
type acpError struct {
	Code    int             `json:"code"`
	Message string          `json:"message"`
	Data    json.RawMessage `json:"data,omitempty"`
	label   string
}

func (e *acpError) providerLabel() string {
	if e != nil {
		if label := strings.TrimSpace(e.label); label != "" {
			return label
		}
	}
	return defaultACPLabel
}

func (e *acpError) Error() string {
	return fmt.Sprintf("%s ACP error %d: %s", e.providerLabel(), e.Code, e.Message)
}

// acpErrorFailure maps a JSON-RPC error returned by Antigravity ACP to a
// structured failure code and diagnostics without inspecting prose messages.
func acpErrorFailure(err error) (string, RuntimeFailureDiagnostics) {
	if acpNeedsAuth(err) {
		return "authentication_required", RuntimeFailureDiagnostics{}
	}
	var rpc *acpError
	if !errors.As(err, &rpc) {
		return "", RuntimeFailureDiagnostics{}
	}
	apiErr, ok := decodeAPIErrorData(rpc.Data)
	if !ok {
		return "", RuntimeFailureDiagnostics{}
	}
	return ClassifyStructuredAPIError(apiErr)
}

// acpFrame is the union of the request, response and notification fields.
type acpFrame struct {
	ID     json.RawMessage `json:"id,omitempty"`
	Method string          `json:"method,omitempty"`
	Params json.RawMessage `json:"params,omitempty"`
	Result json.RawMessage `json:"result,omitempty"`
	Error  *acpError       `json:"error,omitempty"`
}

// acpConn is one ACP client connection. Responses go to the call that sent
// the request; notifications and agent requests go to handle, in stream
// order, on the reader goroutine.
type acpConn struct {
	writer io.Writer
	handle func(acpFrame)
	label  string

	// Authentication belongs to the ACP connection, including prewarmed sessions.
	apiKeySelected atomic.Bool

	writeMu      sync.Mutex
	mu           sync.Mutex
	nextID       int64
	pending      map[string]func(acpFrame)
	closed       chan struct{}
	readErr      error
	nonJSONMu    sync.Mutex
	nonJSONLines []string
}

func newACPConn(writer io.Writer, handle func(acpFrame)) *acpConn {
	return newACPConnWithLabel(writer, handle, defaultACPLabel)
}

func newACPConnWithLabel(writer io.Writer, handle func(acpFrame), label string) *acpConn {
	label = strings.TrimSpace(label)
	if label == "" {
		label = defaultACPLabel
	}
	return &acpConn{
		writer:  writer,
		handle:  handle,
		label:   label,
		pending: map[string]func(acpFrame){},
		closed:  make(chan struct{}),
	}
}

func (c *acpConn) providerLabel() string {
	if c != nil {
		if label := strings.TrimSpace(c.label); label != "" {
			return label
		}
	}
	return defaultACPLabel
}

func (c *acpConn) closedError() error {
	label := c.providerLabel()
	if label == defaultACPLabel {
		return errACPClosed
	}
	return acpClosedError{label: label}
}

func (c *acpConn) labelError(err *acpError) *acpError {
	if err == nil {
		return nil
	}
	label := c.providerLabel()
	if err.label == label {
		return err
	}
	copied := *err
	copied.label = label
	return &copied
}

// serve reads frames until the stream ends. It returns after closed is
// closed, so a pending call never waits on a dead stream.
func (c *acpConn) serve(reader io.Reader) {
	defer close(c.closed)
	scanner := newFrameScanner(reader)
	for scanner.Scan() {
		rawLine := scanner.Bytes()
		var frame acpFrame
		if json.Unmarshal(rawLine, &frame) != nil {
			c.recordNonJSONLine(rawLine)
			continue
		}
		if frame.Error != nil {
			frame.Error = c.labelError(frame.Error)
		}
		if frame.Method == "" && len(frame.ID) > 0 {
			c.mu.Lock()
			deliver := c.pending[string(frame.ID)]
			delete(c.pending, string(frame.ID))
			c.mu.Unlock()
			if deliver != nil {
				deliver(frame)
			}
			continue
		}
		if frame.Method != "" && c.handle != nil {
			c.handle(frame)
		}
	}
	c.readErr = scanner.Err()
}

func (c *acpConn) recordNonJSONLine(raw []byte) {
	line := strings.TrimSpace(string(raw))
	if line == "" {
		return
	}
	c.nonJSONMu.Lock()
	defer c.nonJSONMu.Unlock()
	if len(c.nonJSONLines) >= 5 {
		return
	}
	if len(line) > 200 {
		line = line[:200] + "..."
	}
	c.nonJSONLines = append(c.nonJSONLines, line)
}

func (c *acpConn) nonJSONStdoutSample() string {
	if c == nil {
		return ""
	}
	c.nonJSONMu.Lock()
	defer c.nonJSONMu.Unlock()
	if len(c.nonJSONLines) == 0 {
		return ""
	}
	return strings.Join(c.nonJSONLines, " | ")
}

func (c *acpConn) write(value any) error {
	var encoded bytes.Buffer
	encoder := json.NewEncoder(&encoded)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(value); err != nil {
		return err
	}
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	_, err := c.writer.Write(encoded.Bytes())
	return err
}

// call sends one request and waits for its response. A JSON-RPC error is
// returned as *acpError.
func (c *acpConn) call(ctx context.Context, method string, params any) (json.RawMessage, error) {
	reply, release, err := c.sendRequest(method, params)
	if err != nil {
		return nil, err
	}
	return c.awaitReply(ctx, reply, release)
}

// sendRequestCallback writes one request synchronously and invokes deliver on
// the reader goroutine in strict wire order before c.closed closes. deliver
// must never block.
func (c *acpConn) sendRequestCallback(method string, params any, deliver func(acpFrame)) (func(), error) {
	c.mu.Lock()
	c.nextID++
	id := strconv.FormatInt(c.nextID, 10)
	c.pending[id] = deliver
	c.mu.Unlock()
	release := func() {
		c.mu.Lock()
		delete(c.pending, id)
		c.mu.Unlock()
	}
	if err := c.write(map[string]any{"jsonrpc": "2.0", "id": json.RawMessage(id), "method": method, "params": params}); err != nil {
		release()
		return func() {}, err
	}
	return release, nil
}

// sendRequest writes one request synchronously and returns its single-reply
// channel plus a cleanup callback to unregister it.
func (c *acpConn) sendRequest(method string, params any) (<-chan acpFrame, func(), error) {
	reply := make(chan acpFrame, 1)
	release, err := c.sendRequestCallback(method, params, func(frame acpFrame) {
		reply <- frame
	})
	if err != nil {
		return nil, func() {}, err
	}
	return reply, release, nil
}

func (c *acpConn) awaitReply(ctx context.Context, reply <-chan acpFrame, release func()) (json.RawMessage, error) {
	defer release()
	select {
	case frame := <-reply:
		if frame.Error != nil {
			return nil, c.labelError(frame.Error)
		}
		return frame.Result, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-c.closed:
		select {
		case frame := <-reply:
			if frame.Error != nil {
				return nil, c.labelError(frame.Error)
			}
			return frame.Result, nil
		default:
		}
		return nil, c.closedError()
	}
}

func (c *acpConn) notify(method string, params any) error {
	return c.write(map[string]any{"jsonrpc": "2.0", "method": method, "params": params})
}

// respond answers an agent request.
func (c *acpConn) respond(id json.RawMessage, result any) error {
	return c.write(map[string]any{"jsonrpc": "2.0", "id": id, "result": result})
}

func (c *acpConn) respondError(id json.RawMessage, code int, message string) error {
	return c.write(map[string]any{"jsonrpc": "2.0", "id": id, "error": acpError{Code: code, Message: message}})
}

// acpCapabilities records the ACP session methods the server advertises during
// initialize.
type acpCapabilities struct {
	SessionList   bool
	SessionResume bool
	AgentVersion  string
}

func (c acpCapabilities) supportsResidency() bool {
	return c.SessionList && c.SessionResume
}

func acpCapabilityPresent(raw json.RawMessage) bool {
	trimmed := bytes.TrimSpace(raw)
	return len(trimmed) > 0 && !bytes.Equal(trimmed, []byte("null")) && !bytes.Equal(trimmed, []byte("false"))
}

// acpInitialize performs the ACP handshake, checks the protocol version, and
// returns the server's advertised session capabilities.
func acpInitialize(ctx context.Context, conn *acpConn) (acpCapabilities, error) {
	raw, err := conn.call(ctx, "initialize", map[string]any{
		"protocolVersion":    acpProtocolVersion,
		"clientCapabilities": map[string]any{"fs": map[string]any{"readTextFile": false, "writeTextFile": false}, "terminal": false},
		"clientInfo":         map[string]any{"name": "linger-computer", "version": "1.0.0"},
	})
	if err != nil {
		return acpCapabilities{}, err
	}
	type sessionCapabilities struct {
		List   json.RawMessage `json:"list"`
		Resume json.RawMessage `json:"resume"`
	}
	var result struct {
		ProtocolVersion int `json:"protocolVersion"`
		AgentInfo       *struct {
			Name    string `json:"name"`
			Version string `json:"version"`
		} `json:"agentInfo"`
		AgentCapabilities *struct {
			SessionCapabilities      *sessionCapabilities `json:"sessionCapabilities"`
			SessionCapabilitiesSnake *sessionCapabilities `json:"session_capabilities"`
		} `json:"agentCapabilities"`
	}
	if json.Unmarshal(raw, &result) != nil || result.ProtocolVersion != acpProtocolVersion {
		return acpCapabilities{}, fmt.Errorf("%s %w", conn.providerLabel(), errACPProtocolIncompatible)
	}
	var caps acpCapabilities
	if result.AgentInfo != nil {
		caps.AgentVersion = strings.TrimSpace(result.AgentInfo.Version)
	}
	if result.AgentCapabilities != nil {
		sc := result.AgentCapabilities.SessionCapabilities
		if sc == nil {
			sc = result.AgentCapabilities.SessionCapabilitiesSnake
		}
		if sc != nil {
			caps.SessionList = acpCapabilityPresent(sc.List)
			caps.SessionResume = acpCapabilityPresent(sc.Resume)
		}
	}
	return caps, nil
}

// antigravityAPIKeyEnv are the variables Antigravity reads a Gemini API key
// from when the Google sign-in is absent.
var antigravityAPIKeyEnv = []string{"GEMINI_API_KEY", "GOOGLE_API_KEY"}

// acpOpenSession runs open; when Antigravity reports that it needs
// authentication and the environment carries a Gemini API key, it selects
// the API-key method once and runs open again. deferKey can retain the
// original challenge for a file probe or a cooling key.
func acpOpenSession(ctx context.Context, conn *acpConn, env map[string]string, deferKey func() bool, open func() (json.RawMessage, error)) (json.RawMessage, error) {
	raw, err := open()
	if acpNeedsAuth(err) && (deferKey == nil || !deferKey()) && conn.selectAntigravityAPIKey(ctx, env) {
		return open()
	}
	return raw, err
}

func (c *acpConn) selectAntigravityAPIKey(ctx context.Context, env map[string]string) bool {
	if !antigravityHasAPIKey(env) {
		return false
	}
	if _, err := c.call(ctx, "authenticate", map[string]any{"methodId": "gemini-api-key"}); err != nil {
		return false
	}
	c.apiKeySelected.Store(true)
	return true
}

func acpNeedsAuth(err error) bool {
	var rpc *acpError
	return errors.As(err, &rpc) && rpc.Code == acpAuthRequired
}

// acpNonRecoverableSessionHints identify real authentication, permission, or
// startup failures returned inside a JSON-RPC error so they are never
// misclassified as a stale or missing session.
var acpNonRecoverableSessionHints = []string{
	"operation not permitted",
	"permission denied",
	"access denied",
	"unauthorized",
	"unauthenticated",
	"forbidden",
	"sign in",
	"sign-in",
	"login required",
	"authentication required",
	"language server failed to start",
}

// acpSessionNotFoundHints identify JSON-RPC error messages reporting that a
// persisted ACP session is missing, expired, or unreadable (for example after
// a daemon or runtime restart).
var acpSessionNotFoundHints = []string{
	"session not found",
	"failed to read session",
	"failed to load session",
	"failed to resume session",
	"session could not be loaded",
	"session could not be resumed",
	"no such session",
	"unknown session",
	"invalid session",
	"session does not exist",
	"session expired",
	"no stored session",
	"could not find session",
}

func acpIsMethodNotFound(err error) bool {
	var rpc *acpError
	return errors.As(err, &rpc) && rpc.Code == acpMethodNotFound
}

// acpIsSessionNotFound reports whether err is an ACP RPC refusal indicating
// that a previously retained session is stale, missing, or unreadable on disk.
// Real authentication, permission, startup, transport, and structured API
// errors always return false so callers never swallow them into a new session.
func acpIsSessionNotFound(err error) bool {
	if err == nil || acpNeedsAuth(err) {
		return false
	}
	var rpc *acpError
	if !errors.As(err, &rpc) {
		return false
	}
	if code, _ := acpErrorFailure(err); code != "" {
		return false
	}
	lower := strings.ToLower(strings.TrimSpace(rpc.Message))
	for _, hint := range acpNonRecoverableSessionHints {
		if strings.Contains(lower, hint) {
			return false
		}
	}
	if rpc.Code == acpResourceNotFound {
		return true
	}
	for _, hint := range acpSessionNotFoundHints {
		if strings.Contains(lower, hint) {
			return true
		}
	}
	return false
}

func acpHasPermissionDenial(lower string) bool {
	return strings.Contains(lower, "operation not permitted") ||
		strings.Contains(lower, "permission denied") ||
		strings.Contains(lower, "access denied")
}

func acpIsLocalSocketBindError(lower string) bool {
	return strings.Contains(lower, "bind:") ||
		strings.Contains(lower, "listen tcp") ||
		strings.Contains(lower, "listen udp") ||
		strings.Contains(lower, "listen ip") ||
		strings.Contains(lower, "listen unix") ||
		strings.Contains(lower, "listen:") ||
		strings.Contains(lower, "socket:") ||
		strings.Contains(lower, "cannot assign requested address")
}

// acpPublicErrorMessage returns a user-facing message that omits raw JSON-RPC
// protocol error codes (such as "Antigravity ACP error -32603", "Cursor CLI
// ACP error -32603", or "-32602") while keeping clear guidance when an error
// cannot be recovered automatically.
func acpPublicErrorMessage(fallback string, err error) string {
	var rpc *acpError
	if errors.As(err, &rpc) {
		label := rpc.providerLabel()
		lower := strings.ToLower(rpc.Message)
		switch {
		case acpHasPermissionDenial(lower) && acpIsLocalSocketBindError(lower):
			return label + " could not bind its local loopback port (blocked by sandbox or OS permissions)"
		case acpHasPermissionDenial(lower):
			return label + " could not access its local runtime files"
		case strings.Contains(lower, "language server failed to start"):
			return label + " language server failed to start"
		case rpc.Code == acpInvalidParams && (strings.Contains(lower, "unknown model") ||
			strings.Contains(lower, "invalid model")):
			if label == defaultACPLabel {
				return "The selected Antigravity model is not available for this account. Choose an available model in Agent settings or use Antigravity default."
			}
			return fmt.Sprintf("The selected %s model is not available for this account. Choose an available model in Agent settings or use the default model.", label)
		default:
			return fallback
		}
	}
	return fallback
}

// acpIsInvalidParams reports whether err is a JSON-RPC invalid-params (-32602)
// error from the ACP server.
func acpIsInvalidParams(err error) bool {
	var rpc *acpError
	return errors.As(err, &rpc) && rpc.Code == acpInvalidParams
}

// acpOptionFailureDiagnostics classifies a failed session/set_config_option
// RPC. Real auth and structured upstream API errors take precedence over
// invalid-params (-32602), which Antigravity uses for unknown models or
// unsupported thinking levels.
func acpOptionFailureDiagnostics(err error) (string, RuntimeFailureDiagnostics) {
	if code, diag := acpErrorFailure(err); code != "" {
		return code, diag
	}
	if acpIsInvalidParams(err) {
		return "model_not_offered", RuntimeFailureDiagnostics{}
	}
	return "", RuntimeFailureDiagnostics{}
}

// acpModelOptionFailure classifies a failed session/set_config_option("model")
// RPC using the live session's advertised model lists. Real auth and
// structured upstream API errors take precedence. Invalid-params (-32602) maps
// to model_not_offered with modelRejected=true only when the live session
// enumerated a non-empty model catalog that excludes requested; when the live
// catalog is empty (for example after a cold-start loadCodeAssist EOF) or
// already lists requested, -32602 is classified as a transient
// model_service_error without rejecting the model.
func acpModelOptionFailure(err error, requested string, offered, pairs []string) (code string, modelRejected bool, diag RuntimeFailureDiagnostics) {
	if code, diag = acpErrorFailure(err); code != "" {
		return code, false, diag
	}
	if acpIsInvalidParams(err) {
		if len(offered) > 0 && !antigravitySessionOffersModel(offered, pairs, requested) {
			return "model_not_offered", true, RuntimeFailureDiagnostics{}
		}
		return "model_service_error", false, RuntimeFailureDiagnostics{}
	}
	return "", false, RuntimeFailureDiagnostics{}
}

const (
	maxAntigravityModelIDRunes       = 160
	maxAntigravityPublicOfferedNames = 6
)

// ValidAntigravityModelID performs syntactic pre-flight validation on a
// requested Antigravity model ID. Empty and "antigravity-default" select the
// account default. All dynamic models and custom aliases remain permitted as
// long as they are single-token non-control strings without a leading flag
// dash.
func ValidAntigravityModelID(model string) bool {
	if model == "" || model == antigravityDefaultModel {
		return true
	}
	if utf8.RuneCountInString(model) > maxAntigravityModelIDRunes {
		return false
	}
	if strings.HasPrefix(model, "-") {
		return false
	}
	for _, r := range model {
		if unicode.IsSpace(r) || unicode.IsControl(r) || r < 0x20 || r == 0x7f {
			return false
		}
	}
	return true
}

// FormatAntigravityModelNotOffered builds a user-facing failure detail for a
// rejected or unavailable Antigravity model without leaking raw JSON-RPC codes.
func FormatAntigravityModelNotOffered(requested string, offered []string) string {
	cleanRequested := sanitizeAntigravityOptionLabel(requested)
	prefix := "The selected Antigravity model is not available for this account."
	if cleanRequested != "" {
		prefix = fmt.Sprintf("Antigravity model %q is not available for this account.", cleanRequested)
	}
	if list := formatAntigravityOfferedListExcluding(offered, requested); list != "" {
		return prefix + " Available models: " + list + " (or use Antigravity default)."
	}
	return prefix + " Choose an available model in Agent settings or use Antigravity default."
}

// FormatAntigravityModelCatalogUnavailable builds a user-facing detail when
// Antigravity could not load a live model catalog before applying a requested
// model (for example after a transient upstream EOF).
func FormatAntigravityModelCatalogUnavailable(requested string) string {
	cleanRequested := sanitizeAntigravityOptionLabel(requested)
	if cleanRequested != "" {
		return fmt.Sprintf("Antigravity could not load its available models to select %q. Try again shortly.", cleanRequested)
	}
	return "Antigravity could not load its available models. Try again shortly."
}

// FormatAntigravityModelSelectionUnavailable builds a user-facing detail when
// Antigravity advertised a model in its catalog yet temporarily failed to
// select it in the active session.
func FormatAntigravityModelSelectionUnavailable(requested string) string {
	cleanRequested := sanitizeAntigravityOptionLabel(requested)
	if cleanRequested != "" {
		return fmt.Sprintf("Antigravity temporarily could not select model %q for this session. Try again shortly.", cleanRequested)
	}
	return "Antigravity temporarily could not select the requested model for this session. Try again shortly."
}

func formatAntigravityThinkingLevelNotOffered(requested string, offered []string) string {
	cleanRequested := sanitizeAntigravityOptionLabel(requested)
	prefix := "The selected Antigravity thinking level is not available for this model."
	if cleanRequested != "" {
		prefix = fmt.Sprintf("Antigravity thinking level %q is not available for this model.", cleanRequested)
	}
	if list := formatAntigravityOfferedListExcluding(offered, requested); list != "" {
		return prefix + " Available levels: " + list + "."
	}
	return prefix + " Choose a supported reasoning effort in Agent settings."
}

func formatAntigravityThinkingLevelSelectionUnavailable(requested string) string {
	cleanRequested := sanitizeAntigravityOptionLabel(requested)
	if cleanRequested != "" {
		return fmt.Sprintf("Antigravity temporarily could not select thinking level %q for this session. Try again shortly.", cleanRequested)
	}
	return "Antigravity temporarily could not select the requested thinking level for this session. Try again shortly."
}

func sanitizeAntigravityOptionLabel(value string) string {
	trimmed := strings.TrimSpace(value)
	if trimmed == "" {
		return ""
	}
	var out strings.Builder
	for _, r := range trimmed {
		if unicode.IsControl(r) || r < 0x20 || r == 0x7f {
			continue
		}
		if unicode.IsSpace(r) {
			out.WriteByte(' ')
			continue
		}
		out.WriteRune(r)
	}
	cleaned := strings.TrimSpace(out.String())
	runes := []rune(cleaned)
	if len(runes) > 80 {
		return string(runes[:77]) + "..."
	}
	return cleaned
}

func formatAntigravityOfferedListExcluding(items []string, exclude string) string {
	trimmedExclude := strings.TrimSpace(exclude)
	if trimmedExclude == "" {
		return formatAntigravityOfferedList(items)
	}
	filtered := make([]string, 0, len(items))
	for _, item := range items {
		if strings.TrimSpace(item) == trimmedExclude {
			continue
		}
		filtered = append(filtered, item)
	}
	return formatAntigravityOfferedList(filtered)
}

func formatAntigravityOfferedList(items []string) string {
	var unique []string
	for _, item := range items {
		trimmed := strings.TrimSpace(item)
		if trimmed == "" || slices.Contains(unique, trimmed) {
			continue
		}
		unique = append(unique, trimmed)
	}
	if len(unique) == 0 {
		return ""
	}
	if len(unique) > maxAntigravityPublicOfferedNames {
		return strings.Join(unique[:maxAntigravityPublicOfferedNames], ", ") + ", ..."
	}
	return strings.Join(unique, ", ")
}

func antigravityConfigOption(options []acpConfigOption, id string) *acpConfigOption {
	for i := range options {
		if options[i].Category == id {
			return &options[i]
		}
	}
	for i := range options {
		if options[i].ID == id {
			return &options[i]
		}
	}
	return nil
}

func antigravityConfigOptionValues(options []acpConfigOption, id string) []string {
	opt := antigravityConfigOption(options, id)
	if opt == nil || len(opt.Options) == 0 {
		return nil
	}
	choices := opt.flattenedChoices()
	values := make([]string, 0, len(choices)+1)
	for _, entry := range choices {
		val := strings.TrimSpace(entry.Value)
		if val != "" && !slices.Contains(values, val) {
			values = append(values, val)
		}
	}
	if cur := strings.TrimSpace(opt.CurrentValue); cur != "" && !slices.Contains(values, cur) {
		values = append(values, cur)
	}
	return values
}

// antigravitySessionOfferedOptions extracts the live offered model families,
// available family-effort model IDs, and thinking levels advertised by an ACP
// session response. Empty lists mean the server did not enumerate options.
func antigravitySessionOfferedOptions(session acpSession) (models, pairs, efforts []string) {
	models = antigravityConfigOptionValues(session.ConfigOptions, "model")
	efforts = antigravityConfigOptionValues(session.ConfigOptions, "thought_level")
	if session.Models != nil && len(session.Models.AvailableModels) > 0 {
		pairs = make([]string, 0, len(session.Models.AvailableModels)+1)
		for _, m := range session.Models.AvailableModels {
			id := strings.TrimSpace(m.ModelID)
			if id != "" && !slices.Contains(pairs, id) {
				pairs = append(pairs, id)
			}
		}
		if cur := strings.TrimSpace(session.Models.CurrentModelID); cur != "" && !slices.Contains(pairs, cur) {
			pairs = append(pairs, cur)
		}
	}
	return models, pairs, efforts
}

// antigravitySessionOffersModel reports whether model is permitted against the
// live ACP session's advertised model list. When the server did not enumerate
// model configOptions (len(offered) == 0), any syntactically valid model or
// alias is allowed through to session/set_config_option.
func antigravitySessionOffersModel(offered, pairs []string, model string) bool {
	if len(offered) == 0 {
		return true
	}
	return slices.Contains(offered, model) || slices.Contains(pairs, model)
}

func antigravityHasAPIKey(env map[string]string) bool {
	return antigravityAPIKey(env) != ""
}

func antigravityAPIKey(env map[string]string) string {
	for _, key := range antigravityAPIKeyEnv {
		if value := localworkspace.EnvLookup(env, key); value != "" {
			return value
		}
	}
	return ""
}

// AntigravityAPIKeyScope is an opaque in-memory cooldown key. Never publish
// it as a Google account identifier or include it in diagnostics.
func AntigravityAPIKeyScope(env map[string]string) string {
	key := antigravityAPIKey(env)
	if key == "" {
		return ""
	}
	sum := sha256.Sum256([]byte(key))
	return hex.EncodeToString(sum[:])
}

// acpSession is the part of a session/new or session/load result the
// adapter reads.
type acpSession struct {
	SessionID string `json:"sessionId"`
	Models    *struct {
		AvailableModels []struct {
			ModelID string `json:"modelId"`
			Name    string `json:"name"`
		} `json:"availableModels"`
		CurrentModelID string `json:"currentModelId"`
	} `json:"models"`
	ConfigOptions []acpConfigOption `json:"configOptions"`
}

type acpConfigOptionEntry struct {
	Value       string                 `json:"value,omitempty"`
	Name        string                 `json:"name,omitempty"`
	Description string                 `json:"description,omitempty"`
	Group       string                 `json:"group,omitempty"`
	Options     []acpConfigOptionEntry `json:"options,omitempty"`
}

type acpFlattenedConfigChoice struct {
	Value       string
	Name        string
	Description string
	Group       string
	GroupName   string
}

type acpConfigOption struct {
	ID           string                 `json:"id"`
	Name         string                 `json:"name,omitempty"`
	Category     string                 `json:"category"`
	CurrentValue string                 `json:"currentValue"`
	Options      []acpConfigOptionEntry `json:"options"`
}

// flattenedChoices expands both flat ACP option lists ({ value, name }) and
// grouped ACP option lists ({ group, name, options: [{ value, name }] }) in
// wire order.
func (o acpConfigOption) flattenedChoices() []acpFlattenedConfigChoice {
	var out []acpFlattenedConfigChoice
	for _, entry := range o.Options {
		if len(entry.Options) > 0 || (entry.Group != "" && entry.Value == "") {
			groupID := strings.TrimSpace(entry.Group)
			groupName := strings.TrimSpace(entry.Name)
			for _, sub := range entry.Options {
				out = append(out, acpFlattenedConfigChoice{
					Value:       sub.Value,
					Name:        sub.Name,
					Description: sub.Description,
					Group:       groupID,
					GroupName:   groupName,
				})
			}
			continue
		}
		out = append(out, acpFlattenedConfigChoice{
			Value:       entry.Value,
			Name:        entry.Name,
			Description: entry.Description,
		})
	}
	return out
}

// acpConfigValue returns the CurrentValue of the config option matching id,
// falling back to matching Category == id.
func acpConfigValue(options []acpConfigOption, id string) string {
	for _, option := range options {
		if option.ID == id {
			return option.CurrentValue
		}
	}
	for _, option := range options {
		if option.Category == id {
			return option.CurrentValue
		}
	}
	return ""
}

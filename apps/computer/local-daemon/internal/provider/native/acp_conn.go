package native

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

// ACP (Agent Client Protocol) frames travel as newline-delimited JSON-RPC 2.0
// messages over the child process's stdio pipes.
const (
	acpProtocolVersion = 1
	// acpAuthRequired is the error code ACP reserves for a request that needs
	// the client to authenticate first.
	acpAuthRequired = -32000
	// acpResourceNotFound is the JSON-RPC / ACP server error code used when a
	// requested session or resource does not exist.
	acpResourceNotFound = -32002
	// acpInvalidParams is the JSON-RPC invalid-params error code returned when
	// a requested model or thinking level is unknown or rejected.
	acpInvalidParams = -32602
	// acpMethodNotFound is the JSON-RPC method-not-found error code returned
	// when an ACP server does not implement an optional method.
	acpMethodNotFound = -32601
	// defaultACPLabel identifies Antigravity when an ACP connection or error
	// does not carry another provider display name.
	defaultACPLabel = "Antigravity"
)

var (
	errACPClosed               = errors.New("ACP stream closed")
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

// acpErrorFailure maps a JSON-RPC error returned by an ACP server to a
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

func acpNeedsAuth(err error) bool {
	var rpc *acpError
	return errors.As(err, &rpc) && rpc.Code == acpAuthRequired
}

// acpOptionFailure classifies a refused model or reasoning level when the ACP
// server answers an unknown option value with JSON-RPC invalid params (-32602).
func acpOptionFailure(err error) string {
	var rpc *acpError
	if errors.As(err, &rpc) && rpc.Code == -32602 {
		return "model_not_offered"
	}
	return ""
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
	retire func()
	handle func(acpFrame)
	label  string

	// Authentication belongs to the ACP connection, including prewarmed sessions.
	apiKeySelected atomic.Bool

	frames       process.FrameWriter
	mu           sync.Mutex
	nextID       int64
	pending      map[string]func(acpFrame)
	closed       chan struct{}
	readErr      error
	nonJSONMu    sync.Mutex
	nonJSONLines []string
}

func newACPConn(writer io.Writer, handle func(acpFrame), retire ...func()) *acpConn {
	var retireFn func()
	if len(retire) > 0 {
		retireFn = retire[0]
	}
	return newACPConnWithLabel(writer, handle, defaultACPLabel, retireFn)
}

func newACPConnWithLabel(writer io.Writer, handle func(acpFrame), label string, retire ...func()) *acpConn {
	label = strings.TrimSpace(label)
	if label == "" {
		label = defaultACPLabel
	}
	var retireFn func()
	if len(retire) > 0 {
		retireFn = retire[0]
	}
	return &acpConn{
		retire:  retireFn,
		frames:  make(process.FrameWriter, 1),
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
	// Replies and cancellation notifications can outlive the turn.
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	return c.writeContext(ctx, value)
}

func (c *acpConn) writeContext(ctx context.Context, value any) error {
	var encoded bytes.Buffer
	encoder := json.NewEncoder(&encoded)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(value); err != nil {
		return err
	}
	return c.frames.Write(ctx, c.writer, encoded.Bytes(), c.retire)
}

// call sends one request and waits for its response. A JSON-RPC error is
// returned as *acpError.
func (c *acpConn) call(ctx context.Context, method string, params any) (json.RawMessage, error) {
	reply, release, err := c.sendRequest(ctx, method, params)
	if err != nil {
		return nil, err
	}
	return c.awaitReply(ctx, reply, release)
}

// sendRequestCallback writes one request synchronously and invokes deliver on
// the reader goroutine in strict wire order before c.closed closes. deliver
// must never block.
func (c *acpConn) sendRequestCallback(ctx context.Context, method string, params any, deliver func(acpFrame)) (func(), error) {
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
	if err := c.writeContext(ctx, map[string]any{"jsonrpc": "2.0", "id": json.RawMessage(id), "method": method, "params": params}); err != nil {
		release()
		return func() {}, err
	}
	return release, nil
}

// sendRequest writes one request synchronously and returns its single-reply
// channel plus a cleanup callback to unregister it.
func (c *acpConn) sendRequest(ctx context.Context, method string, params any) (<-chan acpFrame, func(), error) {
	reply := make(chan acpFrame, 1)
	release, err := c.sendRequestCallback(ctx, method, params, func(frame acpFrame) {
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
	MCPHTTP, MCPSSE, MCPDeclared bool
	LoadSession                  bool
	SessionList                  bool
	SessionResume                bool
	SessionClose                 bool
	AgentVersion                 string
}

func (c acpCapabilities) supportsPrestart() bool {
	return c.SessionList && c.SessionResume
}

func (c acpCapabilities) supportsResidency() bool {
	return c.supportsPrestart()
}

func acpCapabilityPresent(raw json.RawMessage) bool {
	trimmed := bytes.TrimSpace(raw)
	return len(trimmed) > 0 && !bytes.Equal(trimmed, []byte("null")) && !bytes.Equal(trimmed, []byte("false"))
}

// acpInitialize performs the ACP handshake using the connection's provider label.
func acpInitialize(ctx context.Context, conn *acpConn) (acpCapabilities, error) {
	return acpInitializeNamed(ctx, conn, conn.providerLabel())
}

func acpInitializeNamed(ctx context.Context, conn *acpConn, displayName string) (acpCapabilities, error) {
	if strings.TrimSpace(displayName) == "" {
		displayName = "ACP"
	}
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
		Close  json.RawMessage `json:"close"`
	}
	var result struct {
		ProtocolVersion int `json:"protocolVersion"`
		AgentInfo       *struct {
			Name    string `json:"name"`
			Version string `json:"version"`
		} `json:"agentInfo"`
		AgentCapabilities *struct {
			MCP *struct {
				HTTP bool `json:"http"`
				SSE  bool `json:"sse"`
			} `json:"mcpCapabilities"`
			LoadSession              json.RawMessage      `json:"loadSession"`
			LoadSessionSnake         json.RawMessage      `json:"load_session"`
			SessionCapabilities      *sessionCapabilities `json:"sessionCapabilities"`
			SessionCapabilitiesSnake *sessionCapabilities `json:"session_capabilities"`
		} `json:"agentCapabilities"`
	}
	if json.Unmarshal(raw, &result) != nil || result.ProtocolVersion != acpProtocolVersion {
		return acpCapabilities{}, fmt.Errorf("%s %w", displayName, errACPProtocolIncompatible)
	}
	var caps acpCapabilities
	if result.AgentInfo != nil {
		caps.AgentVersion = strings.TrimSpace(result.AgentInfo.Version)
	}
	if result.AgentCapabilities != nil {
		if m := result.AgentCapabilities.MCP; m != nil {
			caps.MCPDeclared, caps.MCPHTTP, caps.MCPSSE = true, m.HTTP, m.SSE
		}
		caps.LoadSession = acpCapabilityPresent(result.AgentCapabilities.LoadSession) ||
			acpCapabilityPresent(result.AgentCapabilities.LoadSessionSnake)
		sc := result.AgentCapabilities.SessionCapabilities
		if sc == nil {
			sc = result.AgentCapabilities.SessionCapabilitiesSnake
		}
		if sc != nil {
			caps.SessionList = acpCapabilityPresent(sc.List)
			caps.SessionResume = acpCapabilityPresent(sc.Resume)
			caps.SessionClose = acpCapabilityPresent(sc.Close)
		}
	}
	return caps, nil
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
// persisted ACP session is missing, expired, or unreadable.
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

func acpIsInvalidParams(err error) bool {
	var rpc *acpError
	return errors.As(err, &rpc) && rpc.Code == acpInvalidParams
}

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

func acpOptionFailureDiagnostics(err error) (string, RuntimeFailureDiagnostics) {
	if code, diag := acpErrorFailure(err); code != "" {
		return code, diag
	}
	if acpIsInvalidParams(err) {
		return "model_not_offered", RuntimeFailureDiagnostics{}
	}
	return "", RuntimeFailureDiagnostics{}
}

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

// acpSession is the part of a session/new, session/resume, or session/load
// result the adapter reads.
type acpSession struct {
	SessionID string `json:"sessionId"`
	Models    *struct {
		AvailableModels []struct {
			ModelID string `json:"modelId"`
			Name    string `json:"name"`
		} `json:"availableModels"`
		CurrentModelID string `json:"currentModelId"`
	} `json:"models"`
	ConfigOptions acpConfigOptions `json:"configOptions"`
}

// Keep the session ID when an optional field has an unfamiliar shape.
func decodeACPSession(raw json.RawMessage) acpSession {
	var session acpSession
	var mismatch *json.UnmarshalTypeError
	if err := json.Unmarshal(raw, &session); err != nil && !errors.As(err, &mismatch) {
		return acpSession{}
	}
	return session
}

// Use the same selector for catalog, fresh sessions and resumed sessions.
func (s acpSession) currentModel() string {
	if opt := acpModelConfigOption(s); opt != nil {
		return strings.TrimSpace(opt.CurrentValue)
	}
	if s.Models != nil {
		return strings.TrimSpace(s.Models.CurrentModelID)
	}
	return ""
}

// acpSelectChoice represents either a leaf option (Value != "") or a provider
// option group (Options non-empty) inside an ACP select config option.
type acpSelectChoice struct {
	Value       string            `json:"value"`
	Name        string            `json:"name"`
	Description string            `json:"description,omitempty"`
	Group       string            `json:"group,omitempty"`
	Options     []acpSelectChoice `json:"options,omitempty"`
}

type acpConfigOptionEntry = acpSelectChoice

// ACP can mix select options with other kinds in replies and notifications.
// Decode each option independently so one unknown shape cannot hide its peers.
type acpConfigOptions []acpConfigOption

func (options *acpConfigOptions) UnmarshalJSON(data []byte) error {
	var items []json.RawMessage
	if err := json.Unmarshal(data, &items); err != nil {
		return err
	}
	*options = nil
	for _, raw := range items {
		var option acpConfigOption
		if json.Unmarshal(raw, &option) == nil && (option.ID != "" || option.Category != "") {
			*options = append(*options, option)
		}
	}
	return nil
}

type acpConfigOption struct {
	ID           string            `json:"id"`
	Category     string            `json:"category"`
	Name         string            `json:"name,omitempty"`
	CurrentValue string            `json:"currentValue"`
	Options      []acpSelectChoice `json:"options"`
}

type acpFlattenedConfigChoice struct {
	Value       string
	Name        string
	Description string
	Group       string
	GroupName   string
}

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

func (o acpConfigOption) flatChoices() []acpSelectChoice {
	out := make([]acpSelectChoice, 0, len(o.Options))
	for _, entry := range o.Options {
		if entry.Value != "" && len(entry.Options) == 0 {
			out = append(out, entry)
		}
		for _, nested := range entry.Options {
			if nested.Value != "" {
				if nested.Group == "" {
					nested.Group = entry.Group
				}
				out = append(out, nested)
			}
		}
	}
	return out
}

// Catalog and execution use the same category, even if another option
// happens to use the category name as its opaque ID.
func acpFindConfigOption(options []acpConfigOption, id string) *acpConfigOption {
	for i := range options {
		if options[i].Category == id {
			return &options[i]
		}
	}
	for i := range options {
		if options[i].ID == id || (id == "thought_level" && options[i].ID == "reasoning_effort") {
			return &options[i]
		}
	}
	return nil
}

// acpCanonicalConfigValue normalizes effort aliases and preserves model routes.
func acpCanonicalConfigValue(category, raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	switch category {
	case "thought_level", "reasoning_effort":
		if strings.EqualFold(trimmed, "off") {
			return "none"
		}
		return trimmed
	default:
		return trimmed
	}
}

// acpConfigValue returns the canonical CurrentValue of the config option
// selected by the catalog.
func acpConfigValue(options []acpConfigOption, id string) string {
	opt := acpFindConfigOption(options, id)
	if opt == nil {
		return ""
	}
	return acpCanonicalConfigValue(id, opt.CurrentValue)
}

// acpResolveConfigMutation maps a canonical model or effort value back to the
// server's advertised configId and exact opaque wire value (such as a grouped
// `["provider","model"]` tuple or `"off"`). When options omits the selector, it
// falls back to (id, wanted) unchanged.
func acpResolveConfigMutation(options []acpConfigOption, id, wanted string) (configID, wireValue string) {
	trimmed := strings.TrimSpace(wanted)
	opt := acpFindConfigOption(options, id)
	if opt == nil {
		return id, trimmed
	}
	configID = opt.ID
	if configID == "" {
		configID = id
	}
	choices := opt.flatChoices()
	if len(choices) == 0 || trimmed == "" {
		return configID, trimmed
	}
	for _, choice := range choices {
		if choice.Value == trimmed {
			return configID, choice.Value
		}
	}
	switch id {
	case "model":
		// Model IDs are opaque. Only an advertised choice can select a route.
		return configID, ""
	case "thought_level", "reasoning_effort":
		wantCanonical := canonicalEffortName(trimmed)
		for _, choice := range choices {
			if choice.Value != "" && canonicalEffortName(choice.Value) == wantCanonical {
				return configID, choice.Value
			}
		}
	}
	return configID, trimmed
}

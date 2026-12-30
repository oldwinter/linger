package mcpproxy

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

const (
	maxBodyBytes      = 1024 * 1024
	requestTimeout    = 30 * time.Second
	reconnectGrace    = 10 * time.Minute
	maxActiveRequests = 16
)

type Descriptor struct {
	Name                string    `json:"name"`
	ServerID            string    `json:"server_id,omitempty"`
	Transport           string    `json:"transport,omitempty"`
	EndpointFingerprint string    `json:"endpoint_fingerprint,omitempty"`
	RelayURL            string    `json:"relay_url"`
	RelayToken          string    `json:"relay_token"`
	ToolNames           []string  `json:"tool_names"`
	ExpiresAt           time.Time `json:"expires_at"`
}

type OperationIdentity struct {
	OperationID      string
	ExecutionLeaseID string
	RuntimeType      string
	ContextWindow    int
	OutputSpillDir   string
	BaselineStore    *ToolBaselineStore
	OnBaselineDrift  func(ToolBaselineDrift)
	BeforeRequest    func(context.Context) error
	BeforeToolCall   func() error
}

type Set struct {
	// LocalToolsPending marks a turn whose immutable catalog predates discovery.
	LocalToolsPending bool
	mu                sync.Mutex
	proxies           []*proxy
	local             []LocalBinding
	config            json.RawMessage
	hidden            map[string]bool
	ui                *toolOrchestrator
	once              sync.Once
	err               error
}

func Open(ctx context.Context, encoded json.RawMessage, operation OperationIdentity) (*Set, error) {
	if operation.OperationID == "" || operation.ExecutionLeaseID == "" {
		return nil, errors.New("Local MCP proxy Operation identity is incomplete")
	}
	var descriptors []Descriptor
	if len(encoded) == 0 {
		encoded = json.RawMessage(`[]`)
	}
	if err := json.Unmarshal(encoded, &descriptors); err != nil {
		return nil, fmt.Errorf("decode Local MCP Relay descriptors: %w", err)
	}
	names := make(map[string]bool, len(descriptors))
	set := &Set{proxies: make([]*proxy, 0, len(descriptors))}
	servers := make(map[string]any, len(descriptors))
	for _, descriptor := range descriptors {
		if names[descriptor.Name] {
			_ = set.Close()
			return nil, fmt.Errorf("Local MCP proxy name is duplicated: %s", descriptor.Name)
		}
		names[descriptor.Name] = true
		item, err := openProxy(ctx, descriptor, operation)
		if err != nil {
			_ = set.Close()
			return nil, err
		}
		set.proxies = append(set.proxies, item)
		server := map[string]any{"type": "http", "url": item.localURL}
		if operation.RuntimeType == "codex" {
			// Codex must allow the recovery wait plus one bounded upstream exchange.
			server["tool_timeout_sec"] = int((reconnectGrace + requestTimeout) / time.Second)
		}
		servers[descriptor.Name] = server
	}
	config, err := json.Marshal(map[string]any{"mcpServers": servers})
	if err != nil {
		_ = set.Close()
		return nil, err
	}
	set.config = config
	return set, nil
}

func (s *Set) Config() json.RawMessage {
	if s == nil {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return append(json.RawMessage(nil), s.config...)
}

// Revoke immediately removes the named proxied MCP server from this Set,
// closes its loopback listener, and cancels any in-flight HTTP or SSE requests
// without disturbing sibling servers.
func (s *Set) Revoke(name string) error {
	if s == nil || name == "" {
		return nil
	}
	s.mu.Lock()
	var target *proxy
	remaining := make([]*proxy, 0, len(s.proxies))
	for _, item := range s.proxies {
		if item.descriptor.Name == name && target == nil {
			target = item
			continue
		}
		remaining = append(remaining, item)
	}
	if target == nil {
		s.mu.Unlock()
		return nil
	}
	s.proxies = remaining
	var doc struct {
		Servers map[string]json.RawMessage `json:"mcpServers"`
	}
	if len(s.config) > 0 && json.Unmarshal(s.config, &doc) == nil && doc.Servers != nil {
		delete(doc.Servers, name)
		if encoded, err := json.Marshal(doc); err == nil {
			s.config = encoded
		}
	}
	s.mu.Unlock()
	return target.close()
}

func (s *Set) Close() error {
	if s == nil {
		return nil
	}
	s.once.Do(func() {
		s.closeToolReviewer()
		s.mu.Lock()
		proxies := append([]*proxy(nil), s.proxies...)
		locals := append([]LocalBinding(nil), s.local...)
		s.mu.Unlock()
		var closeErrors []error
		// The public tool owns callers of the drivers bound before it.
		for i := len(locals) - 1; i >= 0; i-- {
			binding := locals[i]
			if err := binding.Close(); err != nil {
				closeErrors = append(closeErrors, err)
			}
		}
		for _, item := range proxies {
			if err := item.close(); err != nil {
				closeErrors = append(closeErrors, err)
			}
		}
		s.err = errors.Join(closeErrors...)
	})
	return s.err
}

type proxy struct {
	descriptor Descriptor
	operation  OperationIdentity
	upstream   *url.URL
	client     *http.Client
	server     *http.Server
	listener   net.Listener
	localURL   string
	localPath  string
	ctx        context.Context
	cancel     context.CancelFunc
	slots      chan struct{}
	catalog    *catalogState
	guard      *proxyOutputGuard
	baseline   *proxyBaselineGuard
}

func openProxy(ctx context.Context, descriptor Descriptor, operation OperationIdentity) (*proxy, error) {
	upstream, err := validateDescriptor(descriptor, time.Now())
	if err != nil {
		return nil, err
	}
	proxyCtx, cancel := context.WithCancel(ctx)
	item := &proxy{
		descriptor: descriptor, operation: operation, upstream: upstream,
		client: &http.Client{
			Timeout:       requestTimeout,
			CheckRedirect: func(*http.Request, []*http.Request) error { return errors.New("Local MCP redirect is forbidden") },
		},
		ctx: proxyCtx, cancel: cancel, slots: make(chan struct{}, maxActiveRequests),
		catalog:  newCatalogState(),
		guard:    newProxyOutputGuardForContext(operation.OutputSpillDir, operation.ContextWindow, operation.OperationID+"\x00"+operation.ExecutionLeaseID),
		baseline: newProxyBaselineGuard(descriptor, operation),
	}
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		cancel()
		return nil, err
	}
	item.listener = listener
	// Bind the path as well as the port: an old URL must not acquire the next
	// operation's authority if the OS eventually reuses an ephemeral port.
	item.localPath = "/mcp/" + url.PathEscape(operation.OperationID) + "/" + url.PathEscape(operation.ExecutionLeaseID)
	item.localURL = "http://" + listener.Addr().String() + item.localPath
	item.server = &http.Server{
		Handler: http.HandlerFunc(item.handle), ReadHeaderTimeout: 2 * time.Second,
	}
	go func() { _ = item.server.Serve(listener) }()
	return item, nil
}

func (p *proxy) close() error {
	p.cancel()
	p.client.CloseIdleConnections()
	if p.guard != nil {
		p.guard.close()
	}
	err := p.server.Close()
	if errors.Is(err, http.ErrServerClosed) {
		return nil
	}
	return err
}

func (p *proxy) handle(writer http.ResponseWriter, request *http.Request) {
	if request.URL.EscapedPath() != p.localPath {
		writer.WriteHeader(http.StatusNotFound)
		return
	}
	if request.Method != http.MethodGet && request.Method != http.MethodPost && request.Method != http.MethodDelete {
		writer.Header().Set("Allow", "GET, POST, DELETE")
		writer.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	if request.Method == http.MethodPost && (hasAmbiguousContentType(request.Header) || mediaType(request.Header.Get("Content-Type")) != "application/json") {
		writer.WriteHeader(http.StatusUnsupportedMediaType)
		return
	}
	if request.Method == http.MethodDelete && (request.ContentLength > 0 || len(request.TransferEncoding) > 0 || hasUnexpectedContentEncoding(request.Header)) {
		writer.WriteHeader(http.StatusBadRequest)
		return
	}
	select {
	case p.slots <- struct{}{}:
		defer func() { <-p.slots }()
	default:
		writer.WriteHeader(http.StatusServiceUnavailable)
		return
	}
	readContext := p.ctx
	if p.ctx.Err() != nil && request.Method == http.MethodPost && request.ContentLength > 0 && mediaType(request.Header.Get("Content-Type")) == "application/json" {
		readContext = request.Context()
	}
	body, err := readBodyWithContext(readContext, request)
	if err != nil {
		if errors.Is(err, errBodyLimit) {
			writer.WriteHeader(http.StatusRequestEntityTooLarge)
		} else if p.ctx.Err() != nil {
			writer.WriteHeader(http.StatusServiceUnavailable)
		} else {
			writer.WriteHeader(http.StatusBadGateway)
		}
		return
	}
	if request.Method == http.MethodDelete && len(body) > 0 {
		writer.WriteHeader(http.StatusBadRequest)
		return
	}
	rpc := parseRPCRequest(body)
	var observed *catalogWriter
	if request.Method == http.MethodPost && rpc.startsCatalog() {
		observed = &catalogWriter{ResponseWriter: writer}
		writer = observed
		defer func() {
			p.observeCatalog(rpc, observed.status, mediaType(observed.Header().Get("Content-Type")),
				observed.body.Bytes(), !observed.body.overflow && !observed.interrupted)
		}()
	}
	if p.baseline != nil && request.Method == http.MethodPost && hasUnexpectedContentEncoding(request.Header) {
		p.baseline.writeRequestBlockedRPC(writer, parsedBaselineRPC{invalid: true})
		return
	}
	blockBaseline, interceptBaselineList, baselineRPC := p.baseline.shouldInterceptRequest(request.Method, body)
	if blockBaseline {
		if baselineRPC.hasList && !baselineRPC.invalid {
			p.catalog.finish(ErrToolsBaselineBlocked)
		}
		p.baseline.writeRequestBlockedRPC(writer, baselineRPC)
		return
	}
	// tools/read_spill is a LingerX runtime local-control RPC dispatched by the
	// agent tool layer. It intentionally stays out of upstream tools/list and
	// shares the tools/call BeforeRequest and BeforeToolCall boundary.
	if request.Method == http.MethodPost && rpc.Method == "tools/read_spill" {
		readCtx, cancel := context.WithCancel(request.Context())
		stopOnClose := context.AfterFunc(p.ctx, cancel)
		defer func() { stopOnClose(); cancel() }()
		if p.ctx.Err() != nil || readCtx.Err() != nil {
			writeRPCError(writer, rpc.ID, "Operation is no longer active")
			return
		}
		if p.operation.BeforeToolCall != nil {
			if err := p.operation.BeforeToolCall(); err != nil {
				writeRPCError(writer, rpc.ID, err.Error())
				return
			}
		}
		if p.operation.BeforeRequest != nil {
			if err := p.operation.BeforeRequest(readCtx); err != nil {
				writeRPCError(writer, rpc.ID, err.Error())
				return
			}
		}
		p.writeSpillChunk(writer, rpc)
		return
	}
	hasToolsCall := request.Method == http.MethodPost && requestHasToolsCall(body, rpc, baselineRPC)
	if p.operation.BeforeToolCall != nil && hasToolsCall {
		if err := p.operation.BeforeToolCall(); err != nil {
			writer.WriteHeader(http.StatusServiceUnavailable)
			return
		}
	}
	deadline := time.Now().Add(reconnectGrace)
	if p.descriptor.ExpiresAt.Before(deadline) {
		deadline = p.descriptor.ExpiresAt
	}
	upstreamCtx, cancel := context.WithDeadline(p.ctx, deadline)
	defer cancel()
	stopClientCancellation := context.AfterFunc(request.Context(), cancel)
	defer stopClientCancellation()
	// Wait before dispatch, or retry only an explicit relay proof that nothing
	// reached the upstream. A broken HTTP exchange may already have written data.
	var response *http.Response
	for {
		if p.operation.BeforeRequest != nil {
			if err := p.operation.BeforeRequest(upstreamCtx); err != nil {
				writer.WriteHeader(http.StatusServiceUnavailable)
				return
			}
		}
		if p.ctx.Err() != nil {
			writer.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		var upstreamBody io.Reader
		if request.Method == http.MethodPost {
			upstreamBody = bytes.NewReader(body)
		}
		upstream, err := http.NewRequestWithContext(upstreamCtx, request.Method, p.upstream.String(), upstreamBody)
		if err != nil {
			writer.WriteHeader(http.StatusBadGateway)
			return
		}
		copyHeaders(upstream.Header, request.Header)
		if interceptBaselineList {
			// Clear client Accept-Encoding so Go's HTTP transport negotiates
			// gzip transparently and never yields opaque compressed payloads
			// (such as br/deflate) that cannot be baseline-verified.
			upstream.Header.Del("Accept-Encoding")
		}
		upstream.Header.Set("Authorization", "Bearer "+p.descriptor.RelayToken)
		upstream.Header.Set("X-Linger-Operation-Id", p.operation.OperationID)
		upstream.Header.Set("X-Linger-Execution-Lease-Id", p.operation.ExecutionLeaseID)
		response, err = p.client.Do(upstream)
		if err != nil {
			if p.ctx.Err() != nil {
				writer.WriteHeader(http.StatusServiceUnavailable)
				return
			}
			writer.WriteHeader(http.StatusBadGateway)
			return
		}
		if response.StatusCode != http.StatusServiceUnavailable || response.Header.Get("X-Linger-Relay-Not-Dispatched") != "1" {
			break
		}
		_ = response.Body.Close()
		select {
		case <-upstreamCtx.Done():
			writer.WriteHeader(http.StatusServiceUnavailable)
			return
		case <-time.After(100 * time.Millisecond):
		}
	}
	defer response.Body.Close()
	if hasAmbiguousContentType(response.Header) {
		if interceptBaselineList {
			p.catalog.finish(ErrToolsBaselineBlocked)
			p.baseline.writeBlockedRPC(writer, baselineRPC.id)
			return
		}
		writer.WriteHeader(http.StatusBadGateway)
		return
	}
	responseMedia := mediaType(response.Header.Get("Content-Type"))
	if interceptBaselineList {
		p.baseline.handleToolsListResponse(writer, baselineRPC, response, responseMedia, observed, p.catalog)
		return
	}
	if p.guard != nil && hasToolsCall &&
		response.StatusCode == http.StatusOK && responseMedia == "application/json" &&
		response.ContentLength <= proxyToolOutputBufferCapBytes {
		rawResp, readErr := io.ReadAll(io.LimitReader(response.Body, proxyToolOutputBufferCapBytes+1))
		if readErr == nil && len(rawResp) <= proxyToolOutputBufferCapBytes {
			masked, changed := p.guard.maskRPCResponse(p.descriptor.Name, rawResp)
			copyHeaders(writer.Header(), response.Header)
			if changed {
				writer.Header().Del("Content-Length")
			}
			writer.WriteHeader(response.StatusCode)
			if _, err := writer.Write(masked); err != nil && observed != nil {
				observed.interrupted = true
			}
			return
		}
		// Fallback to streaming raw bytes if body exceeded buffer cap.
		copyHeaders(writer.Header(), response.Header)
		writer.WriteHeader(response.StatusCode)
		if _, err := writer.Write(rawResp); err != nil && observed != nil {
			observed.interrupted = true
			return
		}
		if _, err := io.Copy(writer, response.Body); err != nil && observed != nil {
			observed.interrupted = true
		}
		return
	}
	copyHeaders(writer.Header(), response.Header)
	writer.WriteHeader(response.StatusCode)
	var downstream io.Writer = writer
	if responseMedia == "text/event-stream" {
		// A subscription may stay open after a small acknowledgement. Deliver
		// headers and each chunk without waiting for the HTTP buffer or EOF.
		if err := http.NewResponseController(writer).Flush(); err != nil {
			if observed != nil {
				observed.interrupted = true
			}
			return
		}
		downstream = sseResponseWriter{writer}
	}
	if _, err := io.Copy(downstream, response.Body); err != nil && observed != nil {
		observed.interrupted = true
	}
}

func (p *proxy) writeSpillChunk(writer http.ResponseWriter, request rpcRequest) {
	var params struct {
		SpillID  string `json:"spill_id"`
		Offset   int    `json:"offset"`
		MaxBytes *int   `json:"max_bytes"`
	}
	if json.Unmarshal(request.Params, &params) != nil || p.guard == nil {
		writeRPCError(writer, request.ID, "Invalid spill continuation request")
		return
	}
	maxBytes := p.guard.maxBytes
	if params.MaxBytes != nil {
		maxBytes = *params.MaxBytes
	}
	chunk, err := p.guard.ReadSpill(params.SpillID, params.Offset, maxBytes)
	if err != nil {
		writeRPCError(writer, request.ID, "Spill continuation is unavailable")
		return
	}
	encoded, err := json.Marshal(map[string]any{
		"jsonrpc": "2.0", "id": request.ID,
		"result": map[string]any{
			"content": []any{map[string]any{"type": "text", "text": string(chunk.Data)}},
			"structuredContent": map[string]any{
				"spill_id": chunk.SpillID, "offset": chunk.Offset, "next_offset": chunk.NextOffset,
				"total_bytes": chunk.TotalBytes, "shown_bytes": len(chunk.Data), "eof": chunk.EOF,
			},
		},
	})
	if err != nil {
		writeRPCError(writer, request.ID, "Spill continuation encoding failed")
		return
	}
	writer.Header().Set("Content-Type", "application/json")
	_, _ = writer.Write(encoded)
}

func requestHasToolsCall(body []byte, rpc rpcRequest, baselineRPC parsedBaselineRPC) bool {
	if rpc.Method == "tools/call" || baselineRPC.hasCall {
		return true
	}
	trimmed := bytes.TrimSpace(body)
	if len(trimmed) == 0 || trimmed[0] != '[' {
		return false
	}
	var batch []rpcRequest
	if json.Unmarshal(trimmed, &batch) != nil {
		return false
	}
	for _, item := range batch {
		if item.Method == "tools/call" {
			return true
		}
	}
	return false
}

func writeRPCError(writer http.ResponseWriter, id json.RawMessage, message string) {
	writer.Header().Set("Content-Type", "application/json")
	body, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": id, "error": map[string]any{"code": -32001, "message": message}})
	_, _ = writer.Write(body)
}

type sseResponseWriter struct {
	http.ResponseWriter
}

func (w sseResponseWriter) Write(content []byte) (int, error) {
	n, err := w.ResponseWriter.Write(content)
	if err == nil {
		err = http.NewResponseController(w.ResponseWriter).Flush()
	}
	return n, err
}

var errBodyLimit = errors.New("Local MCP request body exceeds one MiB")

func readBodyWithContext(ctx context.Context, request *http.Request) ([]byte, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if request.Method == http.MethodGet {
		return nil, nil
	}
	bodyCloseDone := make(chan struct{})
	stopBodyClose := context.AfterFunc(ctx, func() {
		defer close(bodyCloseDone)
		if request.Body != nil {
			_ = request.Body.Close()
		}
	})
	body, err := readBody(request)
	if !stopBodyClose() {
		<-bodyCloseDone
	}
	if err != nil {
		return nil, err
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	return body, nil
}

func readBody(request *http.Request) ([]byte, error) {
	if request.Method == http.MethodGet {
		return nil, nil
	}
	if request.ContentLength > maxBodyBytes {
		return nil, errBodyLimit
	}
	reader := io.LimitReader(request.Body, maxBodyBytes+1)
	content, err := io.ReadAll(reader)
	if err != nil {
		return nil, err
	}
	if len(content) > maxBodyBytes {
		return nil, errBodyLimit
	}
	return content, nil
}

func validateDescriptor(descriptor Descriptor, now time.Time) (*url.URL, error) {
	upstream, err := url.Parse(descriptor.RelayURL)
	if err != nil || (upstream.Scheme != "http" && upstream.Scheme != "https") || upstream.Host == "" ||
		upstream.User != nil || upstream.Fragment != "" || descriptor.Name == "" || len(descriptor.RelayToken) < 32 ||
		!descriptor.ExpiresAt.After(now) {
		return nil, errors.New("Local MCP Relay descriptor is invalid or expired")
	}
	return upstream, nil
}

func mediaType(value string) string {
	if index := strings.IndexByte(value, ';'); index >= 0 {
		value = value[:index]
	}
	return strings.ToLower(strings.TrimSpace(value))
}

func copyHeaders(target, source http.Header) {
	nominated := connectionNominatedHeaders(source)
	for name, values := range source {
		lower := strings.ToLower(name)
		if lower == "host" || lower == "authorization" || lower == "content-length" ||
			lower == "cookie" || lower == "set-cookie" || lower == "forwarded" || lower == "via" ||
			strings.HasPrefix(lower, "x-forwarded-") || strings.HasPrefix(lower, "x-linger-") ||
			isHopByHopHeader(lower) || nominated[lower] {
			continue
		}
		for _, value := range values {
			target.Add(name, value)
		}
	}
}

func connectionNominatedHeaders(source http.Header) map[string]bool {
	values := source.Values("Connection")
	if len(values) == 0 {
		return nil
	}
	out := make(map[string]bool)
	for _, value := range values {
		for _, token := range strings.Split(value, ",") {
			if name := strings.ToLower(strings.TrimSpace(token)); name != "" {
				out[name] = true
			}
		}
	}
	return out
}

func isHopByHopHeader(name string) bool {
	switch name {
	case "connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade":
		return true
	default:
		return false
	}
}

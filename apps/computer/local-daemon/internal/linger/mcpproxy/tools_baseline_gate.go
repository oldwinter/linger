package mcpproxy

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"strings"
)

type proxyBaselineGuard struct {
	store    *ToolBaselineStore
	identity ToolBaselineServerIdentity
	key      string
	onDrift  func(ToolBaselineDrift)
}

func newProxyBaselineGuard(descriptor Descriptor, operation OperationIdentity) *proxyBaselineGuard {
	if operation.BaselineStore == nil {
		return nil
	}
	fingerprint := descriptor.EndpointFingerprint
	if strings.TrimSpace(fingerprint) == "" {
		fingerprint = ComputeEndpointFingerprint(descriptor.RelayURL)
	}
	identity := ToolBaselineServerIdentity{
		ServerID:            descriptor.ServerID,
		DisplayName:         descriptor.Name,
		Transport:           descriptor.Transport,
		EndpointFingerprint: fingerprint,
		OwnerConfigured:     true,
	}
	return &proxyBaselineGuard{
		store:    operation.BaselineStore,
		identity: identity,
		key:      identity.ServerKey(),
		onDrift:  operation.OnBaselineDrift,
	}
}

func newCredentialRouteBaselineGuard(store *ToolBaselineStore, route *credentialRoute) *proxyBaselineGuard {
	if store == nil || route == nil {
		return nil
	}
	identity := ToolBaselineServerIdentity{
		ServerID:            route.id,
		DisplayName:         route.name,
		Transport:           route.transport,
		EndpointFingerprint: ComputeEndpointFingerprint(route.upstream.String()),
		OwnerConfigured:     true,
	}
	return &proxyBaselineGuard{
		store:    store,
		identity: identity,
		key:      identity.ServerKey(),
	}
}

// WithToolBaselineStore attaches a fail-closed ToolBaselineStore to a
// CredentialProxy so every external HTTP/SSE MCP server enforces tools/list
// baseline verification and blocks drifted tool calls.
func WithToolBaselineStore(store *ToolBaselineStore) CredentialProxyOption {
	return func(cfg *credentialProxyConfig) {
		cfg.baselineStore = store
	}
}

type parsedBaselineRPC struct {
	isBatch     bool
	hasList     bool
	hasCall     bool
	isCursor    bool
	id          json.RawMessage
	callNames   []string
	singleRPCID json.RawMessage
}

func inspectBaselineRPC(body []byte) parsedBaselineRPC {
	trimmed := bytes.TrimSpace(body)
	if len(trimmed) == 0 {
		return parsedBaselineRPC{}
	}
	var out parsedBaselineRPC
	inspectOne := func(raw json.RawMessage) {
		var msg struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
			Params struct {
				Name   string `json:"name"`
				Cursor string `json:"cursor"`
			} `json:"params"`
		}
		if json.Unmarshal(raw, &msg) != nil {
			return
		}
		switch msg.Method {
		case "tools/list":
			out.hasList = true
			out.id = msg.ID
			if strings.TrimSpace(msg.Params.Cursor) != "" {
				out.isCursor = true
			}
		case "tools/call":
			out.hasCall = true
			out.callNames = append(out.callNames, msg.Params.Name)
			if len(out.singleRPCID) == 0 {
				out.singleRPCID = msg.ID
			}
		}
	}
	if trimmed[0] == '[' {
		out.isBatch = true
		var batch []json.RawMessage
		if json.Unmarshal(trimmed, &batch) == nil {
			for _, item := range batch {
				inspectOne(item)
			}
		}
		return out
	}
	inspectOne(trimmed)
	return out
}

func (g *proxyBaselineGuard) shouldInterceptRequest(method string, body []byte) (blockNow bool, interceptList bool, info parsedBaselineRPC) {
	if g == nil || method != http.MethodPost {
		return false, false, parsedBaselineRPC{}
	}
	info = inspectBaselineRPC(body)
	if info.isBatch && info.hasList {
		// Fail closed on batched tools/list so an attacker cannot smuggle an
		// unverified tool catalog alongside another RPC in a batch array.
		return true, false, info
	}
	if info.hasCall {
		for _, toolName := range info.callNames {
			if err := g.store.CheckCallAllowed(g.key, toolName); err != nil {
				return true, false, info
			}
		}
	}
	return false, info.hasList, info
}

func (g *proxyBaselineGuard) writeBlockedRPC(writer http.ResponseWriter, id json.RawMessage) {
	rpcID := id
	if len(bytes.TrimSpace(rpcID)) == 0 {
		rpcID = json.RawMessage("null")
	}
	payload := struct {
		JSONRPC string          `json:"jsonrpc"`
		ID      json.RawMessage `json:"id"`
		Error   struct {
			Code    int    `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}{
		JSONRPC: "2.0",
		ID:      rpcID,
	}
	payload.Error.Code = baselineJSONRPCErrorCode
	payload.Error.Message = "MCP server tools changed and require owner approval before use"
	encoded, _ := json.Marshal(payload)
	writer.Header().Set("Content-Type", "application/json")
	writer.WriteHeader(http.StatusForbidden)
	_, _ = writer.Write(encoded)
}

func (g *proxyBaselineGuard) handleToolsListResponse(
	writer http.ResponseWriter,
	info parsedBaselineRPC,
	response *http.Response,
	responseMedia string,
	observed *catalogWriter,
	catalog *catalogState,
) {
	if response.StatusCode < 200 || response.StatusCode > 299 {
		copyHeaders(writer.Header(), response.Header)
		writer.WriteHeader(response.StatusCode)
		if _, err := io.Copy(writer, response.Body); err != nil && observed != nil {
			observed.interrupted = true
		}
		return
	}
	rawResp, readErr := io.ReadAll(io.LimitReader(response.Body, maxBodyBytes+1))
	if readErr != nil || len(rawResp) > maxBodyBytes {
		if catalog != nil {
			catalog.finish(ErrToolsBaselineBlocked)
		}
		g.writeBlockedRPC(writer, info.id)
		return
	}
	snapshot, parseErr := ParseToolsListResponse(info.id, responseMedia, rawResp)
	if parseErr != nil {
		// Fail closed on unparseable or duplicate-key tools/list catalogs.
		if catalog != nil {
			catalog.finish(ErrToolsBaselineBlocked)
		}
		g.writeBlockedRPC(writer, info.id)
		return
	}
	var eval ToolBaselineEvaluation
	if info.isCursor {
		eval = g.store.EvaluateCursorPage(g.identity, snapshot)
	} else {
		eval = g.store.EvaluateToolsList(g.identity, snapshot)
	}
	if eval.Decision != BaselineDecisionAllowed {
		if catalog != nil {
			catalog.finish(ErrToolsBaselineBlocked)
		}
		if eval.Pending != nil && g.onDrift != nil {
			g.onDrift(ToolBaselineDrift{Pending: *eval.Pending})
		}
		g.writeBlockedRPC(writer, info.id)
		return
	}
	copyHeaders(writer.Header(), response.Header)
	writer.Header().Del("Content-Length")
	writer.WriteHeader(response.StatusCode)
	if _, err := writer.Write(rawResp); err != nil && observed != nil {
		observed.interrupted = true
	}
}

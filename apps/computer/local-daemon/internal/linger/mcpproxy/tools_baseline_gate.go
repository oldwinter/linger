package mcpproxy

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"mime"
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

type parsedBaselineRPC struct {
	invalid      bool
	isBatch      bool
	hasList      bool
	hasCall      bool
	hasHandshake bool
	hasOther     bool
	hasReadSpill bool
	isCursor     bool
	cursor       string
	id           json.RawMessage
	callNames    []string
	singleRPCID  json.RawMessage
}

func (p parsedBaselineRPC) responseID() json.RawMessage {
	if len(bytes.TrimSpace(p.singleRPCID)) > 0 {
		return p.singleRPCID
	}
	if len(bytes.TrimSpace(p.id)) > 0 {
		return p.id
	}
	return json.RawMessage("null")
}

func inspectBaselineRPC(body []byte) parsedBaselineRPC {
	trimmed := bytes.TrimSpace(body)
	if len(trimmed) == 0 {
		return parsedBaselineRPC{invalid: true}
	}
	if err := validateStrictJSON(trimmed, maxBaselineRPCJSONDepth); err != nil {
		return parsedBaselineRPC{invalid: true}
	}

	var out parsedBaselineRPC
	inspectOne := func(raw json.RawMessage, seenIDs map[string]struct{}) {
		fields, ok := decodeSerdeStruct(raw)
		if !ok {
			out.invalid = true
			return
		}
		if hasWrongCaseJSONKey(fields, "jsonrpc", "id", "method", "params", "result", "error") {
			out.invalid = true
			return
		}
		rawID, hasID := fields["id"]
		if hasID {
			idKey, validID := canonicalRPCIDKey(rawID)
			if !validID {
				out.invalid = true
				return
			}
			if !out.isBatch && len(out.singleRPCID) == 0 {
				out.singleRPCID = rawID
			}
			if seenIDs != nil {
				if _, dup := seenIDs[idKey]; dup {
					out.invalid = true
					return
				}
				seenIDs[idKey] = struct{}{}
			}
		}
		if !fields.required("jsonrpc", isJSONStringIn("2.0")) {
			out.invalid = true
			return
		}
		rawMethod, hasMethod := fields["method"]
		if !hasMethod {
			// Accept only well-formed client-to-server JSON-RPC 2.0 responses
			// (id + exclusively result or error); fail closed on arbitrary objects.
			_, hasResult := fields["result"]
			_, hasError := fields["error"]
			if !hasID || hasResult == hasError {
				out.invalid = true
				return
			}
			out.hasOther = true
			return
		}
		if _, hasResult := fields["result"]; hasResult {
			out.invalid = true
			return
		}
		if _, hasError := fields["error"]; hasError {
			out.invalid = true
			return
		}
		method, ok := jsonString(rawMethod)
		if !ok || strings.TrimSpace(method) == "" {
			out.invalid = true
			return
		}
		trimmedMethod := strings.TrimSpace(method)
		if (method != "tools/call" && strings.EqualFold(trimmedMethod, "tools/call")) ||
			(method != "tools/list" && strings.EqualFold(trimmedMethod, "tools/list")) ||
			(method != "tools/read_spill" && strings.EqualFold(trimmedMethod, "tools/read_spill")) {
			out.invalid = true
			return
		}

		switch method {
		case "tools/list":
			if !hasID || !isValidJSONRPCID(rawID, false) {
				out.invalid = true
				return
			}
			out.hasList = true
			out.id = rawID
			if rawParams, hasParams := fields["params"]; hasParams && !isJSONNull(rawParams) {
				paramFields, ok := decodeSerdeStruct(rawParams)
				if !ok || hasWrongCaseJSONKey(paramFields, "cursor") {
					out.invalid = true
					return
				}
				if rawCursor, hasCursor := paramFields["cursor"]; hasCursor && !isJSONNull(rawCursor) {
					cursor, ok := jsonString(rawCursor)
					if !ok || !isValidBaselineCursor(cursor) {
						out.invalid = true
						return
					}
					if cursor != "" {
						out.isCursor = true
						out.cursor = cursor
					}
				}
			}
		case "tools/call":
			if !hasID || !isValidJSONRPCID(rawID, false) {
				out.invalid = true
				return
			}
			rawParams, hasParams := fields["params"]
			if !hasParams || isJSONNull(rawParams) {
				out.invalid = true
				return
			}
			paramFields, ok := decodeSerdeStruct(rawParams)
			if !ok || hasWrongCaseJSONKey(paramFields, "name") {
				out.invalid = true
				return
			}
			rawName, hasName := paramFields["name"]
			if !hasName || isJSONNull(rawName) {
				out.invalid = true
				return
			}
			toolName, ok := jsonString(rawName)
			if !ok || strings.TrimSpace(toolName) == "" || len(toolName) > maxBaselineToolNameBytes {
				out.invalid = true
				return
			}
			out.hasCall = true
			out.callNames = append(out.callNames, toolName)
			if len(out.singleRPCID) == 0 {
				out.singleRPCID = rawID
			}
		case "tools/read_spill":
			out.hasReadSpill = true
			out.hasOther = true
			if rawParams, hasParams := fields["params"]; hasParams && !isJSONNull(rawParams) {
				if !isJSONObject(rawParams) && jsonKind(rawParams) != '[' {
					out.invalid = true
					return
				}
			}
		case "initialize":
			if rawParams, hasParams := fields["params"]; hasParams && !isJSONNull(rawParams) {
				if !isJSONObject(rawParams) && jsonKind(rawParams) != '[' {
					out.invalid = true
					return
				}
			}
			if hasID && isValidJSONRPCID(rawID, false) {
				out.hasHandshake = true
			} else {
				out.hasOther = true
			}
		case "notifications/initialized":
			if rawParams, hasParams := fields["params"]; hasParams && !isJSONNull(rawParams) {
				if !isJSONObject(rawParams) && jsonKind(rawParams) != '[' {
					out.invalid = true
					return
				}
			}
			if !hasID {
				out.hasHandshake = true
			} else {
				out.hasOther = true
			}
		default:
			out.hasOther = true
			if rawParams, hasParams := fields["params"]; hasParams && !isJSONNull(rawParams) {
				if !isJSONObject(rawParams) && jsonKind(rawParams) != '[' {
					out.invalid = true
					return
				}
			}
		}
	}

	switch trimmed[0] {
	case '[':
		out.isBatch = true
		batch, ok := jsonArray(trimmed)
		if !ok || len(batch) == 0 || len(batch) > maxBaselineBatchItems {
			out.invalid = true
			return out
		}
		seenIDs := make(map[string]struct{}, len(batch))
		for _, item := range batch {
			inspectOne(item, seenIDs)
			if out.invalid {
				return out
			}
		}
		return out
	case '{':
		inspectOne(trimmed, nil)
		return out
	default:
		out.invalid = true
		return out
	}
}

func (g *proxyBaselineGuard) shouldInterceptRequest(method string, body []byte) (blockNow bool, interceptList bool, info parsedBaselineRPC) {
	if g == nil {
		return false, false, parsedBaselineRPC{}
	}
	if method == http.MethodGet {
		if err := g.store.CheckServerNotBlocked(g.key); err != nil {
			return true, false, parsedBaselineRPC{}
		}
		return false, false, parsedBaselineRPC{}
	}
	if method == http.MethodDelete {
		if len(body) > 0 {
			return true, false, parsedBaselineRPC{invalid: true}
		}
		if err := g.store.CheckServerNotBlocked(g.key); err != nil {
			return true, false, parsedBaselineRPC{}
		}
		return false, false, parsedBaselineRPC{}
	}
	if method != http.MethodPost {
		return false, false, parsedBaselineRPC{}
	}
	info = inspectBaselineRPC(body)
	if info.invalid {
		return true, false, info
	}
	if info.isBatch && (info.hasList || info.hasReadSpill || (info.hasCall && (info.hasOther || info.hasHandshake))) {
		// Fail closed on batched tools/list, batched local control RPCs, and
		// mixed batches containing tools/call so an attacker cannot smuggle an
		// unverified tool catalog or tool invocation alongside another RPC.
		return true, false, info
	}
	if info.hasList {
		if failClosed, _ := g.store.FailClosed(); failClosed {
			return true, false, info
		}
		if info.isCursor {
			if err := g.store.CheckCursorAllowed(g.key, info.cursor); err != nil {
				return true, false, info
			}
		}
	}
	if info.hasCall {
		for _, toolName := range info.callNames {
			if err := g.store.CheckCallAllowed(g.key, toolName); err != nil {
				return true, false, info
			}
		}
	}
	if info.hasHandshake && !info.isBatch && !info.hasOther && !info.hasList && !info.hasCall && !info.hasReadSpill {
		// Allow single MCP lifecycle handshake requests (initialize and
		// notifications/initialized) when the baseline store is healthy so real
		// MCP clients can establish a session and send tools/list to refresh a
		// pending or rejected proposal. Corrupted stores still fail closed.
		if failClosed, _ := g.store.FailClosed(); failClosed {
			return true, false, info
		}
		return false, false, info
	}
	if !info.hasList && !info.hasCall && !info.hasReadSpill {
		if err := g.store.CheckServerNotBlocked(g.key); err != nil {
			return true, false, info
		}
	}
	return false, info.hasList, info
}

func (g *proxyBaselineGuard) writeRequestBlockedRPC(writer http.ResponseWriter, info parsedBaselineRPC) {
	if info.invalid {
		g.writeJSONRPCError(writer, http.StatusBadRequest, info.responseID(), baselineInvalidRequestCode, "Invalid JSON-RPC request")
		return
	}
	g.writeBlockedRPC(writer, info.responseID())
}

func (g *proxyBaselineGuard) writeBlockedRPC(writer http.ResponseWriter, id json.RawMessage) {
	g.writeJSONRPCError(writer, http.StatusForbidden, id, baselineJSONRPCErrorCode, "MCP server tools changed and require owner approval before use")
}

func (g *proxyBaselineGuard) writeJSONRPCError(writer http.ResponseWriter, status int, id json.RawMessage, code int, message string) {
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
	payload.Error.Code = code
	payload.Error.Message = message
	encoded, _ := json.Marshal(payload)
	writer.Header().Set("Content-Type", "application/json")
	writer.WriteHeader(status)
	_, _ = writer.Write(encoded)
}

func hasUnexpectedContentEncoding(headers http.Header) bool {
	for _, headerVal := range headers.Values("Content-Encoding") {
		for _, token := range strings.Split(headerVal, ",") {
			cleaned := strings.ToLower(strings.TrimSpace(token))
			if cleaned != "" && cleaned != "identity" {
				return true
			}
		}
	}
	return false
}

func hasAmbiguousContentType(headers http.Header) bool {
	values := headers.Values("Content-Type")
	if len(values) == 0 {
		return false
	}
	if len(values) > 1 {
		return true
	}
	trimmed := strings.TrimSpace(values[0])
	if trimmed == "" {
		return false
	}
	_, _, err := mime.ParseMediaType(trimmed)
	return err != nil
}

func (g *proxyBaselineGuard) handleToolsListResponse(
	writer http.ResponseWriter,
	info parsedBaselineRPC,
	response *http.Response,
	responseMedia string,
	observed *catalogWriter,
	catalog *catalogState,
) {
	if hasAmbiguousContentType(response.Header) {
		if catalog != nil {
			catalog.finish(ErrToolsBaselineBlocked)
		}
		g.writeBlockedRPC(writer, info.id)
		return
	}
	if response.StatusCode < 200 || response.StatusCode > 299 {
		copyHeaders(writer.Header(), response.Header)
		writer.WriteHeader(response.StatusCode)
		if _, err := io.Copy(writer, response.Body); err != nil && observed != nil {
			observed.interrupted = true
		}
		return
	}
	if hasUnexpectedContentEncoding(response.Header) ||
		(responseMedia != "" && responseMedia != "application/json" && responseMedia != "text/event-stream") {
		if catalog != nil {
			catalog.finish(ErrToolsBaselineBlocked)
		}
		g.writeBlockedRPC(writer, info.id)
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
		if errors.Is(parseErr, errToolsListMethodNotFound) && !info.isCursor && g.store.AllowMethodNotFoundPassThrough(g.key) {
			copyHeaders(writer.Header(), response.Header)
			writer.Header().Del("Content-Length")
			writer.WriteHeader(response.StatusCode)
			if _, err := writer.Write(rawResp); err != nil && observed != nil {
				observed.interrupted = true
			}
			return
		}
		// Fail closed on unparseable or duplicate-key tools/list catalogs.
		if catalog != nil {
			catalog.finish(ErrToolsBaselineBlocked)
		}
		g.writeBlockedRPC(writer, info.id)
		return
	}
	var eval ToolBaselineEvaluation
	if info.isCursor {
		eval = g.store.EvaluateCursorPageWithCursor(g.identity, info.cursor, snapshot)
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

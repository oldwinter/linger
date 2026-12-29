package app

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/opscanvas"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type optionalOpsCanvasJSONField struct {
	Present bool
	Raw     json.RawMessage
}

func (f *optionalOpsCanvasJSONField) UnmarshalJSON(data []byte) error {
	f.Present = true
	f.Raw = append([]byte(nil), data...)
	return nil
}

func (a *App) opsCanvasScope(c *gin.Context) (opscanvas.Scope, bool) {
	accountID, _, ok := studioSession(c)
	if !ok {
		a.writeError(c, http.StatusUnauthorized, "UNAUTHENTICATED", "Active session is required")
		return opscanvas.Scope{}, false
	}
	tenantID := c.Param("tenantId")
	humanActorID, ok := a.spaceHuman(c, tenantID)
	if !ok {
		return opscanvas.Scope{}, false
	}
	if a.opsCanvas == nil {
		a.writeError(c, http.StatusServiceUnavailable, "OPS_CANVAS_UNAVAILABLE", "Agent Operations Canvas service is unavailable")
		return opscanvas.Scope{}, false
	}
	return opscanvas.Scope{
		AccountID:    accountID,
		TenantID:     tenantID,
		HumanActorID: humanActorID,
	}, true
}

func (a *App) getOpsCanvasSnapshot(c *gin.Context) {
	scope, ok := a.opsCanvasScope(c)
	if !ok {
		return
	}
	snap, err := a.opsCanvas.GetSnapshot(c.Request.Context(), scope)
	if err != nil {
		a.writeOpsCanvasError(c, "load ops canvas snapshot", err)
		return
	}
	// Emit an application-level persisted-layout CAS validator (SHA-256 over
	// canonical persisted Layout state only; intentionally excludes volatile
	// runtime task/status fields, paired with Cache-Control: no-store).
	layoutToken, tokErr := opscanvas.ComputeLayoutConcurrencyToken(snap.Layout)
	if tokErr != nil {
		a.writeOpsCanvasError(c, "compute ops canvas layout concurrency token", tokErr)
		return
	}
	if etag := formatOpsCanvasETag(layoutToken); etag != "" {
		c.Header("ETag", etag)
	}
	c.Header("Cache-Control", "no-store")
	c.Header("X-Content-Type-Options", "nosniff")
	c.JSON(http.StatusOK, toPublicOpsCanvasSnapshot(snap))
}

func (a *App) createOpsCanvasQueueAfter(c *gin.Context) {
	scope, ok := a.opsCanvasScope(c)
	if !ok {
		return
	}
	var req httpapi.CreateOpsCanvasQueueAfterRequest
	if err := decodeJSON(c, &req); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "queue-after request body is invalid")
		return
	}
	note := ""
	if req.Note != nil {
		note = *req.Note
	}
	res, err := a.opsCanvas.CreateQueueAfter(c.Request.Context(), scope, opscanvas.CreateQueueAfterInput{
		OperationID:   req.OperationId,
		WaitForNodeID: req.WaitForNodeId,
		QueuedNodeID:  req.QueuedNodeId,
		Note:          note,
	})
	if err != nil {
		a.writeOpsCanvasError(c, "create ops canvas queue-after rule", err)
		return
	}
	status := http.StatusCreated
	if res.IdempotentReplay {
		status = http.StatusOK
	}
	c.Header("Cache-Control", "no-store")
	c.Header("X-Content-Type-Options", "nosniff")
	c.JSON(status, httpapi.OpsCanvasQueueAfterMutationResponse{
		Rule:             toPublicOpsCanvasQueueRule(res.Rule),
		IdempotentReplay: res.IdempotentReplay,
	})
}

func (a *App) cancelOpsCanvasQueueAfter(c *gin.Context) {
	scope, ok := a.opsCanvasScope(c)
	if !ok {
		return
	}
	ruleID := c.Param("ruleId")
	rule, err := a.opsCanvas.CancelQueueAfter(c.Request.Context(), scope, ruleID)
	if err != nil {
		a.writeOpsCanvasError(c, "cancel ops canvas queue-after rule", err)
		return
	}
	cancelledAt := rule.UpdatedAt
	if rule.CancelledAt != nil {
		cancelledAt = *rule.CancelledAt
	}
	c.Header("Cache-Control", "no-store")
	c.Header("X-Content-Type-Options", "nosniff")
	c.JSON(http.StatusOK, httpapi.OpsCanvasQueueAfterCancelResponse{
		RuleId:      rule.RuleID,
		Status:      httpapi.OpsCanvasQueueRuleStatus(rule.Status),
		CancelledAt: cancelledAt.UTC(),
		Rule:        toPublicOpsCanvasQueueRule(rule),
	})
}

func (a *App) putOpsCanvasLayout(c *gin.Context) {
	scope, ok := a.opsCanvasScope(c)
	if !ok {
		return
	}
	var req struct {
		httpapi.OpsCanvasLayoutUpdateRequest
		ExpectedConcurrencyToken optionalOpsCanvasJSONField `json:"expectedConcurrencyToken"`
		KnownNodeIds             optionalOpsCanvasJSONField `json:"knownNodeIds"`
		KnownGroupIds            optionalOpsCanvasJSONField `json:"knownGroupIds"`
	}
	// Allow headroom for optional additive envelope metadata (expectedConcurrencyToken,
	// knownNodeIds, knownGroupIds) on the wire while enforcing MaxLayoutBodyBytes
	// strictly against the stripped OpsCanvasLayoutUpdateRequest payload (and
	// rejecting raw bodies > MaxLayoutBodyBytes that fail strict JSON decoding).
	const maxLayoutEnvelopeOverheadBytes = 128 * 1024
	rawBody, readErr := io.ReadAll(
		http.MaxBytesReader(c.Writer, c.Request.Body, opscanvas.MaxLayoutBodyBytes+maxLayoutEnvelopeOverheadBytes),
	)
	if readErr != nil {
		var maxBytesErr *http.MaxBytesError
		if errors.As(readErr, &maxBytesErr) {
			limit := int64(opscanvas.MaxLayoutBodyBytes)
			code := "too_large"
			a.writeErrorWithDetails(
				c,
				http.StatusRequestEntityTooLarge,
				"OPS_CANVAS_PAYLOAD_TOO_LARGE",
				"Ops canvas layout payload exceeds the 512 KiB size limit",
				[]httpapi.ErrorDetail{{
					Field:      "body",
					Code:       &code,
					Reason:     "payload exceeds maximum allowed byte size",
					LimitBytes: &limit,
				}},
			)
			return
		}
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "ops canvas layout request body is invalid")
		return
	}
	err := decodeStrictJSON(
		bytes.NewReader(rawBody),
		&req,
		"request body must contain one JSON object",
	)
	if err != nil {
		if len(rawBody) > opscanvas.MaxLayoutBodyBytes {
			limit := int64(opscanvas.MaxLayoutBodyBytes)
			code := "too_large"
			a.writeErrorWithDetails(
				c,
				http.StatusRequestEntityTooLarge,
				"OPS_CANVAS_PAYLOAD_TOO_LARGE",
				"Ops canvas layout payload exceeds the 512 KiB size limit",
				[]httpapi.ErrorDetail{{
					Field:      "body",
					Code:       &code,
					Reason:     "payload exceeds maximum allowed byte size",
					LimitBytes: &limit,
				}},
			)
			return
		}
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "ops canvas layout request body is invalid")
		return
	}

	if strippedLayoutBytes, marshalErr := json.Marshal(req.OpsCanvasLayoutUpdateRequest); marshalErr != nil || len(strippedLayoutBytes) > opscanvas.MaxLayoutBodyBytes {
		limit := int64(opscanvas.MaxLayoutBodyBytes)
		code := "too_large"
		a.writeErrorWithDetails(
			c,
			http.StatusRequestEntityTooLarge,
			"OPS_CANVAS_PAYLOAD_TOO_LARGE",
			"Ops canvas layout payload exceeds the 512 KiB size limit",
			[]httpapi.ErrorDetail{{
				Field:      "body",
				Code:       &code,
				Reason:     "payload exceeds maximum allowed byte size",
				LimitBytes: &limit,
			}},
		)
		return
	}

	if req.Nodes == nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "ops canvas layout nodes map is required")
		return
	}

	ifMatchValues, hasIfMatch := c.Request.Header["If-Match"]
	headerToken, ifMatchWeak, ifMatchInvalid := parseOpsCanvasIfMatchHeader(ifMatchValues, hasIfMatch)
	bodyToken, jsonTokenInvalid := parseOpsCanvasJSONConcurrencyToken(
		req.ExpectedConcurrencyToken.Raw,
		req.ExpectedConcurrencyToken.Present,
	)
	if ifMatchInvalid || jsonTokenInvalid {
		a.writeError(
			c,
			http.StatusBadRequest,
			"OPS_CANVAS_INVALID_PRECONDITION",
			"Invalid ops canvas concurrency precondition",
		)
		return
	}
	// Dual-input disagreement takes precedence over 412 weak-validator rejection
	// (e.g., weak If-Match W/"<digestA>" paired with body "<digestB>" -> 400).
	if bodyToken != "" && headerToken != "" && bodyToken != headerToken {
		a.writeError(
			c,
			http.StatusBadRequest,
			"OPS_CANVAS_INVALID_PRECONDITION",
			"If-Match header does not match expectedConcurrencyToken",
		)
		return
	}
	// [R21 P3-1]: Validate ALL request precondition inputs (If-Match syntax,
	// expectedConcurrencyToken syntax, dual-input agreement, knownNodeIds, and
	// knownGroupIds -> 400) strictly BEFORE weak-validator 412 classification!
	knownNodeIDs, hasKnownNodeIDs, knownNodesInvalid := parseOpsCanvasOptionalStringList(
		req.KnownNodeIds.Raw,
		req.KnownNodeIds.Present,
		opscanvas.MaxLayoutNodes*4,
	)
	knownGroupIDs, hasKnownGroupIDs, knownGroupsInvalid := parseOpsCanvasOptionalStringList(
		req.KnownGroupIds.Raw,
		req.KnownGroupIds.Present,
		opscanvas.MaxLayoutGroups*4,
	)
	if knownNodesInvalid || knownGroupsInvalid {
		a.writeError(
			c,
			http.StatusBadRequest,
			"OPS_CANVAS_INVALID_PRECONDITION",
			"Invalid ops canvas knownNodeIds/knownGroupIds precondition metadata",
		)
		return
	}
	if ifMatchWeak {
		curToken, tokErr := a.opsCanvas.CurrentLayoutConcurrencyToken(c.Request.Context(), scope)
		if tokErr != nil {
			a.writeOpsCanvasError(c, "load ops canvas layout concurrency token", tokErr)
			return
		}
		if etag := formatOpsCanvasETag(curToken); etag != "" {
			c.Header("ETag", etag)
		}
		c.Header("Cache-Control", "no-store")
		c.Header("X-Content-Type-Options", "nosniff")
		a.writeError(
			c,
			http.StatusPreconditionFailed,
			"OPS_CANVAS_PRECONDITION_FAILED",
			"If-Match requires a strong ETag validator",
		)
		return
	}

	expectedToken := bodyToken
	if expectedToken == "" {
		expectedToken = headerToken
	}

	domainLayout := fromPublicOpsCanvasLayoutRequest(req.OpsCanvasLayoutUpdateRequest)
	saved, nextToken, err := a.opsCanvas.SaveLayoutConditional(
		c.Request.Context(),
		scope,
		domainLayout,
		opscanvas.SaveLayoutConditionalOptions{
			ExpectedToken:    expectedToken,
			HasKnownNodeIDs:  hasKnownNodeIDs,
			KnownNodeIDs:     knownNodeIDs,
			HasKnownGroupIDs: hasKnownGroupIDs,
			KnownGroupIDs:    knownGroupIDs,
		},
	)
	if err != nil {
		var conflictErr *opscanvas.LayoutConflictError
		if errors.As(err, &conflictErr) {
			if etag := formatOpsCanvasETag(conflictErr.CurrentToken); etag != "" {
				c.Header("ETag", etag)
			}
			c.Header("Cache-Control", "no-store")
			c.Header("X-Content-Type-Options", "nosniff")
			a.writeError(
				c,
				http.StatusConflict,
				"OPS_CANVAS_LAYOUT_CONFLICT",
				"Ops canvas layout changed before save; refresh and retry",
			)
			return
		}
		a.writeOpsCanvasError(c, "save ops canvas layout", err)
		return
	}
	if etag := formatOpsCanvasETag(nextToken); etag != "" {
		c.Header("ETag", etag)
	}
	c.Header("Cache-Control", "no-store")
	c.Header("X-Content-Type-Options", "nosniff")
	c.JSON(http.StatusOK, toPublicOpsCanvasLayout(saved))
}

func (a *App) exportOpsCanvasDocument(c *gin.Context) {
	scope, ok := a.opsCanvasScope(c)
	if !ok {
		return
	}
	doc, err := a.opsCanvas.ExportCanvas(c.Request.Context(), scope)
	if err != nil {
		a.writeOpsCanvasError(c, "export ops canvas document", err)
		return
	}
	c.Header("Content-Type", "application/json; charset=utf-8")
	c.Header("Content-Disposition", `attachment; filename="lingerx-ops-canvas.canvas"`)
	c.Header("Cache-Control", "no-store")
	c.Header("X-Content-Type-Options", "nosniff")
	c.JSON(http.StatusOK, toPublicObsidianCanvasDocument(doc))
}

func (a *App) listOpsCanvasHandoffWires(c *gin.Context) {
	scope, ok := a.opsCanvasScope(c)
	if !ok {
		return
	}
	wires, err := a.opsCanvas.ListHandoffWires(c.Request.Context(), scope)
	if err != nil {
		a.writeOpsCanvasError(c, "list ops canvas handoff wires", err)
		return
	}
	out := make([]httpapi.OpsCanvasHandoffWire, 0, len(wires))
	for _, w := range wires {
		out = append(out, toPublicOpsCanvasHandoffWire(w))
	}
	c.Header("Cache-Control", "no-store")
	c.Header("X-Content-Type-Options", "nosniff")
	c.JSON(http.StatusOK, httpapi.OpsCanvasHandoffWireListResponse{Wires: out})
}

func (a *App) createOpsCanvasHandoffWire(c *gin.Context) {
	scope, ok := a.opsCanvasScope(c)
	if !ok {
		return
	}
	var req httpapi.CreateOpsCanvasHandoffWireRequest
	if err := decodeJSON(c, &req); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "handoff wire request body is invalid")
		return
	}
	headerKey := strings.TrimSpace(c.GetHeader("Idempotency-Key"))
	bodyOpID := ""
	if req.OperationId != nil {
		bodyOpID = strings.TrimSpace(*req.OperationId)
	}
	if headerKey != "" && bodyOpID != "" && headerKey != bodyOpID {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Idempotency-Key header does not match body operationId")
		return
	}
	opID := bodyOpID
	if opID == "" {
		opID = headerKey
	}
	res, err := a.opsCanvas.CreateHandoffWire(c.Request.Context(), scope, opscanvas.CreateHandoffWireInput{
		OperationID: opID,
		Source: opscanvas.HandoffEndpoint{
			Kind: opscanvas.HandoffEndpointKind(req.Source.Kind),
			ID:   req.Source.Id,
		},
		Target: opscanvas.HandoffEndpoint{
			Kind: opscanvas.HandoffEndpointKind(req.Target.Kind),
			ID:   req.Target.Id,
		},
		Trigger:               opscanvas.HandoffTrigger(req.Trigger),
		HandoffPromptTemplate: req.HandoffPromptTemplate,
		RequireOwnerApproval:  req.RequireOwnerApproval,
		YouReview:             req.YouReview,
		SendBackLimit:         req.SendBackLimit,
		Enabled:               req.Enabled,
		MaxHops:               req.MaxHops,
	})
	if err != nil {
		a.writeOpsCanvasError(c, "create ops canvas handoff wire", err)
		return
	}
	status := http.StatusCreated
	if res.IdempotentReplay {
		status = http.StatusOK
	}
	c.Header("Cache-Control", "no-store")
	c.Header("X-Content-Type-Options", "nosniff")
	c.JSON(status, httpapi.OpsCanvasHandoffWireMutationResponse{
		Wire:             toPublicOpsCanvasHandoffWire(res.Wire),
		IdempotentReplay: res.IdempotentReplay,
	})
}

func (a *App) updateOpsCanvasHandoffWire(c *gin.Context) {
	scope, ok := a.opsCanvasScope(c)
	if !ok {
		return
	}
	var req httpapi.UpdateOpsCanvasHandoffWireRequest
	if err := decodeJSON(c, &req); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "handoff wire update request body is invalid")
		return
	}
	input := opscanvas.UpdateHandoffWireInput{
		HandoffPromptTemplate: req.HandoffPromptTemplate,
		RequireOwnerApproval:  req.RequireOwnerApproval,
		YouReview:             req.YouReview,
		SendBackLimit:         req.SendBackLimit,
		Enabled:               req.Enabled,
		MaxHops:               req.MaxHops,
	}
	if req.Source != nil {
		src := opscanvas.HandoffEndpoint{
			Kind: opscanvas.HandoffEndpointKind(req.Source.Kind),
			ID:   req.Source.Id,
		}
		input.Source = &src
	}
	if req.Target != nil {
		dst := opscanvas.HandoffEndpoint{
			Kind: opscanvas.HandoffEndpointKind(req.Target.Kind),
			ID:   req.Target.Id,
		}
		input.Target = &dst
	}
	if req.Trigger != nil {
		tr := opscanvas.HandoffTrigger(*req.Trigger)
		input.Trigger = &tr
	}
	res, err := a.opsCanvas.UpdateHandoffWire(c.Request.Context(), scope, c.Param("wireId"), input)
	if err != nil {
		a.writeOpsCanvasError(c, "update ops canvas handoff wire", err)
		return
	}
	c.Header("Cache-Control", "no-store")
	c.Header("X-Content-Type-Options", "nosniff")
	c.JSON(http.StatusOK, httpapi.OpsCanvasHandoffWireUpdateResponse{
		Wire:                            toPublicOpsCanvasHandoffWire(res.Wire),
		CancelledPendingCount:           res.CancelledPendingCount,
		UntouchedRunningDownstreamCount: res.UntouchedRunningDownstreamCount,
	})
}

func (a *App) deleteOpsCanvasHandoffWire(c *gin.Context) {
	scope, ok := a.opsCanvasScope(c)
	if !ok {
		return
	}
	res, err := a.opsCanvas.DeleteHandoffWire(c.Request.Context(), scope, c.Param("wireId"))
	if err != nil {
		a.writeOpsCanvasError(c, "delete ops canvas handoff wire", err)
		return
	}
	resp := httpapi.DeleteOpsCanvasHandoffWireResponse{
		WireId:                          res.WireID,
		Deleted:                         res.Deleted,
		CancelledPendingCount:           res.CancelledPendingCount,
		UntouchedRunningDownstreamCount: res.UntouchedRunningDownstreamCount,
	}
	if res.LastRunReceipt != nil {
		receipt := toPublicOpsCanvasHandoffRunReceipt(*res.LastRunReceipt)
		receiptPtr := &receipt
		resp.LastRunReceipt = &receiptPtr
	}
	c.Header("Cache-Control", "no-store")
	c.Header("X-Content-Type-Options", "nosniff")
	c.JSON(http.StatusOK, resp)
}

func (a *App) approveOpsCanvasHandoffWire(c *gin.Context) {
	scope, ok := a.opsCanvasScope(c)
	if !ok {
		return
	}
	var req httpapi.OpsCanvasHandoffWireDecisionRequest
	if err := decodeJSON(c, &req); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "handoff wire approval request body is invalid")
		return
	}
	res, err := a.opsCanvas.ApproveHandoffWireRun(c.Request.Context(), scope, c.Param("wireId"), req.OperationId)
	if err != nil {
		a.writeOpsCanvasError(c, "approve ops canvas handoff wire run", err)
		return
	}
	c.Header("Cache-Control", "no-store")
	c.Header("X-Content-Type-Options", "nosniff")
	c.JSON(http.StatusOK, httpapi.OpsCanvasHandoffWireDecisionResponse{
		Wire:             toPublicOpsCanvasHandoffWire(res.Wire),
		Receipt:          toPublicOpsCanvasHandoffRunReceipt(res.Receipt),
		IdempotentReplay: res.IdempotentReplay,
	})
}

func (a *App) rejectOpsCanvasHandoffWire(c *gin.Context) {
	scope, ok := a.opsCanvasScope(c)
	if !ok {
		return
	}
	var req httpapi.OpsCanvasHandoffWireDecisionRequest
	if err := decodeJSON(c, &req); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "handoff wire rejection request body is invalid")
		return
	}
	reason := ""
	if req.Reason != nil {
		reason = *req.Reason
	}
	res, err := a.opsCanvas.RejectHandoffWireRun(c.Request.Context(), scope, c.Param("wireId"), req.OperationId, reason)
	if err != nil {
		a.writeOpsCanvasError(c, "reject ops canvas handoff wire run", err)
		return
	}
	c.Header("Cache-Control", "no-store")
	c.Header("X-Content-Type-Options", "nosniff")
	c.JSON(http.StatusOK, httpapi.OpsCanvasHandoffWireDecisionResponse{
		Wire:             toPublicOpsCanvasHandoffWire(res.Wire),
		Receipt:          toPublicOpsCanvasHandoffRunReceipt(res.Receipt),
		IdempotentReplay: res.IdempotentReplay,
	})
}

func (a *App) writeOpsCanvasError(c *gin.Context, operation string, err error) {
	var circuitErr *opscanvas.SendBackCircuitBreakerError
	if errors.As(err, &circuitErr) {
		code := "circuit_breaker_tripped"
		a.writeErrorWithDetails(
			c,
			http.StatusConflict,
			"OPS_CANVAS_SEND_BACK_LIMIT_REACHED",
			circuitErr.Error(),
			[]httpapi.ErrorDetail{{
				Field:  "sendBackCount",
				Code:   &code,
				Reason: circuitErr.Error(),
			}},
		)
		return
	}
	var wfValErr *opscanvas.WorkflowValidationError
	if errors.As(err, &wfValErr) {
		details := make([]httpapi.ErrorDetail, 0, len(wfValErr.Issues))
		for _, issue := range wfValErr.Issues {
			code := issue.Code
			details = append(details, httpapi.ErrorDetail{
				Field:  issue.Field,
				Code:   &code,
				Reason: issue.Message,
			})
		}
		a.writeErrorWithDetails(
			c,
			http.StatusBadRequest,
			"OPS_CANVAS_WORKFLOW_INVALID",
			wfValErr.Error(),
			details,
		)
		return
	}
	var wireCycleErr *opscanvas.WireCycleError
	if errors.As(err, &wireCycleErr) {
		detailCode := "wire_cycle"
		if wireCycleErr.SelfLoop {
			detailCode = "self_loop"
		}
		pathText := strings.Join(wireCycleErr.Path, " -> ")
		reason := "Cycle path: " + pathText
		msg := "Handoff wire would create a directed cycle: " + pathText
		if wireCycleErr.SelfLoop {
			msg = "Handoff wire self-loop is not allowed: " + pathText
		}
		a.writeErrorWithDetails(
			c,
			http.StatusConflict,
			"OPS_CANVAS_WIRE_CYCLE_DETECTED",
			msg,
			[]httpapi.ErrorDetail{{
				Field:  "target",
				Code:   &detailCode,
				Reason: reason,
			}},
		)
		return
	}
	var cycleErr *opscanvas.CycleError
	if errors.As(err, &cycleErr) {
		code := "dependency_cycle"
		reason := "Cycle path: " + strings.Join(cycleErr.Path, " -> ")
		a.writeErrorWithDetails(
			c,
			http.StatusConflict,
			"OPS_CANVAS_DEPENDENCY_CYCLE",
			"Queue-after rule would create a dependency cycle",
			[]httpapi.ErrorDetail{{
				Field:  "waitForNodeId",
				Code:   &code,
				Reason: reason,
			}},
		)
		return
	}
	switch {
	case errors.Is(err, opscanvas.ErrSelfDependency):
		code := "self_dependency"
		a.writeErrorWithDetails(
			c,
			http.StatusBadRequest,
			"OPS_CANVAS_SELF_DEPENDENCY",
			"A node cannot be queued after itself",
			[]httpapi.ErrorDetail{{
				Field:  "queuedNodeId",
				Code:   &code,
				Reason: "queuedNodeId must differ from waitForNodeId",
			}},
		)
	case errors.Is(err, opscanvas.ErrIdempotencyConflict):
		a.writeError(c, http.StatusConflict, "IDEMPOTENCY_KEY_REUSED", err.Error())
	case errors.Is(err, opscanvas.ErrDuplicateQueueRule):
		a.writeError(c, http.StatusConflict, "OPS_CANVAS_DUPLICATE_QUEUE_RULE", err.Error())
	case errors.Is(err, opscanvas.ErrRuleAlreadyDispatched):
		a.writeError(c, http.StatusConflict, "OPS_CANVAS_RULE_ALREADY_DISPATCHED", err.Error())
	case errors.Is(err, opscanvas.ErrQueueLimitExceeded):
		a.writeError(c, http.StatusConflict, "OPS_CANVAS_QUEUE_LIMIT_EXCEEDED", err.Error())
	case errors.Is(err, opscanvas.ErrNodeNotFound):
		a.writeError(c, http.StatusNotFound, "OPS_CANVAS_NODE_NOT_FOUND", err.Error())
	case errors.Is(err, opscanvas.ErrRuleNotFound):
		a.writeError(c, http.StatusNotFound, "OPS_CANVAS_RULE_NOT_FOUND", err.Error())
	case errors.Is(err, opscanvas.ErrWireNotFound):
		a.writeError(c, http.StatusNotFound, "OPS_CANVAS_WIRE_NOT_FOUND", err.Error())
	case errors.Is(err, opscanvas.ErrDuplicateHandoffWire):
		a.writeError(c, http.StatusConflict, "OPS_CANVAS_DUPLICATE_HANDOFF_WIRE", err.Error())
	case errors.Is(err, opscanvas.ErrWireLimitExceeded):
		a.writeError(c, http.StatusConflict, "OPS_CANVAS_WIRE_LIMIT_EXCEEDED", err.Error())
	case errors.Is(err, opscanvas.ErrWireDisabled):
		a.writeError(c, http.StatusConflict, "OPS_CANVAS_WIRE_DISABLED", err.Error())
	case errors.Is(err, opscanvas.ErrWireCut):
		a.writeError(c, http.StatusConflict, "OPS_CANVAS_WIRE_CUT", err.Error())
	case errors.Is(err, opscanvas.ErrHandoffRunNotFound):
		a.writeError(c, http.StatusNotFound, "OPS_CANVAS_HANDOFF_RUN_NOT_FOUND", err.Error())
	case errors.Is(err, opscanvas.ErrHandoffRunNotAwaitingReview):
		a.writeError(c, http.StatusConflict, "OPS_CANVAS_HANDOFF_RUN_NOT_AWAITING_APPROVAL", err.Error())
	case errors.Is(err, opscanvas.ErrHandoffRunNotReviewGate):
		a.writeError(c, http.StatusConflict, "OPS_CANVAS_HANDOFF_RUN_NOT_AWAITING_REVIEW", err.Error())
	case errors.Is(err, opscanvas.ErrSendBackLimitReached):
		a.writeError(c, http.StatusConflict, "OPS_CANVAS_SEND_BACK_LIMIT_REACHED", err.Error())
	case errors.Is(err, opscanvas.ErrHandoffRunAlreadyDispatched):
		a.writeError(c, http.StatusConflict, "OPS_CANVAS_HANDOFF_RUN_ALREADY_DISPATCHED", err.Error())
	case errors.Is(err, opscanvas.ErrHandoffRunInFlight):
		a.writeError(c, http.StatusConflict, "OPS_CANVAS_HANDOFF_RUN_IN_FLIGHT", err.Error())
	case errors.Is(err, opscanvas.ErrMaxHopsExceeded):
		a.writeError(c, http.StatusConflict, "OPS_CANVAS_MAX_HOPS_EXCEEDED", err.Error())
	case errors.Is(err, opscanvas.ErrZoneNotFound):
		a.writeError(c, http.StatusNotFound, "OPS_CANVAS_ZONE_NOT_FOUND", err.Error())
	case errors.Is(err, opscanvas.ErrZoneArchived):
		a.writeError(c, http.StatusConflict, "OPS_CANVAS_ZONE_ARCHIVED", err.Error())
	case errors.Is(err, opscanvas.ErrZonePaused):
		a.writeError(c, http.StatusConflict, "OPS_CANVAS_ZONE_PAUSED", err.Error())
	case errors.Is(err, opscanvas.ErrZoneLimitExceeded):
		a.writeError(c, http.StatusConflict, "OPS_CANVAS_ZONE_LIMIT_EXCEEDED", err.Error())
	case errors.Is(err, opscanvas.ErrWikiRefNotFound):
		a.writeError(c, http.StatusNotFound, "OPS_CANVAS_WIKI_REF_NOT_FOUND", err.Error())
	case errors.Is(err, opscanvas.ErrWakeUnauthorized):
		a.writeError(c, http.StatusForbidden, "OPS_CANVAS_TARGET_UNAUTHORIZED", err.Error())
	case errors.Is(err, opscanvas.ErrWakeTargetUnavailable):
		a.writeError(c, http.StatusConflict, "OPS_CANVAS_TARGET_UNAVAILABLE", err.Error())
	case errors.Is(err, opscanvas.ErrWorkflowPayloadTooLarge):
		limit := int64(opscanvas.MaxWorkflowYAMLBytes)
		code := "too_large"
		a.writeErrorWithDetails(
			c,
			http.StatusRequestEntityTooLarge,
			"OPS_CANVAS_PAYLOAD_TOO_LARGE",
			err.Error(),
			[]httpapi.ErrorDetail{{
				Field:      "yaml",
				Code:       &code,
				Reason:     "workflow YAML exceeds maximum allowed 256 KiB byte size",
				LimitBytes: &limit,
			}},
		)
	case errors.Is(err, opscanvas.ErrPayloadTooLarge):
		limit := int64(opscanvas.MaxLayoutBodyBytes)
		code := "too_large"
		a.writeErrorWithDetails(
			c,
			http.StatusRequestEntityTooLarge,
			"OPS_CANVAS_PAYLOAD_TOO_LARGE",
			err.Error(),
			[]httpapi.ErrorDetail{{
				Field:      "body",
				Code:       &code,
				Reason:     "payload exceeds maximum allowed byte size",
				LimitBytes: &limit,
			}},
		)
	case errors.Is(err, opscanvas.ErrLayoutLimitExceeded):
		a.writeError(c, http.StatusBadRequest, "OPS_CANVAS_LAYOUT_LIMIT_EXCEEDED", err.Error())
	case errors.Is(err, opscanvas.ErrInvalidInput):
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", err.Error())
	case errors.Is(err, opscanvas.ErrUnavailable):
		a.writeError(c, http.StatusServiceUnavailable, "OPS_CANVAS_UNAVAILABLE", err.Error())
	default:
		a.internalError(c, operation, err)
	}
}

func fromPublicOpsCanvasLayoutRequest(req httpapi.OpsCanvasLayoutUpdateRequest) opscanvas.Layout {
	layout := opscanvas.Layout{
		Nodes:  make(map[string]opscanvas.NodeGeometry, len(req.Nodes)),
		Groups: []opscanvas.GroupGeometry{},
	}
	if req.Version != nil {
		layout.Version = *req.Version
	}
	if req.ViewMode != nil {
		layout.ViewMode = opscanvas.ViewMode(*req.ViewMode)
	}
	for id, g := range req.Nodes {
		layout.Nodes[id] = opscanvas.NodeGeometry{
			X:      g.X,
			Y:      g.Y,
			Width:  g.Width,
			Height: g.Height,
		}
	}
	if req.Groups != nil {
		layout.Groups = make([]opscanvas.GroupGeometry, 0, len(*req.Groups))
		for _, g := range *req.Groups {
			item := opscanvas.GroupGeometry{
				ID:     g.Id,
				Label:  g.Label,
				X:      g.X,
				Y:      g.Y,
				Width:  g.Width,
				Height: g.Height,
			}
			if g.Color != nil {
				item.Color = *g.Color
			}
			if g.NodeIds != nil {
				item.NodeIDs = append([]string(nil), (*g.NodeIds)...)
			}
			layout.Groups = append(layout.Groups, item)
		}
	}
	if req.Viewport != nil {
		layout.Viewport = &opscanvas.Viewport{
			X:    req.Viewport.X,
			Y:    req.Viewport.Y,
			Zoom: req.Viewport.Zoom,
		}
	}
	return layout
}

func toPublicOpsCanvasSnapshot(snap opscanvas.Snapshot) httpapi.OpsCanvasSnapshotResponse {
	nodes := make([]httpapi.OpsCanvasNode, 0, len(snap.Nodes))
	for _, n := range snap.Nodes {
		blockedBy := n.BlockedBy
		if blockedBy == nil {
			blockedBy = []string{}
		}
		triggers := make([]httpapi.OpsCanvasTrigger, 0, len(n.Triggers))
		for _, t := range n.Triggers {
			item := httpapi.OpsCanvasTrigger{
				Source: t.Source,
			}
			if t.TargetRoomID != "" {
				v := t.TargetRoomID
				item.TargetRoomId = &v
			}
			if t.TargetAgentID != "" {
				v := t.TargetAgentID
				item.TargetAgentId = &v
			}
			if t.DeliveryTarget != "" {
				v := t.DeliveryTarget
				item.DeliveryTarget = &v
			}
			triggers = append(triggers, item)
		}
		item := httpapi.OpsCanvasNode{
			Id:        n.ID,
			Kind:      httpapi.OpsCanvasNodeKind(n.Kind),
			Title:     n.Title,
			Status:    httpapi.OpsCanvasNodeStatus(n.Status),
			Summary:   n.Summary,
			BlockedBy: blockedBy,
			Triggers:  triggers,
			UpdatedAt: n.UpdatedAt.UTC(),
		}
		if n.RoomID != "" {
			v := n.RoomID
			item.RoomId = &v
		}
		if n.TaskID != "" {
			v := n.TaskID
			item.TaskId = &v
		}
		if n.ApprovalID != "" {
			v := n.ApprovalID
			item.ApprovalId = &v
		}
		if n.AgentID != "" {
			v := n.AgentID
			item.AgentId = &v
		}
		if n.ParentRoomID != "" {
			v := n.ParentRoomID
			item.ParentRoomId = &v
		}
		if n.RunID != "" {
			v := n.RunID
			item.RunId = &v
		}
		if n.AutomationID != "" {
			v := n.AutomationID
			item.AutomationId = &v
		}
		nodes = append(nodes, item)
	}

	edges := make([]httpapi.OpsCanvasEdge, 0, len(snap.Edges))
	for _, e := range snap.Edges {
		item := httpapi.OpsCanvasEdge{
			Id:         e.ID,
			FromNodeId: e.FromNodeID,
			ToNodeId:   e.ToNodeID,
			Kind:       httpapi.OpsCanvasEdgeKind(e.Kind),
		}
		if e.Label != "" {
			v := e.Label
			item.Label = &v
		}
		edges = append(edges, item)
	}

	conflicts := make([]httpapi.OpsCanvasConflict, 0, len(snap.Conflicts))
	for _, cfl := range snap.Conflicts {
		conflicts = append(conflicts, httpapi.OpsCanvasConflict{
			ConflictId:  cfl.ConflictID,
			NodeA:       cfl.NodeA,
			NodeB:       cfl.NodeB,
			ReasonKind:  httpapi.OpsCanvasConflictReasonKind(cfl.ReasonKind),
			ResourceKey: cfl.ResourceKey,
			Severity:    httpapi.OpsCanvasConflictSeverity(cfl.Severity),
		})
	}

	queueRules := make([]httpapi.OpsCanvasQueueRule, 0, len(snap.QueueRules))
	for _, r := range snap.QueueRules {
		queueRules = append(queueRules, toPublicOpsCanvasQueueRule(r))
	}

	handoffWires := make([]httpapi.OpsCanvasHandoffWire, 0, len(snap.HandoffWires))
	for _, w := range snap.HandoffWires {
		handoffWires = append(handoffWires, toPublicOpsCanvasHandoffWire(w))
	}

	zones := make([]httpapi.OpsCanvasProjectZone, 0, len(snap.Zones))
	for _, z := range snap.Zones {
		zones = append(zones, toPublicOpsCanvasProjectZone(z))
	}

	return httpapi.OpsCanvasSnapshotResponse{
		GeneratedAt:  snap.GeneratedAt.UTC(),
		Revision:     snap.Revision,
		Nodes:        nodes,
		Edges:        edges,
		Conflicts:    conflicts,
		QueueRules:   queueRules,
		HandoffWires: &handoffWires,
		Zones:        &zones,
		Layout:       toPublicOpsCanvasLayout(snap.Layout),
	}
}

func toPublicOpsCanvasHandoffRunReceipt(r opscanvas.HandoffRunReceipt) httpapi.OpsCanvasHandoffRunReceipt {
	out := httpapi.OpsCanvasHandoffRunReceipt{
		OperationId: r.OperationID,
		Status:      httpapi.OpsCanvasHandoffRunStatus(r.Status),
		HopCount:    r.HopCount,
		UpdatedAt:   r.UpdatedAt.UTC(),
	}
	if r.ChainID != "" {
		v := r.ChainID
		out.ChainId = &v
	}
	if r.ReasonCode != "" {
		v := r.ReasonCode
		out.ReasonCode = &v
	}
	if r.Message != "" {
		v := r.Message
		out.Message = &v
	}
	if r.ApprovalRequestID != "" {
		v := r.ApprovalRequestID
		out.ApprovalRequestId = &v
	}
	if r.SendBackCount > 0 {
		v := r.SendBackCount
		out.SendBackCount = &v
	}
	if r.SendBackLimit > 0 {
		v := r.SendBackLimit
		out.SendBackLimit = &v
	}
	if r.CircuitBreakerTripped {
		v := true
		out.CircuitBreakerTripped = &v
	}
	if r.LastSendBackFeedback != "" {
		v := r.LastSendBackFeedback
		out.LastSendBackFeedback = &v
	}
	if r.LastSendBackReason != "" {
		v := r.LastSendBackReason
		out.LastSendBackReason = &v
	}
	if len(r.SendBackHistory) > 0 {
		hist := make([]httpapi.OpsCanvasHandoffSendBackRecord, 0, len(r.SendBackHistory))
		for _, item := range r.SendBackHistory {
			rec := httpapi.OpsCanvasHandoffSendBackRecord{
				Attempt:  item.Attempt,
				Feedback: item.Feedback,
				SentAt:   item.SentAt.UTC(),
			}
			if item.SendBackOperationID != "" {
				v := item.SendBackOperationID
				rec.SendBackOperationId = &v
			}
			if item.Reason != "" {
				v := item.Reason
				rec.Reason = &v
			}
			hist = append(hist, rec)
		}
		out.SendBackHistory = &hist
	}
	return out
}

func toPublicOpsCanvasHandoffWire(w opscanvas.HandoffWire) httpapi.OpsCanvasHandoffWire {
	pending := make([]httpapi.OpsCanvasHandoffRunReceipt, 0, len(w.PendingRuns))
	for _, r := range w.PendingRuns {
		pending = append(pending, toPublicOpsCanvasHandoffRunReceipt(r))
	}
	youReview := w.YouReview
	sendBackLimit := w.SendBackLimit
	if sendBackLimit <= 0 {
		sendBackLimit = opscanvas.DefaultSendBackLimit
	}
	out := httpapi.OpsCanvasHandoffWire{
		WireId: w.WireID,
		Source: httpapi.OpsCanvasHandoffSource{
			Kind: httpapi.OpsCanvasHandoffSourceKind(w.Source.Kind),
			Id:   w.Source.ID,
		},
		Target: httpapi.OpsCanvasHandoffTarget{
			Kind: httpapi.OpsCanvasHandoffTargetKind(w.Target.Kind),
			Id:   w.Target.ID,
		},
		Trigger:               httpapi.OpsCanvasHandoffTrigger(w.Trigger),
		HandoffPromptTemplate: w.HandoffPromptTemplate,
		RequireOwnerApproval:  w.RequireOwnerApproval,
		YouReview:             &youReview,
		SendBackLimit:         &sendBackLimit,
		Enabled:               w.Enabled,
		MaxHops:               w.MaxHops,
		PendingRuns:           pending,
		CreatedAt:             w.CreatedAt.UTC(),
		UpdatedAt:             w.UpdatedAt.UTC(),
	}
	if w.WorkflowTemplateID != "" {
		v := w.WorkflowTemplateID
		out.WorkflowTemplateId = &v
	}
	if w.SourceStepID != "" {
		v := w.SourceStepID
		out.SourceStepId = &v
	}
	if w.TargetStepID != "" {
		v := w.TargetStepID
		out.TargetStepId = &v
	}
	if w.HandIn != "" {
		v := w.HandIn
		out.HandIn = &v
	}
	if w.OperationID != "" {
		v := w.OperationID
		out.OperationId = &v
	}
	if w.LastRunReceipt != nil {
		receipt := toPublicOpsCanvasHandoffRunReceipt(*w.LastRunReceipt)
		out.LastRunReceipt = &receipt
	}
	return out
}

func toPublicOpsCanvasQueueRule(r opscanvas.QueueRule) httpapi.OpsCanvasQueueRule {
	out := httpapi.OpsCanvasQueueRule{
		RuleId:        r.RuleID,
		OperationId:   r.OperationID,
		WaitForNodeId: r.WaitForNodeID,
		QueuedNodeId:  r.QueuedNodeID,
		Status:        httpapi.OpsCanvasQueueRuleStatus(r.Status),
		CreatedAt:     r.CreatedAt.UTC(),
		UpdatedAt:     r.UpdatedAt.UTC(),
	}
	if r.Note != "" {
		v := r.Note
		out.Note = &v
	}
	if r.TriggeredAt != nil {
		ts := r.TriggeredAt.UTC()
		out.TriggeredAt = &ts
	}
	if r.CancelledAt != nil {
		ts := r.CancelledAt.UTC()
		out.CancelledAt = &ts
	}
	return out
}

func toPublicOpsCanvasLayout(layout opscanvas.Layout) httpapi.OpsCanvasLayout {
	nodes := make(map[string]httpapi.OpsCanvasNodeGeometry, len(layout.Nodes))
	for id, g := range layout.Nodes {
		nodes[id] = httpapi.OpsCanvasNodeGeometry{
			X:      g.X,
			Y:      g.Y,
			Width:  g.Width,
			Height: g.Height,
		}
	}
	groups := make([]httpapi.OpsCanvasGroupGeometry, 0, len(layout.Groups))
	for _, g := range layout.Groups {
		item := httpapi.OpsCanvasGroupGeometry{
			Id:     g.ID,
			Label:  g.Label,
			X:      g.X,
			Y:      g.Y,
			Width:  g.Width,
			Height: g.Height,
		}
		if g.Color != "" {
			v := g.Color
			item.Color = &v
		}
		if len(g.NodeIDs) > 0 {
			ids := append([]string(nil), g.NodeIDs...)
			item.NodeIds = &ids
		}
		groups = append(groups, item)
	}
	out := httpapi.OpsCanvasLayout{
		Version:   layout.Version,
		ViewMode:  httpapi.OpsCanvasViewMode(layout.ViewMode),
		Nodes:     nodes,
		Groups:    groups,
		UpdatedAt: layout.UpdatedAt.UTC(),
	}
	if layout.Viewport != nil {
		out.Viewport = &httpapi.OpsCanvasViewport{
			X:    layout.Viewport.X,
			Y:    layout.Viewport.Y,
			Zoom: layout.Viewport.Zoom,
		}
	}
	return out
}

func toPublicObsidianCanvasDocument(doc opscanvas.ObsidianCanvasDocument) httpapi.ObsidianJsonCanvasDocument {
	nodes := make([]httpapi.ObsidianJsonCanvasNode, 0, len(doc.Nodes))
	for _, n := range doc.Nodes {
		item := httpapi.ObsidianJsonCanvasNode{
			Id:     n.ID,
			Type:   httpapi.ObsidianJsonCanvasNodeType(n.Type),
			X:      n.X,
			Y:      n.Y,
			Width:  n.Width,
			Height: n.Height,
		}
		if n.Color != "" {
			v := n.Color
			item.Color = &v
		}
		if n.Text != "" {
			v := n.Text
			item.Text = &v
		}
		if n.Label != "" {
			v := n.Label
			item.Label = &v
		}
		nodes = append(nodes, item)
	}
	edges := make([]httpapi.ObsidianJsonCanvasEdge, 0, len(doc.Edges))
	for _, e := range doc.Edges {
		item := httpapi.ObsidianJsonCanvasEdge{
			Id:       e.ID,
			FromNode: e.FromNode,
			ToNode:   e.ToNode,
		}
		if e.FromSide != "" {
			v := httpapi.ObsidianJsonCanvasSide(e.FromSide)
			item.FromSide = &v
		}
		if e.FromEnd != "" {
			v := httpapi.ObsidianJsonCanvasEnd(e.FromEnd)
			item.FromEnd = &v
		}
		if e.ToSide != "" {
			v := httpapi.ObsidianJsonCanvasSide(e.ToSide)
			item.ToSide = &v
		}
		if e.ToEnd != "" {
			v := httpapi.ObsidianJsonCanvasEnd(e.ToEnd)
			item.ToEnd = &v
		}
		if e.Color != "" {
			v := e.Color
			item.Color = &v
		}
		if e.Label != "" {
			v := e.Label
			item.Label = &v
		}
		edges = append(edges, item)
	}
	return httpapi.ObsidianJsonCanvasDocument{
		Nodes: nodes,
		Edges: edges,
	}
}

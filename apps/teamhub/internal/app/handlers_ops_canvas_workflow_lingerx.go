package app

import (
	"errors"
	"net/http"
	"strings"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/opscanvas"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const (
	opsCanvasWorkflowSingleBodyLimit = 384 * 1024 // 256 KiB YAML + JSON envelope overhead
	opsCanvasWorkflowDiffBodyLimit   = 640 * 1024 // two 256 KiB YAML documents + JSON envelope overhead
)

func (a *App) sendBackOpsCanvasHandoffWire(c *gin.Context) {
	scope, ok := a.opsCanvasScope(c)
	if !ok {
		return
	}
	var req httpapi.OpsCanvasHandoffWireSendBackRequest
	if err := decodeJSON(c, &req); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "handoff wire send-back request body is invalid")
		return
	}
	headerKey := strings.TrimSpace(c.GetHeader("Idempotency-Key"))
	bodyOpID := ""
	if req.SendBackOperationId != nil {
		bodyOpID = strings.TrimSpace(*req.SendBackOperationId)
	}
	if headerKey != "" && bodyOpID != "" && headerKey != bodyOpID {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Idempotency-Key header does not match body sendBackOperationId")
		return
	}
	sendBackOpID := bodyOpID
	if sendBackOpID == "" {
		sendBackOpID = headerKey
	}
	reason := ""
	if req.Reason != nil {
		reason = *req.Reason
	}
	res, err := a.opsCanvas.SendBackHandoffWireRun(c.Request.Context(), scope, c.Param("wireId"), opscanvas.SendBackHandoffInput{
		OperationID:         req.OperationId,
		SendBackOperationID: sendBackOpID,
		Feedback:            req.Feedback,
		Reason:              reason,
	})
	if err != nil {
		a.writeOpsCanvasError(c, "send back ops canvas handoff wire run", err)
		return
	}
	c.Header("Cache-Control", "no-store")
	c.Header("X-Content-Type-Options", "nosniff")
	c.JSON(http.StatusOK, httpapi.OpsCanvasHandoffWireSendBackResponse{
		Wire:                  toPublicOpsCanvasHandoffWire(res.Wire),
		Receipt:               toPublicOpsCanvasHandoffRunReceipt(res.Receipt),
		SendBackCount:         res.SendBackCount,
		SendBackLimit:         res.SendBackLimit,
		RemainingSendBacks:    res.RemainingSendBacks,
		CircuitBreakerTripped: res.CircuitBreakerTripped,
		IdempotentReplay:      res.IdempotentReplay,
	})
}

func (a *App) exportOpsCanvasWorkflow(c *gin.Context) {
	scope, ok := a.opsCanvasScope(c)
	if !ok {
		return
	}
	res, err := a.opsCanvas.ExportWorkflow(c.Request.Context(), scope)
	if err != nil {
		a.writeOpsCanvasError(c, "export ops canvas workflow", err)
		return
	}
	c.Header("Cache-Control", "no-store")
	c.Header("X-Content-Type-Options", "nosniff")
	c.JSON(http.StatusOK, httpapi.OpsCanvasWorkflowExportResponse{
		Filename:  res.Filename,
		Sha256:    res.SHA256,
		SizeBytes: res.SizeBytes,
		Yaml:      res.YAML,
		Template:  toPublicOpsCanvasWorkflowTemplate(res.Template),
	})
}

func (a *App) validateOpsCanvasWorkflow(c *gin.Context) {
	if _, ok := a.opsCanvasScope(c); !ok {
		return
	}
	var req httpapi.OpsCanvasWorkflowValidateRequest
	if !a.decodeWorkflowJSONBody(c, opsCanvasWorkflowSingleBodyLimit, &req, "workflow validate request body is invalid") {
		return
	}
	res, err := a.opsCanvas.ValidateWorkflow(c.Request.Context(), req.Yaml)
	if err != nil {
		a.writeOpsCanvasError(c, "validate ops canvas workflow", err)
		return
	}
	issues := make([]httpapi.OpsCanvasWorkflowValidationIssue, 0, len(res.Errors))
	for _, issue := range res.Errors {
		issues = append(issues, httpapi.OpsCanvasWorkflowValidationIssue{
			Field:   issue.Field,
			Code:    issue.Code,
			Message: issue.Message,
		})
	}
	resp := httpapi.OpsCanvasWorkflowValidateResponse{
		Valid:     res.Valid,
		SizeBytes: res.SizeBytes,
		Errors:    issues,
	}
	if res.SHA256 != "" {
		v := res.SHA256
		resp.Sha256 = &v
	}
	if res.NormalizedYAML != "" {
		v := res.NormalizedYAML
		resp.NormalizedYaml = &v
	}
	if res.Template != nil {
		tpl := toPublicOpsCanvasWorkflowTemplate(*res.Template)
		resp.Template = &tpl
	}
	c.Header("Cache-Control", "no-store")
	c.Header("X-Content-Type-Options", "nosniff")
	c.JSON(http.StatusOK, resp)
}

func (a *App) importOpsCanvasWorkflow(c *gin.Context) {
	scope, ok := a.opsCanvasScope(c)
	if !ok {
		return
	}
	var req httpapi.OpsCanvasWorkflowImportRequest
	if !a.decodeWorkflowJSONBody(c, opsCanvasWorkflowSingleBodyLimit, &req, "workflow import request body is invalid") {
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
	var bindings map[string]opscanvas.HandoffEndpoint
	if req.StepBindings != nil && len(*req.StepBindings) > 0 {
		bindings = make(map[string]opscanvas.HandoffEndpoint, len(*req.StepBindings))
		for stepID, ep := range *req.StepBindings {
			bindings[stepID] = opscanvas.HandoffEndpoint{
				Kind: opscanvas.HandoffEndpointKind(ep.Kind),
				ID:   ep.Id,
			}
		}
	}
	replaceExisting := req.ReplaceExisting != nil && *req.ReplaceExisting
	dryRun := req.DryRun != nil && *req.DryRun
	res, err := a.opsCanvas.ImportWorkflow(c.Request.Context(), scope, opscanvas.WorkflowImportInput{
		OperationID:     opID,
		YAML:            req.Yaml,
		StepBindings:    bindings,
		ReplaceExisting: replaceExisting,
		DryRun:          dryRun,
	})
	if err != nil {
		a.writeOpsCanvasError(c, "import ops canvas workflow", err)
		return
	}
	wires := make([]httpapi.OpsCanvasHandoffWire, 0, len(res.Wires))
	for _, w := range res.Wires {
		wires = append(wires, toPublicOpsCanvasHandoffWire(w))
	}
	status := http.StatusCreated
	if res.DryRun || res.IdempotentReplay {
		status = http.StatusOK
	}
	c.Header("Cache-Control", "no-store")
	c.Header("X-Content-Type-Options", "nosniff")
	c.JSON(status, httpapi.OpsCanvasWorkflowImportResponse{
		Template:         toPublicOpsCanvasWorkflowTemplate(res.Template),
		NormalizedYaml:   res.NormalizedYAML,
		Sha256:           res.SHA256,
		Wires:            wires,
		CreatedWireCount: res.CreatedWireCount,
		UpdatedWireCount: res.UpdatedWireCount,
		RemovedWireCount: res.RemovedWireCount,
		DryRun:           res.DryRun,
		IdempotentReplay: res.IdempotentReplay,
	})
}

func (a *App) diffOpsCanvasWorkflow(c *gin.Context) {
	scope, ok := a.opsCanvasScope(c)
	if !ok {
		return
	}
	var req httpapi.OpsCanvasWorkflowDiffRequest
	if !a.decodeWorkflowJSONBody(c, opsCanvasWorkflowDiffBodyLimit, &req, "workflow diff request body is invalid") {
		return
	}
	prevYAML := ""
	if req.PreviousYaml != nil {
		prevYAML = *req.PreviousYaml
	}
	res, err := a.opsCanvas.DiffWorkflow(c.Request.Context(), scope, opscanvas.WorkflowDiffInput{
		PreviousYAML: prevYAML,
		NextYAML:     req.NextYaml,
	})
	if err != nil {
		a.writeOpsCanvasError(c, "diff ops canvas workflow", err)
		return
	}
	reasons := make([]httpapi.OpsCanvasWorkflowDiffReason, 0, len(res.Reasons))
	for _, r := range res.Reasons {
		item := httpapi.OpsCanvasWorkflowDiffReason{
			Code:     r.Code,
			Severity: httpapi.OpsCanvasWorkflowDiffRiskLevel(r.Severity),
			Message:  r.Message,
		}
		if r.StepID != "" {
			v := r.StepID
			item.StepId = &v
		}
		if r.HandoffKey != "" {
			v := r.HandoffKey
			item.HandoffKey = &v
		}
		if r.Field != "" {
			v := r.Field
			item.Field = &v
		}
		reasons = append(reasons, item)
	}
	changes := make([]httpapi.OpsCanvasWorkflowDiffChange, 0, len(res.Changes))
	for _, ch := range res.Changes {
		item := httpapi.OpsCanvasWorkflowDiffChange{
			Kind:       ch.Kind,
			RiskImpact: httpapi.OpsCanvasWorkflowDiffRiskLevel(ch.RiskImpact),
			Message:    ch.Message,
		}
		if ch.StepID != "" {
			v := ch.StepID
			item.StepId = &v
		}
		if ch.HandoffKey != "" {
			v := ch.HandoffKey
			item.HandoffKey = &v
		}
		if ch.Field != "" {
			v := ch.Field
			item.Field = &v
		}
		if ch.BeforeValue != "" {
			v := ch.BeforeValue
			item.BeforeValue = &v
		}
		if ch.AfterValue != "" {
			v := ch.AfterValue
			item.AfterValue = &v
		}
		changes = append(changes, item)
	}
	c.Header("Cache-Control", "no-store")
	c.Header("X-Content-Type-Options", "nosniff")
	c.JSON(http.StatusOK, httpapi.OpsCanvasWorkflowDiffResponse{
		RiskLevel:      httpapi.OpsCanvasWorkflowDiffRiskLevel(res.RiskLevel),
		PreviousSha256: res.PreviousSHA256,
		NextSha256:     res.NextSHA256,
		Reasons:        reasons,
		Changes:        changes,
		Summary: httpapi.OpsCanvasWorkflowDiffSummary{
			StepsAdded:          res.Summary.StepsAdded,
			StepsRemoved:        res.Summary.StepsRemoved,
			StepsModified:       res.Summary.StepsModified,
			HandoffsAdded:       res.Summary.HandoffsAdded,
			HandoffsRemoved:     res.Summary.HandoffsRemoved,
			HandoffsModified:    res.Summary.HandoffsModified,
			ElevatedReasonCount: res.Summary.ElevatedReasonCount,
		},
	})
}

func (a *App) decodeWorkflowJSONBody(c *gin.Context, maxBytes int64, dst any, invalidMsg string) bool {
	err := decodeStrictJSON(
		http.MaxBytesReader(c.Writer, c.Request.Body, maxBytes),
		dst,
		"request body must contain one JSON object",
	)
	if err == nil {
		return true
	}
	var maxBytesErr *http.MaxBytesError
	if errors.As(err, &maxBytesErr) {
		limit := int64(opscanvas.MaxWorkflowYAMLBytes)
		code := "too_large"
		a.writeErrorWithDetails(
			c,
			http.StatusRequestEntityTooLarge,
			"OPS_CANVAS_PAYLOAD_TOO_LARGE",
			"Ops canvas workflow payload exceeds the 256 KiB YAML size limit",
			[]httpapi.ErrorDetail{{
				Field:      "yaml",
				Code:       &code,
				Reason:     "workflow payload exceeds maximum allowed byte size",
				LimitBytes: &limit,
			}},
		)
		return false
	}
	a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", invalidMsg)
	return false
}

func toPublicOpsCanvasWorkflowTemplate(tpl opscanvas.WorkflowTemplate) httpapi.OpsCanvasWorkflowTemplate {
	steps := make([]httpapi.OpsCanvasWorkflowStep, 0, len(tpl.Steps))
	for _, s := range tpl.Steps {
		item := httpapi.OpsCanvasWorkflowStep{
			Id:            s.ID,
			Name:          s.Name,
			HandIn:        httpapi.OpsCanvasWorkflowHandInKind(s.HandIn),
			YouReview:     s.YouReview,
			SendBackLimit: s.SendBackLimit,
			Prompt:        s.Prompt,
		}
		if s.Description != "" {
			v := s.Description
			item.Description = &v
		}
		if s.AgentRole != "" {
			v := s.AgentRole
			item.AgentRole = &v
		}
		if s.AssigneeHint != "" {
			v := s.AssigneeHint
			item.AssigneeHint = &v
		}
		if len(s.Outcomes) > 0 {
			vals := append([]string(nil), s.Outcomes...)
			item.Outcomes = &vals
		}
		if len(s.Tools) > 0 {
			vals := append([]string(nil), s.Tools...)
			item.Tools = &vals
		}
		if len(s.Permissions) > 0 {
			vals := append([]string(nil), s.Permissions...)
			item.Permissions = &vals
		}
		steps = append(steps, item)
	}
	handoffs := make([]httpapi.OpsCanvasWorkflowHandoff, 0, len(tpl.Handoffs))
	for _, h := range tpl.Handoffs {
		item := httpapi.OpsCanvasWorkflowHandoff{
			From:    h.From,
			To:      h.To,
			Trigger: httpapi.OpsCanvasHandoffTrigger(h.Trigger),
			MaxHops: h.MaxHops,
		}
		if h.Prompt != "" {
			v := h.Prompt
			item.Prompt = &v
		}
		if h.YouReview != nil {
			v := *h.YouReview
			item.YouReview = &v
		}
		if h.SendBackLimit != nil {
			v := *h.SendBackLimit
			item.SendBackLimit = &v
		}
		if h.WhenOutcome != "" {
			v := h.WhenOutcome
			item.WhenOutcome = &v
		}
		handoffs = append(handoffs, item)
	}
	out := httpapi.OpsCanvasWorkflowTemplate{
		SchemaVersion: tpl.SchemaVersion,
		Id:            tpl.ID,
		Name:          tpl.Name,
		Steps:         steps,
		Handoffs:      handoffs,
	}
	if tpl.Description != "" {
		v := tpl.Description
		out.Description = &v
	}
	return out
}

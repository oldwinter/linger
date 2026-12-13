package app

import (
	"errors"
	"io"
	"net/http"
	"strings"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/license"
	ent "github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/service"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func toAPIAuditEvent(ev ent.AuditEventRecord) httpapi.EnterpriseAuditEvent {
	meta := ev.Metadata
	if meta == nil {
		meta = map[string]any{}
	}
	out := httpapi.EnterpriseAuditEvent{
		Id:         ev.ID,
		OrgId:      ev.OrgID,
		TenantId:   ev.TenantID,
		ChainSeq:   ev.ChainSeq,
		OccurredAt: ev.OccurredAt,
		Category:   httpapi.EnterpriseAuditCategory(ev.Category),
		Action:     ev.Action,
		Outcome:    httpapi.EnterpriseAuditOutcome(ev.Outcome),
		Severity:   httpapi.EnterpriseAuditSeverity(ev.Severity),
		Metadata:   &meta,
		PrevHash:   ev.PrevHash,
		EventHash:  ev.EventHash,
	}
	if ev.ActorAccountID != "" {
		v := ev.ActorAccountID
		out.ActorAccountId = &v
	}
	if ev.ActorActorID != "" {
		v := ev.ActorActorID
		out.ActorActorId = &v
	}
	if ev.ActorEmail != "" {
		v := ev.ActorEmail
		out.ActorEmail = &v
	}
	if ev.ActorRole != "" {
		v := ev.ActorRole
		out.ActorRole = &v
	}
	if ev.TargetType != "" {
		v := ev.TargetType
		out.TargetType = &v
	}
	if ev.TargetID != "" {
		v := ev.TargetID
		out.TargetId = &v
	}
	if ev.RequestID != "" {
		v := ev.RequestID
		out.RequestId = &v
	}
	if ev.ClientIP != "" {
		v := ev.ClientIP
		out.ClientIp = &v
	}
	if ev.UserAgent != "" {
		v := ev.UserAgent
		out.UserAgent = &v
	}
	return out
}

func toAPIAuditEventFromLicenseRecord(ev license.AuditEventRecord) httpapi.EnterpriseAuditEvent {
	meta := ent.UnmarshalJSONObject(ev.Metadata)
	out := httpapi.EnterpriseAuditEvent{
		Id:         ev.ID,
		OrgId:      ev.OrgID,
		TenantId:   ev.TenantID,
		ChainSeq:   ev.ChainSeq,
		OccurredAt: ev.OccurredAt,
		Category:   httpapi.EnterpriseAuditCategory(ev.Category),
		Action:     ev.Action,
		Outcome:    httpapi.EnterpriseAuditOutcome(ev.Outcome),
		Severity:   httpapi.EnterpriseAuditSeverity(ev.Severity),
		Metadata:   &meta,
		PrevHash:   ev.PrevHash,
		EventHash:  ev.EventHash,
	}
	if ev.ActorAccountID != "" {
		v := ev.ActorAccountID
		out.ActorAccountId = &v
	}
	if ev.ActorActorID != "" {
		v := ev.ActorActorID
		out.ActorActorId = &v
	}
	if ev.ActorEmail != "" {
		v := ev.ActorEmail
		out.ActorEmail = &v
	}
	if ev.ActorRole != "" {
		v := ev.ActorRole
		out.ActorRole = &v
	}
	if ev.TargetType != "" {
		v := ev.TargetType
		out.TargetType = &v
	}
	if ev.TargetID != "" {
		v := ev.TargetID
		out.TargetId = &v
	}
	if ev.RequestID != "" {
		v := ev.RequestID
		out.RequestId = &v
	}
	if ev.ClientIP != "" {
		v := ev.ClientIP
		out.ClientIp = &v
	}
	if ev.UserAgent != "" {
		v := ev.UserAgent
		out.UserAgent = &v
	}
	return out
}

func (a *App) listEnterpriseAuditEvents(c *gin.Context) {
	tenantID, ok := a.requireEnterpriseTenantContext(c)
	if !ok {
		return
	}
	params := contractParams[httpapi.ListEnterpriseAuditEventsParams](c)
	filter := ent.AuditListFilter{}
	if params.Category != nil {
		filter.Category = string(*params.Category)
	}
	if params.Action != nil {
		filter.Action = *params.Action
	}
	if params.Outcome != nil {
		filter.Outcome = string(*params.Outcome)
	}
	if params.ActorAccountId != nil {
		filter.ActorAccountID = *params.ActorAccountId
	}
	if params.BeforeSeq != nil {
		filter.BeforeSeq = *params.BeforeSeq
	}
	if params.Limit != nil {
		filter.Limit = *params.Limit
	}
	res, err := a.enterprise.ListAuditEvents(c.Request.Context(), tenantID, filter)
	if err != nil {
		a.writeEnterpriseError(c, "list enterprise audit events", err)
		return
	}
	events := make([]httpapi.EnterpriseAuditEvent, 0, len(res.Events))
	for _, ev := range res.Events {
		events = append(events, toAPIAuditEvent(ev))
	}
	c.JSON(http.StatusOK, httpapi.EnterpriseAuditEventListResponse{
		Events:        events,
		HasMore:       res.HasMore,
		NextBeforeSeq: res.NextBeforeSeq,
	})
}

func (a *App) exportEnterpriseAuditReport(c *gin.Context) {
	tenantID, ok := a.requireEnterpriseTenantContext(c)
	if !ok {
		return
	}
	var req httpapi.ExportEnterpriseAuditReportRequest
	if c.Request.Body != nil {
		if err := decodeJSON(c, &req); err != nil && !errors.Is(err, io.EOF) {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "request body must be a valid audit export request")
			return
		}
	}
	var fromSeq, toSeq int64
	var maxEvents int
	if req.FromSeq != nil {
		fromSeq = *req.FromSeq
	}
	if req.ToSeq != nil {
		toSeq = *req.ToSeq
	}
	if req.MaxEvents != nil {
		maxEvents = *req.MaxEvents
	}
	report, err := a.enterprise.ExportAuditReport(c.Request.Context(), tenantID, fromSeq, toSeq, maxEvents, enterpriseActorFromContext(c))
	if err != nil {
		a.writeEnterpriseError(c, "export enterprise audit report", err)
		return
	}
	events := make([]httpapi.EnterpriseAuditEvent, 0, len(report.Events))
	for _, ev := range report.Events {
		events = append(events, toAPIAuditEventFromLicenseRecord(ev))
	}
	c.JSON(http.StatusOK, httpapi.EnterpriseAuditExportReport{
		Schema:        httpapi.EnterpriseAuditExportReportSchema(report.Schema),
		OrgId:         report.OrgID,
		TenantId:      report.TenantID,
		ExportedAt:    report.ExportedAt,
		FromSeq:       report.FromSeq,
		ToSeq:         report.ToSeq,
		EventCount:    report.EventCount,
		StartPrevHash: report.StartPrevHash,
		HeadEventHash: report.HeadEventHash,
		ReportSha256:  report.ReportSHA256,
		Events:        events,
	})
}

type enterpriseComplianceReportRequest struct {
	FromSeq   *int64  `json:"from_seq,omitempty"`
	ToSeq     *int64  `json:"to_seq,omitempty"`
	MaxEvents *int    `json:"max_events,omitempty"`
	Format    *string `json:"format,omitempty"`
}

func (a *App) exportEnterpriseComplianceReport(c *gin.Context) {
	tenantID, ok := a.requireEnterpriseTenantContext(c)
	if !ok {
		return
	}
	var req enterpriseComplianceReportRequest
	if c.Request.Body != nil {
		if err := decodeJSON(c, &req); err != nil && !errors.Is(err, io.EOF) {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "request body must be a valid compliance report request")
			return
		}
	}
	in := ent.ComplianceExportInput{
		Format: ent.ComplianceFormatJSON,
	}
	if req.FromSeq != nil {
		in.FromSeq = *req.FromSeq
	}
	if req.ToSeq != nil {
		in.ToSeq = *req.ToSeq
	}
	if req.MaxEvents != nil {
		in.MaxEvents = *req.MaxEvents
	}
	formatRaw := strings.TrimSpace(c.Query("format"))
	if req.Format != nil && strings.TrimSpace(*req.Format) != "" {
		formatRaw = strings.TrimSpace(*req.Format)
	}
	if formatRaw != "" {
		in.Format = ent.ComplianceExportFormat(strings.ToLower(formatRaw))
	}
	out, err := a.enterprise.ExportComplianceReport(c.Request.Context(), tenantID, in, enterpriseActorFromContext(c))
	if err != nil {
		a.writeEnterpriseError(c, "export enterprise compliance report", err)
		return
	}
	if out.Filename != "" {
		c.Header("Content-Disposition", `attachment; filename="`+out.Filename+`"`)
	}
	c.Data(http.StatusOK, out.ContentType, out.Body)
}

type ingestEnterpriseAuditRequest struct {
	Events []ent.DaemonAuditIngestEvent `json:"events"`
}

func (a *App) ingestEnterpriseAuditEvents(c *gin.Context) {
	tenantID, ok := a.requireEnterpriseTenantContext(c)
	if !ok {
		return
	}
	var req ingestEnterpriseAuditRequest
	if err := decodeJSON(c, &req); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "request body must contain an events array")
		return
	}
	records, err := a.enterprise.IngestDaemonAuditEvents(c.Request.Context(), tenantID, enterpriseActorFromContext(c), req.Events)
	if err != nil {
		a.writeEnterpriseError(c, "ingest enterprise audit events", err)
		return
	}
	c.JSON(http.StatusOK, gin.H{
		"ingested_count": len(records),
	})
}

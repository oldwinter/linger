package service

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/audit"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/license"
	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

const (
	defaultAuditListLimit   = 50
	maxAuditListLimit       = 200
	defaultAuditExportLimit = 10000
	maxAuditExportLimit     = 50000
	maxDaemonIngestBatch    = 200
	networkSinkTimeout      = 3 * time.Second
)

var validAuditCategories = map[string]bool{
	"auth":      true,
	"rbac":      true,
	"license":   true,
	"policy":    true,
	"inference": true,
	"audit":     true,
	"session":   true,
	"system":    true,
}

var validAuditOutcomes = map[string]bool{
	"success": true,
	"denied":  true,
	"failure": true,
	"warning": true,
}

var validAuditSeverities = map[string]bool{
	"info":     true,
	"warning":  true,
	"high":     true,
	"critical": true,
}

// safeAuditCounterKeys are structured numeric/summary keys permitted even if
// their names contain substrings like "token" (e.g. token counts, never raw tokens).
var safeAuditCounterKeys = map[string]bool{
	"local_tokens":                   true,
	"pool_tokens":                    true,
	"cloud_tokens":                   true,
	"prompt_tokens":                  true,
	"completion_tokens":              true,
	"total_tokens":                   true,
	"revoked_inference_tokens_count": true,
	"revoked_sessions_count":         true,
	"revoked_paired_phones_count":    true,
	"invalidated_computers_count":    true,
	"token_prefix":                   true,
	"token_id":                       true,
}

// RecordEvent sanitizes metadata against plaintext/secret leakage and appends a
// SHA-256 hash-chained event to enterprise_audit_events.
func (s *Service) RecordEvent(ctx context.Context, in AppendAuditInput) (AuditEventRecord, error) {
	if strings.TrimSpace(in.OrgID) == "" || strings.TrimSpace(in.TenantID) == "" {
		return AuditEventRecord{}, fmt.Errorf("%w: org_id and tenant_id are required", ErrInvalidInput)
	}
	if !validAuditCategories[in.Category] {
		in.Category = "system"
	}
	if !validAuditOutcomes[in.Outcome] {
		in.Outcome = "success"
	}
	if !validAuditSeverities[in.Severity] {
		in.Severity = "info"
	}
	action := strings.TrimSpace(in.Action)
	if action == "" {
		return AuditEventRecord{}, fmt.Errorf("%w: audit action is required", ErrInvalidInput)
	}
	if len(action) > 128 {
		action = action[:128]
	}
	in.Action = action
	if in.OccurredAt.IsZero() {
		in.OccurredAt = s.now().UTC()
	}
	in.OccurredAt = in.OccurredAt.UTC().Truncate(time.Microsecond)
	in.Metadata = sanitizeAuditMetadata(in.Metadata)
	return s.repo.AppendAuditEvent(ctx, in)
}

// RecordEventBestEffort appends an audit event and logs any persistence failure
// without failing the caller's primary operation.
func (s *Service) RecordEventBestEffort(ctx context.Context, in AppendAuditInput) {
	if s == nil || s.repo == nil {
		return
	}
	if _, err := s.RecordEvent(ctx, in); err != nil && s.logger != nil {
		s.logger.Warn("enterprise.audit_append_failed", "action", in.Action, "org_id", in.OrgID, "error", err)
	}
}

// HandleNetworkActivity is the networkactivity.Sink callback wired into
// TeamHub's Ledger in enterprise mode. It persists internet, lan, proxy, and
// blocked egress byte counts and target classifications into the tamper-evident
// SHA-256 audit chain without storing any URLs, headers, payloads, or secrets.
func (s *Service) HandleNetworkActivity(obs networkactivity.ObservedEvent) {
	if !s.ModeEnabled() || s.repo == nil {
		return
	}
	ev := obs.Event
	if !networkactivity.IsAuditableBoundary(ev.Boundary) {
		return
	}
	if ev.State != "blocked" && ev.Sent <= 0 && ev.Received <= 0 {
		return
	}

	ctx, cancel := context.WithTimeout(context.Background(), networkSinkTimeout)
	defer cancel()

	var (
		orgID     string
		tenantID  string
		actorID   string
		actorRole string
		email     string
	)
	if obs.Owner != "" {
		if mem, err := s.repo.GetMembershipByAccount(ctx, obs.Owner); err == nil {
			orgID = mem.OrgID
			tenantID = mem.TenantID
			actorID = mem.ActorID
			actorRole = mem.Role
			email = mem.Email
		}
	}
	if orgID == "" {
		orgs, err := s.repo.ListOrganizations(ctx)
		if err != nil || len(orgs) == 0 {
			return
		}
		orgID = orgs[0].ID
		tenantID = orgs[0].TenantID
	}

	airgapLocked := s.cfg.Enterprise.StrictAirgap
	if pol, err := s.repo.GetSecurityPolicyByOrgID(ctx, orgID); err == nil {
		airgapLocked = pol.AirgapZeroEgress
	}

	domainClass := mapBoundaryToDomainClass(ev.Boundary)
	outcome := "success"
	severity := "info"
	action := "egress.network_activity"
	if ev.State == "blocked" || ev.Boundary == "blocked" {
		outcome = "denied"
		severity = "warning"
		action = "egress.blocked"
	}

	s.RecordEventBestEffort(ctx, AppendAuditInput{
		OrgID:      orgID,
		TenantID:   tenantID,
		OccurredAt: time.UnixMilli(ev.At).UTC(),
		Category:   "policy",
		Action:     action,
		Outcome:    outcome,
		Severity:   severity,
		Actor: AuditActor{
			AccountID: obs.Owner,
			ActorID:   actorID,
			Email:     email,
			Role:      actorRole,
		},
		TargetType: "network_egress",
		TargetID:   ev.Target,
		Metadata: map[string]any{
			"domain_class":    string(domainClass),
			"target_host":     ev.Target,
			"boundary":        ev.Boundary,
			"source":          ev.Source,
			"kind":            ev.Kind,
			"state":           ev.State,
			"bytes_sent":      ev.Sent,
			"bytes_received":  ev.Received,
			"airgap_locked":   airgapLocked,
			"target_category": ev.Source,
		},
	})
}

// IngestDaemonAuditEvents validates and persists a batch of zero-plaintext
// telemetry/airlock/egress events submitted by a Local Computer Daemon.
// Any event carrying raw prompts, credentials, tokens, or forbidden attribute
// keys is rejected before persistence.
func (s *Service) IngestDaemonAuditEvents(ctx context.Context, tenantID string, actor AuditActor, events []DaemonAuditIngestEvent) ([]AuditEventRecord, error) {
	if len(events) == 0 {
		return nil, fmt.Errorf("%w: at least one audit event is required", ErrInvalidInput)
	}
	if len(events) > maxDaemonIngestBatch {
		return nil, fmt.Errorf("%w: batch size %d exceeds maximum %d", ErrInvalidInput, len(events), maxDaemonIngestBatch)
	}
	org, err := s.EnsureOrganization(ctx, tenantID)
	if err != nil {
		return nil, err
	}

	// Pre-validate every event against zero-plaintext sanitizer before writing any row.
	for i, item := range events {
		in := audit.EventInput{
			TenantID:               tenantID,
			EventID:                item.EventID,
			EventType:              item.EventType,
			OccurredAt:             item.OccurredAt,
			ActorID:                firstNonEmptyString(actor.ActorID, actor.AccountID),
			ActorRole:              actor.Role,
			ComputerID:             item.ComputerID,
			Action:                 item.Action,
			Outcome:                item.Outcome,
			NetworkMode:            item.NetworkMode,
			DomainClass:            item.DomainClass,
			TargetHost:             item.TargetHost,
			ModelSource:            item.ModelSource,
			ModelID:                item.ModelID,
			BytesSent:              item.BytesSent,
			BytesReceived:          item.BytesReceived,
			LocalTokens:            item.LocalTokens,
			PoolTokens:             item.PoolTokens,
			CloudTokens:            item.CloudTokens,
			RedactedTotal:          item.RedactedTotal,
			RedactedCategoryCounts: item.RedactedCategoryCounts,
			AirgapLocked:           item.AirgapLocked,
			Attributes:             item.Attributes,
		}
		if in.EventID == "" {
			in.EventID = idgen.New("daudit")
		}
		if in.OccurredAt.IsZero() {
			in.OccurredAt = s.now().UTC()
		}
		if err := audit.ValidateEventInput(in); err != nil {
			return nil, fmt.Errorf("%w: event[%d]: %w", ErrInvalidInput, i, err)
		}
	}

	out := make([]AuditEventRecord, 0, len(events))
	for _, item := range events {
		occurredAt := item.OccurredAt
		if occurredAt.IsZero() {
			occurredAt = s.now().UTC()
		}
		category := mapDaemonEventTypeToCategory(item.EventType)
		outcome := normalizeDBAuditOutcome(item.Outcome)
		severity := "info"
		if outcome == "denied" || outcome == "warning" {
			severity = "warning"
		}
		meta := map[string]any{
			"event_type":               string(item.EventType),
			"computer_id":              item.ComputerID,
			"network_mode":             item.NetworkMode,
			"domain_class":             string(item.DomainClass),
			"target_host":              item.TargetHost,
			"model_source":             item.ModelSource,
			"model_id":                 item.ModelID,
			"bytes_sent":               item.BytesSent,
			"bytes_received":           item.BytesReceived,
			"local_tokens":             item.LocalTokens,
			"pool_tokens":              item.PoolTokens,
			"cloud_tokens":             item.CloudTokens,
			"redacted_total":           item.RedactedTotal,
			"redacted_category_counts": item.RedactedCategoryCounts,
			"airgap_locked":            item.AirgapLocked,
		}
		for k, v := range item.Attributes {
			if _, exists := meta[k]; !exists {
				meta[k] = v
			}
		}
		rec, err := s.RecordEvent(ctx, AppendAuditInput{
			OrgID:      org.ID,
			TenantID:   tenantID,
			OccurredAt: occurredAt,
			Category:   category,
			Action:     item.Action,
			Outcome:    outcome,
			Severity:   severity,
			Actor:      actor,
			TargetType: "local_computer",
			TargetID:   item.ComputerID,
			Metadata:   meta,
		})
		if err != nil {
			return nil, err
		}
		out = append(out, rec)
	}
	return out, nil
}

// ListAuditEvents returns a filtered page of enterprise audit events.
// Always remains accessible in expired_readonly license state.
func (s *Service) ListAuditEvents(ctx context.Context, tenantID string, filter AuditListFilter) (AuditListResult, error) {
	if err := validateEnterpriseStrings(filter.Category, filter.Action, filter.Outcome, filter.ActorAccountID); err != nil {
		return AuditListResult{}, err
	}
	org, err := s.EnsureOrganization(ctx, tenantID)
	if err != nil {
		return AuditListResult{}, err
	}
	limit := filter.Limit
	if limit <= 0 {
		limit = defaultAuditListLimit
	}
	if limit > maxAuditListLimit {
		limit = maxAuditListLimit
	}
	queryFilter := filter
	queryFilter.Limit = limit + 1
	rows, err := s.repo.ListAuditEvents(ctx, org.ID, queryFilter)
	if err != nil {
		return AuditListResult{}, err
	}
	hasMore := len(rows) > limit
	if hasMore {
		rows = rows[:limit]
	}
	var nextBefore *int64
	if hasMore && len(rows) > 0 {
		seq := rows[len(rows)-1].ChainSeq
		nextBefore = &seq
	}
	return AuditListResult{
		Events:        rows,
		HasMore:       hasMore,
		NextBeforeSeq: nextBefore,
	}, nil
}

// ExportAuditReport produces a tamper-evident lingerx.audit.export/v1 report
// verifiable offline with lingerx-license-tool verify-audit, and records an
// audit_export.generated self-audit entry. Permanently accessible even in
// expired_readonly license state.
func (s *Service) ExportAuditReport(ctx context.Context, tenantID string, fromSeq, toSeq int64, maxEvents int, actor AuditActor) (license.AuditExportReport, error) {
	org, err := s.EnsureOrganization(ctx, tenantID)
	if err != nil {
		return license.AuditExportReport{}, err
	}
	decision, err := s.EvaluateLicense(ctx, org)
	if err != nil {
		return license.AuditExportReport{}, err
	}
	if err := decision.CheckAction(license.ActionAuditExport); err != nil {
		return license.AuditExportReport{}, mapLicenseActionError(err)
	}

	if fromSeq <= 0 {
		fromSeq = 1
	}
	if toSeq > 0 && toSeq < fromSeq {
		return license.AuditExportReport{}, fmt.Errorf("%w: to_seq must be >= from_seq", ErrInvalidInput)
	}
	if maxEvents <= 0 {
		maxEvents = defaultAuditExportLimit
	}
	if maxEvents > maxAuditExportLimit {
		maxEvents = maxAuditExportLimit
	}

	rows, err := s.repo.ListAuditEventsRange(ctx, org.ID, fromSeq, toSeq, maxEvents)
	if err != nil {
		return license.AuditExportReport{}, err
	}

	records := make([]license.AuditEventRecord, 0, len(rows))
	for _, row := range rows {
		records = append(records, toLicenseAuditRecord(row))
	}

	report := license.AuditExportReport{
		Schema:        license.AuditExportSchemaV1,
		OrgID:         org.ID,
		TenantID:      tenantID,
		ExportedAt:    s.now().UTC(),
		EventCount:    len(records),
		StartPrevHash: license.GenesisEventHash,
		HeadEventHash: license.GenesisEventHash,
		Events:        records,
	}
	if len(records) > 0 {
		report.FromSeq = records[0].ChainSeq
		report.ToSeq = records[len(records)-1].ChainSeq
		report.StartPrevHash = records[0].PrevHash
		report.HeadEventHash = records[len(records)-1].EventHash
	}

	digest, err := license.ComputeAuditReportSHA256(report)
	if err != nil {
		return license.AuditExportReport{}, err
	}
	report.ReportSHA256 = digest

	// Self-audit the export generation.
	s.RecordEventBestEffort(ctx, AppendAuditInput{
		OrgID:      org.ID,
		TenantID:   tenantID,
		Category:   "audit",
		Action:     "audit_export.generated",
		Outcome:    "success",
		Severity:   "info",
		Actor:      actor,
		TargetType: "enterprise_audit_export",
		TargetID:   org.ID,
		Metadata: map[string]any{
			"export_format": "lingerx.audit.export/v1",
			"event_count":   report.EventCount,
			"from_seq":      report.FromSeq,
			"to_seq":        report.ToSeq,
		},
	})
	return report, nil
}

// ExportComplianceReport converges all three evidence sources
// (enterprise_audit_events + agent_usage_buckets +
// enterprise_inference_usage_daily), computes the formal zero-exfiltration
// ComplianceVerdict, renders JSON, CSV, or zero-external-dependency HTML, and
// appends an audit_export.generated self-audit entry. Permanently accessible in
// expired_readonly license state.
func (s *Service) ExportComplianceReport(ctx context.Context, tenantID string, in ComplianceExportInput, actor AuditActor) (ComplianceExportOutput, error) {
	org, err := s.EnsureOrganization(ctx, tenantID)
	if err != nil {
		return ComplianceExportOutput{}, err
	}
	decision, err := s.EvaluateLicense(ctx, org)
	if err != nil {
		return ComplianceExportOutput{}, err
	}
	if err := decision.CheckAction(license.ActionAuditExport); err != nil {
		return ComplianceExportOutput{}, mapLicenseActionError(err)
	}

	format := in.Format
	if format == "" {
		format = ComplianceFormatJSON
	}
	switch format {
	case ComplianceFormatJSON, ComplianceFormatCSV, ComplianceFormatHTML:
	default:
		return ComplianceExportOutput{}, fmt.Errorf("%w: unsupported export format %q", ErrInvalidInput, format)
	}

	fromSeq := in.FromSeq
	if fromSeq <= 0 {
		fromSeq = 1
	}
	toSeq := in.ToSeq
	if toSeq > 0 && toSeq < fromSeq {
		return ComplianceExportOutput{}, fmt.Errorf("%w: to_seq must be >= from_seq", ErrInvalidInput)
	}
	maxEvents := in.MaxEvents
	if maxEvents <= 0 {
		maxEvents = defaultAuditExportLimit
	}
	if maxEvents > maxAuditExportLimit {
		maxEvents = maxAuditExportLimit
	}

	rows, err := s.repo.ListAuditEventsRange(ctx, org.ID, fromSeq, toSeq, maxEvents)
	if err != nil {
		return ComplianceExportOutput{}, err
	}

	// Verify DB SHA-256 chain integrity first via license verifier.
	licRecords := make([]license.AuditEventRecord, 0, len(rows))
	for _, row := range rows {
		licRecords = append(licRecords, toLicenseAuditRecord(row))
	}
	licReport := license.AuditExportReport{
		Schema:        license.AuditExportSchemaV1,
		OrgID:         org.ID,
		TenantID:      tenantID,
		ExportedAt:    s.now().UTC(),
		EventCount:    len(licRecords),
		StartPrevHash: license.GenesisEventHash,
		HeadEventHash: license.GenesisEventHash,
		Events:        licRecords,
	}
	if len(licRecords) > 0 {
		licReport.FromSeq = licRecords[0].ChainSeq
		licReport.ToSeq = licRecords[len(licRecords)-1].ChainSeq
		licReport.StartPrevHash = licRecords[0].PrevHash
		licReport.HeadEventHash = licRecords[len(licRecords)-1].EventHash
	}
	verifyRes, verifyErr := license.VerifyAuditExportReport(licReport, license.AuditVerifyOptions{
		ExpectedOrgID: org.ID,
	})

	// Determine policy airgap baseline and reporting window.
	pol, _ := s.GetSecurityPolicy(ctx, tenantID)
	now := s.now().UTC()
	windowStart := now
	windowEnd := now
	if len(rows) > 0 {
		windowStart = rows[0].OccurredAt.UTC()
		windowEnd = rows[len(rows)-1].OccurredAt.UTC()
	}

	// Source 2: agent_usage_buckets.
	agentUsage, err := s.repo.AggregateAgentUsage(ctx, tenantID, time.Time{}, time.Time{})
	if err != nil {
		return ComplianceExportOutput{}, err
	}
	// Source 3: enterprise_inference_usage_daily.
	poolUsage, err := s.repo.AggregateInferenceUsage(ctx, org.ID, time.Time{}, time.Time{})
	if err != nil {
		return ComplianceExportOutput{}, err
	}

	// Project DB rows into audit.AuditEvent chain for compliance summary & exporters.
	builder := audit.NewChainBuilder()
	projected := make([]audit.AuditEvent, 0, len(rows))
	for _, row := range rows {
		evIn := projectDBAuditToEventInput(row, pol.AirgapZeroEgress)
		built, buildErr := builder.Append(evIn)
		if buildErr != nil {
			// Fallback minimal valid representation if any attribute didn't satisfy strict input rules.
			built, _ = builder.Append(audit.EventInput{
				TenantID:     row.TenantID,
				EventID:      row.ID,
				EventType:    mapCategoryActionToEventType(row.Category, row.Action),
				OccurredAt:   row.OccurredAt,
				ActorID:      firstNonEmptyString(row.ActorActorID, row.ActorAccountID, "system"),
				ActorRole:    row.ActorRole,
				Action:       row.Action,
				Outcome:      row.Outcome,
				DomainClass:  audit.DomainClassNone,
				AirgapLocked: pol.AirgapZeroEgress,
			})
		}
		projected = append(projected, built)
	}

	meta := audit.ReportMeta{
		SchemaVersion:    audit.ReportSchemaVersion,
		ReportID:         idgen.New("cert"),
		TenantID:         tenantID,
		OrganizationName: org.DisplayName,
		GeneratedAt:      now,
		WindowStart:      windowStart,
		WindowEnd:        windowEnd,
		PolicyVersion:    fmt.Sprintf("v%d", pol.PolicyVersion),
		VerifierCLI:      audit.DefaultVerifierCommand,
	}
	report := audit.BuildComplianceReport(meta, projected, audit.EvaluateOptions{
		AirgapLockedBaseline: pol.AirgapZeroEgress,
	})

	// Three-source convergence: merge agent_usage_buckets and enterprise_inference_usage_daily
	// so cloud token consumption recorded outside audit_events still affects the verdict.
	if agentUsage.LocalTokens > report.Summary.LocalTokens {
		report.Summary.LocalTokens = agentUsage.LocalTokens
	}
	if agentUsage.CloudTokens > report.Summary.CloudTokens {
		report.Summary.CloudTokens = agentUsage.CloudTokens
	}
	if poolUsage.TotalTokens > report.Summary.PoolTokens {
		report.Summary.PoolTokens = poolUsage.TotalTokens
	}

	// Recompute verdict incorporating DB hash chain verification and 3-source totals.
	if verifyErr != nil || !verifyRes.Valid {
		report.Summary.ChainVerified = false
		report.Summary.FirstInvalidSeq = verifyRes.FailedSeq
		report.Summary.VerificationError = verifyRes.Reason
		report.Summary.Verdict = audit.VerdictChainIntegrityViolation
		report.Summary.VerdictReasons = []string{"chain_integrity_violation:" + verifyRes.Reason}
	} else {
		var reasons []string
		if report.Summary.InternetBytesSent != 0 {
			reasons = append(reasons, "internet_bytes_sent_nonzero")
		}
		if report.Summary.AllowlistedBytesSent != 0 {
			reasons = append(reasons, "allowlisted_egress_bytes_nonzero")
		}
		if report.Summary.CloudTokens != 0 {
			reasons = append(reasons, "cloud_tokens_nonzero")
		}
		if !report.Summary.AirgapLockContinuous {
			reasons = append(reasons, "airgap_lock_not_continuous")
		}
		if len(reasons) == 0 {
			report.Summary.Verdict = audit.VerdictZeroExfiltrationVerified
			report.Summary.VerdictReasons = []string{"zero_internet_egress_zero_cloud_tokens_continuous_airgap_verified_chain"}
		} else {
			report.Summary.Verdict = audit.VerdictControlledEgressCompliant
			report.Summary.VerdictReasons = reasons
		}
	}

	var (
		body        []byte
		contentType string
		filename    string
	)
	switch format {
	case ComplianceFormatJSON:
		body, err = audit.ExportJSON(report)
		contentType = "application/json; charset=utf-8"
		filename = fmt.Sprintf("lingerx-compliance-%s.json", org.Slug)
	case ComplianceFormatCSV:
		body, err = audit.ExportCSV(report.Events)
		contentType = "text/csv; charset=utf-8"
		filename = fmt.Sprintf("lingerx-compliance-%s.csv", org.Slug)
	case ComplianceFormatHTML:
		body, err = audit.ExportHTML(report, audit.HTMLExportOptions{
			ReportFilename: fmt.Sprintf("lingerx-compliance-%s.json", org.Slug),
		})
		contentType = "text/html; charset=utf-8"
		filename = fmt.Sprintf("lingerx-compliance-%s.html", org.Slug)
	}
	if err != nil {
		return ComplianceExportOutput{}, err
	}

	s.RecordEventBestEffort(ctx, AppendAuditInput{
		OrgID:      org.ID,
		TenantID:   tenantID,
		Category:   "audit",
		Action:     "audit_export.generated",
		Outcome:    "success",
		Severity:   "info",
		Actor:      actor,
		TargetType: "enterprise_compliance_report",
		TargetID:   meta.ReportID,
		Metadata: map[string]any{
			"export_format": string(format),
			"verdict":       string(report.Summary.Verdict),
			"event_count":   report.Summary.TotalEvents,
		},
	})

	return ComplianceExportOutput{
		ContentType: contentType,
		Filename:    filename,
		Body:        body,
		Report:      report,
	}, nil
}

func toLicenseAuditRecord(row AuditEventRecord) license.AuditEventRecord {
	return license.AuditEventRecord{
		ID:             row.ID,
		OrgID:          row.OrgID,
		TenantID:       row.TenantID,
		ChainSeq:       row.ChainSeq,
		OccurredAt:     row.OccurredAt.UTC(),
		Category:       row.Category,
		Action:         row.Action,
		Outcome:        row.Outcome,
		Severity:       row.Severity,
		ActorAccountID: row.ActorAccountID,
		ActorActorID:   row.ActorActorID,
		ActorEmail:     row.ActorEmail,
		ActorRole:      row.ActorRole,
		TargetType:     row.TargetType,
		TargetID:       row.TargetID,
		RequestID:      row.RequestID,
		ClientIP:       row.ClientIP,
		UserAgent:      row.UserAgent,
		Metadata:       json.RawMessage(MarshalJSONObject(row.Metadata)),
		PrevHash:       row.PrevHash,
		EventHash:      row.EventHash,
	}
}

func sanitizeAuditMetadata(raw map[string]any) map[string]any {
	if len(raw) == 0 {
		return map[string]any{}
	}
	out := make(map[string]any, len(raw))
	for k, v := range raw {
		normKey := strings.ToLower(strings.TrimSpace(k))
		if normKey == "" || v == nil {
			continue
		}
		if !safeAuditCounterKeys[normKey] && audit.IsForbiddenAttributeKey(normKey) {
			continue
		}
		switch typed := v.(type) {
		case string:
			trimmed := strings.TrimSpace(typed)
			if len(trimmed) > audit.MaxAttributeValueBytes ||
				strings.ContainsAny(trimmed, "\r\n\x00") ||
				audit.ContainsSensitiveSecretMaterial(trimmed) {
				continue
			}
			out[normKey] = trimmed
		case bool, int, int32, int64, uint64, float64:
			out[normKey] = typed
		case map[string]int:
			cleanMap := map[string]int{}
			for mk, mv := range typed {
				if mv >= 0 && len(mk) <= 64 {
					cleanMap[mk] = mv
				}
			}
			if len(cleanMap) > 0 {
				out[normKey] = cleanMap
			}
		case []string:
			cleanSlice := make([]string, 0, min(len(typed), 16))
			for _, item := range typed {
				trimmed := strings.TrimSpace(item)
				if trimmed == "" || len(trimmed) > 128 || audit.ContainsSensitiveSecretMaterial(trimmed) {
					continue
				}
				cleanSlice = append(cleanSlice, trimmed)
				if len(cleanSlice) >= 16 {
					break
				}
			}
			out[normKey] = cleanSlice
		}
	}
	return out
}

func projectDBAuditToEventInput(row AuditEventRecord, defaultAirgap bool) audit.EventInput {
	meta := row.Metadata
	domainClass := audit.DomainClass(metaString(meta, "domain_class"))
	if !domainClass.IsValid() {
		domainClass = audit.DomainClassNone
	}
	evType := audit.EventType(metaString(meta, "event_type"))
	if evType == "" {
		evType = mapCategoryActionToEventType(row.Category, row.Action)
	}
	airgapLocked := defaultAirgap
	if b, ok := meta["airgap_locked"].(bool); ok {
		airgapLocked = b
	}
	targetHost := metaString(meta, "target_host")
	if strings.ContainsAny(targetHost, " \t\r\n/?#@\\…") {
		targetHost = ""
	}
	cats := extractCategoryCounts(meta["redacted_category_counts"])
	attrs, _ := audit.SanitizeRawAttributes(meta)

	return audit.EventInput{
		TenantID:               row.TenantID,
		EventID:                row.ID,
		EventType:              evType,
		OccurredAt:             row.OccurredAt.UTC(),
		ActorID:                firstNonEmptyString(row.ActorActorID, row.ActorAccountID, "system"),
		ActorRole:              row.ActorRole,
		ComputerID:             metaString(meta, "computer_id"),
		Action:                 row.Action,
		Outcome:                row.Outcome,
		PolicyVersion:          metaString(meta, "policy_version"),
		NetworkMode:            metaString(meta, "network_mode"),
		DomainClass:            domainClass,
		TargetHost:             targetHost,
		ModelSource:            metaString(meta, "model_source"),
		ModelID:                metaString(meta, "model_id"),
		BytesSent:              metaInt64(meta, "bytes_sent"),
		BytesReceived:          metaInt64(meta, "bytes_received"),
		LocalTokens:            metaInt64(meta, "local_tokens"),
		PoolTokens:             metaInt64(meta, "pool_tokens"),
		CloudTokens:            metaInt64(meta, "cloud_tokens"),
		RedactedTotal:          int(metaInt64(meta, "redacted_total")),
		RedactedCategoryCounts: cats,
		AirgapLocked:           airgapLocked,
		Attributes:             attrs,
	}
}

func mapBoundaryToDomainClass(boundary string) audit.DomainClass {
	switch boundary {
	case "local":
		return audit.DomainClassLoopback
	case "lan":
		return audit.DomainClassPrivateLAN
	case "internet", "blocked", "proxy":
		return audit.DomainClassInternet
	default:
		return audit.DomainClassNone
	}
}

func mapDaemonEventTypeToCategory(evType audit.EventType) string {
	switch evType {
	case audit.EventTypeInferenceRequest:
		return "inference"
	case audit.EventTypeAuthEvent:
		return "auth"
	case audit.EventTypeAuditExport:
		return "audit"
	case audit.EventTypeAirlockDecision, audit.EventTypeEgressAttempt, audit.EventTypePolicyUpdated,
		audit.EventTypePolicyViolation, audit.EventTypeAirgapStateChange, audit.EventTypeMCPInvocation:
		return "policy"
	default:
		return "system"
	}
}

func mapCategoryActionToEventType(category, action string) audit.EventType {
	switch {
	case strings.HasPrefix(action, "airgap."):
		return audit.EventTypeAirgapStateChange
	case strings.HasPrefix(action, "egress."):
		return audit.EventTypeEgressAttempt
	case strings.HasPrefix(action, "policy.violation"):
		return audit.EventTypePolicyViolation
	case strings.HasPrefix(action, "policy."):
		return audit.EventTypePolicyUpdated
	case strings.HasPrefix(action, "audit_export"):
		return audit.EventTypeAuditExport
	case category == "inference":
		return audit.EventTypeInferenceRequest
	case category == "auth":
		return audit.EventTypeAuthEvent
	default:
		return audit.EventTypeAuthEvent
	}
}

func normalizeDBAuditOutcome(outcome string) string {
	switch strings.ToLower(strings.TrimSpace(outcome)) {
	case "success", "allowed", "ok", "complete":
		return "success"
	case "denied", "blocked", "rejected":
		return "denied"
	case "warning", "warn":
		return "warning"
	default:
		return "failure"
	}
}

func metaString(meta map[string]any, key string) string {
	if meta == nil {
		return ""
	}
	s, _ := meta[key].(string)
	return strings.TrimSpace(s)
}

func metaInt64(meta map[string]any, key string) int64 {
	if meta == nil {
		return 0
	}
	switch v := meta[key].(type) {
	case int64:
		if v > 0 {
			return v
		}
	case int:
		if v > 0 {
			return int64(v)
		}
	case float64:
		if v > 0 {
			return int64(v)
		}
	}
	return 0
}

func extractCategoryCounts(raw any) map[string]int {
	if raw == nil {
		return nil
	}
	out := map[string]int{}
	switch typed := raw.(type) {
	case map[string]int:
		for k, v := range typed {
			if v > 0 {
				out[strings.ToUpper(strings.TrimSpace(k))] = v
			}
		}
	case map[string]any:
		for k, v := range typed {
			if f, ok := v.(float64); ok && f > 0 {
				out[strings.ToUpper(strings.TrimSpace(k))] = int(f)
			} else if n, ok := v.(int); ok && n > 0 {
				out[strings.ToUpper(strings.TrimSpace(k))] = n
			}
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func firstNonEmptyString(values ...string) string {
	for _, v := range values {
		if strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v)
		}
	}
	return ""
}

// VerifyExportedReportOffline is a convenience wrapper verifying a
// lingerx.audit.export/v1 report offline.
func VerifyExportedReportOffline(report license.AuditExportReport, expectedOrgID string) (license.AuditVerifyResult, error) {
	res, err := license.VerifyAuditExportReport(report, license.AuditVerifyOptions{
		ExpectedOrgID: expectedOrgID,
	})
	if err != nil {
		return res, errors.Join(ErrInvalidInput, err)
	}
	return res, nil
}

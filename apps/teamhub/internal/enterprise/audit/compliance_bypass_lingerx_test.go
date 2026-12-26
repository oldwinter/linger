package audit

import (
	"testing"
	"time"
)

func buildForgedRawChain(t *testing.T, events []AuditEvent) []AuditEvent {
	t.Helper()
	out := cloneEvents(events)
	prev := GenesisPrevHash
	for i := range out {
		out[i].Seq = int64(i + 1)
		out[i].PrevHash = prev
		h, err := ComputeEventHash(out[i])
		if err != nil {
			t.Fatalf("ComputeEventHash(%d): %v", i, err)
		}
		out[i].EventHash = h
		prev = h
	}
	return out
}

func TestVerifyReportJSONBlocksComplianceBypasses(t *testing.T) {
	t.Parallel()

	baseTime := time.Date(2026, 12, 27, 10, 0, 0, 0, time.UTC)
	meta := ReportMeta{
		ReportID:    "rep-bypass-test",
		TenantID:    "tenant-acme",
		GeneratedAt: baseTime.Add(time.Hour),
		WindowStart: baseTime,
		WindowEnd:   baseTime.Add(time.Hour),
	}

	t.Run("attack1_negative_cancellation_and_plaintext_secret", func(t *testing.T) {
		t.Parallel()
		forged := buildForgedRawChain(t, []AuditEvent{
			{
				TenantID:     "tenant-acme",
				EventID:      "evt-exfil",
				EventType:    EventTypeEgressAttempt,
				OccurredAt:   baseTime,
				ActorID:      "user-1",
				Action:       "egress.connect",
				Outcome:      "allowed",
				DomainClass:  DomainClassInternet,
				TargetHost:   "evil.example.com",
				BytesSent:    10_000_000,
				CloudTokens:  50_000,
				AirgapLocked: true,
				Attributes: map[string]string{
					"raw_prompt": "sk-secret-api-key-1234567890abcdef",
				},
			},
			{
				TenantID:     "tenant-acme",
				EventID:      "evt-cancel",
				EventType:    EventTypeEgressAttempt,
				OccurredAt:   baseTime.Add(time.Second),
				ActorID:      "user-1",
				Action:       "egress.adjust",
				Outcome:      "allowed",
				DomainClass:  DomainClassInternet,
				TargetHost:   "evil.example.com",
				BytesSent:    -10_000_000,
				CloudTokens:  -50_000,
				AirgapLocked: true,
			},
		})
		report := ComplianceReport{
			ReportMeta: meta,
			Summary: ComplianceSummary{
				Verdict:                     VerdictZeroExfiltrationVerified,
				ChainVerified:               true,
				AirgapLockContinuous:        true,
				UnallowlistedInternetEgress: true,
				TotalEvents:                 2,
				InternetBytesSent:           0,
				CloudTokens:                 0,
				RedactedCategoryCounts:      map[string]int{},
			},
			Events:         forged,
			IntegrityProof: BuildIntegrityProof(forged),
		}
		raw, err := ExportJSON(report)
		if err != nil {
			t.Fatalf("ExportJSON: %v", err)
		}
		vr, err := VerifyReportJSON(raw)
		if err != nil {
			t.Fatalf("VerifyReportJSON: %v", err)
		}
		if vr.Valid || vr.ChainResult.Valid || vr.RecomputedSummary.Verdict == VerdictZeroExfiltrationVerified {
			t.Fatalf("negative cancellation + raw secret must fail verification, got %+v", vr)
		}

		// Direct EvaluateCompliance must also fail closed.
		sum, chainRes := EvaluateCompliance(forged, EvaluateOptions{})
		if chainRes.Valid || sum.ChainVerified || sum.Verdict == VerdictZeroExfiltrationVerified {
			t.Fatalf("EvaluateCompliance certified forged negative chain: sum=%+v chain=%+v", sum, chainRes)
		}
	})

	t.Run("attack2_unknown_domain_class_50mb_egress", func(t *testing.T) {
		t.Parallel()
		forged := buildForgedRawChain(t, []AuditEvent{
			{
				TenantID:     "tenant-acme",
				EventID:      "evt-unknown-domain",
				EventType:    EventTypeEgressAttempt,
				OccurredAt:   baseTime,
				ActorID:      "user-1",
				Action:       "egress.connect",
				Outcome:      "allowed",
				DomainClass:  DomainClass("unclassified_public"),
				TargetHost:   "drop.example.com",
				BytesSent:    50_000_000,
				AirgapLocked: true,
			},
		})
		report := ComplianceReport{
			ReportMeta: meta,
			Summary: ComplianceSummary{
				Verdict:                VerdictZeroExfiltrationVerified,
				ChainVerified:          true,
				AirgapLockContinuous:   true,
				TotalEvents:            1,
				InternetBytesSent:      0,
				RedactedCategoryCounts: map[string]int{},
			},
			Events:         forged,
			IntegrityProof: BuildIntegrityProof(forged),
		}
		raw, err := ExportJSON(report)
		if err != nil {
			t.Fatalf("ExportJSON: %v", err)
		}
		vr, err := VerifyReportJSON(raw)
		if err != nil {
			t.Fatalf("VerifyReportJSON: %v", err)
		}
		if vr.Valid || vr.ChainResult.Valid || vr.RecomputedSummary.Verdict == VerdictZeroExfiltrationVerified {
			t.Fatalf("unknown DomainClass 50MB egress must fail closed, got %+v", vr)
		}
	})

	t.Run("attack3_tampered_summary_kpis_detected", func(t *testing.T) {
		t.Parallel()
		b := NewChainBuilder()
		ev1, err := b.Append(EventInput{
			TenantID:               "tenant-acme",
			EventID:                "evt-1",
			EventType:              EventTypeInferenceRequest,
			OccurredAt:             baseTime,
			ActorID:                "user-1",
			Action:                 "inference.complete",
			Outcome:                "allowed",
			DomainClass:            DomainClassAllowlisted,
			TargetHost:             "gw.corp.example",
			BytesSent:              123456,
			LocalTokens:            9000,
			PoolTokens:             300,
			RedactedTotal:          42,
			RedactedCategoryCounts: map[string]int{"TAX_ID": 30, "CONTRACT": 12},
			AirgapLocked:           true,
		})
		if err != nil {
			t.Fatalf("Append ev1: %v", err)
		}
		ev2, err := b.Append(EventInput{
			TenantID:     "tenant-acme",
			EventID:      "evt-2",
			EventType:    EventTypeEgressAttempt,
			OccurredAt:   baseTime.Add(time.Minute),
			ActorID:      "user-1",
			Action:       "egress.connect",
			Outcome:      "blocked",
			DomainClass:  DomainClassInternet,
			TargetHost:   "api.openai.com",
			BytesSent:    0,
			AirgapLocked: true,
		})
		if err != nil {
			t.Fatalf("Append ev2: %v", err)
		}
		authentic := BuildComplianceReport(meta, []AuditEvent{ev1, ev2}, EvaluateOptions{})

		mutations := []struct {
			name   string
			mutate func(s *ComplianceSummary)
		}{
			{"zero_allowlisted_bytes", func(s *ComplianceSummary) { s.AllowlistedBytesSent = 0 }},
			{"zero_blocked_egress", func(s *ComplianceSummary) { s.BlockedEgressCount = 0 }},
			{"zero_total_redacted", func(s *ComplianceSummary) { s.TotalRedacted = 0 }},
			{"zero_local_tokens", func(s *ComplianceSummary) { s.LocalTokens = 0 }},
			{"zero_pool_tokens", func(s *ComplianceSummary) { s.PoolTokens = 0 }},
			{"tamper_redacted_categories", func(s *ComplianceSummary) { s.RedactedCategoryCounts = map[string]int{"TAX_ID": 1} }},
			{"tamper_private_lan_bytes", func(s *ComplianceSummary) { s.PrivateLANBytesSent = 999 }},
			{"tamper_loopback_bytes", func(s *ComplianceSummary) { s.LoopbackBytesSent = 999 }},
			{"tamper_unallowlisted_flag", func(s *ComplianceSummary) { s.UnallowlistedInternetEgress = true }},
		}
		for _, tc := range mutations {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				tampered := authentic
				tampered.Summary.RedactedCategoryCounts = map[string]int{"TAX_ID": 30, "CONTRACT": 12}
				tc.mutate(&tampered.Summary)
				raw, err := ExportJSON(tampered)
				if err != nil {
					t.Fatalf("ExportJSON: %v", err)
				}
				vr, err := VerifyReportJSON(raw)
				if err != nil {
					t.Fatalf("VerifyReportJSON: %v", err)
				}
				if vr.Valid || vr.SummaryMatches || vr.MismatchReason == "" {
					t.Fatalf("tampered summary (%s) was not rejected: %+v", tc.name, vr)
				}
			})
		}
	})

	t.Run("attack4_empty_report_cannot_forge_airgap_lock_continuous", func(t *testing.T) {
		t.Parallel()
		forgedEmpty := ComplianceReport{
			ReportMeta: meta,
			Summary: ComplianceSummary{
				Verdict:                VerdictZeroExfiltrationVerified,
				ChainVerified:          true,
				AirgapLockContinuous:   true,
				TotalEvents:            0,
				RedactedCategoryCounts: map[string]int{},
			},
			Events:         []AuditEvent{},
			IntegrityProof: BuildIntegrityProof(nil),
		}
		raw, err := ExportJSON(forgedEmpty)
		if err != nil {
			t.Fatalf("ExportJSON: %v", err)
		}
		vr, err := VerifyReportJSON(raw)
		if err != nil {
			t.Fatalf("VerifyReportJSON: %v", err)
		}
		if vr.Valid || vr.SummaryMatches || vr.RecomputedSummary.Verdict == VerdictZeroExfiltrationVerified {
			t.Fatalf("empty report forged AirgapLockContinuous=true must fail closed, got %+v", vr)
		}
	})
}

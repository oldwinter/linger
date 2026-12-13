package license

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"
)

func buildValidAuditReport(t *testing.T, count int) AuditExportReport {
	t.Helper()
	base := time.Date(2026, 6, 10, 12, 0, 0, 0, time.UTC)
	events := make([]AuditEventRecord, 0, count)
	prev := GenesisEventHash
	for i := 1; i <= count; i++ {
		rec := AuditEventRecord{
			ID:             "aud_000" + string(rune('0'+i)),
			OrgID:          "org_acme",
			TenantID:       "tenant_acme",
			ChainSeq:       int64(i),
			OccurredAt:     base.Add(time.Duration(i) * time.Minute),
			Category:       "policy",
			Action:         "security_policy.updated",
			Outcome:        "success",
			Severity:       "info",
			ActorAccountID: "acc_admin_1",
			ActorEmail:     "admin@acme.example",
			ActorRole:      "security_admin",
			TargetType:     "security_policy",
			TargetID:       "org_acme",
			RequestID:      "req_12345",
			ClientIP:       "10.0.1.5",
			Metadata:       json.RawMessage(`{"airgap_zero_egress":true,"version":1}`),
			PrevHash:       prev,
		}
		h, err := ComputeAuditEventHash(rec)
		if err != nil {
			t.Fatalf("ComputeAuditEventHash(%d): %v", i, err)
		}
		rec.EventHash = h
		prev = h
		events = append(events, rec)
	}
	report := AuditExportReport{
		Schema:        AuditExportSchemaV1,
		OrgID:         "org_acme",
		TenantID:      "tenant_acme",
		ExportedAt:    base.Add(time.Hour),
		FromSeq:       1,
		ToSeq:         int64(count),
		EventCount:    count,
		StartPrevHash: GenesisEventHash,
		HeadEventHash: prev,
		Events:        events,
	}
	if count == 0 {
		report.FromSeq = 0
		report.ToSeq = 0
	}
	digest, err := ComputeAuditReportSHA256(report)
	if err != nil {
		t.Fatalf("ComputeAuditReportSHA256: %v", err)
	}
	report.ReportSHA256 = digest
	return report
}

func TestVerifyAuditExportReportValid(t *testing.T) {
	t.Parallel()

	report := buildValidAuditReport(t, 4)
	raw, err := json.Marshal(report)
	if err != nil {
		t.Fatal(err)
	}

	res, err := VerifyAuditExportJSON(raw, AuditVerifyOptions{
		ExpectedOrgID:    "org_acme",
		ExpectedHeadHash: report.HeadEventHash,
	})
	if err != nil {
		t.Fatalf("VerifyAuditExportJSON: %v", err)
	}
	if !res.Valid || res.EventCount != 4 || res.FromSeq != 1 || res.ToSeq != 4 {
		t.Fatalf("unexpected verify result: %+v", res)
	}
}

func TestVerifyAuditExportReportDetectsSingleByteTamper(t *testing.T) {
	t.Parallel()

	t.Run("single byte change in event action", func(t *testing.T) {
		report := buildValidAuditReport(t, 3)
		report.Events[1].Action = "security_policy.updateX" // 1 byte changed
		res, err := VerifyAuditExportReport(report, AuditVerifyOptions{})
		if !errors.Is(err, ErrAuditChainBroken) || res.Valid || res.FailedSeq != 2 {
			t.Fatalf("got res=%+v err=%v, want ErrAuditChainBroken at seq 2", res, err)
		}
	})

	t.Run("single byte change in metadata JSON", func(t *testing.T) {
		report := buildValidAuditReport(t, 3)
		raw, err := json.Marshal(report)
		if err != nil {
			t.Fatal(err)
		}
		// Mutate a single character in the serialized report JSON metadata.
		tampered := strings.Replace(string(raw), `"airgap_zero_egress":true`, `"airgap_zero_egress":false`, 1)
		res, err := VerifyAuditExportJSON([]byte(tampered), AuditVerifyOptions{})
		if !errors.Is(err, ErrAuditChainBroken) || res.Valid || res.FailedSeq != 1 {
			t.Fatalf("got res=%+v err=%v, want ErrAuditChainBroken at seq 1", res, err)
		}
	})

	t.Run("broken prev_hash link", func(t *testing.T) {
		report := buildValidAuditReport(t, 3)
		report.Events[2].PrevHash = GenesisEventHash
		res, err := VerifyAuditExportReport(report, AuditVerifyOptions{})
		if !errors.Is(err, ErrAuditChainBroken) || res.FailedSeq != 3 {
			t.Fatalf("got res=%+v err=%v, want ErrAuditChainBroken at seq 3", res, err)
		}
	})

	t.Run("sequence gap", func(t *testing.T) {
		report := buildValidAuditReport(t, 3)
		report.Events[1].ChainSeq = 5
		res, err := VerifyAuditExportReport(report, AuditVerifyOptions{})
		if !errors.Is(err, ErrAuditChainBroken) || res.FailedSeq != 5 {
			t.Fatalf("got res=%+v err=%v, want ErrAuditChainBroken at seq 5", res, err)
		}
	})

	t.Run("tampered report_sha256", func(t *testing.T) {
		report := buildValidAuditReport(t, 2)
		report.ReportSHA256 = GenesisEventHash
		res, err := VerifyAuditExportReport(report, AuditVerifyOptions{})
		if !errors.Is(err, ErrAuditChainBroken) || res.Valid {
			t.Fatalf("got res=%+v err=%v, want ErrAuditChainBroken", res, err)
		}
	})

	t.Run("metadata key order canonicalization stays valid", func(t *testing.T) {
		report := buildValidAuditReport(t, 2)
		// Reverse key order in metadata JSON; canonical hash must remain identical.
		report.Events[0].Metadata = json.RawMessage(`{ "version" : 1 , "airgap_zero_egress" : true }`)
		res, err := VerifyAuditExportReport(report, AuditVerifyOptions{})
		if err != nil || !res.Valid {
			t.Fatalf("reformatted metadata JSON should stay valid: res=%+v err=%v", res, err)
		}
	})
}

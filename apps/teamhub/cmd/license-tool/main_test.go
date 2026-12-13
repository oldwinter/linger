package main

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/audit"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/license"
)

func runTestCLI(t *testing.T, args []string, stdin string, now time.Time) (int, string, string) {
	t.Helper()
	var stdout, stderr bytes.Buffer
	code := run(args, cliIO{
		stdin:  strings.NewReader(stdin),
		stdout: &stdout,
		stderr: &stderr,
		now:    func() time.Time { return now },
	})
	return code, stdout.String(), stderr.String()
}

func TestLicenseToolKeygenIssueAndVerifyLifecycle(t *testing.T) {
	t.Parallel()

	tmp := t.TempDir()
	privPath := filepath.Join(tmp, "signing.key.json")
	pubPath := filepath.Join(tmp, "signing.pub")
	licPath := filepath.Join(tmp, "acme.lingerx-license")
	baseNow := time.Date(2026, 6, 1, 0, 0, 0, 0, time.UTC)

	code, stdout, stderr := runTestCLI(t, []string{
		"keygen",
		"--key-id", "acme-2026-v1",
		"--out-private", privPath,
		"--out-public", pubPath,
	}, "", baseNow)
	if code != 0 {
		t.Fatalf("keygen exited %d: stderr=%s", code, stderr)
	}
	var kg keygenOutput
	if err := json.Unmarshal([]byte(stdout), &kg); err != nil {
		t.Fatalf("decode keygen output: %v", err)
	}
	if kg.KeyID != "acme-2026-v1" || kg.PublicKeyB64 == "" || kg.PrivateKeyB64 != "" {
		t.Fatalf("unexpected keygen output (private key must stay out of stdout when --out-private set): %+v", kg)
	}
	info, err := os.Stat(privPath)
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("private key mode = %o, want 0600", info.Mode().Perm())
	}

	code, _, stderr = runTestCLI(t, []string{
		"issue",
		"--private-key", privPath,
		"--customer-name", "Acme Airgap Corp",
		"--customer-org-id", "org_acme_airgap",
		"--edition", "airgap_enterprise",
		"--seat-cap", "100",
		"--max-inference-nodes", "8",
		"--not-before", "2026-06-01T00:00:00Z",
		"--expires-at", "2026-07-01T00:00:00Z",
		"--grace-period-days", "14",
		"--modules", "all",
		"--deployment-fingerprint", "dc-isolated-01",
		"--out", licPath,
	}, "", baseNow)
	if code != 0 {
		t.Fatalf("issue exited %d: stderr=%s", code, stderr)
	}

	t.Run("verify active license", func(t *testing.T) {
		code, stdout, stderr := runTestCLI(t, []string{
			"verify",
			"--file", licPath,
			"--public-key", pubPath,
			"--fingerprint", "dc-isolated-01",
			"--now", "2026-06-15T00:00:00Z",
		}, "", baseNow)
		if code != 0 {
			t.Fatalf("verify active exited %d: stdout=%s stderr=%s", code, stdout, stderr)
		}
		var out verifyOutput
		if err := json.Unmarshal([]byte(stdout), &out); err != nil {
			t.Fatal(err)
		}
		if !out.Valid || out.Decision == nil || out.Decision.State != license.StateActive || out.Decision.EffectiveSeatCap != 100 {
			t.Fatalf("unexpected verify output: %+v", out)
		}
	})

	t.Run("verify rejects wrong public key", func(t *testing.T) {
		otherPub, _, err := license.GenerateKeyPair()
		if err != nil {
			t.Fatal(err)
		}
		code, stdout, _ := runTestCLI(t, []string{
			"verify",
			"--file", licPath,
			"--public-key-b64", license.EncodePublicKey(otherPub),
			"--fingerprint", "dc-isolated-01",
			"--now", "2026-06-15T00:00:00Z",
		}, "", baseNow)
		if code != 1 {
			t.Fatalf("wrong pubkey exited %d, want 1: %s", code, stdout)
		}
	})

	t.Run("verify rejects not yet valid", func(t *testing.T) {
		code, stdout, _ := runTestCLI(t, []string{
			"verify",
			"--file", licPath,
			"--public-key", pubPath,
			"--fingerprint", "dc-isolated-01",
			"--now", "2026-05-31T23:59:59Z",
		}, "", baseNow)
		if code != 1 {
			t.Fatalf("not yet valid exited %d, want 1: %s", code, stdout)
		}
	})

	t.Run("verify grace period exits 0 with warning", func(t *testing.T) {
		code, stdout, _ := runTestCLI(t, []string{
			"verify",
			"--file", licPath,
			"--public-key", pubPath,
			"--fingerprint", "dc-isolated-01",
			"--now", "2026-07-05T00:00:00Z",
		}, "", baseNow)
		if code != 0 {
			t.Fatalf("grace verify exited %d, want 0: %s", code, stdout)
		}
		var out verifyOutput
		if err := json.Unmarshal([]byte(stdout), &out); err != nil {
			t.Fatal(err)
		}
		if out.Decision == nil || out.Decision.State != license.StateGrace || out.Decision.GraceDaysRemaining != 10 {
			t.Fatalf("unexpected grace decision: %+v", out.Decision)
		}
	})

	t.Run("verify expired_readonly exits 2 by default and 0 with --allow-expired", func(t *testing.T) {
		code, stdout, _ := runTestCLI(t, []string{
			"verify",
			"--file", licPath,
			"--public-key", pubPath,
			"--fingerprint", "dc-isolated-01",
			"--now", "2026-08-01T00:00:00Z",
		}, "", baseNow)
		if code != 2 {
			t.Fatalf("expired verify exited %d, want 2: %s", code, stdout)
		}
		var out verifyOutput
		if err := json.Unmarshal([]byte(stdout), &out); err != nil {
			t.Fatal(err)
		}
		if out.Decision == nil || out.Decision.State != license.StateExpiredReadOnly || !out.Decision.AllowAuditExport || !out.Decision.EnforceSecurityPolicyLock || out.Decision.AllowAdminWrite {
			t.Fatalf("unexpected expired_readonly decision: %+v", out.Decision)
		}

		codeAllow, _, _ := runTestCLI(t, []string{
			"verify",
			"--file", licPath,
			"--public-key", pubPath,
			"--fingerprint", "dc-isolated-01",
			"--now", "2026-08-01T00:00:00Z",
			"--allow-expired",
		}, "", baseNow)
		if codeAllow != 0 {
			t.Fatalf("expired verify with --allow-expired exited %d, want 0", codeAllow)
		}
	})

	t.Run("verify detects clock rollback via high-water-mark", func(t *testing.T) {
		code, stdout, _ := runTestCLI(t, []string{
			"verify",
			"--file", licPath,
			"--public-key", pubPath,
			"--fingerprint", "dc-isolated-01",
			"--now", "2026-06-10T00:00:00Z",
			"--high-water-mark", "2026-06-20T00:00:00Z",
		}, "", baseNow)
		if code != 0 {
			t.Fatalf("active clock rollback exited %d, want 0: %s", code, stdout)
		}
		var out verifyOutput
		if err := json.Unmarshal([]byte(stdout), &out); err != nil {
			t.Fatal(err)
		}
		if out.Decision == nil || !out.Decision.ClockRollbackDetected {
			t.Fatalf("expected ClockRollbackDetected=true, got %+v", out.Decision)
		}
	})
}

func TestLicenseToolVerifyAuditValidAndSingleByteTamper(t *testing.T) {
	t.Parallel()

	base := time.Date(2026, 6, 10, 9, 0, 0, 0, time.UTC)
	prev := license.GenesisEventHash
	events := make([]license.AuditEventRecord, 0, 3)
	for i := 1; i <= 3; i++ {
		rec := license.AuditEventRecord{
			ID:             "aud_cli_" + string(rune('0'+i)),
			OrgID:          "org_audit_demo",
			TenantID:       "tenant_audit_demo",
			ChainSeq:       int64(i),
			OccurredAt:     base.Add(time.Duration(i) * time.Minute),
			Category:       "rbac",
			Action:         "member.offboarded",
			Outcome:        "success",
			Severity:       "high",
			ActorAccountID: "acc_owner",
			ActorEmail:     "owner@acme.example",
			ActorRole:      "owner",
			TargetType:     "membership",
			TargetID:       "mem_1",
			Metadata:       json.RawMessage(`{"revoked_sessions":3}`),
			PrevHash:       prev,
		}
		h, err := license.ComputeAuditEventHash(rec)
		if err != nil {
			t.Fatal(err)
		}
		rec.EventHash = h
		prev = h
		events = append(events, rec)
	}
	report := license.AuditExportReport{
		Schema:        license.AuditExportSchemaV1,
		OrgID:         "org_audit_demo",
		TenantID:      "tenant_audit_demo",
		ExportedAt:    base.Add(time.Hour),
		FromSeq:       1,
		ToSeq:         3,
		EventCount:    3,
		StartPrevHash: license.GenesisEventHash,
		HeadEventHash: prev,
		Events:        events,
	}
	digest, err := license.ComputeAuditReportSHA256(report)
	if err != nil {
		t.Fatal(err)
	}
	report.ReportSHA256 = digest
	raw, err := json.MarshalIndent(report, "", "  ")
	if err != nil {
		t.Fatal(err)
	}

	tmp := t.TempDir()
	reportPath := filepath.Join(tmp, "audit-export.json")
	if err := os.WriteFile(reportPath, raw, 0o600); err != nil {
		t.Fatal(err)
	}

	t.Run("valid compliance report from file", func(t *testing.T) {
		code, stdout, stderr := runTestCLI(t, []string{
			"verify-audit",
			"--file", reportPath,
			"--expected-org-id", "org_audit_demo",
			"--expected-head-hash", report.HeadEventHash,
		}, "", base)
		if code != 0 {
			t.Fatalf("verify-audit exited %d: stdout=%s stderr=%s", code, stdout, stderr)
		}
		var res license.AuditVerifyResult
		if err := json.Unmarshal([]byte(stdout), &res); err != nil {
			t.Fatal(err)
		}
		if !res.Valid || res.Status != license.AuditVerifyStatusValid || res.EventCount != 3 || res.HeadEventHash != report.HeadEventHash {
			t.Fatalf("unexpected verify-audit result: %+v", res)
		}
	})

	t.Run("single byte tamper in compliance report is caught via stdin", func(t *testing.T) {
		tampered := strings.Replace(string(raw), `"revoked_sessions": 3`, `"revoked_sessions": 2`, 1)
		if tampered == string(raw) {
			t.Fatal("test setup failed: expected tampered JSON to differ from original")
		}
		code, stdout, _ := runTestCLI(t, []string{
			"verify-audit",
			"--file", "-",
		}, tampered, base)
		if code != 1 {
			t.Fatalf("tampered verify-audit exited %d, want 1: %s", code, stdout)
		}
		var res license.AuditVerifyResult
		if err := json.Unmarshal([]byte(stdout), &res); err != nil {
			t.Fatal(err)
		}
		if res.Valid || res.Status != license.AuditVerifyStatusInvalid || res.FailedSeq != 1 {
			t.Fatalf("expected invalid result failing at seq 1, got %+v", res)
		}
	})

	t.Run("compliance report schema lingerx.audit_report.v1 valid and single byte tamper", func(t *testing.T) {
		builder := audit.NewChainBuilder()
		ev1, err := builder.Append(audit.EventInput{
			TenantID:     "tenant_audit_demo",
			EventID:      "ev_comp_1",
			EventType:    audit.EventTypePolicyUpdated,
			OccurredAt:   base,
			ActorID:      "actor_owner",
			ActorRole:    "owner",
			Action:       "airgap.enable",
			Outcome:      "success",
			DomainClass:  audit.DomainClassNone,
			AirgapLocked: true,
		})
		if err != nil {
			t.Fatal(err)
		}
		ev2, err := builder.Append(audit.EventInput{
			TenantID:     "tenant_audit_demo",
			EventID:      "ev_comp_2",
			EventType:    audit.EventTypeAirlockDecision,
			OccurredAt:   base.Add(time.Minute),
			ActorID:      "actor_member",
			ActorRole:    "member",
			Action:       "airlock.redacted",
			Outcome:      "success",
			DomainClass:  audit.DomainClassLoopback,
			LocalTokens:  120,
			AirgapLocked: true,
		})
		if err != nil {
			t.Fatal(err)
		}
		compReport := audit.BuildComplianceReport(audit.ReportMeta{
			ReportID:         "cert_cli_1",
			TenantID:         "tenant_audit_demo",
			OrganizationName: "Acme Corp",
			GeneratedAt:      base.Add(2 * time.Minute),
			WindowStart:      base,
			WindowEnd:        base.Add(time.Minute),
			PolicyVersion:    "v1",
		}, []audit.AuditEvent{ev1, ev2}, audit.EvaluateOptions{AirgapLockedBaseline: true})
		compJSON, err := audit.ExportJSON(compReport)
		if err != nil {
			t.Fatal(err)
		}
		compPath := filepath.Join(tmp, "compliance-report.json")
		if err := os.WriteFile(compPath, compJSON, 0o600); err != nil {
			t.Fatal(err)
		}

		code, stdout, stderr := runTestCLI(t, []string{
			"verify-audit",
			"--file", compPath,
			"--expected-head-hash", compReport.IntegrityProof.HeadHash,
		}, "", base)
		if code != 0 {
			t.Fatalf("verify-audit compliance exited %d: stdout=%s stderr=%s", code, stdout, stderr)
		}
		var res license.AuditVerifyResult
		if err := json.Unmarshal([]byte(stdout), &res); err != nil {
			t.Fatal(err)
		}
		if !res.Valid || res.Status != license.AuditVerifyStatusValid || res.EventCount != 2 || res.HeadEventHash != compReport.IntegrityProof.HeadHash {
			t.Fatalf("unexpected compliance verify result: %+v", res)
		}

		tampered := strings.Replace(string(compJSON), `"airlock.redacted"`, `"airlock.redactee"`, 1)
		if tampered == string(compJSON) {
			t.Fatal("failed to tamper compliance JSON")
		}
		code, stdout, _ = runTestCLI(t, []string{"verify-audit", "--file", "-"}, tampered, base)
		if code != 1 {
			t.Fatalf("tampered compliance verify exited %d, want 1: %s", code, stdout)
		}
		var bad license.AuditVerifyResult
		if err := json.Unmarshal([]byte(stdout), &bad); err != nil {
			t.Fatal(err)
		}
		if bad.Valid || bad.Status != license.AuditVerifyStatusInvalid || bad.FailedSeq != 2 {
			t.Fatalf("expected invalid result at seq 2, got %+v", bad)
		}
	})
}

func TestLicenseToolUnknownCommandAndHelp(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 6, 1, 0, 0, 0, 0, time.UTC)

	if code, _, _ := runTestCLI(t, []string{"help"}, "", now); code != 0 {
		t.Fatalf("help exited %d, want 0", code)
	}
	if code, _, _ := runTestCLI(t, []string{"bogus"}, "", now); code != 1 {
		t.Fatalf("unknown command exited %d, want 1", code)
	}
}

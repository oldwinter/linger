package audit

import (
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"pgregory.net/rapid"
)

func buildSampleAirgapChain(t *testing.T, count int) []AuditEvent {
	t.Helper()
	builder := NewChainBuilder()
	baseTime := time.Date(2026, 12, 13, 10, 0, 0, 0, time.UTC)
	events := make([]AuditEvent, 0, count)
	for i := 0; i < count; i++ {
		ev, err := builder.Append(EventInput{
			TenantID:               "tenant-acme",
			EventID:                fmt.Sprintf("evt-%03d", i+1),
			EventType:              EventTypeInferenceRequest,
			OccurredAt:             baseTime.Add(time.Duration(i) * time.Minute),
			ActorID:                fmt.Sprintf("user-%d", (i%3)+1),
			ActorRole:              "member",
			ComputerID:             "comp-macstudio-01",
			Action:                 "inference.complete",
			Outcome:                "allowed",
			PolicyVersion:          "policy-v4",
			NetworkMode:            "strict_airgap",
			DomainClass:            DomainClassPrivateLAN,
			TargetHost:             "macstudio.corp.local",
			ModelSource:            "inference_pool",
			ModelID:                "qwen3-32b-q4",
			BytesSent:              4096,
			BytesReceived:          8192,
			PoolTokens:             1200,
			CloudTokens:            0,
			RedactedTotal:          2,
			RedactedCategoryCounts: map[string]int{"CONTRACT": 1, "TAX_ID": 1},
			AirgapLocked:           true,
			Attributes: map[string]string{
				"policy_version": "policy-v4",
				"pool_node_id":   "macstudio-01",
			},
		})
		if err != nil {
			t.Fatalf("Append(%d): %v", i, err)
		}
		events = append(events, ev)
	}
	return events
}

func TestSHA256ChainGenesisResumeAndTamperDetection(t *testing.T) {
	events := buildSampleAirgapChain(t, 5)

	// Genesis invariants.
	if events[0].Seq != 1 {
		t.Fatalf("first seq = %d, want 1", events[0].Seq)
	}
	if events[0].PrevHash != GenesisPrevHash || len(GenesisPrevHash) != 64 || strings.Trim(GenesisPrevHash, "0") != "" {
		t.Fatalf("first prev_hash = %q, want 64 zeros", events[0].PrevHash)
	}
	if res := VerifyChain(events); !res.Valid || res.CheckedEvents != 5 || res.HeadHash != events[4].EventHash {
		t.Fatalf("VerifyChain(valid) = %+v, want Valid=true", res)
	}

	// ResumeChainBuilder continues contiguously from persisted head.
	resumed, err := ResumeChainBuilder(events[4].Seq, events[4].EventHash)
	if err != nil {
		t.Fatalf("ResumeChainBuilder: %v", err)
	}
	ev6, err := resumed.Append(EventInput{
		TenantID:      "tenant-acme",
		EventID:       "evt-006",
		EventType:     EventTypeEgressAttempt,
		OccurredAt:    time.Date(2026, 12, 13, 10, 10, 0, 0, time.UTC),
		ActorID:       "user-1",
		Action:        "egress.connect",
		Outcome:       "blocked",
		PolicyVersion: "policy-v4",
		NetworkMode:   "strict_airgap",
		DomainClass:   DomainClassInternet,
		TargetHost:    "api.openai.com",
		BytesSent:     0,
		AirgapLocked:  true,
	})
	if err != nil {
		t.Fatalf("resumed Append: %v", err)
	}
	full := append(cloneEvents(events), ev6)
	if res := VerifyChain(full); !res.Valid || res.LastSeq != 6 {
		t.Fatalf("VerifyChain(resumed 6 events) = %+v, want Valid=true", res)
	}

	// 1. Single-byte tampering in middle event (seq=3) across multiple fields.
	tamperCases := []struct {
		name   string
		mutate func(ev *AuditEvent)
	}{
		{"flip 1 byte in Action", func(ev *AuditEvent) { ev.Action = "inference.completf" }},
		{"increment BytesSent by 1", func(ev *AuditEvent) { ev.BytesSent++ }},
		{"increment CloudTokens by 1", func(ev *AuditEvent) { ev.CloudTokens++ }},
		{"flip AirgapLocked", func(ev *AuditEvent) { ev.AirgapLocked = false }},
		{"shift OccurredAt by 1us", func(ev *AuditEvent) { ev.OccurredAt = ev.OccurredAt.Add(time.Microsecond) }},
		{"alter RedactedCategoryCounts", func(ev *AuditEvent) { ev.RedactedCategoryCounts["CONTRACT"] = 2 }},
		{"alter Attributes value", func(ev *AuditEvent) { ev.Attributes["pool_node_id"] = "macstudio-02" }},
		{"flip 1 hex nibble in EventHash", func(ev *AuditEvent) {
			b := []byte(ev.EventHash)
			if b[0] == 'a' {
				b[0] = 'b'
			} else {
				b[0] = 'a'
			}
			ev.EventHash = string(b)
		}},
	}
	for _, tc := range tamperCases {
		t.Run("tamper_"+tc.name, func(t *testing.T) {
			corrupted := cloneEvents(full)
			tc.mutate(&corrupted[2]) // seq=3
			res := VerifyChain(corrupted)
			if res.Valid {
				t.Fatalf("expected tamper %q to fail verification", tc.name)
			}
			if res.FirstInvalidSeq != 3 {
				t.Fatalf("FirstInvalidSeq = %d, want 3 (result=%+v)", res.FirstInvalidSeq, res)
			}
		})
	}

	// 2. Tamper seq=3 AND recompute seq=3's EventHash without updating seq=4 -> breaks at seq=4 prev_hash.
	t.Run("rehashed_middle_breaks_next_prev_hash", func(t *testing.T) {
		corrupted := cloneEvents(full)
		corrupted[2].BytesSent = 9999
		h, err := ComputeEventHash(corrupted[2])
		if err != nil {
			t.Fatalf("ComputeEventHash: %v", err)
		}
		corrupted[2].EventHash = h
		res := VerifyChain(corrupted)
		if res.Valid || res.FirstInvalidSeq != 4 || res.Reason != "prev_hash_mismatch" {
			t.Fatalf("expected prev_hash_mismatch at seq=4, got %+v", res)
		}
	})

	// 3. Delete row in middle (delete seq=2 -> [1, 3, 4, 5, 6]) -> FirstInvalidSeq=2.
	t.Run("delete_middle_row", func(t *testing.T) {
		deleted := append(cloneEvents(full[:1]), cloneEvents(full[2:])...)
		res := VerifyChain(deleted)
		if res.Valid || res.FirstInvalidSeq != 2 || res.ObservedSeq != 3 {
			t.Fatalf("delete seq=2 result = %+v, want Valid=false FirstInvalidSeq=2 ObservedSeq=3", res)
		}
	})

	// 4. Delete first row (delete seq=1 -> [2, 3, ...]) -> FirstInvalidSeq=1.
	t.Run("delete_genesis_row", func(t *testing.T) {
		deleted := cloneEvents(full[1:])
		res := VerifyChain(deleted)
		if res.Valid || res.FirstInvalidSeq != 1 || res.ObservedSeq != 2 {
			t.Fatalf("delete seq=1 result = %+v, want Valid=false FirstInvalidSeq=1 ObservedSeq=2", res)
		}
	})

	// 5. Tail truncation caught by VerifyChainWithProof.
	t.Run("delete_tail_caught_by_proof", func(t *testing.T) {
		proof := BuildIntegrityProof(full)
		truncated := cloneEvents(full[:5])
		res := VerifyChainWithProof(truncated, proof)
		if res.Valid || res.FirstInvalidSeq != 6 {
			t.Fatalf("tail truncation result = %+v, want Valid=false FirstInvalidSeq=6", res)
		}
	})

	// 6. Insert row in middle (duplicate seq=2 between seq=2 and seq=3) -> FirstInvalidSeq=3.
	t.Run("insert_row", func(t *testing.T) {
		inserted := make([]AuditEvent, 0, len(full)+1)
		inserted = append(inserted, cloneEvents(full[:2])...)
		inserted = append(inserted, cloneEvents(full[1:2])...) // duplicate seq=2
		inserted = append(inserted, cloneEvents(full[2:])...)
		res := VerifyChain(inserted)
		if res.Valid || res.FirstInvalidSeq != 3 {
			t.Fatalf("insert row result = %+v, want Valid=false FirstInvalidSeq=3", res)
		}
	})

	// 7. Reorder rows ([1, 2, 4, 3, 5, 6]) -> FirstInvalidSeq=3.
	t.Run("reorder_rows", func(t *testing.T) {
		reordered := cloneEvents(full)
		reordered[2], reordered[3] = reordered[3], reordered[2]
		res := VerifyChain(reordered)
		if res.Valid || res.FirstInvalidSeq != 3 || res.ObservedSeq != 4 {
			t.Fatalf("reorder result = %+v, want Valid=false FirstInvalidSeq=3 ObservedSeq=4", res)
		}
	})

	// 8. Wrong genesis prev_hash at seq=1.
	t.Run("corrupted_genesis_prev_hash", func(t *testing.T) {
		corrupted := cloneEvents(full)
		corrupted[0].PrevHash = strings.Repeat("1", 64)
		res := VerifyChain(corrupted)
		if res.Valid || res.FirstInvalidSeq != 1 || res.Reason != "prev_hash_mismatch" {
			t.Fatalf("bad genesis prev_hash result = %+v, want FirstInvalidSeq=1 prev_hash_mismatch", res)
		}
	})
}

func TestZeroPlaintextSanitizerStripsAndRejectsSecrets(t *testing.T) {
	// SanitizeRawAttributes strips all sensitive keys and embedded secrets while retaining safe metadata.
	raw := map[string]any{
		"prompt":          "Draft M&A contract for Project Apollo",
		"user_prompt":     "secret prompt",
		"access_token":    "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc123def456",
		"client_secret":   "super-secret-value",
		"raw_value":       "11010519491231002X",
		"api_key":         "sk-ant-api03-abcdefghijklmnopqrstuvwx",
		"authorization":   "Bearer secret-bearer-token-123456",
		"password":        "hunter2",
		"policy_version":  "v4",
		"rule_id":         "corp-contract-no",
		"decision":        "redacted",
		"reason_code":     "sk-1234567890abcdefghijklmnop", // embedded secret in allowlisted key MUST be stripped!
		"unknown_freekey": "arbitrary-text",
	}

	clean, report := SanitizeRawAttributes(raw)
	if len(clean) != 3 {
		t.Fatalf("clean attributes = %+v, want 3 safe keys", clean)
	}
	if clean["policy_version"] != "v4" || clean["rule_id"] != "corp-contract-no" || clean["decision"] != "redacted" {
		t.Fatalf("unexpected clean attributes: %+v", clean)
	}
	if _, leaked := clean["reason_code"]; leaked {
		t.Fatal("allowlisted key containing API key secret must be stripped")
	}
	if len(report.StrippedKeys) != 10 {
		t.Fatalf("StrippedKeys len = %d (%v), want 10", len(report.StrippedKeys), report.StrippedKeys)
	}

	// ChainBuilder.Append rejects raw prompts, tokens, secrets, raw values, and secret-bearing fields.
	builder := NewChainBuilder()
	baseInput := func() EventInput {
		return EventInput{
			TenantID:      "tenant-acme",
			EventID:       "evt-sec",
			EventType:     EventTypeAirlockDecision,
			OccurredAt:    time.Date(2026, 12, 13, 10, 0, 0, 0, time.UTC),
			ActorID:       "user-1",
			Action:        "airlock.redact",
			Outcome:       "redacted",
			PolicyVersion: "v4",
			DomainClass:   DomainClassPrivateLAN,
			TargetHost:    "macstudio.corp.local",
			AirgapLocked:  true,
		}
	}

	badInputs := []struct {
		name   string
		mutate func(in *EventInput)
	}{
		{"forbidden attribute prompt", func(in *EventInput) { in.Attributes = map[string]string{"prompt": "hello"} }},
		{"forbidden attribute token", func(in *EventInput) { in.Attributes = map[string]string{"access_token": "xyz"} }},
		{"forbidden attribute secret", func(in *EventInput) { in.Attributes = map[string]string{"client_secret": "xyz"} }},
		{"forbidden attribute raw_value", func(in *EventInput) { in.Attributes = map[string]string{"raw_value": "123"} }},
		{"embedded API key in attribute", func(in *EventInput) {
			in.Attributes = map[string]string{"reason_code": "leaked sk-ant-api03-1234567890abcdef"}
		}},
		{"embedded PEM private key", func(in *EventInput) {
			in.Attributes = map[string]string{"reason_code": "-----BEGIN RSA PRIVATE KEY-----"}
		}},
		{"embedded JWT in outcome", func(in *EventInput) {
			in.Outcome = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyMTIzNDUifQ.signature123456"
		}},
		{"URL query token in target_host", func(in *EventInput) {
			in.TargetHost = "idp.corp.local/cb?token=abc"
		}},
		{"oversized attribute smuggling prompt", func(in *EventInput) {
			in.Attributes = map[string]string{"reason_code": strings.Repeat("x", MaxAttributeValueBytes+1)}
		}},
		{"multiline attribute smuggling prompt", func(in *EventInput) {
			in.Attributes = map[string]string{"reason_code": "line1\nline2"}
		}},
		{"raw value as RedactedCategoryCounts key", func(in *EventInput) {
			in.RedactedCategoryCounts = map[string]int{"raw:11010519491231002X": 1}
		}},
	}

	for _, tc := range badInputs {
		t.Run(tc.name, func(t *testing.T) {
			in := baseInput()
			tc.mutate(&in)
			if _, err := builder.Append(in); !errors.Is(err, ErrSensitivePlaintextRejected) {
				t.Fatalf("Append(%s) err = %v, want ErrSensitivePlaintextRejected", tc.name, err)
			}
		})
	}
	if builder.LastSeq() != 0 {
		t.Fatalf("rejected appends must not advance chain seq, got %d", builder.LastSeq())
	}
}

func TestZeroExfiltrationVerdictAlgorithm(t *testing.T) {
	// 1. Strict airgap + private LAN + blocked internet attempt (0 bytes) + 0 cloud tokens -> ZERO_EXFILTRATION_VERIFIED.
	events := buildSampleAirgapChain(t, 3)
	resumed, err := ResumeChainBuilder(events[2].Seq, events[2].EventHash)
	if err != nil {
		t.Fatalf("ResumeChainBuilder: %v", err)
	}
	blockedEvt, err := resumed.Append(EventInput{
		TenantID:      "tenant-acme",
		EventID:       "evt-blocked-egress",
		EventType:     EventTypeEgressAttempt,
		OccurredAt:    time.Date(2026, 12, 13, 10, 5, 0, 0, time.UTC),
		ActorID:       "user-2",
		Action:        "egress.connect",
		Outcome:       "blocked",
		PolicyVersion: "policy-v4",
		NetworkMode:   "strict_airgap",
		DomainClass:   DomainClassInternet,
		TargetHost:    "api.openai.com",
		BytesSent:     0,
		AirgapLocked:  true,
	})
	if err != nil {
		t.Fatalf("Append blocked event: %v", err)
	}
	airgapEvents := append(events, blockedEvt)

	summary, vr := EvaluateCompliance(airgapEvents, EvaluateOptions{})
	if !vr.Valid || !summary.ChainVerified {
		t.Fatalf("expected valid chain, got %+v", vr)
	}
	if summary.Verdict != VerdictZeroExfiltrationVerified {
		t.Fatalf("Verdict = %q, want %q (reasons=%v)", summary.Verdict, VerdictZeroExfiltrationVerified, summary.VerdictReasons)
	}
	if summary.InternetBytesSent != 0 || summary.CloudTokens != 0 || !summary.AirgapLockContinuous || summary.BlockedEgressCount != 1 {
		t.Fatalf("unexpected zero-exfiltration summary: %+v", summary)
	}

	// 2. Cloud tokens > 0 -> CONTROLLED_EGRESS_COMPLIANT.
	cloudBuilder := NewChainBuilder()
	cloudEv, err := cloudBuilder.Append(EventInput{
		TenantID:     "tenant-acme",
		EventID:      "evt-cloud-1",
		EventType:    EventTypeInferenceRequest,
		OccurredAt:   time.Date(2026, 12, 13, 11, 0, 0, 0, time.UTC),
		ActorID:      "user-1",
		Action:       "inference.complete",
		Outcome:      "allowed",
		NetworkMode:  "lan_allowlist",
		DomainClass:  DomainClassAllowlisted,
		TargetHost:   "gateway.corp.example",
		BytesSent:    2048,
		CloudTokens:  500,
		AirgapLocked: false,
	})
	if err != nil {
		t.Fatalf("Append cloud event: %v", err)
	}
	cloudSummary, _ := EvaluateCompliance([]AuditEvent{cloudEv}, EvaluateOptions{})
	if cloudSummary.Verdict != VerdictControlledEgressCompliant {
		t.Fatalf("cloud Verdict = %q, want %q", cloudSummary.Verdict, VerdictControlledEgressCompliant)
	}

	// 3. Airgap lock interrupted (even with 0 internet bytes and 0 cloud tokens) -> CONTROLLED_EGRESS_COMPLIANT.
	unlockedBuilder := NewChainBuilder()
	u1, _ := unlockedBuilder.Append(EventInput{
		TenantID:     "tenant-acme",
		EventID:      "evt-u1",
		EventType:    EventTypeInferenceRequest,
		OccurredAt:   time.Date(2026, 12, 13, 11, 0, 0, 0, time.UTC),
		ActorID:      "user-1",
		Action:       "inference.complete",
		Outcome:      "allowed",
		DomainClass:  DomainClassLoopback,
		LocalTokens:  100,
		AirgapLocked: true,
	})
	u2, _ := unlockedBuilder.Append(EventInput{
		TenantID:     "tenant-acme",
		EventID:      "evt-u2",
		EventType:    EventTypeAirgapStateChange,
		OccurredAt:   time.Date(2026, 12, 13, 11, 1, 0, 0, time.UTC),
		ActorID:      "admin-1",
		Action:       "airgap.disable",
		Outcome:      "allowed",
		DomainClass:  DomainClassNone,
		AirgapLocked: false,
	})
	unlockedSummary, _ := EvaluateCompliance([]AuditEvent{u1, u2}, EvaluateOptions{})
	if unlockedSummary.Verdict != VerdictControlledEgressCompliant || unlockedSummary.AirgapLockContinuous {
		t.Fatalf("unlocked airgap summary = %+v, want CONTROLLED_EGRESS_COMPLIANT and AirgapLockContinuous=false", unlockedSummary)
	}

	// 4. Tampered chain ALWAYS yields CHAIN_INTEGRITY_VIOLATION even when internet_bytes_sent==0 and cloud_tokens==0.
	tampered := cloneEvents(airgapEvents)
	tampered[1].PoolTokens += 1
	tamperedSummary, _ := EvaluateCompliance(tampered, EvaluateOptions{})
	if tamperedSummary.Verdict != VerdictChainIntegrityViolation || tamperedSummary.ChainVerified || tamperedSummary.FirstInvalidSeq != 2 {
		t.Fatalf("tampered summary = %+v, want CHAIN_INTEGRITY_VIOLATION at seq 2", tamperedSummary)
	}
}

func TestProperty_SHA256ChainDetectsAnyTamperDeleteOrSwap(t *testing.T) {
	rapid.Check(t, func(t *rapid.T) {
		n := rapid.IntRange(2, 12).Draw(t, "chainLen")
		builder := NewChainBuilder()
		baseTime := time.Date(2026, 12, 13, 12, 0, 0, 0, time.UTC)
		events := make([]AuditEvent, 0, n)
		for i := 0; i < n; i++ {
			ev, err := builder.Append(EventInput{
				TenantID:      "tenant-prop",
				EventID:       fmt.Sprintf("ev-%d", i+1),
				EventType:     EventTypeInferenceRequest,
				OccurredAt:    baseTime.Add(time.Duration(i) * time.Second),
				ActorID:       fmt.Sprintf("actor-%d", i),
				Action:        "inference.complete",
				Outcome:       "allowed",
				PolicyVersion: "v1",
				DomainClass:   DomainClassPrivateLAN,
				BytesSent:     rapid.Int64Range(0, 100_000).Draw(t, fmt.Sprintf("bytes_%d", i)),
				PoolTokens:    rapid.Int64Range(0, 10_000).Draw(t, fmt.Sprintf("tokens_%d", i)),
				AirgapLocked:  true,
			})
			if err != nil {
				t.Fatalf("Append: %v", err)
			}
			events = append(events, ev)
		}

		if res := VerifyChain(events); !res.Valid {
			t.Fatalf("valid chain failed verification: %+v", res)
		}

		// Attack 1: tamper single integer field at random index.
		idx := rapid.IntRange(0, n-1).Draw(t, "tamperIdx")
		tampered := cloneEvents(events)
		tampered[idx].BytesSent++
		res := VerifyChain(tampered)
		if res.Valid || res.FirstInvalidSeq != int64(idx+1) {
			t.Fatalf("tamper at idx=%d (seq=%d) got %+v", idx, idx+1, res)
		}

		// Attack 2: delete random non-tail row (or tail verified with proof).
		delIdx := rapid.IntRange(0, n-1).Draw(t, "delIdx")
		proof := BuildIntegrityProof(events)
		deleted := append(cloneEvents(events[:delIdx]), cloneEvents(events[delIdx+1:])...)
		delRes := VerifyChainWithProof(deleted, proof)
		if delRes.Valid || delRes.FirstInvalidSeq != int64(delIdx+1) {
			t.Fatalf("delete idx=%d (seq=%d) got %+v", delIdx, delIdx+1, delRes)
		}

		// Attack 3: swap two distinct rows.
		swapA := rapid.IntRange(0, n-2).Draw(t, "swapA")
		swapB := rapid.IntRange(swapA+1, n-1).Draw(t, "swapB")
		swapped := cloneEvents(events)
		swapped[swapA], swapped[swapB] = swapped[swapB], swapped[swapA]
		swapRes := VerifyChain(swapped)
		if swapRes.Valid || swapRes.FirstInvalidSeq != int64(swapA+1) {
			t.Fatalf("swap (%d,%d) got %+v", swapA, swapB, swapRes)
		}
	})
}

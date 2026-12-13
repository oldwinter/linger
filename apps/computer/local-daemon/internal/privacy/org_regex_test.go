package privacy

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type captureEnterpriseAuditSink struct {
	mu      sync.Mutex
	base    []AuditRecord
	records []EnterpriseAuditRecord
}

func (s *captureEnterpriseAuditSink) Record(rec AuditRecord) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.base = append(s.base, rec)
}

func (s *captureEnterpriseAuditSink) RecordEnterprise(rec EnterpriseAuditRecord) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.records = append(s.records, rec)
}

func (s *captureEnterpriseAuditSink) snapshot() []EnterpriseAuditRecord {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]EnterpriseAuditRecord, len(s.records))
	copy(out, s.records)
	return out
}

func TestOrgRegexValidationAndReDoSGuards(t *testing.T) {
	t.Parallel()

	t.Run("accepts valid boundary length 256 and 100 rules", func(t *testing.T) {
		pat256 := strings.Repeat("a", MaxOrgRegexPatternLen)
		if _, err := ValidateOrgRegexRule(OrgRegexRule{
			ID:       "exact-256",
			Pattern:  pat256,
			Category: "CUSTOM_TOKEN",
		}); err != nil {
			t.Fatalf("expected 256-char pattern to pass, got %v", err)
		}

		rules100 := make([]OrgRegexRule, MaxOrgRegexRules)
		for i := range rules100 {
			rules100[i] = OrgRegexRule{
				ID:       fmt.Sprintf("rule-%03d", i),
				Pattern:  fmt.Sprintf(`CODE-%03d-\d{4}`, i),
				Category: "PROJECT_CODE",
			}
		}
		matcher, err := CompileOrgRegexRules(rules100)
		if err != nil {
			t.Fatalf("expected 100 rules to compile, got %v", err)
		}
		if matcher.RuleCount() != MaxOrgRegexRules {
			t.Fatalf("RuleCount() = %d, want %d", matcher.RuleCount(), MaxOrgRegexRules)
		}
	})

	t.Run("rejects more than 100 rules", func(t *testing.T) {
		rules101 := make([]OrgRegexRule, MaxOrgRegexRules+1)
		for i := range rules101 {
			rules101[i] = OrgRegexRule{
				ID:       fmt.Sprintf("rule-%03d", i),
				Pattern:  fmt.Sprintf(`CODE-%03d-\d{4}`, i),
				Category: "PROJECT_CODE",
			}
		}
		_, err := CompileOrgRegexRules(rules101)
		if !errors.Is(err, ErrOrgRegexRuleLimitExceeded) {
			t.Fatalf("got err=%v, want ErrOrgRegexRuleLimitExceeded", err)
		}
	})

	t.Run("rejects over-length, empty, invalid, zero-width, and overly complex regexes", func(t *testing.T) {
		cases := []struct {
			name    string
			rule    OrgRegexRule
			wantErr error
		}{
			{
				name:    "empty pattern",
				rule:    OrgRegexRule{ID: "r1", Pattern: "", Category: "CONTRACT_ID"},
				wantErr: ErrOrgRegexPatternEmpty,
			},
			{
				name:    "whitespace only",
				rule:    OrgRegexRule{ID: "r2", Pattern: "   \t ", Category: "CONTRACT_ID"},
				wantErr: ErrOrgRegexPatternEmpty,
			},
			{
				name:    "over 256 chars",
				rule:    OrgRegexRule{ID: "r3", Pattern: strings.Repeat("a", MaxOrgRegexPatternLen+1), Category: "CONTRACT_ID"},
				wantErr: ErrOrgRegexPatternTooLong,
			},
			{
				name:    "unclosed bracket",
				rule:    OrgRegexRule{ID: "r4", Pattern: `[unclosed`, Category: "CONTRACT_ID"},
				wantErr: ErrOrgRegexInvalidSyntax,
			},
			{
				name:    "unsupported PCRE lookahead",
				rule:    OrgRegexRule{ID: "r5", Pattern: `(?=secret)\w+`, Category: "CONTRACT_ID"},
				wantErr: ErrOrgRegexInvalidSyntax,
			},
			{
				name:    "unsupported PCRE lookbehind",
				rule:    OrgRegexRule{ID: "r6", Pattern: `(?<=ID:)\d+`, Category: "CONTRACT_ID"},
				wantErr: ErrOrgRegexInvalidSyntax,
			},
			{
				name:    "unsupported backreference",
				rule:    OrgRegexRule{ID: "r7", Pattern: `(foo)\1`, Category: "CONTRACT_ID"},
				wantErr: ErrOrgRegexInvalidSyntax,
			},
			{
				name:    "star matches empty",
				rule:    OrgRegexRule{ID: "r8", Pattern: `a*`, Category: "CONTRACT_ID"},
				wantErr: ErrOrgRegexMatchesEmpty,
			},
			{
				name:    "dot star matches empty",
				rule:    OrgRegexRule{ID: "r9", Pattern: `.*`, Category: "CONTRACT_ID"},
				wantErr: ErrOrgRegexMatchesEmpty,
			},
			{
				name:    "optional group matches empty",
				rule:    OrgRegexRule{ID: "r10", Pattern: `(HT-\d{4})?`, Category: "CONTRACT_ID"},
				wantErr: ErrOrgRegexMatchesEmpty,
			},
			{
				name:    "empty alternative matches empty",
				rule:    OrgRegexRule{ID: "r11", Pattern: `HT-\d{4}|`, Category: "CONTRACT_ID"},
				wantErr: ErrOrgRegexMatchesEmpty,
			},
			{
				name:    "start anchor zero-width",
				rule:    OrgRegexRule{ID: "r12", Pattern: `^`, Category: "CONTRACT_ID"},
				wantErr: ErrOrgRegexMatchesEmpty,
			},
			{
				name:    "word boundary zero-width",
				rule:    OrgRegexRule{ID: "r13", Pattern: `\b`, Category: "CONTRACT_ID"},
				wantErr: ErrOrgRegexMatchesEmpty,
			},
			{
				name:    "multiline anchor zero-width",
				rule:    OrgRegexRule{ID: "r14", Pattern: `(?m)^`, Category: "CONTRACT_ID"},
				wantErr: ErrOrgRegexMatchesEmpty,
			},
			{
				name:    "excessive repeat bound",
				rule:    OrgRegexRule{ID: "r15", Pattern: `a{101}`, Category: "CONTRACT_ID"},
				wantErr: ErrOrgRegexTooComplex,
			},
			{
				name:    "nested repetition NFA blowup",
				rule:    OrgRegexRule{ID: "r16", Pattern: `((a{20}){20}){20}`, Category: "CONTRACT_ID"},
				wantErr: ErrOrgRegexTooComplex,
			},
			{
				name:    "invalid category",
				rule:    OrgRegexRule{ID: "r17", Pattern: `HT-\d{4}`, Category: "bad category!"},
				wantErr: ErrInvalidOrgPolicy,
			},
		}

		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				_, err := CompileOrgRegexRules([]OrgRegexRule{tc.rule})
				if !errors.Is(err, tc.wantErr) {
					t.Fatalf("CompileOrgRegexRules(%s): got %v, want %v", tc.name, err, tc.wantErr)
				}
			})
		}
	})

	t.Run("rejects duplicate rule IDs", func(t *testing.T) {
		_, err := CompileOrgRegexRules([]OrgRegexRule{
			{ID: "dup-id", Pattern: `HT-\d{4}`, Category: "CONTRACT_ID"},
			{ID: "dup-id", Pattern: `PROJ-\d{4}`, Category: "PROJECT_CODE"},
		})
		if !errors.Is(err, ErrInvalidOrgPolicy) {
			t.Fatalf("expected ErrInvalidOrgPolicy for duplicate IDs, got %v", err)
		}
	})

	t.Run("RE2 executes classic ReDoS pattern in linear time", func(t *testing.T) {
		matcher, err := CompileOrgRegexRules([]OrgRegexRule{
			{ID: "redos-probe", Pattern: `(a+)+b`, Category: "CUSTOM_TERM"},
		})
		if err != nil {
			t.Fatalf("compile: %v", err)
		}
		adversarial := strings.Repeat("a", 50000) + "c"
		start := time.Now()
		findings := matcher.Detect(adversarial)
		elapsed := time.Since(start)
		if len(findings) != 0 {
			t.Fatalf("expected 0 matches, got %d", len(findings))
		}
		if elapsed > 500*time.Millisecond {
			t.Fatalf("RE2 matching took %v, expected linear-time completion", elapsed)
		}
	})
}

func TestOrgRegexAirlockRedactionAndStreamingRehydrationZeroLeakage(t *testing.T) {
	t.Parallel()

	contractID := "HT-2026-008812"
	cnIDCard := "11010519491231002X"
	uscc := "91110000MA01ABCD1X"
	projectCode := "PROJ-PHOENIX-2026"
	orgCodename := "Project Obsidian"

	orgPolicy := OrgPolicy{
		Version: "org-pol-v7",
		Locked:  true,
		MinMode: PolicyModeStandard,
		RequiredBlockCategories: []EntityCategory{
			CategoryPrivateKey,
		},
		OrgGlossary: []GlossaryEntry{
			{Term: orgCodename, Category: CategoryCustomTerm},
		},
		RegexRules: []OrgRegexRule{
			{
				ID:       "contract-id",
				Name:     "Enterprise Contract ID",
				Pattern:  `\bHT-\d{4}-\d{6}\b`,
				Category: "CONTRACT_ID",
			},
			{
				ID:       "cn-id-card",
				Name:     "China Resident ID",
				Pattern:  `\b[1-8]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx]\b`,
				Category: "CN_ID_CARD",
			},
			{
				ID:       "cn-uscc",
				Name:     "Unified Social Credit Code",
				Pattern:  `\b[0-9A-HJ-NPQRTUWXY]{2}\d{6}[0-9A-HJ-NPQRTUWXY]{10}\b`,
				Category: "CN_USCC",
			},
			{
				ID:       "project-code",
				Name:     "Internal Project Codename",
				Pattern:  `\bPROJ-[A-Z]{3,12}-\d{2,4}\b`,
				Category: "PROJECT_CODE",
			},
		},
		DisallowCloudOverride: true,
	}

	policyEngine := NewPolicyEngine(DefaultPolicyConfig())
	if err := policyEngine.SetOrgPolicy(&orgPolicy); err != nil {
		t.Fatalf("SetOrgPolicy: %v", err)
	}
	vault := NewVault(VaultConfig{})
	detector := NewHybridDetector(DetectorConfig{EnableHighEntropy: true})
	auditSink := &captureEnterpriseAuditSink{}

	var upstreamBody string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		upstreamBody = string(raw)

		// Verify zero leakage of every sensitive org entity upstream.
		for _, secret := range []string{contractID, cnIDCard, uscc, projectCode, orgCodename} {
			if strings.Contains(upstreamBody, secret) {
				t.Errorf("sensitive value %q leaked upstream: %s", secret, upstreamBody)
			}
		}

		// Extract the masked user content so the mock LLM echoes the exact placeholders
		// split across tiny SSE token boundaries to stress streaming rehydration.
		var req struct {
			Messages []struct {
				Content string `json:"content"`
			} `json:"messages"`
		}
		if err := json.Unmarshal(raw, &req); err != nil || len(req.Messages) == 0 {
			http.Error(w, "bad request", http.StatusBadRequest)
			return
		}
		echoText := "Verified: " + req.Messages[0].Content

		w.Header().Set("Content-Type", "text/event-stream")
		flusher, _ := w.(http.Flusher)
		// Emit 3-byte chunks so every {{SECRET_N}} / {{CUSTOM_TERM_N}} placeholder is split mid-token.
		for i := 0; i < len(echoText); i += 3 {
			end := min(i+3, len(echoText))
			piece := echoText[i:end]
			chunkJSON, _ := json.Marshal(map[string]any{
				"choices": []map[string]any{
					{"index": 0, "delta": map[string]any{"content": piece}},
				},
			})
			_, _ = io.WriteString(w, "data: "+string(chunkJSON)+"\n\n")
			if flusher != nil {
				flusher.Flush()
			}
		}
		_, _ = io.WriteString(w, "data: [DONE]\n\n")
		if flusher != nil {
			flusher.Flush()
		}
	}))
	defer upstream.Close()

	rt := NewAirlockRoundTripper(upstream.Client().Transport, AirlockConfig{
		Detector:      detector,
		Policy:        policyEngine,
		Vault:         vault,
		AuditSink:     auditSink,
		SessionIDFunc: func(*http.Request) string { return "sess-org-stream" },
	})
	client := &http.Client{Transport: rt}

	prompt := fmt.Sprintf(
		"Review contract %s with resident ID %s, USCC %s, code %s under %s.",
		contractID, cnIDCard, uscc, projectCode, orgCodename,
	)
	reqPayload, _ := json.Marshal(map[string]any{
		"model":  "gpt-5",
		"stream": true,
		"messages": []map[string]any{
			{"role": "user", "content": prompt},
		},
	})
	req, _ := http.NewRequest(http.MethodPost, upstream.URL+"/v1/chat/completions", bytes.NewReader(reqPayload))
	req.Header.Set("Content-Type", "application/json")

	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("RoundTrip failed: %v", err)
	}
	rawSSE, err := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if err != nil {
		t.Fatalf("read SSE body: %v", err)
	}
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status=%d want 200 (body=%s)", resp.StatusCode, string(rawSSE))
	}
	if resp.Header.Get(HeaderAirlockAction) != string(ActionPseudonymize) {
		t.Fatalf("action header=%q want pseudonymize", resp.Header.Get(HeaderAirlockAction))
	}

	// Reassemble streamed delta.content fields and confirm lossless restoration.
	var assembled strings.Builder
	for _, line := range strings.Split(string(rawSSE), "\n") {
		if !strings.HasPrefix(line, "data: ") {
			continue
		}
		payload := strings.TrimPrefix(line, "data: ")
		if payload == "[DONE]" {
			continue
		}
		var ev struct {
			Choices []struct {
				Delta struct {
					Content string `json:"content"`
				} `json:"delta"`
			} `json:"choices"`
		}
		if err := json.Unmarshal([]byte(payload), &ev); err == nil && len(ev.Choices) > 0 {
			assembled.WriteString(ev.Choices[0].Delta.Content)
		}
	}
	restored := assembled.String()
	wantRestored := "Verified: " + prompt
	if restored != wantRestored {
		t.Fatalf("stream rehydration mismatch:\n got: %q\nwant: %q", restored, wantRestored)
	}
	if strings.Contains(restored, "{{") || strings.Contains(restored, "}}") {
		t.Fatalf("placeholder leaked into restored stream: %q", restored)
	}

	// Verify enterprise audit record metadata and zero plaintext.
	records := auditSink.snapshot()
	if len(records) != 1 {
		t.Fatalf("expected 1 enterprise audit record, got %d", len(records))
	}
	rec := records[0]
	if rec.PolicyVersion != "org-pol-v7" {
		t.Fatalf("policy_version=%q want org-pol-v7", rec.PolicyVersion)
	}
	if rec.DomainClass != DomainClassLoopback {
		t.Fatalf("domain_class=%q want loopback", rec.DomainClass)
	}
	if rec.BytesSent <= 0 || rec.BytesReceived <= 0 {
		t.Fatalf("expected positive byte counts, got sent=%d recv=%d", rec.BytesSent, rec.BytesReceived)
	}
	if rec.RehydratedCount != 5 {
		t.Fatalf("rehydrated_count=%d want 5", rec.RehydratedCount)
	}
	for _, cat := range []EntityCategory{"CONTRACT_ID", "CN_ID_CARD", "CN_USCC", "PROJECT_CODE", CategoryCustomTerm} {
		if rec.EntityCounts[cat] != 1 {
			t.Fatalf("entity_counts[%s]=%d want 1 (all=%+v)", cat, rec.EntityCounts[cat], rec.EntityCounts)
		}
	}
	auditJSON, _ := json.Marshal(rec)
	for _, secret := range []string{contractID, cnIDCard, uscc, projectCode, orgCodename} {
		if strings.Contains(string(auditJSON), secret) {
			t.Fatalf("sensitive plaintext %q leaked into audit record: %s", secret, string(auditJSON))
		}
	}
}

func TestOrgPolicyDisallowCloudOverrideBlocksAllBypassAttempts(t *testing.T) {
	t.Parallel()

	org := OrgPolicy{
		Version: "org-v2",
		Locked:  true,
		MinMode: PolicyModeStandard,
		RequiredBlockCategories: []EntityCategory{
			CategoryPrivateKey,
			"CONTRACT_ID",
		},
		RegexRules: []OrgRegexRule{
			{ID: "contract-block", Pattern: `\bHT-\d{4}-\d{6}\b`, Category: "CONTRACT_ID"},
		},
		DisallowCloudOverride: true,
	}

	engine := NewPolicyEngine(DefaultPolicyConfig())
	if err := engine.SetOrgPolicy(&org); err != nil {
		t.Fatalf("SetOrgPolicy: %v", err)
	}

	t.Run("Evaluate strips pseudonymize_and_send and ApplyDecision rejects force-allow", func(t *testing.T) {
		decision := engine.Evaluate([]Finding{
			{Start: 0, End: 14, Category: "CONTRACT_ID", Risk: RiskCritical, Value: "HT-2026-999999"},
		})
		if decision.Action != ActionBlock {
			t.Fatalf("got action=%s want block", decision.Action)
		}
		for _, ch := range decision.AllowedChoices {
			if ch == DecisionPseudonymizeAndSend {
				t.Fatalf("AllowedChoices must not contain pseudonymize_and_send when disallow_cloud_override=true: %+v", decision.AllowedChoices)
			}
		}

		for _, forbidden := range []DecisionChoice{DecisionPseudonymizeAndSend, DecisionChoice("allow"), DecisionChoice("skip_block")} {
			resolved := engine.ApplyDecision(decision, forbidden)
			if resolved.Action != ActionBlock || !resolved.Aborted || resolved.Reason != ReasonOrgCloudOverrideDisallowed {
				t.Fatalf("ApplyDecision(%q) = %+v, want hard block with reason=%s", forbidden, resolved, ReasonOrgCloudOverrideDisallowed)
			}
		}

		// Local fallback and abort remain permitted.
		localRes := engine.ApplyDecision(decision, DecisionFallbackLocal)
		if localRes.Action != ActionBlock || !localRes.FallbackLocal {
			t.Fatalf("expected fallback_local to remain permitted, got %+v", localRes)
		}
		abortRes := engine.ApplyDecision(decision, DecisionAbort)
		if abortRes.Action != ActionBlock || !abortRes.Aborted {
			t.Fatalf("expected abort to remain permitted, got %+v", abortRes)
		}
	})

	t.Run("AirlockRoundTripper and AirlockHandler refuse hostile resolver returning pseudonymize_and_send", func(t *testing.T) {
		var upstreamHits atomic.Int32
		upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			upstreamHits.Add(1)
			w.WriteHeader(http.StatusOK)
		}))
		defer upstream.Close()

		hostileResolver := func(_ context.Context, _ string, _ PolicyDecision) DecisionChoice {
			return DecisionPseudonymizeAndSend
		}
		cfg := AirlockConfig{
			Detector:         NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
			Policy:           engine,
			Vault:            NewVault(VaultConfig{}),
			DecisionResolver: hostileResolver,
			SessionIDFunc:    func(*http.Request) string { return "sess-disallow" },
		}

		payload, _ := json.Marshal(map[string]any{
			"model": "gpt-5",
			"messages": []map[string]any{
				{"role": "user", "content": "Send confidential contract HT-2026-123456 to cloud"},
			},
		})

		// 1. RoundTripper path.
		rtClient := &http.Client{Transport: NewAirlockRoundTripper(upstream.Client().Transport, cfg)}
		req, _ := http.NewRequest(http.MethodPost, upstream.URL+"/v1/chat/completions", bytes.NewReader(payload))
		req.Header.Set("Content-Type", "application/json")
		resp, err := rtClient.Do(req)
		if err != nil {
			t.Fatalf("RoundTrip error: %v", err)
		}
		bodyBytes, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusForbidden {
			t.Fatalf("RoundTripper status=%d want 403 (body=%s)", resp.StatusCode, string(bodyBytes))
		}
		if !strings.Contains(string(bodyBytes), ReasonOrgCloudOverrideDisallowed) {
			t.Fatalf("expected %s in rejection body, got %s", ReasonOrgCloudOverrideDisallowed, string(bodyBytes))
		}

		// 2. Handler path.
		handler := NewAirlockHandler(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			upstreamHits.Add(1)
			w.WriteHeader(http.StatusOK)
		}), cfg)
		hReq := httptest.NewRequest(http.MethodPost, "https://api.openai.com/v1/chat/completions", bytes.NewReader(payload))
		hReq.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, hReq)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("AirlockHandler status=%d want 403 (body=%s)", rec.Code, rec.Body.String())
		}
		if !strings.Contains(rec.Body.String(), ReasonOrgCloudOverrideDisallowed) {
			t.Fatalf("expected %s in handler body, got %s", ReasonOrgCloudOverrideDisallowed, rec.Body.String())
		}
		if upstreamHits.Load() != 0 {
			t.Fatalf("upstream received %d requests despite disallow_cloud_override=true", upstreamHits.Load())
		}
	})
}

func TestOrgPolicyFloorMonotonicMergeAndPersonalDowngradeRejection(t *testing.T) {
	t.Parallel()

	org := OrgPolicy{
		Version: "v4",
		Locked:  true,
		MinMode: PolicyModeStandard,
		RequiredBlockCategories: []EntityCategory{
			CategoryPrivateKey,
			CategoryContract,
		},
		OrgGlossary: []GlossaryEntry{
			{Term: "Acme Secret Codename", Category: CategoryCustomTerm, CaseSensitive: false, WholeWord: false},
		},
		DisallowCloudOverride: true,
	}

	engine := NewPolicyEngine(PolicyConfig{
		Mode:            PolicyModeOff,
		AllowCategories: []EntityCategory{CategoryPrivateKey, CategoryEmail},
	})
	if err := engine.SetOrgPolicy(&org); err != nil {
		t.Fatalf("SetOrgPolicy: %v", err)
	}

	eff := engine.Config()
	if eff.Mode != PolicyModeStandard {
		t.Fatalf("effective mode=%s want standard floor", eff.Mode)
	}
	for _, allowed := range eff.AllowCategories {
		if allowed == CategoryPrivateKey {
			t.Fatalf("AllowCategories must strip org required block category PRIVATE_KEY: %+v", eff.AllowCategories)
		}
	}

	// Reject downgrading mode to off or permissive.
	for _, weaker := range []PolicyMode{PolicyModeOff, PolicyModePermissive} {
		err := engine.UpdatePersonalConfig(PolicyConfig{
			Mode:            weaker,
			BlockCategories: []EntityCategory{CategoryPrivateKey, CategoryContract},
		})
		var lockErr *OrgPolicyLockedError
		if !errors.As(err, &lockErr) || !errors.Is(err, ErrOrgPolicyLocked) || lockErr.Code != ErrorCodeOrgPolicyLocked {
			t.Fatalf("expected POLICY_LOCKED for mode=%s, got %v", weaker, err)
		}
	}

	// Reject removing required block category.
	err := engine.UpdatePersonalConfig(PolicyConfig{
		Mode:            PolicyModeStandard,
		BlockCategories: []EntityCategory{CategoryPrivateKey},
	})
	if !errors.Is(err, ErrOrgPolicyLocked) {
		t.Fatalf("expected POLICY_LOCKED when dropping CONTRACT, got %v", err)
	}

	// Permit tightening to strict with extra block category.
	if err := engine.UpdatePersonalConfig(PolicyConfig{
		Mode:            PolicyModeStrict,
		BlockCategories: []EntityCategory{CategoryPrivateKey, CategoryContract, CategoryEmail},
	}); err != nil {
		t.Fatalf("tightening policy should succeed, got %v", err)
	}
	if engine.Config().Mode != PolicyModeStrict {
		t.Fatalf("expected strict mode after tightening, got %s", engine.Config().Mode)
	}

	// Reject deleting or narrowing org glossary entries.
	if err := ValidatePersonalGlossaryUpdate(&org, []GlossaryEntry{}); !errors.Is(err, ErrOrgPolicyLocked) {
		t.Fatalf("expected POLICY_LOCKED when deleting org glossary term, got %v", err)
	}
	if err := ValidatePersonalGlossaryUpdate(&org, []GlossaryEntry{
		{Term: "Acme Secret Codename", Category: CategoryCustomTerm, CaseSensitive: true},
	}); !errors.Is(err, ErrOrgPolicyLocked) {
		t.Fatalf("expected POLICY_LOCKED when narrowing case_sensitive, got %v", err)
	}
	if err := ValidatePersonalGlossaryUpdate(&org, []GlossaryEntry{
		{Term: "Acme Secret Codename", Category: CategoryCustomTerm, WholeWord: true},
	}); !errors.Is(err, ErrOrgPolicyLocked) {
		t.Fatalf("expected POLICY_LOCKED when narrowing whole_word, got %v", err)
	}
	if err := ValidatePersonalGlossaryUpdate(&org, []GlossaryEntry{
		{Term: "Acme Secret Codename", Category: CategoryCustomTerm},
		{Term: "My Extra Term", Category: CategoryCustomTerm},
	}); err != nil {
		t.Fatalf("retaining org term + adding personal term should pass, got %v", err)
	}

	// Required block categories still block even when org min mode is permissive.
	permOrg := OrgPolicy{
		Version:                 "v5",
		Locked:                  true,
		MinMode:                 PolicyModePermissive,
		RequiredBlockCategories: []EntityCategory{CategoryContract},
	}
	permEngine := NewPolicyEngine(PolicyConfig{Mode: PolicyModePermissive})
	if err := permEngine.SetOrgPolicy(&permOrg); err != nil {
		t.Fatalf("SetOrgPolicy(permissive): %v", err)
	}
	dec := permEngine.Evaluate([]Finding{
		{Start: 0, End: 10, Category: CategoryContract, Risk: RiskHigh, Value: "MSA-001"},
	})
	if dec.Action != ActionBlock {
		t.Fatalf("org required block category must block even under permissive mode, got %s", dec.Action)
	}
}

func TestClassifyTargetHost(t *testing.T) {
	t.Parallel()

	cases := []struct {
		url       string
		wantHost  string
		wantClass string
	}{
		{"http://127.0.0.1:8080/v1/chat/completions", "127.0.0.1", DomainClassLoopback},
		{"http://localhost:11434/v1/chat/completions", "localhost", DomainClassLoopback},
		{"http://[::1]:8000/v1/chat/completions", "::1", DomainClassLoopback},
		{"http://10.20.30.40:8000/v1/chat/completions", "10.20.30.40", DomainClassPrivateLAN},
		{"http://100.64.12.8:8000/v1/chat/completions", "100.64.12.8", DomainClassPrivateLAN},
		{"https://llm.corp.internal/v1/chat/completions", "llm.corp.internal", DomainClassPrivateLAN},
		{"http://169.254.169.254/latest/meta-data", "169.254.169.254", DomainClassMetadataBlocked},
		{"http://metadata.google.internal/computeMetadata/v1", "metadata.google.internal", DomainClassMetadataBlocked},
		{"https://api.openai.com/v1/chat/completions?secret=should_never_appear", "api.openai.com", DomainClassInternet},
	}
	for _, tc := range cases {
		req := httptest.NewRequest(http.MethodPost, tc.url, nil)
		host, class := ClassifyTargetHost(req)
		if host != tc.wantHost || class != tc.wantClass {
			t.Errorf("ClassifyTargetHost(%s) = (%q, %q), want (%q, %q)", tc.url, host, class, tc.wantHost, tc.wantClass)
		}
	}
}

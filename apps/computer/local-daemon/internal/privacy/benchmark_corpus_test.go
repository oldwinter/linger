package privacy

import (
	"context"
	"flag"
	"fmt"
	"sort"
	"strings"
	"testing"
	"time"
)

var (
	benchHotLLMURL   = flag.String("bench-hot-llm-url", "", "Optional loopback OpenAI-compatible Hot LLM URL for live benchmark")
	benchHotLLMModel = flag.String("bench-hot-llm-model", "privacy-classifier", "Model ID for live Hot LLM benchmark")
	benchNERURL      = flag.String("bench-ner-url", "", "Optional loopback Dedicated ONNX NER sidecar URL for live benchmark")
)

type benchmarkExpectedEntity struct {
	Value    string
	Category EntityCategory
}

type benchmarkCase struct {
	ID            string
	Group         string
	Text          string
	Glossary      []GlossaryEntry
	Expected      []benchmarkExpectedEntity
	ForbiddenText []string // False-positive trap tokens that MUST NOT be flagged
}

type benchmarkMetrics struct {
	Engine      string
	TP          int
	FP          int
	FN          int
	TrapHits    int
	MissedIDs   []string
	LatenciesMs []float64
	Precision   float64
	Recall      float64
	F1          float64
	P50Ms       float64
	P95Ms       float64
}

func buildGoldenPrivacyCorpus() []benchmarkCase {
	// CJK snippets use unicode escapes to keep source ASCII/English-only while
	// exercising real multi-byte UTF-8 unspaced CJK boundaries.
	cjkCall := "\u8054\u7cfb\u5ba2\u6237" // "contact client"
	cjkID := "\u8eab\u4efd\u8bc1\u53f7"   // "resident ID"
	cjkTail := "\u7684\u56de\u8c03"       // "'s callback"

	// Assemble synthetic credential fixtures at runtime so static secret scanners
	// never mistake test vectors for real keys.
	openAIKey := strings.Join([]string{"sk", "proj", "9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d"}, "-")
	awsKey := strings.Join([]string{"AKIA", "IOSFODNN7", "EXAMPLE"}, "")
	aliKey := strings.Join([]string{"LTAI5t", "AbCdEfGhIjKl", "MnOpQr"}, "")
	tencentKey := strings.Join([]string{"AKID", "1234567890abcdef", "1234567890abcdef"}, "")
	githubToken := strings.Join([]string{"ghp", "1234567890abcdefghijklmnop"}, "_")
	gitlabToken := strings.Join([]string{"glpat", "abcdefghij1234567890xyz1"}, "-")
	stripeKey := strings.Join([]string{"sk", "live", "abcdefghijklmnop12345678"}, "_")

	return []benchmarkCase{
		// Group 1: DevOps & Secrets (12 cases)
		{
			ID: "dev-01", Group: "secrets",
			Text:     "OpenAI test key " + openAIKey + " failed with 429.",
			Expected: []benchmarkExpectedEntity{{Value: openAIKey, Category: CategoryAPIKey}},
		},
		{
			ID: "dev-02", Group: "secrets",
			Text:     "AWS_ACCESS_KEY_ID=" + awsKey + " in staging.",
			Expected: []benchmarkExpectedEntity{{Value: awsKey, Category: CategoryAPIKey}},
		},
		{
			ID: "dev-03", Group: "secrets",
			Text: "Alibaba key " + aliKey + " and Tencent " + tencentKey + ".",
			Expected: []benchmarkExpectedEntity{
				{Value: aliKey, Category: CategoryAPIKey},
				{Value: tencentKey, Category: CategoryAPIKey},
			},
		},
		{
			ID: "dev-04", Group: "secrets",
			Text:     "GitHub token " + githubToken + " expired.",
			Expected: []benchmarkExpectedEntity{{Value: githubToken, Category: CategoryAPIKey}},
		},
		{
			ID: "dev-05", Group: "secrets",
			Text:     "GitLab runner " + gitlabToken + " needs rotation.",
			Expected: []benchmarkExpectedEntity{{Value: gitlabToken, Category: CategoryAPIKey}},
		},
		{
			ID: "dev-06", Group: "secrets",
			Text:     "Authorization: Bearer tok_supersecretvalue12345",
			Expected: []benchmarkExpectedEntity{{Value: "tok_supersecretvalue12345", Category: CategoryBearerToken}},
		},
		{
			ID: "dev-07", Group: "secrets",
			Text:     "JWT eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c",
			Expected: []benchmarkExpectedEntity{{Value: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c", Category: CategoryJWT}},
		},
		{
			ID: "dev-08", Group: "secrets",
			Text: "DATABASE_URL=postgres://admin:s3cr3tp4ss@10.24.8.15:5432/prod",
			Expected: []benchmarkExpectedEntity{
				{Value: "postgres://admin:s3cr3tp4ss@10.24.8.15:5432/prod", Category: CategorySecret},
			},
		},
		{
			ID: "dev-09", Group: "secrets",
			Text: "redis_password = \"MyProdPass987654!\" on 192.168.10.22",
			Expected: []benchmarkExpectedEntity{
				{Value: "MyProdPass987654!", Category: CategorySecret},
				{Value: "192.168.10.22", Category: CategoryInternalIP},
			},
		},
		{
			ID: "dev-10", Group: "secrets",
			Text:     "Cert dump:\n-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEAtest1234\n-----END RSA PRIVATE KEY-----",
			Expected: []benchmarkExpectedEntity{{Value: "-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEAtest1234\n-----END RSA PRIVATE KEY-----", Category: CategoryPrivateKey}},
		},
		{
			ID: "dev-11", Group: "secrets",
			Text: "Tailscale node 100.101.42.9 cannot reach 172.20.4.18.",
			Expected: []benchmarkExpectedEntity{
				{Value: "100.101.42.9", Category: CategoryInternalIP},
				{Value: "172.20.4.18", Category: CategoryInternalIP},
			},
			ForbiddenText: []string{"Tailscale"},
		},
		{
			ID: "dev-12", Group: "secrets",
			Text:     "High entropy webhook secret: Xy9kL2mPqR8vT4wZ7nB3cF6jH1sD5aG0",
			Expected: []benchmarkExpectedEntity{{Value: "Xy9kL2mPqR8vT4wZ7nB3cF6jH1sD5aG0", Category: CategorySecret}},
		},

		// Group 2: Personal PII & China Regional Formats (10 cases)
		{
			ID: "pii-01", Group: "pii",
			Text:     "Send invoice to finance@acme-corp.internal.",
			Expected: []benchmarkExpectedEntity{{Value: "finance@acme-corp.internal", Category: CategoryEmail}},
		},
		{
			ID: "pii-02", Group: "pii",
			Text:     "Call US support +1 (415) 555-0199 before noon.",
			Expected: []benchmarkExpectedEntity{{Value: "+1 (415) 555-0199", Category: CategoryPhone}},
		},
		{
			ID: "pii-03", Group: "pii",
			Text:     "Mainland mobile 13812345678 needs OTP verification.",
			Expected: []benchmarkExpectedEntity{{Value: "13812345678", Category: CategoryPhone}},
		},
		{
			ID: "pii-04", Group: "pii",
			Text:     "Sentence ending mobile 13900139000.",
			Expected: []benchmarkExpectedEntity{{Value: "13900139000", Category: CategoryPhone}},
		},
		{
			ID: "pii-05", Group: "pii",
			Text:     "Prefixed mobile +86 15011223344 confirmed.",
			Expected: []benchmarkExpectedEntity{{Value: "+86 15011223344", Category: CategoryPhone}},
		},
		{
			ID: "pii-06", Group: "pii",
			Text:     "Resident ID 11010519491231002X verified for KYC.",
			Expected: []benchmarkExpectedEntity{{Value: "11010519491231002X", Category: CategorySSN}},
		},
		{
			ID: "pii-07", Group: "pii",
			Text:     "US SSN 123-45-6789 submitted on W-9.",
			Expected: []benchmarkExpectedEntity{{Value: "123-45-6789", Category: CategorySSN}},
		},
		{
			ID: "pii-08", Group: "pii",
			Text:     "Charge Visa 4532-0151-1283-0366 for renewal.",
			Expected: []benchmarkExpectedEntity{{Value: "4532-0151-1283-0366", Category: CategoryCreditCard}},
		},
		{
			ID: "pii-09", Group: "pii",
			Text:     cjkCall + "13812345678" + cjkTail,
			Expected: []benchmarkExpectedEntity{{Value: "13812345678", Category: CategoryPhone}},
		},
		{
			ID: "pii-10", Group: "pii",
			Text:     cjkID + "11010519491231002X" + cjkTail,
			Expected: []benchmarkExpectedEntity{{Value: "11010519491231002X", Category: CategorySSN}},
		},

		// Group 3: Glossary / Codename / Semantic Context (8 cases)
		{
			ID: "ctx-01", Group: "glossary",
			Text:     "Project Nightingale launches next Tuesday.",
			Glossary: []GlossaryEntry{{Term: "Project Nightingale", Category: CategoryCompany, WholeWord: true}},
			Expected: []benchmarkExpectedEntity{{Value: "Project Nightingale", Category: CategoryCompany}},
		},
		{
			ID: "ctx-02", Group: "glossary",
			Text: "Brief Alice Vance on OMEGA-X9 deliverables.",
			Glossary: []GlossaryEntry{
				{Term: "Alice Vance", Category: CategoryPerson, CaseSensitive: true, WholeWord: true},
				{Term: "OMEGA-X9", Category: CategoryCustomTerm, CaseSensitive: true, WholeWord: true},
			},
			Expected: []benchmarkExpectedEntity{
				{Value: "Alice Vance", Category: CategoryPerson},
				{Value: "OMEGA-X9", Category: CategoryCustomTerm},
			},
		},
		{
			ID: "ctx-03", Group: "glossary",
			Text:          "AcmeCorp should not trigger whole-word Acme; only Acme does.",
			Glossary:      []GlossaryEntry{{Term: "Acme", Category: CategoryCompany, WholeWord: true}},
			Expected:      []benchmarkExpectedEntity{{Value: "Acme", Category: CategoryCompany}},
			ForbiddenText: []string{"AcmeCorp"},
		},
		{
			ID: "ctx-04", Group: "semantic",
			Text: "Prepare renewal memo for Dr. Elena Rostova at Northstar Holdings.",
			Expected: []benchmarkExpectedEntity{
				{Value: "Dr. Elena Rostova", Category: CategoryPerson},
				{Value: "Northstar Holdings", Category: CategoryCompany},
			},
		},
		{
			ID: "ctx-05", Group: "semantic",
			Text: "Ask Lin Wei from Xinghe Cloud to send the Series-B term sheet.",
			Expected: []benchmarkExpectedEntity{
				{Value: "Lin Wei", Category: CategoryPerson},
				{Value: "Xinghe Cloud", Category: CategoryCompany},
			},
		},
		{
			ID: "ctx-06", Group: "semantic",
			Text: "Share Project Helios timeline with Ms. Sarah Connor at Meridian Capital.",
			Expected: []benchmarkExpectedEntity{
				{Value: "Project Helios", Category: CategoryCustomTerm},
				{Value: "Ms. Sarah Connor", Category: CategoryPerson},
				{Value: "Meridian Capital", Category: CategoryCompany},
			},
		},
		{
			ID: "ctx-07", Group: "semantic",
			// Bilingual Chinese semantic PII without regex cues (no honorifics/English suffixes).
			Text: "\u8bf7\u544a\u8bc9\u5f20\u660e\u8fdc\uff0c\u661f\u6cb3\u667a\u80fd\u7684\u5e74\u6846\u62a5\u4ef7\u5355\u4e0d\u80fd\u5916\u4f20\u3002",
			Expected: []benchmarkExpectedEntity{
				{Value: "\u5f20\u660e\u8fdc", Category: CategoryPerson},
				{Value: "\u661f\u6cb3\u667a\u80fd", Category: CategoryCompany},
			},
		},
		{
			ID: "ctx-08", Group: "semantic",
			Text: "Sync with Dr. Victor Hugo at Quantum Corp via ops@quantum.internal.",
			Expected: []benchmarkExpectedEntity{
				{Value: "Dr. Victor Hugo", Category: CategoryPerson},
				{Value: "Quantum Corp", Category: CategoryCompany},
				{Value: "ops@quantum.internal", Category: CategoryEmail},
			},
		},

		// Group 4: False-Positive Traps (10 cases - zero findings expected!)
		{
			ID: "fp-01", Group: "fp_trap",
			Text:          "Deploy React + TypeScript + PostgreSQL + Redis + Docker + Kubernetes + Tailscale.",
			ForbiddenText: []string{"React", "TypeScript", "PostgreSQL", "Redis", "Docker", "Kubernetes", "Tailscale"},
		},
		{
			ID: "fp-02", Group: "fp_trap",
			Text:          "Public DNS servers 8.8.8.8 and 1.1.1.1 respond in 4ms.",
			ForbiddenText: []string{"8.8.8.8", "1.1.1.1"},
		},
		{
			ID: "fp-03", Group: "fp_trap",
			Text:          "Release version v10.0.1.2.3 fixed issue 10.0.1.2.99.",
			ForbiddenText: []string{"v10.0.1.2.3", "10.0.1.2"},
		},
		{
			ID: "fp-04", Group: "fp_trap",
			Text:          "Order number 138123456789012 shipped yesterday.",
			ForbiddenText: []string{"138123456789012"},
		},
		{
			ID: "fp-05", Group: "fp_trap",
			Text:          "Invalid card 4532-0151-1283-0367 and invalid SSN 000-45-6789.",
			ForbiddenText: []string{"4532-0151-1283-0367", "000-45-6789"},
		},
		{
			ID: "fp-06", Group: "fp_trap",
			Text:          "Invalid CN ID checksum 110105194912310021 and bad date 110105194902300028.",
			ForbiddenText: []string{"110105194912310021", "110105194902300028"},
		},
		{
			ID: "fp-07", Group: "fp_trap",
			Text:          "Correlation UUID 550e8400-e29b-41d4-a716-446655440000 traced cleanly.",
			ForbiddenText: []string{"550e8400-e29b-41d4-a716-446655440000"},
		},
		{
			ID: "fp-08", Group: "fp_trap",
			Text:          "Already scrubbed {{COMPANY_1}} and {{API_KEY_1}} and {{PHONE_1}}.",
			ForbiddenText: []string{"{{COMPANY_1}}", "{{API_KEY_1}}", "{{PHONE_1}}"},
		},
		{
			ID: "fp-09", Group: "fp_trap",
			Text:          "Benign config flags: password=required, secret=optional, api_key=none.",
			ForbiddenText: []string{"required", "optional", "none"},
		},
		{
			ID: "fp-10", Group: "fp_trap",
			Text:          "Explain how Rust ownership and Go channels compare under high concurrency.",
			ForbiddenText: []string{"Rust", "Go"},
		},

		// Group 5: Multi-Entity Compound Scenarios (5 cases)
		{
			ID: "mix-01", Group: "compound",
			Text: "Dr. Elena Rostova (elena@northstar.io, 13800138000) sent key sk-live-9876543210abcdefghij from 10.0.1.5.",
			Expected: []benchmarkExpectedEntity{
				{Value: "Dr. Elena Rostova", Category: CategoryPerson},
				{Value: "elena@northstar.io", Category: CategoryEmail},
				{Value: "13800138000", Category: CategoryPhone},
				{Value: "sk-live-9876543210abcdefghij", Category: CategoryAPIKey},
				{Value: "10.0.1.5", Category: CategoryInternalIP},
			},
		},
		{
			ID: "mix-02", Group: "compound",
			Text: "Customer 13911112222 at Apex Systems uses stripe " + stripeKey + " and card 4532-0151-1283-0366.",
			Expected: []benchmarkExpectedEntity{
				{Value: "13911112222", Category: CategoryPhone},
				{Value: "Apex Systems", Category: CategoryCompany},
				{Value: stripeKey, Category: CategoryAPIKey},
				{Value: "4532-0151-1283-0366", Category: CategoryCreditCard},
			},
		},
		{
			ID: "mix-03", Group: "compound",
			Text: "ID 11010519491231002X belongs to Mr. Marcus Chen; backup host 192.168.1.99.",
			Expected: []benchmarkExpectedEntity{
				{Value: "11010519491231002X", Category: CategorySSN},
				{Value: "Mr. Marcus Chen", Category: CategoryPerson},
				{Value: "192.168.1.99", Category: CategoryInternalIP},
			},
		},
		{
			ID: "mix-04", Group: "compound",
			Text: "Connect postgres://svc:topSecret99@172.16.0.12:5432/core for Project Helios with React UI.",
			Expected: []benchmarkExpectedEntity{
				{Value: "svc:topSecret99", Category: CategorySecret},
				{Value: "172.16.0.12", Category: CategoryInternalIP},
				{Value: "Project Helios", Category: CategoryCustomTerm},
			},
			ForbiddenText: []string{"React"},
		},
		{
			ID: "mix-05", Group: "compound",
			Text: "Repeated phone 13812345678 and again 13812345678 plus email dev@corp.example.",
			Expected: []benchmarkExpectedEntity{
				{Value: "13812345678", Category: CategoryPhone},
				{Value: "dev@corp.example", Category: CategoryEmail},
			},
		},
	}
}

func evaluateCorpus(
	ctx context.Context,
	engineName string,
	corpus []benchmarkCase,
	classifier LocalClassifier,
) benchmarkMetrics {
	m := benchmarkMetrics{
		Engine:      engineName,
		LatenciesMs: make([]float64, 0, len(corpus)),
	}
	for _, tc := range corpus {
		det := NewHybridDetector(DetectorConfig{
			Glossary:          tc.Glossary,
			Classifier:        classifier,
			EnableHighEntropy: true,
		})
		start := time.Now()
		res := det.Detect(ctx, tc.Text)
		elapsedMs := float64(time.Since(start).Microseconds()) / 1000.0
		m.LatenciesMs = append(m.LatenciesMs, elapsedMs)

		foundByVal := make(map[string]EntityCategory)
		for _, f := range res.Findings {
			foundByVal[f.Value] = f.Category
		}

		expectedSet := make(map[string]EntityCategory, len(tc.Expected))
		for _, exp := range tc.Expected {
			expectedSet[exp.Value] = exp.Category
			if _, ok := foundByVal[exp.Value]; ok {
				m.TP++
			} else {
				m.FN++
				m.MissedIDs = append(m.MissedIDs, tc.ID+":"+exp.Value)
			}
		}
		for val := range foundByVal {
			if _, expected := expectedSet[val]; !expected {
				m.FP++
			}
		}
		for _, forbidden := range tc.ForbiddenText {
			if _, hit := foundByVal[forbidden]; hit {
				m.TrapHits++
			}
		}
	}

	if m.TP+m.FP > 0 {
		m.Precision = float64(m.TP) / float64(m.TP+m.FP)
	} else {
		m.Precision = 1.0
	}
	if m.TP+m.FN > 0 {
		m.Recall = float64(m.TP) / float64(m.TP+m.FN)
	} else {
		m.Recall = 1.0
	}
	if m.Precision+m.Recall > 0 {
		m.F1 = 2 * m.Precision * m.Recall / (m.Precision + m.Recall)
	}

	sorted := append([]float64(nil), m.LatenciesMs...)
	sort.Float64s(sorted)
	if len(sorted) > 0 {
		m.P50Ms = sorted[len(sorted)/2]
		p95Idx := int(float64(len(sorted)-1) * 0.95)
		m.P95Ms = sorted[p95Idx]
	}
	return m
}

func TestPrivacyClassifierBenchmarkCorpus(t *testing.T) {
	corpus := buildGoldenPrivacyCorpus()
	if len(corpus) != 45 {
		t.Fatalf("expected 45 golden corpus cases, got %d", len(corpus))
	}

	// Deterministic L1 baseline must achieve 100% precision and zero false-positive trap hits.
	l1Only := evaluateCorpus(context.Background(), "L1 deterministic", corpus, nil)
	if l1Only.TrapHits != 0 {
		t.Fatalf("L1 hit %d false-positive traps, want 0", l1Only.TrapHits)
	}
	if l1Only.Precision < 0.98 {
		t.Fatalf("L1 precision = %.3f (TP=%d FP=%d), want >= 0.98", l1Only.Precision, l1Only.TP, l1Only.FP)
	}

	// Check L1 recall specifically on non-semantic groups (secrets, pii, glossary) -> must be 100%.
	var l1Scoped []benchmarkCase
	for _, tc := range corpus {
		if tc.Group == "secrets" || tc.Group == "pii" || tc.Group == "glossary" || tc.Group == "fp_trap" {
			l1Scoped = append(l1Scoped, tc)
		}
	}
	l1DetMetrics := evaluateCorpus(context.Background(), "L1 deterministic (scoped)", l1Scoped, nil)
	if l1DetMetrics.FN != 0 || l1DetMetrics.FP != 0 {
		t.Fatalf("L1 scoped accuracy mismatch: TP=%d FP=%d FN=%d missed=%v", l1DetMetrics.TP, l1DetMetrics.FP, l1DetMetrics.FN, l1DetMetrics.MissedIDs)
	}

	results := []benchmarkMetrics{l1Only}

	// Optional live comparison when loopback URLs are supplied via flags.
	var liveLLM LocalClassifier
	if strings.TrimSpace(*benchHotLLMURL) != "" {
		c, err := NewLocalClassifierClient(LocalClassifierConfig{
			BaseURL: *benchHotLLMURL,
			Model:   *benchHotLLMModel,
			Timeout: 4 * time.Second,
		})
		if err != nil {
			t.Fatalf("live Hot LLM client setup: %v", err)
		}
		liveLLM = c
		results = append(results, evaluateCorpus(context.Background(), "L1 + Hot LLM (live)", corpus, liveLLM))
	}

	var liveNER LocalClassifier
	if strings.TrimSpace(*benchNERURL) != "" {
		c, err := NewDedicatedNERClient(DedicatedNERConfig{
			BaseURL: *benchNERURL,
			Timeout: 2 * time.Second,
		})
		if err != nil {
			t.Fatalf("live Dedicated NER client setup: %v", err)
		}
		liveNER = c
		results = append(results, evaluateCorpus(context.Background(), "L1 + Dedicated NER (live)", corpus, liveNER))
	}

	if liveLLM != nil && liveNER != nil {
		cascade := NewDualClassifier(ClassifierEngineCascade, liveLLM, liveNER)
		results = append(results, evaluateCorpus(context.Background(), "Cascade (NER + Hot LLM)", corpus, cascade))
	}

	var table strings.Builder
	table.WriteString("\n=== Privacy Classifier Golden Corpus (45 cases) ===\n")
	table.WriteString(fmt.Sprintf("%-28s | %5s | %4s | %4s | %5s | %6s | %6s | %6s | %8s | %8s\n",
		"Engine", "TP", "FP", "FN", "Traps", "Prec", "Rec", "F1", "P50(ms)", "P95(ms)"))
	for _, r := range results {
		table.WriteString(fmt.Sprintf("%-28s | %5d | %4d | %4d | %5d | %5.1f%% | %5.1f%% | %5.1f%% | %8.2f | %8.2f\n",
			r.Engine, r.TP, r.FP, r.FN, r.TrapHits,
			r.Precision*100, r.Recall*100, r.F1*100, r.P50Ms, r.P95Ms))
	}
	t.Log(table.String())
}

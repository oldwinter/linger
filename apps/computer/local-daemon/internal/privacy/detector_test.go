package privacy

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestDeterministicDetectors(t *testing.T) {
	t.Parallel()

	detector := NewHybridDetector(DetectorConfig{
		EnableHighEntropy: true,
		Glossary: []GlossaryEntry{
			{Term: "Project Nightingale", Category: CategoryCompany, Risk: RiskMedium, WholeWord: true},
			{Term: "Alice Vance", Category: CategoryPerson, Risk: RiskMedium, CaseSensitive: true},
			{Term: "OMEGA-X9", Category: CategoryCustomTerm, Risk: RiskHigh, CaseSensitive: true},
		},
	})

	samplePEM := "-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA1234567890abcdef\n-----END RSA PRIVATE KEY-----"
	sampleJWT := "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c"
	sampleAPIKey := "sk-proj-1234567890abcdefghijklmnopqrstuvwxyz"
	sampleAWS := "AKIAIOSFODNN7EXAMPLE"
	sampleCard := "4532-0151-1283-0366" // Luhn-valid Visa test number
	sampleSSN := "123-45-6789"
	sampleEmail := "alice.vance@acme-corp.internal"
	samplePhone := "+1 (415) 555-0199"
	sampleIP := "10.24.8.15"
	sampleHighEntropy := "Xy9kL2mPqR8vT4wZ7nB3cF6jH1sD5aG0"

	input := strings.Join([]string{
		"Key: " + sampleAPIKey,
		"AWS: " + sampleAWS,
		"JWT: " + sampleJWT,
		"Header: Bearer tok_supersecretvalue12345",
		"DB: postgres://admin:s3cr3tp4ss@10.24.8.15:5432/prod",
		"Host: " + sampleIP + " and public 8.8.8.8 and version v10.0.1.2.3",
		"Email: " + sampleEmail,
		"Phone: " + samplePhone,
		"Card: " + sampleCard + " invalid: 4532-0151-1283-0367",
		"SSN: " + sampleSSN + " invalid: 000-45-6789",
		"Codename: project nightingale led by Alice Vance with OMEGA-X9",
		"RandomToken: " + sampleHighEntropy,
		samplePEM,
	}, "\n")

	res := detector.Detect(context.Background(), input)
	if res.ClassifierUsed {
		t.Fatalf("expected ClassifierUsed=false when no classifier configured")
	}

	foundValues := make(map[string]EntityCategory)
	for _, f := range res.Findings {
		foundValues[f.Value] = f.Category
	}

	wantPresent := map[string]EntityCategory{
		sampleAPIKey:                CategoryAPIKey,
		sampleAWS:                   CategoryAPIKey,
		sampleJWT:                   CategoryJWT,
		"tok_supersecretvalue12345": CategoryBearerToken,
		"admin:s3cr3tp4ss":          CategorySecret,
		sampleIP:                    CategoryInternalIP,
		sampleEmail:                 CategoryEmail,
		samplePhone:                 CategoryPhone,
		sampleCard:                  CategoryCreditCard,
		sampleSSN:                   CategorySSN,
		"project nightingale":       CategoryCompany,
		"Alice Vance":               CategoryPerson,
		"OMEGA-X9":                  CategoryCustomTerm,
		sampleHighEntropy:           CategorySecret,
		samplePEM:                   CategoryPrivateKey,
	}

	for val, wantCat := range wantPresent {
		gotCat, ok := foundValues[val]
		if !ok {
			t.Errorf("expected value %q (category %s) to be detected, got findings: %+v", val, wantCat, res.Findings)
			continue
		}
		if gotCat != wantCat {
			t.Errorf("value %q: got category %s, want %s", val, gotCat, wantCat)
		}
	}

	// Verify false-positive guards hold.
	for _, absent := range []string{"8.8.8.8", "v10.0.1.2.3", "10.0.1.2", "4532-0151-1283-0367", "000-45-6789"} {
		if _, found := foundValues[absent]; found {
			t.Errorf("false positive detected for %q", absent)
		}
	}
}

func TestDetectorSkipsExistingPlaceholders(t *testing.T) {
	t.Parallel()

	detector := NewHybridDetector(DetectorConfig{
		EnableHighEntropy: true,
		Glossary: []GlossaryEntry{
			{Term: "COMPANY_1", Category: CategoryCompany},
		},
	})
	res := detector.Detect(context.Background(), "Already masked {{COMPANY_1}} and {{SECRET_2}}")
	if len(res.Findings) != 0 {
		t.Fatalf("expected 0 findings on already-masked placeholders, got %+v", res.Findings)
	}
}

func TestLocalClassifierRejectsNonLoopback(t *testing.T) {
	t.Parallel()

	_, err := NewLocalClassifierClient(LocalClassifierConfig{
		BaseURL: "https://api.openai.com/v1",
		Model:   "gpt-4o-mini",
	})
	if err == nil {
		t.Fatalf("expected error for non-loopback classifier URL")
	}
}

func TestHybridDetectorWithLocalClassifierAndGracefulDegradation(t *testing.T) {
	t.Parallel()

	t.Run("merges loopback classifier entities", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path != "/v1/chat/completions" {
				t.Errorf("unexpected path %s", r.URL.Path)
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"choices": []map[string]any{
					{
						"message": map[string]any{
							"content": `{"entities":[{"text":"Northstar Holdings","category":"COMPANY","risk":"medium","confidence":0.95},{"text":"Dr. Elena Rostova","category":"PERSON","risk":"medium","confidence":0.92}]}`,
						},
					},
				},
			})
		}))
		defer srv.Close()

		classifier, err := NewLocalClassifierClient(LocalClassifierConfig{
			BaseURL: srv.URL,
			Model:   "qwen2.5-1.5b",
			Timeout: time.Second,
		})
		if err != nil {
			t.Fatalf("NewLocalClassifierClient failed: %v", err)
		}

		detector := NewHybridDetector(DetectorConfig{Classifier: classifier})
		res := detector.Detect(context.Background(), "Send the audit to Dr. Elena Rostova at Northstar Holdings (192.168.1.44).")
		if !res.ClassifierUsed || res.ClassifierDegraded {
			t.Fatalf("expected ClassifierUsed=true and ClassifierDegraded=false, got %+v", res)
		}
		got := make(map[string]EntityCategory)
		for _, f := range res.Findings {
			got[f.Value] = f.Category
		}
		if got["Dr. Elena Rostova"] != CategoryPerson || got["Northstar Holdings"] != CategoryCompany || got["192.168.1.44"] != CategoryInternalIP {
			t.Fatalf("unexpected merged findings: %+v", got)
		}
	})

	t.Run("degrades gracefully on timeout or HTTP failure", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(http.StatusServiceUnavailable)
		}))
		defer srv.Close()

		classifier, err := NewLocalClassifierClient(LocalClassifierConfig{
			BaseURL: srv.URL,
			Timeout: 100 * time.Millisecond,
		})
		if err != nil {
			t.Fatalf("NewLocalClassifierClient failed: %v", err)
		}

		detector := NewHybridDetector(DetectorConfig{Classifier: classifier})
		res := detector.Detect(context.Background(), "Reach bob@example.com on 10.0.0.5")
		if !res.ClassifierUsed || !res.ClassifierDegraded {
			t.Fatalf("expected graceful degradation flag, got %+v", res)
		}
		if len(res.Findings) != 2 {
			t.Fatalf("expected deterministic findings preserved on degradation, got %+v", res.Findings)
		}
	})

	t.Run("degrades gracefully when loopback classifier exceeds timeout", func(t *testing.T) {
		release := make(chan struct{})
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			select {
			case <-release:
			case <-r.Context().Done():
			}
		}))
		defer func() {
			close(release)
			srv.Close()
		}()

		classifier, err := NewLocalClassifierClient(LocalClassifierConfig{
			BaseURL: srv.URL,
			Timeout: 40 * time.Millisecond,
		})
		if err != nil {
			t.Fatalf("NewLocalClassifierClient failed: %v", err)
		}
		detector := NewHybridDetector(DetectorConfig{Classifier: classifier})
		res := detector.Detect(context.Background(), "Ping 192.168.10.22")
		if !res.ClassifierUsed || !res.ClassifierDegraded {
			t.Fatalf("expected degraded=true on timeout, got %+v", res)
		}
		if len(res.Findings) != 1 || res.Findings[0].Category != CategoryInternalIP {
			t.Fatalf("expected deterministic IP finding after timeout, got %+v", res.Findings)
		}
	})
}

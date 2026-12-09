package privacy

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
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

	if _, err := NewLocalClassifierClient(LocalClassifierConfig{
		BaseURL: "https://api.openai.com/v1",
		Model:   "gpt-4o-mini",
	}); err == nil {
		t.Fatalf("expected error for non-loopback classifier URL")
	}
	if _, err := NewLocalClassifierClient(LocalClassifierConfig{
		BaseURL: "http://127.0.0.1:8000",
		Model:   "qwen3-4b",
		APIKey:  "bad\r\nheader",
	}); err == nil {
		t.Fatalf("expected error for API key with CRLF control characters")
	}
}

func TestLocalClassifierClientSendsBearerAPIKey(t *testing.T) {
	t.Parallel()

	const expectedKey = "omlx-privacy-airlock-key-711"
	const servedModel = "mlx-community/Qwen3-4B-4bit"
	var sawAuth, sawModel string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		sawAuth = r.Header.Get("Authorization")
		if sawAuth != "Bearer "+expectedKey {
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"error":{"message":"missing api key"}}`))
			return
		}
		var payload struct {
			Model string `json:"model"`
		}
		_ = json.NewDecoder(r.Body).Decode(&payload)
		sawModel = payload.Model
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"choices": []map[string]any{
				{
					"message": map[string]any{
						"content": `{"entities":[{"text":"Project Helios","category":"CUSTOM_TERM","risk":"medium","confidence":0.95}]}`,
					},
				},
			},
		})
	}))
	defer srv.Close()

	// Without APIKey -> 401 failure.
	unauth, err := NewLocalClassifierClient(LocalClassifierConfig{
		BaseURL: srv.URL,
		Model:   servedModel,
		Timeout: time.Second,
	})
	if err != nil {
		t.Fatalf("NewLocalClassifierClient unauth: %v", err)
	}
	if _, err := unauth.Classify(context.Background(), "Discuss Project Helios"); err == nil {
		t.Fatal("expected 401 error without APIKey")
	}

	// With APIKey -> sends Bearer header and succeeds.
	authed, err := NewLocalClassifierClient(LocalClassifierConfig{
		BaseURL: srv.URL,
		Model:   servedModel,
		APIKey:  expectedKey,
		Timeout: time.Second,
	})
	if err != nil {
		t.Fatalf("NewLocalClassifierClient authed: %v", err)
	}
	findings, err := authed.Classify(context.Background(), "Discuss Project Helios")
	if err != nil {
		t.Fatalf("Classify with Bearer APIKey failed: %v", err)
	}
	if sawAuth != "Bearer "+expectedKey || sawModel != servedModel {
		t.Fatalf("unexpected auth/model: auth=%q model=%q", sawAuth, sawModel)
	}
	if len(findings) != 1 || findings[0].Value != "Project Helios" {
		t.Fatalf("unexpected findings: %+v", findings)
	}
}

func TestHybridDetectorWithLocalClassifierAndGracefulDegradation(t *testing.T) {
	t.Parallel()

	t.Run("merges loopback classifier entities", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path != "/v1/chat/completions" {
				t.Errorf("unexpected path %s", r.URL.Path)
			}
			if got := r.Header.Get(HeaderOMLXCacheStore); got != "off" {
				t.Errorf("header %s = %q, want %q", HeaderOMLXCacheStore, got, "off")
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

func TestLocalClassifierHardeningHeadersRedirectsProxyAndDNSRebinding(t *testing.T) {
	t.Run("default timeout is 1500ms and transport disables ambient proxy", func(t *testing.T) {
		if DefaultClassifierTimeout != 1500*time.Millisecond {
			t.Fatalf("DefaultClassifierTimeout = %v, want 1500ms", DefaultClassifierTimeout)
		}
		var sawCacheStore string
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			sawCacheStore = r.Header.Get(HeaderOMLXCacheStore)
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"choices": []map[string]any{
					{"message": map[string]any{"content": `{"entities":[]}`}},
				},
			})
		}))
		defer srv.Close()

		// Poison ambient HTTP_PROXY with an unreachable address; default transport must ignore it.
		t.Setenv("HTTP_PROXY", "http://127.0.0.1:1")
		t.Setenv("HTTPS_PROXY", "http://127.0.0.1:1")

		classifier, err := NewLocalClassifierClient(LocalClassifierConfig{
			BaseURL: srv.URL,
			Model:   "omlx-local",
		})
		if err != nil {
			t.Fatalf("NewLocalClassifierClient: %v", err)
		}
		tr, ok := classifier.client.Transport.(*http.Transport)
		if !ok || tr.Proxy != nil {
			t.Fatalf("expected default transport with Proxy == nil")
		}
		if _, err := classifier.Classify(context.Background(), "hello world"); err != nil {
			t.Fatalf("Classify with poisoned HTTP_PROXY failed: %v", err)
		}
		if sawCacheStore != "off" {
			t.Fatalf("X-oMLX-Cache-Store = %q, want off", sawCacheStore)
		}
	})

	t.Run("rejects 3xx redirect without following", func(t *testing.T) {
		var targetHit bool
		target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			targetHit = true
			w.WriteHeader(http.StatusOK)
		}))
		defer target.Close()

		redirector := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			http.Redirect(w, r, target.URL+"/v1/chat/completions", http.StatusFound)
		}))
		defer redirector.Close()

		classifier, err := NewLocalClassifierClient(LocalClassifierConfig{
			BaseURL: redirector.URL,
			Timeout: time.Second,
		})
		if err != nil {
			t.Fatalf("NewLocalClassifierClient: %v", err)
		}
		if _, err := classifier.Classify(context.Background(), "secret payload"); err == nil {
			t.Fatal("expected error when classifier endpoint returns 302 redirect")
		}
		if targetHit {
			t.Fatal("classifier followed HTTP redirect target")
		}
	})

	t.Run("rejects oversized classifier response over 256 KiB", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"` + strings.Repeat("A", defaultMaxClassifierBody+1024) + `"}}]}`))
		}))
		defer srv.Close()

		classifier, err := NewLocalClassifierClient(LocalClassifierConfig{
			BaseURL: srv.URL,
			Timeout: time.Second,
		})
		if err != nil {
			t.Fatalf("NewLocalClassifierClient: %v", err)
		}
		if _, err := classifier.Classify(context.Background(), "hello"); err == nil {
			t.Fatal("expected error for oversized classifier response body")
		}
	})

	t.Run("loopbackOnlyDialContext blocks DNS rebinding to non-loopback IPs", func(t *testing.T) {
		dialCalls := 0
		fakeDial := func(_ context.Context, _, addr string) (net.Conn, error) {
			dialCalls++
			return nil, errors.New("dialed:" + addr)
		}

		// Case 1: Host resolves to cloud metadata IP.
		reboundDial := newLoopbackOnlyDialContext(
			func(_ context.Context, _ string) ([]net.IPAddr, error) {
				return []net.IPAddr{{IP: net.ParseIP("169.254.169.254")}}, nil
			},
			fakeDial,
		)
		if _, err := reboundDial(context.Background(), "tcp", "localhost:8000"); !errors.Is(err, ErrNonLoopbackClassifier) {
			t.Fatalf("rebound metadata err = %v, want ErrNonLoopbackClassifier", err)
		}
		if dialCalls != 0 {
			t.Fatalf("expected 0 dial calls on metadata IP, got %d", dialCalls)
		}

		// Case 2: Mixed loopback + non-loopback response must still fail closed.
		mixedDial := newLoopbackOnlyDialContext(
			func(_ context.Context, _ string) ([]net.IPAddr, error) {
				return []net.IPAddr{
					{IP: net.ParseIP("127.0.0.1")},
					{IP: net.ParseIP("10.0.0.5")},
				}, nil
			},
			fakeDial,
		)
		if _, err := mixedDial(context.Background(), "tcp", "localhost:8000"); !errors.Is(err, ErrNonLoopbackClassifier) {
			t.Fatalf("mixed DNS response err = %v, want ErrNonLoopbackClassifier", err)
		}
		if dialCalls != 0 {
			t.Fatalf("expected 0 dial calls on mixed non-loopback DNS response, got %d", dialCalls)
		}

		// Case 3: Literal non-loopback IP rejected directly.
		if _, err := mixedDial(context.Background(), "tcp", "192.168.1.50:8000"); !errors.Is(err, ErrNonLoopbackClassifier) {
			t.Fatalf("literal non-loopback IP err = %v, want ErrNonLoopbackClassifier", err)
		}

		// Case 4: Pure loopback dual-stack falls back from ::1 to 127.0.0.1.
		var tried []string
		dualDial := newLoopbackOnlyDialContext(
			func(_ context.Context, _ string) ([]net.IPAddr, error) {
				return []net.IPAddr{
					{IP: net.ParseIP("::1")},
					{IP: net.ParseIP("127.0.0.1")},
				}, nil
			},
			func(_ context.Context, _, addr string) (net.Conn, error) {
				tried = append(tried, addr)
				if strings.HasPrefix(addr, "127.0.0.1:") {
					c1, c2 := net.Pipe()
					_ = c2.Close()
					return c1, nil
				}
				return nil, errors.New("ipv6 refused")
			},
		)
		conn, err := dualDial(context.Background(), "tcp", "localhost:8000")
		if err != nil {
			t.Fatalf("dual-stack loopback dial failed: %v", err)
		}
		_ = conn.Close()
		if len(tried) != 2 || tried[0] != "[::1]:8000" || tried[1] != "127.0.0.1:8000" {
			t.Fatalf("unexpected dial sequence: %v", tried)
		}
	})
}

type stubLocalClassifier struct {
	findings []Finding
}

func (s stubLocalClassifier) Classify(_ context.Context, _ string) ([]Finding, error) {
	return s.findings, nil
}

func TestHybridDetectorConcurrentGlossaryAndClassifierUpdates(t *testing.T) {
	t.Parallel()

	detector := NewHybridDetector(DetectorConfig{EnableHighEntropy: true})
	var wg sync.WaitGroup
	wg.Add(3)
	go func() {
		defer wg.Done()
		for i := 0; i < 100; i++ {
			detector.SetGlossary([]GlossaryEntry{
				{Term: "Project Aurora", Category: CategoryCustomTerm},
			})
		}
	}()
	go func() {
		defer wg.Done()
		for i := 0; i < 100; i++ {
			if i%2 == 0 {
				detector.SetLocalClassifier(stubLocalClassifier{})
			} else {
				detector.SetLocalClassifier(nil)
			}
		}
	}()
	go func() {
		defer wg.Done()
		for i := 0; i < 100; i++ {
			_ = detector.Detect(context.Background(), "Contact ops@acme.internal regarding Project Aurora")
		}
	}()
	wg.Wait()
}

func TestDetectorChineseMobileIDAndDomesticCloudKeys(t *testing.T) {
	t.Parallel()

	detector := NewHybridDetector(DetectorConfig{EnableHighEntropy: true})
	validCNMobile := "13812345678"
	prefixedCNMobile := "+86 13900139000"
	validCNID := "11010519491231002X"
	invalidCNIDChecksum := "110105194912310021"
	invalidCNIDDate := "110105194902300028"
	longNumber := "1381234567890"
	aliKey := strings.Join([]string{"LTAI5t", "AbCdEfGhIjKl", "MnOpQr"}, "")
	tencentKey := strings.Join([]string{"AKID", "1234567890abcdef", "1234567890abcdef"}, "")

	input := strings.Join([]string{
		"mobile: " + validCNMobile + ". intl: " + prefixedCNMobile,
		"id: " + validCNID + " badchk: " + invalidCNIDChecksum + " baddate: " + invalidCNIDDate,
		"order: " + longNumber,
		"ali: " + aliKey + " tencent: " + tencentKey,
	}, "\n")

	res := detector.Detect(context.Background(), input)
	got := make(map[string]EntityCategory)
	for _, f := range res.Findings {
		got[f.Value] = f.Category
	}

	wantPresent := map[string]EntityCategory{
		validCNMobile:    CategoryPhone,
		prefixedCNMobile: CategoryPhone,
		validCNID:        CategorySSN,
		aliKey:           CategoryAPIKey,
		tencentKey:       CategoryAPIKey,
	}
	for val, wantCat := range wantPresent {
		if gotCat, ok := got[val]; !ok || gotCat != wantCat {
			t.Errorf("value %q: got (%v, %v), want (%s, true)", val, gotCat, ok, wantCat)
		}
	}
	for _, absent := range []string{invalidCNIDChecksum, invalidCNIDDate, longNumber} {
		if _, ok := got[absent]; ok {
			t.Errorf("unexpected false positive for %q", absent)
		}
	}
}

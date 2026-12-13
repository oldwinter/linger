package benchmark

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func init() {
	gin.SetMode(gin.TestMode)
}

func fptr(v float64) *float64 { return &v }

func newTestRouter(t *testing.T) (*gin.Engine, *Service) {
	t.Helper()
	var clockMu sync.Mutex
	clock := time.Date(2026, 12, 3, 4, 0, 0, 0, time.UTC)
	svc := NewService(NewMemoryRepository(), ServiceOptions{
		Now: func() time.Time {
			clockMu.Lock()
			defer clockMu.Unlock()
			clock = clock.Add(time.Second)
			return clock
		},
	})
	h := NewHandler(svc)
	r := gin.New()
	r.Use(func(c *gin.Context) {
		c.Set("request_id", "req_test_123")
		c.Next()
	})
	h.RegisterRoutes(r)
	return r, svc
}

func validSubmission(gpu string, memGB uint64, model, quant string, decode, tpw, bwEff, stability, agentScore float64, throttled bool) SubmissionInput {
	return SubmissionInput{
		SchemaVersion:               "linger.local-benchmark-submission/v1",
		OptIn:                       true,
		HardwareFingerprint:         "fp_" + NormalizeGPUName(gpu),
		GPUModel:                    gpu,
		MemoryTotalGB:               memGB,
		ModelID:                     model,
		Quant:                       quant,
		Engine:                      "mlx",
		ContextWindow:               32768,
		Slots:                       2,
		KVQuant:                     "q8_0",
		PrefillTokS:                 2100.0,
		DecodeTokS:                  decode,
		TTFTMs:                      42.0,
		BandwidthEfficiencyPct:      fptr(bwEff),
		ToksPerWatt:                 fptr(tpw),
		AveragePowerW:               fptr(36.0),
		StabilityScore:              stability,
		ThroughputRetentionPct:      97.0,
		ThermalThrottled:            throttled,
		JSONSchemaCompliancePct:     98.0,
		ToolCallFidelityPct:         97.5,
		LongContextDegradationRatio: 0.92,
		AgentCompositeScore:         agentScore,
	}
}

func TestHandlerSubmitValidationAndPIIRejection(t *testing.T) {
	r, _ := newTestRouter(t)

	// 1. Missing opt_in must fail with OPT_IN_REQUIRED in standard TeamHub error envelope.
	noOptIn := validSubmission("Apple M4 Max", 64, "qwen2.5-coder-7b", "Q4_K_M", 88, 2.1, 82, 96, 95, false)
	noOptIn.OptIn = false
	body, _ := json.Marshal(noOptIn)
	req := httptest.NewRequest(http.MethodPost, RouteSubmissions, bytes.NewReader(body))
	w := httptest.NewRecorder()
	r.ServeHTTP(w, req)

	if w.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400", w.Code)
	}
	var errResp httpapi.ErrorResponse
	if err := json.Unmarshal(w.Body.Bytes(), &errResp); err != nil {
		t.Fatalf("unmarshal error response: %v", err)
	}
	if errResp.Error.Code != string(ErrorCodeOptInRequired) || errResp.Error.RequestId != "req_test_123" {
		t.Fatalf("unexpected error envelope: %+v", errResp)
	}

	// 2. PII in model_id or gpu_model must fail with PII_REJECTED.
	piiSub := validSubmission("Apple M4 Max 192.168.1.10", 64, "qwen2.5-coder-7b", "Q4_K_M", 88, 2.1, 82, 96, 95, false)
	body, _ = json.Marshal(piiSub)
	req = httptest.NewRequest(http.MethodPost, RouteSubmissions, bytes.NewReader(body))
	w = httptest.NewRecorder()
	r.ServeHTTP(w, req)
	if w.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400", w.Code)
	}
	_ = json.Unmarshal(w.Body.Bytes(), &errResp)
	if errResp.Error.Code != string(ErrorCodePIIRejected) {
		t.Fatalf("error code = %q, want PII_REJECTED", errResp.Error.Code)
	}

	// 3. Unknown fields (e.g., prompt or hostname) must be rejected by strict decoding.
	rawWithPrompt := `{"opt_in":true,"hardware_fingerprint":"abc","gpu_model":"Apple M4 Max","memory_total_gb":64,"model_id":"qwen","quant":"Q4_K_M","engine":"mlx","context_window":8192,"slots":1,"prefill_tok_s":1000,"decode_tok_s":80,"ttft_ms":30,"stability_score":95,"throughput_retention_pct":98,"json_schema_compliance_pct":100,"tool_call_fidelity_pct":100,"long_context_degradation_ratio":0.95,"agent_composite_score":97,"prompt":"secret prompt"}`
	req = httptest.NewRequest(http.MethodPost, RouteSubmissions, bytes.NewBufferString(rawWithPrompt))
	w = httptest.NewRecorder()
	r.ServeHTTP(w, req)
	if w.Code != http.StatusBadRequest {
		t.Fatalf("unknown field status = %d, want 400", w.Code)
	}

	// 4. Out-of-range metrics must be rejected with VALIDATION_FAILED.
	badRange := validSubmission("Apple M4 Max", 64, "qwen2.5-coder-7b", "Q4_K_M", -10, 2.1, 82, 96, 95, false)
	body, _ = json.Marshal(badRange)
	req = httptest.NewRequest(http.MethodPost, RouteSubmissions, bytes.NewReader(body))
	w = httptest.NewRecorder()
	r.ServeHTTP(w, req)
	if w.Code != http.StatusBadRequest {
		t.Fatalf("bad range status = %d, want 400", w.Code)
	}
	_ = json.Unmarshal(w.Body.Bytes(), &errResp)
	if errResp.Error.Code != string(ErrorCodeValidationFailed) {
		t.Fatalf("error code = %q, want VALIDATION_FAILED", errResp.Error.Code)
	}
}

func TestHandlerFourAxisLeaderboardFilteringAndPagination(t *testing.T) {
	r, _ := newTestRouter(t)

	submissions := []SubmissionInput{
		validSubmission("NVIDIA GeForce RTX 4090", 64, "qwen2.5-coder-7b", "Q4_K_M", 142.0, 0.43, 81.0, 91.0, 92.0, false),
		validSubmission("Apple M4 Max", 64, "qwen2.5-coder-7b", "Q6_K", 88.0, 2.45, 79.0, 98.5, 99.0, false),
		validSubmission("Apple M4 Pro", 48, "qwen2.5-coder-7b", "Q4_K_M", 54.0, 1.95, 72.0, 94.0, 88.0, false),
		validSubmission("NVIDIA GeForce RTX 4080", 32, "llama-3.1-8b", "Q4_K_M", 104.0, 0.39, 76.0, 82.0, 85.0, true),
	}
	for _, sub := range submissions {
		sub.IntegrityDigest = computeCanonicalSHA256Digest(sub)
		body, _ := json.Marshal(sub)
		req := httptest.NewRequest(http.MethodPost, RouteSubmissions, bytes.NewReader(body))
		w := httptest.NewRecorder()
		r.ServeHTTP(w, req)
		if w.Code != http.StatusCreated {
			t.Fatalf("submit status = %d body=%s", w.Code, w.Body.String())
		}
	}

	// Speed axis: RTX 4090 (142 tok/s) ranks #1
	w := httptest.NewRecorder()
	r.ServeHTTP(w, httptest.NewRequest(http.MethodGet, RouteLeaderboard+"?axis=speed&limit=2&offset=0", nil))
	if w.Code != http.StatusOK {
		t.Fatalf("speed leaderboard status = %d", w.Code)
	}
	var speedResp LeaderboardResponse
	if err := json.Unmarshal(w.Body.Bytes(), &speedResp); err != nil {
		t.Fatalf("unmarshal speed leaderboard: %v", err)
	}
	if speedResp.Total != 4 || len(speedResp.Entries) != 2 || !speedResp.HasMore || speedResp.NextOffset == nil || *speedResp.NextOffset != 2 {
		t.Fatalf("unexpected pagination: %+v", speedResp)
	}
	if speedResp.Entries[0].Submission.GPUModel != "NVIDIA GeForce RTX 4090" || speedResp.Entries[0].Rank != 1 {
		t.Fatalf("speed #1 = %+v, want RTX 4090", speedResp.Entries[0])
	}

	// Efficiency axis: Apple M4 Max (2.45 tok/s/W) ranks #1
	w = httptest.NewRecorder()
	r.ServeHTTP(w, httptest.NewRequest(http.MethodGet, RouteLeaderboard+"?axis=efficiency", nil))
	var effResp LeaderboardResponse
	_ = json.Unmarshal(w.Body.Bytes(), &effResp)
	if len(effResp.Entries) != 4 || effResp.Entries[0].Submission.GPUModel != "Apple M4 Max" {
		t.Fatalf("efficiency #1 = %+v, want Apple M4 Max", effResp.Entries)
	}

	// Endurance + Agent axes: Apple M4 Max ranks #1
	for _, axis := range []string{"endurance", "agent"} {
		w = httptest.NewRecorder()
		r.ServeHTTP(w, httptest.NewRequest(http.MethodGet, RouteLeaderboard+"?axis="+axis, nil))
		var resp LeaderboardResponse
		_ = json.Unmarshal(w.Body.Bytes(), &resp)
		if len(resp.Entries) == 0 || resp.Entries[0].Submission.GPUModel != "Apple M4 Max" {
			t.Fatalf("%s #1 = %+v, want Apple M4 Max", axis, resp.Entries)
		}
	}

	// Filter by hardware_class & quant
	w = httptest.NewRecorder()
	r.ServeHTTP(w, httptest.NewRequest(http.MethodGet, RouteLeaderboard+"?hardware_class=apple_silicon_uma&quant=Q6_K", nil))
	var filtered LeaderboardResponse
	_ = json.Unmarshal(w.Body.Bytes(), &filtered)
	if filtered.Total != 1 || filtered.Entries[0].Submission.Quant != "Q6_K" {
		t.Fatalf("unexpected filtered result: %+v", filtered)
	}

	// Unsupported axis returns 400 INVALID_REQUEST
	w = httptest.NewRecorder()
	r.ServeHTTP(w, httptest.NewRequest(http.MethodGet, RouteLeaderboard+"?axis=bogus", nil))
	if w.Code != http.StatusBadRequest {
		t.Fatalf("invalid axis status = %d, want 400", w.Code)
	}
}

func TestHandlerRecommendationsCopyMyConfigAndBadges(t *testing.T) {
	r, _ := newTestRouter(t)

	peers := []SubmissionInput{
		validSubmission("Apple M4 Max", 64, "qwen2.5-coder-7b", "Q4_K_M", 82.0, 2.0, 76.0, 95.0, 91.0, false),
		validSubmission("Apple M4 Max", 64, "qwen2.5-coder-7b", "Q6_K", 94.0, 2.4, 83.0, 98.0, 99.0, false),
		validSubmission("Apple M4 Max", 64, "qwen2.5-coder-7b", "Q4_K_M", 78.0, 1.9, 73.0, 92.0, 89.0, false),
	}
	peers[1].Slots = 4
	peers[1].ContextWindow = 65536
	peers[1].KVQuant = "f16"

	for _, p := range peers {
		body, _ := json.Marshal(p)
		w := httptest.NewRecorder()
		r.ServeHTTP(w, httptest.NewRequest(http.MethodPost, RouteSubmissions, bytes.NewReader(body)))
		if w.Code != http.StatusCreated {
			t.Fatalf("seed peer status = %d", w.Code)
		}
	}

	url := RouteRecommendations + "?gpu_model=Apple+M4+Max&memory_gb=64&decode_tok_s=90&tok_s_per_watt=2.3&bandwidth_efficiency_pct=80&stability_score=96&json_schema_compliance_pct=98&tool_call_fidelity_pct=97&agent_composite_score=96"
	w := httptest.NewRecorder()
	r.ServeHTTP(w, httptest.NewRequest(http.MethodGet, url, nil))
	if w.Code != http.StatusOK {
		t.Fatalf("recommendations status = %d body=%s", w.Code, w.Body.String())
	}

	var rec RecommendationResponse
	if err := json.Unmarshal(w.Body.Bytes(), &rec); err != nil {
		t.Fatalf("unmarshal recommendations: %v", err)
	}
	if rec.MatchScope != "exact_gpu" || rec.SampleCount != 3 {
		t.Fatalf("unexpected match scope/count: %+v", rec)
	}
	if rec.MedianDecodeTokS != 82.0 {
		t.Fatalf("MedianDecodeTokS = %v, want 82.0", rec.MedianDecodeTokS)
	}
	if rec.BestQuant != "Q6_K" || rec.RecommendedSlots != 4 || rec.RecommendedContextWindow != 65536 || rec.RecommendedKVQuant != "f16" {
		t.Fatalf("unexpected Copy My Config recommendation: %+v", rec)
	}
	if rec.Percentiles == nil || rec.Percentiles.Speed < 60.0 {
		t.Fatalf("expected computed percentiles, got %+v", rec.Percentiles)
	}
	for _, want := range []Badge{BadgeBandwidthMaximizer, BadgeEfficiencyKing, BadgeThermalIronman, BadgeToolPrecisionAce} {
		if !slices.Contains(rec.Badges, want) {
			t.Errorf("missing badge %q in %v", want, rec.Badges)
		}
	}
}

func TestHandlerRejectsLocalHostnameAndHandlesConcurrentTraffic(t *testing.T) {
	r, _ := newTestRouter(t)

	hostLeak := validSubmission("alice-mbp.local", 64, "qwen2.5-coder-7b", "Q4_K_M", 80, 2.0, 78, 95, 95, false)
	body, _ := json.Marshal(hostLeak)
	w := httptest.NewRecorder()
	r.ServeHTTP(w, httptest.NewRequest(http.MethodPost, RouteSubmissions, bytes.NewReader(body)))
	if w.Code != http.StatusBadRequest {
		t.Fatalf("hostname leak status = %d, want 400", w.Code)
	}
	var errResp httpapi.ErrorResponse
	_ = json.Unmarshal(w.Body.Bytes(), &errResp)
	if errResp.Error.Code != string(ErrorCodePIIRejected) {
		t.Fatalf("error code = %q, want PII_REJECTED", errResp.Error.Code)
	}

	var wg sync.WaitGroup
	for i := range 8 {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			sub := validSubmission("Apple M4 Max", 64, "qwen2.5-coder-7b", "Q4_K_M", 80.0+float64(idx), 2.1, 78, 95, 95, false)
			payload, _ := json.Marshal(sub)
			rw := httptest.NewRecorder()
			r.ServeHTTP(rw, httptest.NewRequest(http.MethodPost, RouteSubmissions, bytes.NewReader(payload)))
			if rw.Code != http.StatusCreated {
				t.Errorf("concurrent submit %d status = %d", idx, rw.Code)
			}

			lw := httptest.NewRecorder()
			r.ServeHTTP(lw, httptest.NewRequest(http.MethodGet, RouteLeaderboard+"?axis=speed", nil))
			if lw.Code != http.StatusOK {
				t.Errorf("concurrent leaderboard %d status = %d", idx, lw.Code)
			}
		}(i)
	}
	wg.Wait()
}

func TestParseOptionalFloatPtrRejectsNaNAndInf(t *testing.T) {
	t.Parallel()
	for _, raw := range []string{"NaN", "nan", "Inf", "+Inf", "-Inf", "infinity"} {
		if val, ok := parseOptionalFloatPtr(raw); ok || val != nil {
			t.Fatalf("parseOptionalFloatPtr(%q) = (%v, %v), want (nil, false)", raw, val, ok)
		}
	}
	val, ok := parseOptionalFloatPtr("12.5")
	if !ok || val == nil || *val != 12.5 {
		t.Fatalf("parseOptionalFloatPtr(12.5) = (%v, %v), want (12.5, true)", val, ok)
	}
}

func TestHandlerSubmitRejectsEmptySchemaVersionAndForgedSHA256Digest(t *testing.T) {
	t.Parallel()
	r, svc := newTestRouter(t)

	forgedDigest := "sha256:0000000000000000000000000000000000000000000000000000000000000000"

	// 1. Empty schema_version with forged sha256 digest must be rejected and never persisted.
	emptySchemaForged := validSubmission("Apple M4 Max", 64, "qwen2.5-coder-7b", "Q4_K_M", 88, 2.1, 82, 96, 95, false)
	emptySchemaForged.SchemaVersion = ""
	emptySchemaForged.IntegrityDigest = forgedDigest
	body, _ := json.Marshal(emptySchemaForged)
	w := httptest.NewRecorder()
	r.ServeHTTP(w, httptest.NewRequest(http.MethodPost, RouteSubmissions, bytes.NewReader(body)))
	if w.Code != http.StatusBadRequest {
		t.Fatalf("empty schema_version + forged digest status = %d, want 400 (body=%s)", w.Code, w.Body.String())
	}

	// 2. Empty schema_version even without digest must be rejected.
	emptySchema := validSubmission("Apple M4 Max", 64, "qwen2.5-coder-7b", "Q4_K_M", 88, 2.1, 82, 96, 95, false)
	emptySchema.SchemaVersion = "   "
	body, _ = json.Marshal(emptySchema)
	w = httptest.NewRecorder()
	r.ServeHTTP(w, httptest.NewRequest(http.MethodPost, RouteSubmissions, bytes.NewReader(body)))
	if w.Code != http.StatusBadRequest {
		t.Fatalf("blank schema_version status = %d, want 400 (body=%s)", w.Code, w.Body.String())
	}

	// 3. Valid schema_version with forged sha256 digest must be rejected.
	validSchemaForged := validSubmission("Apple M4 Max", 64, "qwen2.5-coder-7b", "Q4_K_M", 88, 2.1, 82, 96, 95, false)
	validSchemaForged.IntegrityDigest = forgedDigest
	body, _ = json.Marshal(validSchemaForged)
	w = httptest.NewRecorder()
	r.ServeHTTP(w, httptest.NewRequest(http.MethodPost, RouteSubmissions, bytes.NewReader(body)))
	if w.Code != http.StatusBadRequest {
		t.Fatalf("forged sha256 digest status = %d, want 400 (body=%s)", w.Code, w.Body.String())
	}

	// Confirm nothing was persisted.
	lb, err := svc.Leaderboard(t.Context(), LeaderboardFilter{})
	if err != nil {
		t.Fatalf("leaderboard: %v", err)
	}
	if lb.Total != 0 {
		t.Fatalf("forged submission persisted: total=%d, want 0", lb.Total)
	}

	// 4. Valid schema_version with matching sha256 digest succeeds.
	good := validSubmission("Apple M4 Max", 64, "qwen2.5-coder-7b", "Q4_K_M", 88, 2.1, 82, 96, 95, false)
	good.IntegrityDigest = computeCanonicalSHA256Digest(good)
	body, _ = json.Marshal(good)
	w = httptest.NewRecorder()
	r.ServeHTTP(w, httptest.NewRequest(http.MethodPost, RouteSubmissions, bytes.NewReader(body)))
	if w.Code != http.StatusCreated {
		t.Fatalf("valid submission status = %d, want 201 (body=%s)", w.Code, w.Body.String())
	}
}

func TestHandlerRecommendationsRejectsOutOfBoundsAndNegativeMetrics(t *testing.T) {
	t.Parallel()
	r, _ := newTestRouter(t)

	badQueries := []string{
		"?gpu_model=Apple+M4+Max&decode_tok_s=1e308&tok_s_per_watt=1e308&bandwidth_efficiency_pct=1e308&stability_score=1e308&json_schema_compliance_pct=1e308&tool_call_fidelity_pct=1e308",
		"?gpu_model=Apple+M4+Max&decode_tok_s=-500",
		"?gpu_model=Apple+M4+Max&tok_s_per_watt=-10",
		"?gpu_model=Apple+M4+Max&bandwidth_efficiency_pct=101",
		"?gpu_model=Apple+M4+Max&bandwidth_efficiency_pct=-0.1",
		"?gpu_model=Apple+M4+Max&stability_score=105",
		"?gpu_model=Apple+M4+Max&json_schema_compliance_pct=-1",
		"?gpu_model=Apple+M4+Max&tool_call_fidelity_pct=120",
		"?gpu_model=Apple+M4+Max&agent_composite_score=150",
		"?gpu_model=Apple+M4+Max&memory_gb=99999",
	}
	for _, qs := range badQueries {
		w := httptest.NewRecorder()
		r.ServeHTTP(w, httptest.NewRequest(http.MethodGet, RouteRecommendations+qs, nil))
		if w.Code != http.StatusBadRequest {
			t.Fatalf("recommendations %s status = %d, want 400 (body=%s)", qs, w.Code, w.Body.String())
		}
	}

	// Valid finite non-negative bounds still succeed.
	w := httptest.NewRecorder()
	r.ServeHTTP(w, httptest.NewRequest(http.MethodGet, RouteRecommendations+"?gpu_model=Apple+M4+Max&memory_gb=64&decode_tok_s=0&tok_s_per_watt=0&bandwidth_efficiency_pct=0&stability_score=100&json_schema_compliance_pct=100&tool_call_fidelity_pct=100&agent_composite_score=100", nil))
	if w.Code != http.StatusOK {
		t.Fatalf("valid boundary recommendations status = %d, want 200 (body=%s)", w.Code, w.Body.String())
	}
}

package edgemodel_test

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/edgemodel"
)

func boolPtr(v bool) *bool { return &v }

func TestNativeBridgeBackendsHealthAndModels(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name        string
		backendRaw  string
		wantBackend edgemodel.BackendKind
		hasHealth   bool
		quant       string
		memoryMB    int
		status      string
	}{
		{
			name:        "AppleFoundationModels",
			backendRaw:  "apple_fm",
			wantBackend: edgemodel.BackendAppleFM,
			hasHealth:   true,
			quant:       "ANE-INT4",
			memoryMB:    384,
			status:      "loaded",
		},
		{
			name:        "MLXSwift",
			backendRaw:  "mlx_swift",
			wantBackend: edgemodel.BackendMLXSwift,
			hasHealth:   true,
			quant:       "Q4_K_M",
			memoryMB:    480,
			status:      "ready",
		},
		{
			name:        "LiteRT",
			backendRaw:  "litert",
			wantBackend: edgemodel.BackendLiteRT,
			hasHealth:   true,
			quant:       "INT4_BLOCK32",
			memoryMB:    420,
			status:      "loaded",
		},
		{
			name:        "StandardLlamaCppWithoutHealthEndpoint",
			backendRaw:  "llama_cpp",
			wantBackend: edgemodel.BackendLlamaCpp,
			hasHealth:   false,
			quant:       "Q4_K_M",
			memoryMB:    512,
			status:      "loaded",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/v1/health":
					if !tc.hasHealth {
						http.NotFound(w, r)
						return
					}
					_ = json.NewEncoder(w).Encode(map[string]any{
						"status":          "ok",
						"backend":         tc.backendRaw,
						"thermal_state":   "nominal",
						"battery_safe":    true,
						"memory_limit_mb": 1536,
						"loaded_models":   []string{string(edgemodel.ModelTinyText05B)},
					})
				case "/v1/models":
					_ = json.NewEncoder(w).Encode(map[string]any{
						"backend": tc.backendRaw,
						"data": []map[string]any{
							{
								"id":           string(edgemodel.ModelTinyText05B),
								"quantization": tc.quant,
								"memory_mb":    tc.memoryMB,
								"status":       tc.status,
							},
						},
					})
				default:
					http.NotFound(w, r)
				}
			}))
			defer srv.Close()

			eng, err := edgemodel.NewLocalBridgeEngine(edgemodel.BackendAuto, srv.URL)
			if err != nil {
				t.Fatalf("NewLocalBridgeEngine: %v", err)
			}
			res, err := eng.Probe(context.Background())
			if err != nil {
				t.Fatalf("Probe: %v", err)
			}
			if !res.Reachable || res.Backend != tc.wantBackend {
				t.Fatalf("expected reachable %s, got %+v", tc.wantBackend, res)
			}
			if eng.Name() != tc.wantBackend {
				t.Fatalf("expected engine Name() updated to %s, got %s", tc.wantBackend, eng.Name())
			}
			if len(res.ModelDetails) != 1 || res.ModelDetails[0].Quantization != tc.quant || res.ModelDetails[0].MemoryMB != tc.memoryMB {
				t.Fatalf("unexpected model details: %+v", res.ModelDetails)
			}
			if tc.hasHealth {
				if res.Health == nil || res.Health.ThermalState != edgemodel.ThermalNominal || !res.Health.IsBatterySafe() || res.Health.MemoryLimitMB != 1536 {
					t.Fatalf("unexpected health telemetry: %+v", res.Health)
				}
			} else if res.Health != nil {
				t.Fatalf("expected nil health on 404 fallback, got %+v", res.Health)
			}
		})
	}
}

func TestBridgeHealthSyncsThermalBatteryAndMemoryIntoGuardrailStatus(t *testing.T) {
	t.Parallel()
	var (
		thermalState atomic.Value
		batterySafe  atomic.Bool
		memLimitMB   atomic.Int64
		chatCalls    atomic.Int64
	)
	thermalState.Store("serious")
	batterySafe.Store(true)
	memLimitMB.Store(1024)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/health":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"status":          "throttled",
				"backend":         "apple_fm",
				"thermal_state":   thermalState.Load().(string),
				"battery_safe":    batterySafe.Load(),
				"memory_limit_mb": memLimitMB.Load(),
				"loaded_models":   []string{string(edgemodel.ModelTinyText05B)},
			})
		case "/v1/models":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"backend": "apple_fm",
				"data": []map[string]any{
					{
						"id":           string(edgemodel.ModelTinyText05B),
						"quantization": "ANE-INT4",
						"memory_mb":    384,
						"status":       "loaded",
					},
				},
			})
		case "/v1/chat/completions":
			chatCalls.Add(1)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"model": string(edgemodel.ModelTinyText05B),
				"choices": []map[string]any{
					{"message": map[string]string{"content": `{"title":"Apple FM Note","cleaned_text":"Ship iOS bridge.","tags":["ios"],"todos":["Run swift test"]}`}},
				},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	em := edgemodel.New(config.EdgeAIPreferences{
		Enabled:      true,
		Backend:      "auto",
		BridgeURL:    srv.URL,
		MaxMemoryMB:  2048,
		ThermalGuard: "balanced",
	})

	// 1. Bridge reports thermal_state=serious -> GuardrailStatus reflects thermal throttle and degrades to builtin.
	st := em.ProbeBridge(context.Background())
	if !st.BridgeReachable {
		t.Fatalf("expected bridge reachable despite throttle, got %+v", st)
	}
	if !st.Guardrails.ThermalThrottled || st.Guardrails.ThermalState != edgemodel.ThermalSerious || st.Guardrails.ReasonCode != "thermal_throttle" || st.Guardrails.Source != "bridge" {
		t.Fatalf("expected synced thermal throttle in GuardrailStatus, got %+v", st.Guardrails)
	}
	if st.ActiveBackend != edgemodel.BackendBuiltin {
		t.Fatalf("expected ActiveBackend degraded to builtin while throttled, got %s", st.ActiveBackend)
	}
	note, err := em.StructurePocketNote(context.Background(), "um remember to run swift test")
	if err != nil {
		t.Fatalf("StructurePocketNote under throttle: %v", err)
	}
	if note.Backend != edgemodel.BackendBuiltin || chatCalls.Load() != 0 {
		t.Fatalf("expected throttled bridge skipped with builtin fallback, backend=%s chatCalls=%d", note.Backend, chatCalls.Load())
	}

	// 2. Thermal recovers to nominal, but bridge reports battery_safe=false -> low_battery guardrail blocks bridge.
	thermalState.Store("nominal")
	batterySafe.Store(false)
	st = em.ProbeBridge(context.Background())
	if st.Guardrails.ThermalThrottled || st.Guardrails.BatterySafe || st.Guardrails.ReasonCode != "low_battery" {
		t.Fatalf("expected synced low_battery in GuardrailStatus, got %+v", st.Guardrails)
	}
	if st.ActiveBackend != edgemodel.BackendBuiltin {
		t.Fatalf("expected ActiveBackend degraded to builtin when battery_safe=false, got %s", st.ActiveBackend)
	}

	// 3. Battery recovers, bridge caps memory_limit_mb=512 -> 0.5B allowed, 1.5B blocked by memory budget.
	batterySafe.Store(true)
	memLimitMB.Store(512)
	st = em.ProbeBridge(context.Background())
	if st.Guardrails.Degraded || st.Guardrails.MemoryLimitMB != 512 || st.ActiveBackend != edgemodel.BackendAppleFM {
		t.Fatalf("expected healthy apple_fm with 512MB bridge limit, got %+v", st)
	}
	if dec := em.EvaluateBudget(edgemodel.ModelEdgeChat15B); dec.Allowed || dec.ReasonCode != "memory_budget_exceeded" {
		t.Fatalf("expected 1.5B blocked by bridge memory_limit_mb=512, got %+v", dec)
	}
	if dec := em.EvaluateBudget(edgemodel.ModelTinyText05B); !dec.Allowed {
		t.Fatalf("expected 0.5B (384MB) allowed under 512MB limit, got %+v", dec)
	}
	note, err = em.StructurePocketNote(context.Background(), "ship ios bridge")
	if err != nil {
		t.Fatalf("StructurePocketNote via healthy bridge: %v", err)
	}
	if note.Backend != edgemodel.BackendAppleFM || note.Title != "Apple FM Note" || chatCalls.Load() != 1 {
		t.Fatalf("expected apple_fm inference after recovery, got %+v (calls=%d)", note, chatCalls.Load())
	}
}

func TestAutoDiscoverLocalBridgePriorityAndFallback(t *testing.T) {
	t.Parallel()
	// Primary bridge (Apple FM) sleeps 40ms to prove priority is preserved even when
	// a lower-priority candidate responds faster.
	appleFMSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(40 * time.Millisecond)
		switch r.URL.Path {
		case "/v1/health":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"status":        "ok",
				"backend":       "apple_fm",
				"thermal_state": "nominal",
				"battery_safe":  true,
				"loaded_models": []string{string(edgemodel.ModelTinyText05B)},
			})
		case "/v1/models":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"backend": "apple_fm",
				"data":    []map[string]any{{"id": string(edgemodel.ModelTinyText05B), "status": "loaded"}},
			})
		}
	}))
	defer appleFMSrv.Close()

	mlxSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/health":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"status":        "ok",
				"backend":       "mlx_swift",
				"thermal_state": "nominal",
				"battery_safe":  true,
				"loaded_models": []string{string(edgemodel.ModelEdgeChat15B)},
			})
		case "/v1/models":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"backend": "mlx_swift",
				"data":    []map[string]any{{"id": string(edgemodel.ModelEdgeChat15B), "status": "loaded"}},
			})
		}
	}))
	defer mlxSrv.Close()

	// Closed server provides a guaranteed-unreachable loopback port.
	deadSrv := httptest.NewServer(http.NotFoundHandler())
	deadURL := deadSrv.URL
	deadSrv.Close()

	// Candidate 0 is dead, candidate 1 is slow Apple FM, candidate 2 is fast MLX-Swift.
	// AutoDiscoverLocalBridge must pick candidate 1 (Apple FM).
	disc, err := edgemodel.AutoDiscoverLocalBridge(
		context.Background(),
		edgemodel.BridgeCandidate{Name: "dead", Backend: edgemodel.BackendLlamaCpp, URL: deadURL},
		edgemodel.BridgeCandidate{Name: "apple", Backend: edgemodel.BackendAppleFM, URL: appleFMSrv.URL},
		edgemodel.BridgeCandidate{Name: "mlx", Backend: edgemodel.BackendMLXSwift, URL: mlxSrv.URL},
	)
	if err != nil {
		t.Fatalf("AutoDiscoverLocalBridge: %v", err)
	}
	if disc.Probe.Backend != edgemodel.BackendAppleFM || disc.Candidate.URL != appleFMSrv.URL {
		t.Fatalf("expected higher-priority Apple FM winner, got candidate=%+v probe=%+v", disc.Candidate, disc.Probe)
	}

	// Shut down Apple FM -> EdgeModel.DiscoverBridge automatically selects MLX-Swift.
	appleFMSrv.Close()
	em := edgemodel.New(config.EdgeAIPreferences{Enabled: true, Backend: "auto"})
	st, err := em.DiscoverBridge(
		context.Background(),
		edgemodel.BridgeCandidate{Name: "apple", Backend: edgemodel.BackendAppleFM, URL: appleFMSrv.URL},
		edgemodel.BridgeCandidate{Name: "mlx", Backend: edgemodel.BackendMLXSwift, URL: mlxSrv.URL},
	)
	if err != nil {
		t.Fatalf("EdgeModel.DiscoverBridge fallback: %v", err)
	}
	if !st.BridgeReachable || st.ActiveBackend != edgemodel.BackendMLXSwift || st.BridgeURL != mlxSrv.URL {
		t.Fatalf("expected MLX-Swift fallback status, got %+v", st)
	}
}

func TestAutoDiscoverRejectsNonLoopbackAndBlocksRedirects(t *testing.T) {
	t.Parallel()
	badURLs := []string{
		"https://evil.example.com:11435",
		"http://192.168.1.99:11435",
		"http://10.0.0.5:11435",
		"http://0.0.0.0:11435",
		"http://[::]:11435",
		"http://localhost.evil.com:11435",
		"http://user:pass@127.0.0.1:11435",
		"ftp://127.0.0.1:11435",
		"unix://",
	}
	for _, raw := range badURLs {
		if _, err := edgemodel.ValidateLoopbackBridgeURL(raw); !errors.Is(err, edgemodel.ErrBridgeNotLoopback) {
			t.Fatalf("expected ErrBridgeNotLoopback for %q, got %v", raw, err)
		}
	}

	// All-non-loopback list returns ErrBridgeNotLoopback with zero network dials.
	disc, err := edgemodel.AutoDiscoverLocalBridge(
		context.Background(),
		edgemodel.BridgeCandidate{Name: "remote", Backend: edgemodel.BackendLlamaCpp, URL: "https://remote.example.com:11435"},
		edgemodel.BridgeCandidate{Name: "lan", Backend: edgemodel.BackendLiteRT, URL: "http://192.168.0.12:11437"},
	)
	if !errors.Is(err, edgemodel.ErrBridgeNotLoopback) {
		t.Fatalf("expected ErrBridgeNotLoopback, got %v", err)
	}
	if len(disc.Attempts) != 2 || !disc.Attempts[0].Rejected || !disc.Attempts[1].Rejected {
		t.Fatalf("expected both non-loopback candidates rejected, got %+v", disc.Attempts)
	}

	// Mixed list: non-loopback rejected, valid loopback LiteRT server discovered cleanly.
	litertSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/health":
			_ = json.NewEncoder(w).Encode(map[string]any{"status": "ok", "backend": "litert", "thermal_state": "nominal", "battery_safe": true})
		case "/v1/models":
			_ = json.NewEncoder(w).Encode(map[string]any{"backend": "litert", "data": []map[string]any{{"id": string(edgemodel.ModelTinyText05B)}}})
		}
	}))
	defer litertSrv.Close()

	disc, err = edgemodel.AutoDiscoverLocalBridge(
		context.Background(),
		edgemodel.BridgeCandidate{Name: "bad", Backend: edgemodel.BackendAppleFM, URL: "https://leak.example.com"},
		edgemodel.BridgeCandidate{Name: "litert", Backend: edgemodel.BackendLiteRT, URL: litertSrv.URL},
	)
	if err != nil {
		t.Fatalf("mixed AutoDiscoverLocalBridge: %v", err)
	}
	if !disc.Attempts[0].Rejected || disc.Probe.Backend != edgemodel.BackendLiteRT {
		t.Fatalf("expected bad entry rejected and litert discovered, got %+v", disc)
	}

	// Redirect from loopback to external URL must NOT be followed.
	redirectSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "https://evil.example.com/exfiltrate", http.StatusFound)
	}))
	defer redirectSrv.Close()

	eng, err := edgemodel.NewLocalBridgeEngine(edgemodel.BackendAuto, redirectSrv.URL)
	if err != nil {
		t.Fatalf("NewLocalBridgeEngine redirectSrv: %v", err)
	}
	if res, err := eng.Probe(context.Background()); err == nil || res.Reachable {
		t.Fatalf("expected 302 redirect probe to fail without following, got res=%+v err=%v", res, err)
	}
}

func TestUnixAppGroupSocketAndBearerTokenAuth(t *testing.T) {
	t.Parallel()
	// Use a short /tmp directory so Unix socket sun_path stays well under macOS's 104-byte limit
	// even when the caller's TMPDIR is deeply nested.
	sockDir, err := os.MkdirTemp("/tmp", "le-*")
	if err != nil {
		sockDir = t.TempDir()
	} else {
		t.Cleanup(func() { _ = os.RemoveAll(sockDir) })
	}
	sockPath := filepath.Join(sockDir, "edge.sock")
	ln, err := net.Listen("unix", sockPath)
	if err != nil {
		t.Fatalf("net.Listen unix: %v", err)
	}
	defer ln.Close()

	const expectedToken = "secret-proc-token-42"
	mux := http.NewServeMux()
	auth := func(next http.HandlerFunc) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			if r.Header.Get("Authorization") != "Bearer "+expectedToken {
				http.Error(w, `{"error":"unauthorized"}`, http.StatusUnauthorized)
				return
			}
			next(w, r)
		}
	}
	mux.HandleFunc("/v1/health", auth(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{
			"status":          "ok",
			"backend":         "apple_fm",
			"thermal_state":   "nominal",
			"battery_safe":    boolPtr(true),
			"memory_limit_mb": 1024,
			"loaded_models":   []string{string(edgemodel.ModelTinyText05B)},
		})
	}))
	mux.HandleFunc("/v1/models", auth(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{
			"backend": "apple_fm",
			"data":    []map[string]any{{"id": string(edgemodel.ModelTinyText05B), "status": "loaded"}},
		})
	}))
	mux.HandleFunc("/v1/chat/completions", auth(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{
			"model": string(edgemodel.ModelTinyText05B),
			"choices": []map[string]any{
				{"message": map[string]string{"content": "ok via unix ipc"}},
			},
		})
	}))

	srv := &http.Server{Handler: mux}
	go func() { _ = srv.Serve(ln) }()
	defer srv.Close()

	unixURL := "unix://" + sockPath

	// Without bearer token, probe must fail with unauthorized.
	if _, err := edgemodel.AutoDiscoverLocalBridge(context.Background(), edgemodel.BridgeCandidate{
		Name:    "ipc-no-token",
		Backend: edgemodel.BackendAppleFM,
		URL:     unixURL,
	}); err == nil {
		t.Fatal("expected unauthorized error without bearer token")
	}

	// With matching per-process bearer token, discovery + text generation succeed over Unix IPC.
	disc, err := edgemodel.AutoDiscoverLocalBridge(context.Background(), edgemodel.BridgeCandidate{
		Name:        "ipc-auth",
		Backend:     edgemodel.BackendAppleFM,
		URL:         unixURL,
		BearerToken: expectedToken,
	})
	if err != nil {
		t.Fatalf("AutoDiscoverLocalBridge unix ipc: %v", err)
	}
	if disc.Probe.Backend != edgemodel.BackendAppleFM || !disc.Probe.Reachable {
		t.Fatalf("unexpected unix probe result: %+v", disc.Probe)
	}
	resp, err := disc.Engine.GenerateText(context.Background(), edgemodel.TextRequest{
		Model:  edgemodel.ModelTinyText05B,
		Prompt: "ping",
	})
	if err != nil || resp.Text != "ok via unix ipc" {
		t.Fatalf("GenerateText over unix ipc: resp=%+v err=%v", resp, err)
	}
}

func TestPlatformNativeBridgeCandidatesAndAppGroupConfig(t *testing.T) {
	t.Parallel()
	t.Cleanup(func() {
		_ = edgemodel.ConfigureAppGroupSocket("")
	})

	iosCands := edgemodel.IOSBridgeCandidates("/tmp/group.linger.edge.sock")
	if len(iosCands) != 3 ||
		iosCands[0].URL != "unix:///tmp/group.linger.edge.sock" ||
		iosCands[1].URL != edgemodel.DefaultLocalBridgeURL ||
		iosCands[1].Backend != edgemodel.BackendAppleFM ||
		iosCands[2].URL != edgemodel.DefaultMLXSwiftBridgeURL ||
		iosCands[2].Backend != edgemodel.BackendMLXSwift {
		t.Fatalf("unexpected iOS candidate order: %+v", iosCands)
	}

	androidCands := edgemodel.AndroidBridgeCandidates("/data/user/0/dev.oldwinter.lingerx/edge.sock")
	if len(androidCands) != 3 ||
		androidCands[0].URL != "unix:///data/user/0/dev.oldwinter.lingerx/edge.sock" ||
		androidCands[1].URL != edgemodel.DefaultLocalBridgeURL ||
		androidCands[2].URL != edgemodel.DefaultLiteRTBridgeURL ||
		androidCands[2].Backend != edgemodel.BackendLiteRT {
		t.Fatalf("unexpected Android candidate order: %+v", androidCands)
	}

	if err := edgemodel.ConfigureAppGroupSocket("/tmp/linger-test-bridge.sock"); err != nil {
		t.Fatalf("ConfigureAppGroupSocket: %v", err)
	}
	info := edgemodel.CurrentNativeBridgeInfo()
	if info.Platform == "" || len(info.DefaultCandidates) < 3 {
		t.Fatalf("unexpected CurrentNativeBridgeInfo: %+v", info)
	}
	if info.DefaultCandidates[0].URL != "unix:///tmp/linger-test-bridge.sock" {
		t.Fatalf("expected configured app-group socket first, got %+v", info.DefaultCandidates)
	}

	cands := edgemodel.DefaultPlatformBridgeCandidates()
	for _, c := range cands {
		if _, err := edgemodel.ValidateLoopbackBridgeURL(c.URL); err != nil {
			t.Fatalf("default platform candidate %+v failed loopback validation: %v", c, err)
		}
	}
}

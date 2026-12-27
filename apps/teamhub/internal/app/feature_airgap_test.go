package app

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/imchannel"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/secretbox"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/urlpreview"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voicekey"
	api "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/netaddr"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

func TestLocalAirgapEndpointGuardsRemoteAndSyncsNodeServices(t *testing.T) {
	airgap.SetStateFilePath("")
	_, _ = airgap.SetEnabled(false, "test", false)
	airgap.ResetBlockedCount()
	t.Cleanup(func() {
		airgap.SetStateFilePath("")
		_, _ = airgap.SetEnabled(false, "test", false)
		airgap.ResetBlockedCount()
	})

	var nodeEnabled atomic.Bool
	var nodeSyncCalls atomic.Int32
	nodeSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer test-internal-token" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		if r.URL.Path == "/internal/v1/local/airgap" {
			if r.Method == http.MethodPut {
				var body struct {
					Enabled bool `json:"enabled"`
				}
				_ = json.NewDecoder(r.Body).Decode(&body)
				nodeEnabled.Store(body.Enabled)
				nodeSyncCalls.Add(1)
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"enabled":       nodeEnabled.Load(),
				"blocked_count": 2,
				"events":        []any{},
			})
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer nodeSrv.Close()

	home := t.TempDir()
	airgap.InitFromEnvOrFile(home)
	a := &App{
		cfg: config.Config{
			AirgapHome:                home,
			NodeServicesURL:           nodeSrv.URL,
			NodeServicesInternalToken: "test-internal-token",
		},
	}

	r := gin.New()
	r.Use(func(c *gin.Context) {
		c.Set("request_id", "test-request-id")
		c.Next()
	})
	r.GET("/v0/local/airgap", a.getLocalAirgapStatus)
	r.PUT("/v0/local/airgap", a.setLocalAirgapStatus)
	r.GET("/v0/local/runtime-modules", a.getLocalRuntimeModules)
	r.PUT("/v0/local/runtime-modules", a.setLocalRuntimeModules)

	// 1. Non-loopback caller (or Companion header) MUST receive 403 FORBIDDEN.
	remoteReq := httptest.NewRequest(http.MethodPut, "http://127.0.0.1:8080/v0/local/airgap", bytes.NewBufferString(`{"enabled":true}`))
	remoteReq.RemoteAddr = "192.168.1.50:5555"
	remoteRec := httptest.NewRecorder()
	r.ServeHTTP(remoteRec, remoteReq)
	if remoteRec.Code != http.StatusForbidden {
		t.Fatalf("remote PUT status = %d, want 403", remoteRec.Code)
	}
	if airgap.Enabled() {
		t.Fatal("remote caller must not enable Air-Gapped Mode")
	}

	// 2. Local loopback caller toggles Air-Gapped Mode ON -> syncs Node Services & persists.
	localReq := httptest.NewRequest(http.MethodPut, "http://127.0.0.1:8080/v0/local/airgap", bytes.NewBufferString(`{"enabled":true,"source":"cli"}`))
	localReq.RemoteAddr = "127.0.0.1:54321"
	localRec := httptest.NewRecorder()
	r.ServeHTTP(localRec, localReq)
	if localRec.Code != http.StatusOK {
		t.Fatalf("local PUT status = %d, body=%s", localRec.Code, localRec.Body.String())
	}
	var status api.AirgapStatus
	if err := json.Unmarshal(localRec.Body.Bytes(), &status); err != nil {
		t.Fatalf("decode AirgapStatus: %v", err)
	}
	if !status.Enabled || status.Enforcement.Teamhub != api.AirgapEnforcementStatusActive || status.Enforcement.NodeServices != api.AirgapEnforcementStatusActive {
		t.Fatalf("unexpected AirgapStatus: %+v", status)
	}
	if status.BlockedCount != 2 || nodeSyncCalls.Load() != 1 {
		t.Fatalf("expected node blocked count=2 and 1 sync call, got count=%d calls=%d", status.BlockedCount, nodeSyncCalls.Load())
	}

	// 3. Runtime modules toggle updates local paused state without DB mutation.
	modReq := httptest.NewRequest(http.MethodPut, "http://127.0.0.1:8080/v0/local/runtime-modules", bytes.NewBufferString(`{"disabled_ids":["routines-proactive"]}`))
	modReq.RemoteAddr = "127.0.0.1:54321"
	modRec := httptest.NewRecorder()
	r.ServeHTTP(modRec, modReq)
	if modRec.Code != http.StatusOK {
		t.Fatalf("runtime-modules PUT status = %d", modRec.Code)
	}
	if !a.runtimeModules.isDisabled("routines-proactive") {
		t.Fatal("expected routines-proactive to be marked disabled")
	}
}

func TestTeamHubAirgapZeroByteOutboundBlock(t *testing.T) {
	airgap.SetStateFilePath("")
	_, _ = airgap.SetEnabled(false, "test", false)
	airgap.ResetBlockedCount()
	networkactivity.Device.Clear("")
	t.Cleanup(func() {
		airgap.SetStateFilePath("")
		_, _ = airgap.SetEnabled(false, "test", false)
		airgap.ResetBlockedCount()
		networkactivity.Device.Clear("")
	})

	// Enable Air-Gapped Mode and verify TeamHub outbound clients (URL preview,
	// cloud voice-key checker, and default transport) refuse off-device hosts
	// with 0 bytes sent and record blocked_by_airgap events.
	if _, err := airgap.SetEnabled(true, "test", false); err != nil {
		t.Fatalf("enable airgap: %v", err)
	}

	prober := urlpreview.New()
	framing, err := prober.Probe(context.Background(), "https://example.com/article", "http")
	if err != nil || framing != urlpreview.Unknown {
		t.Fatalf("expected urlpreview.Probe to return Unknown with 0 network I/O under Air-Gapped Mode, got framing=%q err=%v", framing, err)
	}

	checker := voicekey.NewHTTPChecker()
	if err := checker.Check(context.Background(), voicekey.Soniox, "test-key"); err == nil {
		t.Fatal("expected cloud voicekey.Check to fail closed under Air-Gapped Mode")
	}

	events := networkactivity.Device.Snapshot("")
	foundAirgapBlock := false
	for _, ev := range events {
		if ev.Reason == networkactivity.ReasonBlockedByAirgap && ev.Sent == 0 && ev.Received == 0 {
			foundAirgapBlock = true
			break
		}
	}
	if !foundAirgapBlock {
		t.Fatalf("expected blocked_by_airgap 0-byte event in networkactivity.Device, got %+v", events)
	}
}

func TestLocalControlMiddlewareAuthAndHonestUnreachableAndFailureContract(t *testing.T) {
	airgap.SetStateFilePath("")
	_, _ = airgap.SetEnabled(false, "test", false)
	airgap.ResetBlockedCount()
	networkactivity.Device.Clear("")
	t.Cleanup(func() {
		airgap.SetStateFilePath("")
		_, _ = airgap.SetEnabled(false, "test", false)
		airgap.ResetBlockedCount()
		networkactivity.Device.Clear("")
	})

	a := &App{
		cfg: config.Config{
			TeamHubInternalToken: "desktop-local-control-secret",
			// Intentionally leave NodeServicesURL empty to prove honest "unreachable" reporting.
		},
	}

	r := gin.New()
	r.Use(func(c *gin.Context) {
		c.Set("request_id", "test-request-id")
		c.Next()
	})
	mw := a.requireLocalControlOrSession()
	r.GET("/v0/local/airgap", mw, a.getLocalAirgapStatus)
	r.PUT("/v0/local/airgap", mw, a.setLocalAirgapStatus)
	r.PUT("/v0/local/runtime-modules", mw, a.setLocalRuntimeModules)

	// 1. Remote caller with valid bearer token MUST still be rejected with 403.
	remoteReq := httptest.NewRequest(http.MethodPut, "http://127.0.0.1:8080/v0/local/airgap", bytes.NewBufferString(`{"enabled":true}`))
	remoteReq.RemoteAddr = "198.51.100.10:1234"
	remoteReq.Header.Set("Authorization", "Bearer desktop-local-control-secret")
	remoteRec := httptest.NewRecorder()
	r.ServeHTTP(remoteRec, remoteReq)
	if remoteRec.Code != http.StatusForbidden {
		t.Fatalf("remote caller status = %d, want 403", remoteRec.Code)
	}

	// 2. Loopback caller with NO cookie and NO bearer MUST be rejected with 401.
	unauthReq := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:8080/v0/local/airgap", nil)
	unauthReq.RemoteAddr = "127.0.0.1:54321"
	unauthRec := httptest.NewRecorder()
	r.ServeHTTP(unauthRec, unauthReq)
	if unauthRec.Code != http.StatusUnauthorized {
		t.Fatalf("unauthenticated loopback status = %d, want 401", unauthRec.Code)
	}

	// 3. Loopback Desktop caller with valid TeamHubInternalToken MUST succeed (200)
	// and honestly report node_services="unreachable" when NodeServicesURL is unset.
	authReq := httptest.NewRequest(http.MethodPut, "http://127.0.0.1:8080/v0/local/airgap", bytes.NewBufferString(`{"enabled":true,"source":"desktop"}`))
	authReq.RemoteAddr = "127.0.0.1:54321"
	authReq.Header.Set("Authorization", "Bearer desktop-local-control-secret")
	authRec := httptest.NewRecorder()
	r.ServeHTTP(authRec, authReq)
	if authRec.Code != http.StatusOK {
		t.Fatalf("authenticated Desktop PUT status = %d, body=%s", authRec.Code, authRec.Body.String())
	}
	var status api.AirgapStatus
	if err := json.Unmarshal(authRec.Body.Bytes(), &status); err != nil {
		t.Fatalf("decode AirgapStatus: %v", err)
	}
	if status.Enforcement.Teamhub != api.AirgapEnforcementStatusActive {
		t.Fatalf("teamhub enforcement = %q, want active", status.Enforcement.Teamhub)
	}
	if status.Enforcement.NodeServices != api.AirgapEnforcementStatusUnreachable {
		t.Fatalf("node_services enforcement = %q, want unreachable when unconfigured", status.Enforcement.NodeServices)
	}

	// 4. Desktop bearer auth also authorizes /v0/local/runtime-modules.
	modReq := httptest.NewRequest(http.MethodPut, "http://127.0.0.1:8080/v0/local/runtime-modules", bytes.NewBufferString(`{"disabled_ids":["external-connectors"]}`))
	modReq.RemoteAddr = "127.0.0.1:54321"
	modReq.Header.Set("Authorization", "Bearer desktop-local-control-secret")
	modRec := httptest.NewRecorder()
	r.ServeHTTP(modRec, modReq)
	if modRec.Code != http.StatusOK || !a.runtimeModules.isDisabled("external-connectors") {
		t.Fatalf("runtime-modules PUT status=%d disabled=%v", modRec.Code, a.runtimeModules.isDisabled("external-connectors"))
	}

	// 5. PublicRuntimeFailure contract accepts airgap_cloud_model_blocked (P0-7).
	rawFailure := json.RawMessage(`{"type":"failed","failure":{"code":"airgap_cloud_model_blocked","runtime_type":"claude","detail":"Air-Gapped Mode blocked cloud model"}}`)
	extracted := agentruntimestate.ExtractPublicRuntimeFailure(rawFailure)
	if extracted == nil || extracted.Code != airgap.FailureCodeCloudModelBlocked {
		t.Fatalf("ExtractPublicRuntimeFailure rejected airgap_cloud_model_blocked: %+v", extracted)
	}

	// 6. Blocked events written to both App ledger (urlpreview) and Device ledger surface cleanly.
	prober := urlpreview.NewWithLedger(&a.activity.ledger)
	_, _ = prober.Probe(context.Background(), "https://example.com/a", "http")
	airgap.RecordBlocked(nil, networkactivity.Scope{}, "model", "prompt", "api.openai.com")
	if a.activity.ledger.BlockedCount("", networkactivity.ReasonBlockedByAirgap) == 0 {
		t.Fatal("expected urlpreview blocked event in App ledger")
	}
	if networkactivity.Device.BlockedCount("", networkactivity.ReasonBlockedByAirgap) == 0 {
		t.Fatal("expected Device blocked event")
	}
}

func TestEnterpriseStrictAirgapBlocksDisableWithPolicyLocked(t *testing.T) {
	airgap.SetStateFilePath("")
	_, _ = airgap.SetEnabled(true, "enterprise-test", false)
	t.Cleanup(func() {
		airgap.SetStateFilePath("")
		_, _ = airgap.SetEnabled(false, "test", false)
	})

	a := &App{
		cfg: config.Config{
			Enterprise: config.EnterpriseConfig{
				Mode:         true,
				StrictAirgap: true,
			},
		},
	}

	r := gin.New()
	r.Use(func(c *gin.Context) {
		c.Set("request_id", "test-request-id")
		c.Next()
	})
	r.PUT("/v0/local/airgap", a.setLocalAirgapStatus)

	req := httptest.NewRequest(http.MethodPut, "http://127.0.0.1:8080/v0/local/airgap", bytes.NewBufferString(`{"enabled":false,"source":"topbar"}`))
	req.RemoteAddr = "127.0.0.1:54321"
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, req)

	if rec.Code != http.StatusForbidden {
		t.Fatalf("disable under enterprise strict_airgap status = %d, want 403; body=%s", rec.Code, rec.Body.String())
	}
	var env struct {
		Error struct {
			Code string `json:"code"`
		} `json:"error"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &env); err != nil {
		t.Fatalf("decode error envelope: %v", err)
	}
	if env.Error.Code != "POLICY_LOCKED" {
		t.Fatalf("error code = %q, want POLICY_LOCKED", env.Error.Code)
	}
	if !airgap.Enabled() {
		t.Fatal("airgap mode must remain enabled after POLICY_LOCKED rejection")
	}
}

func TestLocalAirgapReconcilesNodeDriftAndRetriesUnreachablePut(t *testing.T) {
	airgap.SetStateFilePath("")
	_, _ = airgap.SetEnabled(false, "test", false)
	t.Cleanup(func() {
		airgap.SetStateFilePath("")
		_, _ = airgap.SetEnabled(false, "test", false)
	})

	var putAttempts atomic.Int32
	var nodeEnabled atomic.Bool
	nodeSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/internal/v1/local/airgap" {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		if r.Method == http.MethodPut {
			attempt := putAttempts.Add(1)
			if attempt == 1 {
				// Simulate transient Node unavailability during the first PUT.
				w.WriteHeader(http.StatusServiceUnavailable)
				return
			}
			var body struct {
				Enabled bool `json:"enabled"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			nodeEnabled.Store(body.Enabled)
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"enabled":       nodeEnabled.Load(),
			"blocked_count": 0,
			"events":        []any{},
		})
	}))
	defer nodeSrv.Close()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	a := &App{
		streamsDone: ctx,
		cfg: config.Config{
			NodeServicesURL:           nodeSrv.URL,
			NodeServicesInternalToken: "test-token",
		},
	}

	r := gin.New()
	r.Use(func(c *gin.Context) {
		c.Set("request_id", "test-req")
		c.Next()
	})
	r.GET("/v0/local/airgap", a.getLocalAirgapStatus)
	r.PUT("/v0/local/airgap", a.setLocalAirgapStatus)

	// 1. Toggle ON while Node returns 503 on first attempt -> background retry converges Node.
	putReq := httptest.NewRequest(http.MethodPut, "http://127.0.0.1:8080/v0/local/airgap", bytes.NewBufferString(`{"enabled":true,"source":"ui"}`))
	putReq.RemoteAddr = "127.0.0.1:54321"
	putRec := httptest.NewRecorder()
	r.ServeHTTP(putRec, putReq)
	if putRec.Code != http.StatusOK {
		t.Fatalf("PUT status = %d", putRec.Code)
	}

	// Wait briefly for the 200ms background retry to succeed.
	deadline := make(chan struct{})
	go func() {
		defer close(deadline)
		for range 50 {
			if nodeEnabled.Load() {
				return
			}
			select {
			case <-ctx.Done():
				return
			default:
			}
			// Small yield until retry fires.
			req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:8080/v0/local/airgap", nil)
			req.RemoteAddr = "127.0.0.1:54321"
			rec := httptest.NewRecorder()
			r.ServeHTTP(rec, req)
			if nodeEnabled.Load() {
				return
			}
		}
	}()
	<-deadline
	if !nodeEnabled.Load() {
		t.Fatalf("expected Node Services airgap state to converge to true after initial failure (putAttempts=%d)", putAttempts.Load())
	}
}

type airgapHeaderTestStore struct {
	imchannel.Store
	listErr  error
	onList   func()
	bindings map[string]store.ImChannelBinding
}

func (s *airgapHeaderTestStore) ListEnabledIMChannelBindings(_ context.Context) ([]store.ListEnabledIMChannelBindingsRow, error) {
	if s.onList != nil {
		s.onList()
	}
	if s.listErr != nil {
		return nil, s.listErr
	}
	return nil, nil
}

func (s *airgapHeaderTestStore) GetIMChannelBindingByID(_ context.Context, id string) (store.ImChannelBinding, error) {
	if b, ok := s.bindings[id]; ok {
		return b, nil
	}
	return store.ImChannelBinding{}, pgx.ErrNoRows
}

func TestAirgapGenerationMonotonicAndInternalIMChannelsHeadersPostDB(t *testing.T) {
	airgap.SetStateFilePath("")
	snap0, _ := airgap.SetEnabled(false, "test", false)
	t.Cleanup(func() {
		airgap.SetStateFilePath("")
		_, _ = airgap.SetEnabled(false, "test", false)
	})

	var lastNodeGen atomic.Uint64
	var lastNodeInstance atomic.Value
	nodeSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/internal/v1/local/airgap" && r.Method == http.MethodPut {
			var body struct {
				Enabled    bool   `json:"enabled"`
				Generation uint64 `json:"generation"`
				InstanceID string `json:"instance_id"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			lastNodeGen.Store(body.Generation)
			lastNodeInstance.Store(body.InstanceID)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"enabled":       body.Enabled,
				"blocked_count": 0,
				"events":        []any{},
			})
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer nodeSrv.Close()

	box, err := secretbox.New(base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{0x42}, 32)))
	if err != nil {
		t.Fatalf("secretbox.New: %v", err)
	}
	testStore := &airgapHeaderTestStore{
		bindings: map[string]store.ImChannelBinding{
			"imc_active_1": {ID: "imc_active_1", Provider: "telegram", Enabled: true},
		},
	}
	imSvc := imchannel.New(testStore, nil, nil, box, nil, nil)
	a := &App{
		logger: slog.Default(),
		cfg: config.Config{
			NodeServicesURL:           nodeSrv.URL,
			NodeServicesInternalToken: "test-token",
		},
		imChannels: imSvc,
	}

	r := gin.New()
	r.Use(func(c *gin.Context) {
		c.Set("request_id", "test-req")
		c.Next()
	})
	r.PUT("/v0/local/airgap", a.setLocalAirgapStatus)
	r.GET("/internal/v1/channels/bindings", a.listInternalIMChannelBindings)
	r.GET("/internal/v1/channels/bindings/:bindingId/active", a.getInternalIMChannelBindingActive)

	// 1. Toggling airgap ON via PUT /v0/local/airgap advances generation and forwards it to Node.
	putReq := httptest.NewRequest(http.MethodPut, "http://127.0.0.1:8080/v0/local/airgap", bytes.NewBufferString(`{"enabled":true,"source":"ui"}`))
	putReq.RemoteAddr = "127.0.0.1:54321"
	putRec := httptest.NewRecorder()
	r.ServeHTTP(putRec, putReq)
	if putRec.Code != http.StatusOK {
		t.Fatalf("PUT airgap status = %d", putRec.Code)
	}
	if lastNodeGen.Load() <= snap0.Generation {
		t.Fatalf("expected strictly advancing generation pushed to Node: before=%d pushed=%d", snap0.Generation, lastNodeGen.Load())
	}
	if gotInst, _ := lastNodeInstance.Load().(string); gotInst != airgap.InstanceID() || gotInst == "" {
		t.Fatalf("PUT airgap instance_id = %q, want %q", gotInst, airgap.InstanceID())
	}

	// 2. Flip airgap OFF, then enable airgap MID-DB-QUERY inside listInternalIMChannelBindings.
	// The handler MUST read airgap.Snapshot() AFTER DB lookup so the header reflects the newer true+generation.
	_, _ = airgap.SetEnabled(false, "test", false)
	var midFlipGen uint64
	testStore.onList = func() {
		flipped, _ := airgap.SetEnabled(true, "mid-query-flip", false)
		midFlipGen = flipped.Generation
	}
	listReq := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:8080/internal/v1/channels/bindings", nil)
	listRec := httptest.NewRecorder()
	r.ServeHTTP(listRec, listReq)
	if listRec.Code != http.StatusOK {
		t.Fatalf("list bindings status = %d", listRec.Code)
	}
	if got := listRec.Header().Get("X-Linger-Airgap-Enabled"); got != "true" {
		t.Fatalf("X-Linger-Airgap-Enabled = %q, want true (post-DB authoritative snapshot)", got)
	}
	if got := listRec.Header().Get("X-Linger-Airgap-Generation"); got != strconv.FormatUint(midFlipGen, 10) {
		t.Fatalf("X-Linger-Airgap-Generation = %q, want %d", got, midFlipGen)
	}
	if got := listRec.Header().Get("X-Linger-Airgap-Instance"); got != airgap.InstanceID() {
		t.Fatalf("X-Linger-Airgap-Instance = %q, want %q", got, airgap.InstanceID())
	}
	if got := listRec.Header().Get("X-Linger-Channels-Instance"); got != imSvc.InstanceID() || got == "" {
		t.Fatalf("X-Linger-Channels-Instance = %q, want %q", got, imSvc.InstanceID())
	}

	// 3. When DB errors (500), handler MUST NOT emit X-Linger-Airgap-Enabled headers.
	testStore.onList = nil
	testStore.listErr = errors.New("db unavailable")
	errRec := httptest.NewRecorder()
	r.ServeHTTP(errRec, httptest.NewRequest(http.MethodGet, "http://127.0.0.1:8080/internal/v1/channels/bindings", nil))
	if errRec.Code != http.StatusInternalServerError {
		t.Fatalf("expected 500 on DB error, got %d", errRec.Code)
	}
	if got := errRec.Header().Get("X-Linger-Airgap-Enabled"); got != "" || errRec.Header().Get("X-Linger-Airgap-Instance") != "" {
		t.Fatalf("500 response must not emit X-Linger-Airgap-* headers, got enabled=%q instance=%q", got, errRec.Header().Get("X-Linger-Airgap-Instance"))
	}
	testStore.listErr = nil

	// 4. Active binding endpoint returns 200 with headers for active binding and 404 for unknown binding.
	activeRec := httptest.NewRecorder()
	r.ServeHTTP(activeRec, httptest.NewRequest(http.MethodGet, "http://127.0.0.1:8080/internal/v1/channels/bindings/imc_active_1/active", nil))
	if activeRec.Code != http.StatusOK {
		t.Fatalf("active check status = %d, want 200; body=%s", activeRec.Code, activeRec.Body.String())
	}
	if activeRec.Header().Get("X-Linger-Airgap-Enabled") != "true" ||
		activeRec.Header().Get("X-Linger-Airgap-Generation") == "" ||
		activeRec.Header().Get("X-Linger-Airgap-Instance") != airgap.InstanceID() ||
		activeRec.Header().Get("X-Linger-Channels-Instance") != imSvc.InstanceID() {
		t.Fatalf("missing airgap/channels instance headers on active endpoint: %+v", activeRec.Header())
	}
	missingRec := httptest.NewRecorder()
	r.ServeHTTP(missingRec, httptest.NewRequest(http.MethodGet, "http://127.0.0.1:8080/internal/v1/channels/bindings/imc_revoked/active", nil))
	if missingRec.Code != http.StatusNotFound {
		t.Fatalf("revoked active check status = %d, want 404", missingRec.Code)
	}

	// 5. ErrRevokeSyncPending maps to HTTP 503 CHANNEL_REVOKE_PENDING (never fake 200/204).
	revokeErrRec := httptest.NewRecorder()
	r.POST("/test-revoke-err", func(c *gin.Context) {
		a.writeIMChannelError(c, "disconnect IM channel", imchannel.ErrRevokeSyncPending)
	})
	r.ServeHTTP(revokeErrRec, httptest.NewRequest(http.MethodPost, "http://127.0.0.1:8080/test-revoke-err", nil))
	if revokeErrRec.Code != http.StatusServiceUnavailable {
		t.Fatalf("ErrRevokeSyncPending status = %d, want 503", revokeErrRec.Code)
	}
	if !bytes.Contains(revokeErrRec.Body.Bytes(), []byte("CHANNEL_REVOKE_PENDING")) {
		t.Fatalf("expected CHANNEL_REVOKE_PENDING in response body, got %s", revokeErrRec.Body.String())
	}

	// 6. ErrStaleCardState maps to HTTP 409 CONFLICT (monotonic CAS guard).
	staleErrRec := httptest.NewRecorder()
	r.POST("/test-stale-card-err", func(c *gin.Context) {
		a.writeIMChannelError(c, "report IM channel status", imchannel.ErrStaleCardState)
	})
	r.ServeHTTP(staleErrRec, httptest.NewRequest(http.MethodPost, "http://127.0.0.1:8080/test-stale-card-err", nil))
	if staleErrRec.Code != http.StatusConflict {
		t.Fatalf("ErrStaleCardState status = %d, want 409", staleErrRec.Code)
	}
	if !bytes.Contains(staleErrRec.Body.Bytes(), []byte("CONFLICT")) {
		t.Fatalf("expected CONFLICT in response body, got %s", staleErrRec.Body.String())
	}
}

func TestNodeServicesLoopbackClientReusesSingletonTransportAndConnection(t *testing.T) {
	airgap.SetStateFilePath("")
	_, _ = airgap.SetEnabled(false, "test", false)
	airgap.ResetBlockedCount()
	networkactivity.Device.Clear("")
	t.Cleanup(func() {
		airgap.SetStateFilePath("")
		_, _ = airgap.SetEnabled(false, "test", false)
		airgap.ResetBlockedCount()
		networkactivity.Device.Clear("")
	})

	var newConns atomic.Int64
	var reqCount atomic.Int64
	nodeSrv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/internal/v1/local/airgap" && r.Method == http.MethodGet:
			reqCount.Add(1)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"enabled":       false,
				"blocked_count": 0,
				"events":        []any{},
			})
		case r.URL.Path == "/internal/v1/local/runtime-modules" && r.Method == http.MethodPut:
			reqCount.Add(1)
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true})
		case r.URL.Path == "/internal/v1/local/airgap/clear" && r.Method == http.MethodPost:
			reqCount.Add(1)
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	nodeSrv.Config.ConnState = func(_ net.Conn, state http.ConnState) {
		if state == http.StateNew {
			newConns.Add(1)
		}
	}
	nodeSrv.Start()
	defer nodeSrv.Close()

	a := &App{
		cfg: config.Config{
			NodeServicesURL:           nodeSrv.URL,
			NodeServicesInternalToken: "test-internal-token",
		},
	}
	defer a.closeNodeServicesLoopbackClient()

	firstClient := a.nodeServicesLoopbackClient()
	if firstClient == nil {
		t.Fatal("nodeServicesLoopbackClient returned nil")
	}
	firstTransport, ok := firstClient.Transport.(*http.Transport)
	if !ok || firstTransport == nil {
		t.Fatalf("expected *http.Transport, got %T", firstClient.Transport)
	}
	if firstTransport.MaxIdleConnsPerHost != nodeServicesLoopbackMaxIdlePerHost {
		t.Fatalf("MaxIdleConnsPerHost = %d, want %d", firstTransport.MaxIdleConnsPerHost, nodeServicesLoopbackMaxIdlePerHost)
	}
	if firstTransport.IdleConnTimeout != nodeServicesLoopbackIdleConnTimeout {
		t.Fatalf("IdleConnTimeout = %v, want %v", firstTransport.IdleConnTimeout, nodeServicesLoopbackIdleConnTimeout)
	}

	// Verify PolicyLoopbackOnly rejects non-loopback targets without dialing off-device.
	nonLoopbackReq, err := http.NewRequestWithContext(context.Background(), http.MethodGet, "http://198.51.100.1:80/probe", nil)
	if err != nil {
		t.Fatalf("build non-loopback request: %v", err)
	}
	if resp, err := firstClient.Do(nonLoopbackReq); err == nil {
		_ = resp.Body.Close()
		t.Fatal("expected PolicyLoopbackOnly to reject non-loopback IP")
	} else if !errors.Is(err, netaddr.ErrNonLoopbackIP) && !errors.Is(err, netaddr.ErrDisallowedIP) {
		t.Fatalf("expected ErrNonLoopbackIP or ErrDisallowedIP, got %v", err)
	}

	// Concurrent calls must all observe the exact same singleton client & transport.
	var wg sync.WaitGroup
	for range 16 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for range 10 {
				got := a.nodeServicesLoopbackClient()
				if got != firstClient || got.Transport != firstTransport {
					t.Errorf("expected singleton loopback client/transport reuse")
				}
			}
		}()
	}
	wg.Wait()

	// 100 consecutive GET /v0/local/network-activity polls plus runtime-modules
	// sync and clear must all reuse the single keep-alive loopback TCP socket.
	r := gin.New()
	r.Use(func(c *gin.Context) {
		c.Set("request_id", "test-req")
		c.Set(principalKey, principal{Session: store.GetActiveSessionRow{AccountID: "acct-1"}})
		c.Next()
	})
	r.GET("/v0/local/network-activity", a.networkActivity)

	for i := range 100 {
		req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:8080/v0/local/network-activity", nil)
		req.RemoteAddr = "127.0.0.1:54321"
		rec := httptest.NewRecorder()
		r.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("poll %d status = %d, want 200; body=%s", i, rec.Code, rec.Body.String())
		}
	}
	a.syncNodeServicesRuntimeModules(context.Background(), []string{"routines-proactive"})
	a.clearNodeServicesAirgapEvents(context.Background())

	if got := reqCount.Load(); got != 102 {
		t.Fatalf("upstream requests = %d, want 102", got)
	}
	if got := newConns.Load(); got != 1 {
		t.Fatalf("new loopback TCP connections across 102 requests = %d, want 1", got)
	}
}

func TestSyncNodeServicesAirgapSingleflightCoalescesAndInvalidatesOnMutation(t *testing.T) {
	airgap.SetStateFilePath("")
	_, _ = airgap.SetEnabled(false, "test", false)
	t.Cleanup(func() {
		airgap.SetStateFilePath("")
		_, _ = airgap.SetEnabled(false, "test", false)
	})

	var (
		mu             sync.Mutex
		enabled        bool
		events         = []networkactivity.Event{{ID: "node-ev-1", Room: "room-a", State: "blocked", Reason: networkactivity.ReasonBlockedByAirgap}}
		getHits        atomic.Int64
		gateFirstGet   atomic.Bool
		firstGetInside = make(chan struct{})
		releaseGet     = make(chan struct{})
		closeInside    sync.Once
	)
	gateFirstGet.Store(true)

	nodeSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/internal/v1/local/airgap" && r.Method == http.MethodGet:
			getHits.Add(1)
			if gateFirstGet.Load() {
				closeInside.Do(func() { close(firstGetInside) })
				<-releaseGet
			}
			mu.Lock()
			reply := map[string]any{
				"enabled":       enabled,
				"blocked_count": int64(len(events)),
				"events":        events,
			}
			mu.Unlock()
			_ = json.NewEncoder(w).Encode(reply)
		case r.URL.Path == "/internal/v1/local/airgap" && r.Method == http.MethodPut:
			var body struct {
				Enabled bool `json:"enabled"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			mu.Lock()
			enabled = body.Enabled
			reply := map[string]any{
				"enabled":       enabled,
				"blocked_count": int64(len(events)),
				"events":        events,
			}
			mu.Unlock()
			_ = json.NewEncoder(w).Encode(reply)
		case r.URL.Path == "/internal/v1/local/airgap/clear" && r.Method == http.MethodPost:
			mu.Lock()
			events = nil
			mu.Unlock()
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer nodeSrv.Close()

	a := &App{
		cfg: config.Config{
			NodeServicesURL:           nodeSrv.URL,
			NodeServicesInternalToken: "test-token",
		},
	}
	defer a.closeNodeServicesLoopbackClient()

	// 1. Leader cancels while 15 peers wait on the same singleflight GET:
	//    upstream sees 1 GET, leader returns Unreachable, all 15 peers succeed
	//    with independent event slices.
	const peers = 15
	leaderCtx, cancelLeader := context.WithCancel(context.Background())
	leaderDone := make(chan api.AirgapEnforcementStatus, 1)
	go func() {
		status, _, _ := a.syncNodeServicesAirgap(leaderCtx, http.MethodGet, nil)
		leaderDone <- status
	}()
	<-firstGetInside

	var wg sync.WaitGroup
	peerStatuses := make([]api.AirgapEnforcementStatus, peers)
	peerEvents := make([][]networkactivity.Event, peers)
	for i := range peers {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			st, _, evs := a.syncNodeServicesAirgap(context.Background(), http.MethodGet, nil)
			peerStatuses[idx] = st
			peerEvents[idx] = evs
			// Mutating caller-owned slice must not race with peers.
			if len(evs) > 0 {
				evs[0].Target = "mutated-by-caller"
			}
		}(i)
	}
	// Give peers a brief window to join the singleflight group before cancelling leader.
	time.Sleep(15 * time.Millisecond)
	cancelLeader()
	if got := <-leaderDone; got != api.AirgapEnforcementStatusUnreachable {
		t.Fatalf("canceled leader status = %q, want unreachable", got)
	}
	gateFirstGet.Store(false)
	close(releaseGet)
	wg.Wait()

	if hits := getHits.Load(); hits != 1 {
		t.Fatalf("coalesced GET hits = %d, want 1", hits)
	}
	for i := range peers {
		if peerStatuses[i] != api.AirgapEnforcementStatusInactive {
			t.Fatalf("peer %d status = %q, want inactive", i, peerStatuses[i])
		}
		if len(peerEvents[i]) != 1 || peerEvents[i][0].ID != "node-ev-1" {
			t.Fatalf("peer %d events = %+v, want [node-ev-1]", i, peerEvents[i])
		}
	}

	// 2. PUT mutation immediately reflects in the next GET.
	st, _, _ := a.syncNodeServicesAirgap(context.Background(), http.MethodPut, map[string]any{"enabled": true})
	if st != api.AirgapEnforcementStatusActive {
		t.Fatalf("PUT status = %q, want active", st)
	}
	st, blocked, evs := a.syncNodeServicesAirgap(context.Background(), http.MethodGet, nil)
	if st != api.AirgapEnforcementStatusActive || blocked != 1 || len(evs) != 1 {
		t.Fatalf("post-PUT GET = (%q, %d, %d), want (active, 1, 1)", st, blocked, len(evs))
	}

	// 3. Clear mutation immediately reflects in the next GET.
	a.clearNodeServicesAirgapEvents(context.Background())
	st, blocked, evs = a.syncNodeServicesAirgap(context.Background(), http.MethodGet, nil)
	if st != api.AirgapEnforcementStatusActive || blocked != 0 || len(evs) != 0 {
		t.Fatalf("post-clear GET = (%q, %d, %d), want (active, 0, 0)", st, blocked, len(evs))
	}
}

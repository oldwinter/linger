package app

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"crypto/tls"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/gorilla/websocket"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/proactive"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
	api "github.com/simplexai-labs/linger/contracts-go/nodeservicesinternal"
	agentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
	"github.com/simplexai-labs/linger/contracts-go/teamhubinternal"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestSignHerdrCoreAttachTokenMatchesNodeServicesFormat(t *testing.T) {
	claims := HerdrCoreAttachTokenClaims{
		V:            1,
		SessionID:    "hcs_123",
		ComputerID:   "comp-1",
		TenantID:     "tenant-1",
		OwnerActorID: "actor-1",
		Address:      "vps/t7",
		Cols:         120,
		Rows:         36,
		Observe:      true,
		History:      200,
		Resumed:      true,
		Exp:          1732670460,
	}
	token, err := SignHerdrCoreAttachToken(claims, "shared-secret")
	if err != nil {
		t.Fatal(err)
	}
	payload, sig, ok := strings.Cut(token, ".")
	if !ok || payload == "" || sig == "" {
		t.Fatalf("unexpected token format: %q", token)
	}
	mac := hmac.New(sha256.New, []byte("shared-secret"))
	mac.Write([]byte("herdr-core-attach-v1\n" + payload))
	wantSig := base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
	if sig != wantSig {
		t.Fatalf("signature mismatch: got %q want %q", sig, wantSig)
	}
	decodedBytes, err := base64.RawURLEncoding.DecodeString(payload)
	if err != nil {
		t.Fatal(err)
	}
	var decoded HerdrCoreAttachTokenClaims
	if err := json.Unmarshal(decodedBytes, &decoded); err != nil {
		t.Fatal(err)
	}
	if decoded != claims {
		t.Fatalf("decoded=%+v want=%+v", decoded, claims)
	}
}

func TestHerdrCoreQuestionSupportsKeysAndTextOptions(t *testing.T) {
	keys := []string{"y", "Enter"}
	q, optionKeys, ok := herdrCoreQuestion(agentapi.AgentHerdrCoreAskRequest{
		Address:  "vps/t7",
		Turn:     4,
		StatusMs: 1732670400000,
		Question: "Approve deploy?",
		Options: []agentapi.HerdrCoreAskOption{
			{Label: "Approve", Keys: &keys},
			{Label: "Abort"},
		},
	})
	if !ok {
		t.Fatal("expected valid question")
	}
	if len(q.Questions) != 1 || len(q.Questions[0].Options) != 2 {
		t.Fatalf("questions=%+v", q.Questions)
	}
	if !slices.Equal(optionKeys["choice_1"], []string{"y", "Enter"}) {
		t.Fatalf("optionKeys=%+v", optionKeys)
	}
	if _, has := optionKeys["choice_2"]; has {
		t.Fatalf("choice_2 should not have optionKeys: %+v", optionKeys)
	}

	badKeys := []string{"y\n"}
	if _, _, ok := herdrCoreQuestion(agentapi.AgentHerdrCoreAskRequest{
		Address:  "t7",
		Turn:     1,
		StatusMs: 1,
		Question: "Bad?",
		Options:  []agentapi.HerdrCoreAskOption{{Label: "Bad", Keys: &badKeys}},
	}); ok {
		t.Fatal("expected control character key to be rejected")
	}
}

func TestFilterHerdrCoreTerminalsResult(t *testing.T) {
	raw := map[string]any{
		"terminals": []any{
			map[string]any{
				"address": "t1",
				"machine": "",
				"state":   "live",
				"status":  map[string]any{"state": "blocked"},
				"labels":  map[string]any{proactive.HerdrCoreLabelRoom: "room-1", proactive.HerdrCoreLabelWorkItem: "wi-1"},
			},
			map[string]any{
				"address": "vps/t2",
				"machine": "vps",
				"state":   "live",
				"status":  map[string]any{"state": "working"},
				"labels":  map[string]any{proactive.HerdrCoreLabelRoom: "room-2"},
			},
		},
		"machines": []any{},
	}
	machine := "vps"
	roomID := "room-2"
	status := "working"
	filtered := filterHerdrCoreTerminalsResult(raw, httpapi.ListHerdrCoreTerminalsParams{
		Machine: &machine,
		RoomId:  &roomID,
		Status:  &status,
	})
	terminals := filtered["terminals"].([]any)
	if len(terminals) != 1 || terminals[0].(map[string]any)["address"] != "vps/t2" {
		t.Fatalf("filtered terminals=%+v", terminals)
	}
}

func TestHerdrCoreOpCacheIdempotencyAndConflict(t *testing.T) {
	cache := newHerdrCoreOpCache()
	now := time.Now()
	hashA := sha256.Sum256([]byte("req-a"))
	hashB := sha256.Sum256([]byte("req-b"))
	want := agentapi.AgentHerdrCoreCallResponse{
		ComputerId: "comp-1",
		ToolName:   agentapi.Run,
		Result:     map[string]any{"address": "t9"},
	}
	cache.store("agent-1:op-1", hashA, want, now)

	got, found, conflict := cache.lookup("agent-1:op-1", hashA, now.Add(time.Second))
	if !found || conflict || got.ComputerId != "comp-1" || got.Result["address"] != "t9" {
		t.Fatalf("replay failed: got=%+v found=%v conflict=%v", got, found, conflict)
	}
	if _, found, conflict := cache.lookup("agent-1:op-1", hashB, now.Add(time.Second)); !found || !conflict {
		t.Fatalf("expected conflict on mismatched payload: found=%v conflict=%v", found, conflict)
	}
}

type fakeHerdrCoreTools struct {
	roomagent.LocalComputerManagement
	last api.LocalComputerToolCall
	err  error
}

func (f *fakeHerdrCoreTools) CallLocalComputerTool(_ context.Context, call api.LocalComputerToolCall) (map[string]any, error) {
	f.last = call
	if f.err != nil {
		return nil, f.err
	}
	return map[string]any{"status": "ok"}, nil
}

func TestDeliverHerdrCoreAnswerDispatchesKeysOrText(t *testing.T) {
	fake := &fakeHerdrCoreTools{}
	application := &App{localComputers: fake}

	status := application.deliverHerdrCoreAnswer(t.Context(), typedcard.HerdrCoreDelivery{
		TenantID:          "tenant-1",
		OwnerActorID:      "actor-1",
		AgentManagementID: "agent-1",
		Target: typedcard.HerdrCoreAnswerTarget{
			ComputerID: "comp-1",
			Address:    "vps/t7",
			Turn:       4,
			StatusMs:   1000,
		},
		Keys: []string{"y", "Enter"},
	})
	if status != typedcard.HerdrCoreAnswerSent {
		t.Fatalf("status=%q", status)
	}
	if fake.last.Server != api.HerdrCore || fake.last.ToolName != "answer" ||
		fake.last.Arguments["address"] != "vps/t7" ||
		!slices.Equal(fake.last.Arguments["keys"].([]string), []string{"y", "Enter"}) {
		t.Fatalf("unexpected call=%+v", fake.last)
	}

	fake.err = &roomagent.LocalComputerToolError{Code: "terminal_not_blocked", Message: "moved on"}
	status = application.deliverHerdrCoreAnswer(t.Context(), typedcard.HerdrCoreDelivery{
		TenantID:          "tenant-1",
		OwnerActorID:      "actor-1",
		AgentManagementID: "agent-1",
		Target:            typedcard.HerdrCoreAnswerTarget{ComputerID: "comp-1", Address: "t7", Turn: 4, StatusMs: 1000},
		Text:              "continue",
	})
	if status != typedcard.HerdrCoreAnswerNotBlocked || fake.last.Arguments["text"] != "continue" {
		t.Fatalf("status=%q call=%+v", status, fake.last)
	}
}

func TestBuildHerdrCoreSendArgsAcceptsBlockedAndRejectsUnknownIf(t *testing.T) {
	blocked := httpapi.HerdrCoreTerminalSendRequestIfBlocked
	turn := int64(7)
	args, deadlineMs, reason := buildHerdrCoreSendArgs(httpapi.HerdrCoreTerminalSendRequest{
		Address: "vps/t7",
		Text:    "yes",
		If:      &blocked,
		Turn:    &turn,
	})
	if reason != "" || deadlineMs != 0 {
		t.Fatalf("unexpected error=%q deadlineMs=%d", reason, deadlineMs)
	}
	if args["if"] != "blocked" || args["turn"] != int64(7) {
		t.Fatalf("args=%+v", args)
	}

	for _, state := range []httpapi.HerdrCoreTerminalSendRequestIf{
		httpapi.HerdrCoreTerminalSendRequestIfIdle,
		httpapi.HerdrCoreTerminalSendRequestIfWorking,
		httpapi.HerdrCoreTerminalSendRequestIfBlocked,
	} {
		s := state
		if _, _, reason := buildHerdrCoreSendArgs(httpapi.HerdrCoreTerminalSendRequest{
			Address: "t7",
			Text:    "ok",
			If:      &s,
		}); reason != "" {
			t.Fatalf("expected %q to be accepted, got %q", state, reason)
		}
	}

	invalid := httpapi.HerdrCoreTerminalSendRequestIf("done")
	if _, _, reason := buildHerdrCoreSendArgs(httpapi.HerdrCoreTerminalSendRequest{
		Address: "t7",
		Text:    "ok",
		If:      &invalid,
	}); reason == "" {
		t.Fatal("expected unknown if state to be rejected")
	}
}

func TestProxyWebSocketsForwardsBinaryAndTextFrames(t *testing.T) {
	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			t.Error(err)
			return
		}
		defer func() { _ = conn.Close() }()
		for {
			msgType, payload, err := conn.ReadMessage()
			if err != nil {
				return
			}
			if err := conn.WriteMessage(msgType, payload); err != nil {
				return
			}
		}
	}))
	defer upstream.Close()

	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upConn, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(upstream.URL, "http"), nil)
		if err != nil {
			t.Error(err)
			return
		}
		defer func() { _ = upConn.Close() }()
		clientConn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			t.Error(err)
			return
		}
		defer func() { _ = clientConn.Close() }()
		proxyWebSockets(r.Context(), clientConn, upConn)
	}))
	defer proxy.Close()

	client, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(proxy.URL, "http"), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = client.Close() }()

	if err := client.WriteMessage(websocket.BinaryMessage, []byte{0x1b, '[', '3', '2', 'm'}); err != nil {
		t.Fatal(err)
	}
	msgType, data, err := client.ReadMessage()
	if err != nil || msgType != websocket.BinaryMessage || string(data) != "\x1b[32m" {
		t.Fatalf("binary echo failed: type=%d data=%q err=%v", msgType, data, err)
	}

	if err := client.WriteMessage(websocket.TextMessage, []byte(`{"type":"ping"}`)); err != nil {
		t.Fatal(err)
	}
	msgType, data, err = client.ReadMessage()
	if err != nil || msgType != websocket.TextMessage || string(data) != `{"type":"ping"}` {
		t.Fatalf("text echo failed: type=%d data=%q err=%v", msgType, data, err)
	}
}

func TestClassifyHerdrCoreResultPreservesOSCStatusAndFlagsErrors(t *testing.T) {
	for _, okResult := range []map[string]any{
		{"status": "ok", "turn": 1, "started": true},
		{"status": "working", "turn": 2, "started": true},
		{"status": "idle", "turn": 2, "started": false},
		{"status": "error", "turn": 3, "started": false},
		{"terminals": []any{}},
	} {
		if err := roomagent.ClassifyHerdrCoreResult(okResult); err != nil {
			t.Fatalf("expected non-error for %+v, got %v", okResult, err)
		}
	}
	var toolErr *roomagent.LocalComputerToolError
	if err := roomagent.ClassifyHerdrCoreResult(map[string]any{"status": "herdr_core_unavailable", "detail": "not installed"}); !errors.As(err, &toolErr) || toolErr.Code != "herdr_core_unavailable" {
		t.Fatalf("herdr_core_unavailable => %v", err)
	}
	if err := roomagent.ClassifyHerdrCoreResult(map[string]any{"status": "error", "detail": "boom"}); !errors.As(err, &toolErr) || toolErr.Code != "error" {
		t.Fatalf("error without turn => %v", err)
	}
	if err := roomagent.ClassifyHerdrCoreResult(map[string]any{"status": "outcome_unknown"}); !errors.Is(err, roomagent.ErrHerdrCoreTimeout) {
		t.Fatalf("outcome_unknown => %v", err)
	}
}

func TestHerdrCoreReportFromRequestPreservesStatusKindAndMsg(t *testing.T) {
	raw := `{
		"computer_id": "comp-1",
		"kind": "agent_blocked",
		"address": "vps/t7",
		"machine": "vps",
		"turn": 4,
		"status_ms": 1732670400000,
		"status": {
			"state": "blocked",
			"kind": "permission",
			"app": "codex",
			"msg": "Allow running deploy script?"
		},
		"tail": "Allow running deploy script? [y/N]"
	}`
	var req teamhubinternal.HerdrCoreEventReport
	if err := decodeStrictJSON(strings.NewReader(raw), &req, "invalid"); err != nil {
		t.Fatalf("decodeStrictJSON: %v", err)
	}
	report := herdrCoreReportFromRequest(req)
	if report.Status == nil || report.Status.State != "blocked" || report.Status.Kind != "permission" ||
		report.Status.App != "codex" || report.Status.Msg != "Allow running deploy script?" ||
		report.Tail != "Allow running deploy script? [y/N]" {
		t.Fatalf("report=%+v status=%+v", report, report.Status)
	}

	rawFallback := `{
		"computer_id": "comp-1",
		"kind": "agent_blocked",
		"address": "t8",
		"turn": 1,
		"status_ms": 1732670400001,
		"status": {"state": "blocked"},
		"tail": "Proceed? [y/N]"
	}`
	var fallbackReq teamhubinternal.HerdrCoreEventReport
	if err := decodeStrictJSON(strings.NewReader(rawFallback), &fallbackReq, "invalid"); err != nil {
		t.Fatalf("decodeStrictJSON(fallback): %v", err)
	}
	fallbackReport := herdrCoreReportFromRequest(fallbackReq)
	if fallbackReport.Status == nil || fallbackReport.Status.Kind != "" || fallbackReport.Status.Msg != "" || fallbackReport.Tail != "Proceed? [y/N]" {
		t.Fatalf("fallbackReport=%+v status=%+v", fallbackReport, fallbackReport.Status)
	}
}

func TestHerdrCoreOpCacheConcurrentLazyInit(t *testing.T) {
	application := &App{}
	now := time.Now()
	var wg sync.WaitGroup
	for i := range 16 {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			key := fmt.Sprintf("tenant-1:agent-%d:op-%d", idx%4, idx)
			hash := sha256.Sum256([]byte(key))
			want := agentapi.AgentHerdrCoreCallResponse{
				ComputerId: "comp-1",
				ToolName:   agentapi.Status,
				Result:     map[string]any{"idx": idx},
			}
			application.herdrCoreOpCache().store(key, hash, want, now)
			got, found, conflict := application.herdrCoreOpCache().lookup(key, hash, now.Add(time.Second))
			if !found || conflict || got.ComputerId != "comp-1" {
				t.Errorf("concurrent lookup(%s) failed: got=%+v found=%v conflict=%v", key, got, found, conflict)
			}
		}(i)
	}
	wg.Wait()
}

func TestAllowHerdrCoreWSOriginRequiresExactSchemeAndHost(t *testing.T) {
	application := &App{
		cfg: config.Config{
			PublicWebURL:       "https://app.example.com",
			CORSAllowedOrigins: []string{"https://console.example.org:8443"},
			TrustedProxies:     []string{"10.0.0.0/8", "::1/128"},
		},
	}

	makeReq := func(host, origin, forwardedProto, remoteAddr string, withTLS bool) *http.Request {
		req := httptest.NewRequest(http.MethodGet, "http://"+host+"/v0/computers/c1/herdr-core/attach", nil)
		req.Host = host
		if remoteAddr != "" {
			req.RemoteAddr = remoteAddr
		}
		if origin != "" {
			req.Header.Set("Origin", origin)
		}
		if forwardedProto != "" {
			req.Header.Set("X-Forwarded-Proto", forwardedProto)
		}
		if withTLS {
			req.TLS = &tls.ConnectionState{}
		}
		return req
	}

	for _, tc := range []struct {
		name           string
		host           string
		origin         string
		forwardedProto string
		remoteAddr     string
		withTLS        bool
		want           bool
	}{
		{name: "empty origin allowed for native clients", host: "api.example.com", origin: "", want: true},
		{name: "matching http host and scheme", host: "127.0.0.1:8080", origin: "http://127.0.0.1:8080", want: true},
		{name: "matching https via TLS", host: "api.example.com", origin: "https://api.example.com", withTLS: true, want: true},
		{name: "matching https via trusted proxy X-Forwarded-Proto", host: "api.example.com", origin: "https://api.example.com", forwardedProto: "https", remoteAddr: "10.0.0.5:443", want: true},
		{name: "matching https via multi-hop trusted proxy X-Forwarded-Proto", host: "api.example.com", origin: "https://api.example.com", forwardedProto: "https, http", remoteAddr: "10.0.0.5:443", want: true},
		{name: "matching https via IPv6 trusted proxy", host: "api.example.com", origin: "https://api.example.com", forwardedProto: "HTTPS, http", remoteAddr: "[::1]:12345", want: true},
		{name: "reject spoofed X-Forwarded-Proto from untrusted peer", host: "api.example.com", origin: "https://api.example.com", forwardedProto: "https", remoteAddr: "203.0.113.9:1234", want: false},
		{name: "reject multi-hop X-Forwarded-Proto starting with http", host: "api.example.com", origin: "https://api.example.com", forwardedProto: "http, https", remoteAddr: "10.0.0.5:443", want: false},
		{name: "matching PublicWebURL", host: "api.example.com", origin: "https://app.example.com", want: true},
		{name: "matching PublicWebURL with explicit default https port", host: "api.example.com", origin: "https://app.example.com:443", want: true},
		{name: "matching TLS host with explicit default https port in Origin", host: "api.example.com", origin: "https://api.example.com:443", withTLS: true, want: true},
		{name: "matching TLS host with explicit default https port in Host", host: "api.example.com:443", origin: "https://api.example.com", withTLS: true, want: true},
		{name: "matching http host with explicit default http port", host: "api.example.com", origin: "http://api.example.com:80", want: true},
		{name: "matching IPv6 TLS host with explicit default port", host: "[::1]", origin: "https://[::1]:443", withTLS: true, want: true},
		{name: "reject non-default port 80 on https", host: "api.example.com", origin: "https://api.example.com:80", withTLS: true, want: false},
		{name: "reject non-default port 443 on http", host: "api.example.com", origin: "http://api.example.com:443", want: false},
		{name: "matching CORSAllowedOrigins", host: "api.example.com", origin: "https://console.example.org:8443", want: true},
		{name: "reject Origin with trailing slash path", host: "api.example.com", origin: "https://app.example.com/", want: false},
		{name: "reject Origin with non-empty path", host: "api.example.com", origin: "https://app.example.com/ws", want: false},
		{name: "reject Origin with query", host: "api.example.com", origin: "https://app.example.com?foo=bar", want: false},
		{name: "reject Origin with fragment", host: "api.example.com", origin: "https://app.example.com#frag", want: false},
		{name: "reject http scheme downgrade against PublicWebURL", host: "api.example.com", origin: "http://app.example.com", want: false},
		{name: "reject http scheme downgrade against TLS request", host: "api.example.com", origin: "http://api.example.com", withTLS: true, want: false},
		{name: "reject http scheme downgrade against CORSAllowedOrigins", host: "api.example.com", origin: "http://console.example.org:8443", want: false},
		{name: "reject non-http scheme with matching host", host: "api.example.com", origin: "chrome-extension://app.example.com", want: false},
		{name: "reject userinfo smuggling", host: "api.example.com", origin: "https://evil@app.example.com", want: false},
		{name: "reject foreign host", host: "api.example.com", origin: "https://evil.example.net", want: false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			req := makeReq(tc.host, tc.origin, tc.forwardedProto, tc.remoteAddr, tc.withTLS)
			if got := application.allowHerdrCoreWSOrigin(req); got != tc.want {
				t.Fatalf("allowHerdrCoreWSOrigin(%q)=%v, want %v", tc.origin, got, tc.want)
			}
		})
	}
}

func TestHerdrCoreAttachUpstreamURLOmitsTokenQuery(t *testing.T) {
	got, err := herdrCoreAttachUpstreamURL("https://node-services.internal:8090/")
	if err != nil {
		t.Fatalf("herdrCoreAttachUpstreamURL: %v", err)
	}
	want := "wss://node-services.internal:8090/v1/herdr-core/attach"
	if got != want {
		t.Fatalf("got %q, want %q", got, want)
	}
	if strings.Contains(got, "?") || strings.Contains(got, "token") {
		t.Fatalf("upstream URL must not carry query tokens: %q", got)
	}
}

func TestPutHerdrCoreTerminalFileRejectsUnsafeFilenames(t *testing.T) {
	gin.SetMode(gin.TestMode)
	application := &App{}
	for _, badName := range []string{"", ".", "..", "../etc/passwd", "dir/file.txt", `dir\file.txt`, "bad\x00name", "bad\nname", strings.Repeat("a", 256)} {
		if validHerdrCorePutFilename(badName) {
			t.Fatalf("validHerdrCorePutFilename(%q)=true, want false", badName)
		}
	}
	if !validHerdrCorePutFilename("screenshot-1.png") {
		t.Fatal("expected screenshot-1.png to be valid")
	}

	recorder := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(recorder)
	c.Set("request_id", "req-put-bad")
	body := `{"address":"t1","name":"../escape.txt","data_base64":"aGk="}`
	c.Request = httptest.NewRequest(http.MethodPost, "/v0/computers/c1/herdr-core/terminal/put", strings.NewReader(body))
	c.Request.Header.Set("Content-Type", "application/json")
	application.putHerdrCoreTerminalFile(c)
	if recorder.Code != http.StatusBadRequest || !strings.Contains(recorder.Body.String(), `"INVALID_REQUEST"`) {
		t.Fatalf("status=%d body=%s, want 400 INVALID_REQUEST", recorder.Code, recorder.Body.String())
	}
}

func TestProxyWebSocketsEnforcesReadLimit(t *testing.T) {
	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer func() { _ = conn.Close() }()
		for {
			if _, _, err := conn.ReadMessage(); err != nil {
				return
			}
		}
	}))
	defer upstream.Close()

	proxyDone := make(chan struct{})
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer close(proxyDone)
		upConn, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(upstream.URL, "http"), nil)
		if err != nil {
			return
		}
		defer func() { _ = upConn.Close() }()
		clientConn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer func() { _ = clientConn.Close() }()
		proxyWebSockets(r.Context(), clientConn, upConn)
	}))
	defer proxy.Close()

	client, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(proxy.URL, "http"), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = client.Close() }()

	// Send an oversized binary frame exceeding herdrCoreMaxWSFrameBytes; proxy
	// must reject and tear down cleanly.
	oversized := bytes.Repeat([]byte("X"), herdrCoreMaxWSFrameBytes+1024)
	_ = client.WriteMessage(websocket.BinaryMessage, oversized)

	select {
	case <-proxyDone:
	case <-time.After(5 * time.Second):
		t.Fatal("proxyWebSockets did not terminate after oversized client frame")
	}
}

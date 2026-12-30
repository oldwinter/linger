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
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/gorilla/websocket"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/proactive"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/realtime"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
	api "github.com/simplexai-labs/linger/contracts-go/nodeservicesinternal"
	agentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
	"github.com/simplexai-labs/linger/contracts-go/teamhubinternal"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestSignHerdrCoreAttachTokenMatchesNodeServicesFormat(t *testing.T) {
	t.Parallel()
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
	t.Parallel()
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
	t.Parallel()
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
	t.Parallel()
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
	t.Parallel()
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
	t.Parallel()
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
	t.Parallel()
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
	t.Parallel()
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
	t.Parallel()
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
	t.Parallel()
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
	t.Parallel()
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
		{name: "matching https via multi-hop trusted proxy X-Forwarded-Proto", host: "api.example.com", origin: "https://api.example.com", forwardedProto: "http, https", remoteAddr: "10.0.0.5:443", want: true},
		{name: "matching https via IPv6 trusted proxy", host: "api.example.com", origin: "https://api.example.com", forwardedProto: "http, HTTPS", remoteAddr: "[::1]:12345", want: true},
		{name: "reject spoofed X-Forwarded-Proto from untrusted peer", host: "api.example.com", origin: "https://api.example.com", forwardedProto: "https", remoteAddr: "203.0.113.9:1234", want: false},
		{name: "reject spoofed multi-hop X-Forwarded-Proto ending with http", host: "api.example.com", origin: "https://api.example.com", forwardedProto: "https, http", remoteAddr: "10.0.0.5:443", want: false},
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
	t.Parallel()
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
	t.Parallel()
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
	t.Parallel()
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

func TestAttachHerdrCoreTerminalStopStreamsClosesBothSidesAndExits(t *testing.T) {
	t.Parallel()
	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	upstreamClosed := make(chan struct{})
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		encoded, _, _ := strings.Cut(strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer "), ".")
		data, err := base64.RawURLEncoding.DecodeString(encoded)
		var claims HerdrCoreAttachTokenClaims
		if err != nil || json.Unmarshal(data, &claims) != nil || !claims.ClientCredit || !claims.SizeControl {
			t.Error("missing viewer capabilities on signed attach")
		}
		if r.URL.Path != herdrCoreAttachWSPath {
			http.NotFound(w, r)
			return
		}
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer func() {
			_ = conn.Close()
			close(upstreamClosed)
		}()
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

	streamsDone, stopStreams := context.WithCancel(context.Background())
	defer stopStreams()
	now := time.Now().UTC()
	p := testPrincipal("acct_hc", "tenant_hc", "actor_hc", "tok_hc_shutdown", time.Now().Add(time.Hour))
	application := &App{
		logger:      slog.New(slog.NewTextHandler(io.Discard, nil)),
		broker:      realtime.NewBroker(16),
		streamsDone: streamsDone,
		stopStreams: stopStreams,
		cfg: config.ForTest(func(c *config.Config) {
			c.NodeServicesURL = upstream.URL
			c.NodeServicesInternalToken = "test-herdr-secret"
		}),
		localComputerGetter: func(context.Context, string) (agentruntimestate.LocalComputer, error) {
			return agentruntimestate.LocalComputer{
				ComputerID:  "comp-1",
				DisplayName: "Dev Mac",
				Status:      "online",
				LastSeenAt:  &now,
				Owner:       agentruntimestate.LocalComputerOwner{TenantID: "tenant_hc", OwnerActorID: "actor_hc"},
			}, nil
		},
		streamSessionChecker: func(context.Context, []byte) (store.GetActiveSessionRow, error) {
			return p.Session, nil
		},
	}

	handlerDone := make(chan struct{})
	engine := gin.New()
	engine.GET("/api/v1/computers/:computerId/herdr-core/attach", func(c *gin.Context) {
		defer close(handlerDone)
		c.Set(principalKey, p)
		application.attachHerdrCoreTerminal(c)
	})
	teamhubServer := httptest.NewServer(engine)
	defer teamhubServer.Close()

	wsURL := "ws" + strings.TrimPrefix(teamhubServer.URL, "http") + "/api/v1/computers/comp-1/herdr-core/attach?address=t1&client_credit=true&size_control=true"
	client, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("dial attach WS: %v", err)
	}
	defer func() { _ = client.Close() }()

	if err := client.WriteMessage(websocket.BinaryMessage, []byte("hello")); err != nil {
		t.Fatalf("write binary: %v", err)
	}
	msgType, data, err := client.ReadMessage()
	if err != nil || msgType != websocket.BinaryMessage || string(data) != "hello" {
		t.Fatalf("echo failed: type=%d data=%q err=%v", msgType, data, err)
	}

	// StopStreams must tear down both client and upstream WebSocket connections
	// and release the hijacked handler cleanly within 1s.
	clientClosed := make(chan error, 1)
	go func() {
		_, _, readErr := client.ReadMessage()
		clientClosed <- readErr
	}()

	application.StopStreams()

	select {
	case err := <-clientClosed:
		if err == nil {
			t.Fatal("expected client WS read to fail after StopStreams")
		}
	case <-time.After(time.Second):
		t.Fatal("client WS connection did not close within 1s after StopStreams")
	}
	select {
	case <-upstreamClosed:
	case <-time.After(time.Second):
		t.Fatal("upstream WS connection did not close within 1s after StopStreams")
	}
	select {
	case <-handlerDone:
	case <-time.After(time.Second):
		t.Fatal("attachHerdrCoreTerminal handler did not exit within 1s after StopStreams")
	}

	wgDone := make(chan struct{})
	go func() {
		application.activeStreamsWG.Wait()
		close(wgDone)
	}()
	select {
	case <-wgDone:
	case <-time.After(time.Second):
		t.Fatal("activeStreamsWG did not drain after StopStreams")
	}
}

func TestProxyWebSocketsKeepaliveTimesOutSilentPeer(t *testing.T) {
	t.Parallel()
	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	upstreamClosed := make(chan struct{})
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer func() {
			_ = conn.Close()
			close(upstreamClosed)
		}()
		// Swallow Pings without sending Pong to simulate a blackholed peer.
		conn.SetPingHandler(func(string) error { return nil })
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
		proxyWebSocketsWithOptions(r.Context(), clientConn, upConn, wsProxyOptions{
			pingInterval: 30 * time.Millisecond,
			readTimeout:  120 * time.Millisecond,
			writeTimeout: 500 * time.Millisecond,
		})
	}))
	defer proxy.Close()

	client, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(proxy.URL, "http"), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = client.Close() }()

	clientDone := make(chan error, 1)
	go func() {
		_, _, readErr := client.ReadMessage()
		clientDone <- readErr
	}()

	select {
	case <-proxyDone:
	case <-time.After(time.Second):
		t.Fatal("proxyWebSocketsWithOptions did not time out silent upstream peer within 1s")
	}
	select {
	case <-clientDone:
	case <-time.After(time.Second):
		t.Fatal("client side was not closed after silent upstream timeout")
	}
	select {
	case <-upstreamClosed:
	case <-time.After(time.Second):
		t.Fatal("upstream side was not closed after silent upstream timeout")
	}
}

func TestProxyWebSocketsKeepaliveKeepsIdleHealthyConnectionAlive(t *testing.T) {
	t.Parallel()
	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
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
			return
		}
		defer func() { _ = upConn.Close() }()
		clientConn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer func() { _ = clientConn.Close() }()
		proxyWebSocketsWithOptions(r.Context(), clientConn, upConn, wsProxyOptions{
			pingInterval: 25 * time.Millisecond,
			readTimeout:  100 * time.Millisecond,
			writeTimeout: 500 * time.Millisecond,
		})
	}))
	defer proxy.Close()

	client, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(proxy.URL, "http"), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = client.Close() }()

	// Keep a reader active so gorilla/websocket processes Ping frames and replies Pong.
	echoed := make(chan string, 1)
	readErrCh := make(chan error, 1)
	go func() {
		for {
			msgType, data, err := client.ReadMessage()
			if err != nil {
				readErrCh <- err
				return
			}
			if msgType == websocket.BinaryMessage {
				echoed <- string(data)
			}
		}
	}()

	// Remain idle for >2.5x readTimeout; Pings/Pongs must keep the tunnel alive.
	time.Sleep(260 * time.Millisecond)

	if err := client.WriteMessage(websocket.BinaryMessage, []byte("still-alive")); err != nil {
		t.Fatalf("write after idle keepalive failed: %v", err)
	}
	select {
	case got := <-echoed:
		if got != "still-alive" {
			t.Fatalf("echo=%q want still-alive", got)
		}
	case err := <-readErrCh:
		t.Fatalf("healthy idle WS closed prematurely: %v", err)
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for post-idle echo")
	}
}

func TestProxyWebSocketsSessionRenewalAndRevocation(t *testing.T) {
	t.Parallel()
	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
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

	t.Run("renewal extends expiry and explicit revocation closes immediately", func(t *testing.T) {
		broker := realtime.NewBroker(8)
		application := &App{broker: broker}
		initialExpiry := time.Now().Add(80 * time.Millisecond)
		p := testPrincipal("acct_ws", "tenant_ws", "actor_ws", "tok_ws_renew", initialExpiry)

		var mu sync.Mutex
		currentExpiry := time.Now().Add(time.Hour)
		revoked := false
		var checkCalls atomic.Int32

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
			watch := application.watchSessionRevocation(p.Token, p.Session.AccountID)
			defer watch.Close()
			proxyWebSocketsWithOptions(r.Context(), clientConn, upConn, wsProxyOptions{
				pingInterval:         time.Hour,
				readTimeout:          5 * time.Second,
				sessionCheckInterval: time.Hour,
				sessionExpiresAt:     initialExpiry,
				sessionRevoked:       watch,
				checkSession: func(context.Context) (time.Time, bool, error) {
					checkCalls.Add(1)
					mu.Lock()
					defer mu.Unlock()
					if revoked {
						return time.Time{}, false, nil
					}
					return currentExpiry, true, nil
				},
			})
		}))
		defer proxy.Close()

		client, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(proxy.URL, "http"), nil)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = client.Close() }()

		// Wait past initialExpiry; renewal should keep the WS open.
		time.Sleep(150 * time.Millisecond)
		if checkCalls.Load() < 1 {
			t.Fatal("expected expiry timer to revalidate session")
		}
		if err := client.WriteMessage(websocket.BinaryMessage, []byte("renewed")); err != nil {
			t.Fatalf("write after renewal failed: %v", err)
		}
		if _, data, err := client.ReadMessage(); err != nil || string(data) != "renewed" {
			t.Fatalf("read after renewal data=%q err=%v", data, err)
		}

		// Revoke session and notify via broker; proxy must close immediately with 1008.
		mu.Lock()
		revoked = true
		mu.Unlock()
		application.notifySessionTokenRevoked(p.Token)

		_, _, readErr := client.ReadMessage()
		var closeErr *websocket.CloseError
		if !errors.As(readErr, &closeErr) || closeErr.Code != websocket.ClosePolicyViolation {
			t.Fatalf("readErr=%v want ClosePolicyViolation (1008)", readErr)
		}
		select {
		case <-proxyDone:
		case <-time.After(time.Second):
			t.Fatal("proxy did not exit after revocation")
		}
	})

	t.Run("periodic revalidation closes silently revoked session", func(t *testing.T) {
		var revoked atomic.Bool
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
			proxyWebSocketsWithOptions(r.Context(), clientConn, upConn, wsProxyOptions{
				pingInterval:         time.Hour,
				readTimeout:          5 * time.Second,
				sessionCheckInterval: 40 * time.Millisecond,
				checkSession: func(context.Context) (time.Time, bool, error) {
					if revoked.Load() {
						return time.Time{}, false, nil
					}
					return time.Now().Add(time.Hour), true, nil
				},
			})
		}))
		defer proxy.Close()

		client, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(proxy.URL, "http"), nil)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = client.Close() }()

		revoked.Store(true)
		_, _, readErr := client.ReadMessage()
		var closeErr *websocket.CloseError
		if !errors.As(readErr, &closeErr) || closeErr.Code != websocket.ClosePolicyViolation {
			t.Fatalf("readErr=%v want ClosePolicyViolation (1008)", readErr)
		}
		select {
		case <-proxyDone:
		case <-time.After(time.Second):
			t.Fatal("proxy did not exit after periodic revocation check")
		}
	})
}

type fakeOwnerHerdrCoreCaller struct {
	roomagent.LocalComputerManagement
	lastCall roomagent.LocalComputerHerdrCoreCall
	result   map[string]any
	err      error
}

func (f *fakeOwnerHerdrCoreCaller) CallLocalComputerHerdrCore(_ context.Context, call roomagent.LocalComputerHerdrCoreCall) (map[string]any, error) {
	f.lastCall = call
	if f.err != nil {
		return nil, f.err
	}
	if f.result != nil {
		return f.result, nil
	}
	return map[string]any{"terminal": map[string]any{"address": call.Arguments["address"]}}, nil
}

func TestHerdrCoreConversationReadAndGuardedInput(t *testing.T) {
	t.Parallel()
	now := time.Now().UTC()
	caller := &fakeOwnerHerdrCoreCaller{result: map[string]any{"text": "screen", "conversation": map[string]any{"agent": "pi"}}}
	a := &App{
		logger:         slog.New(slog.NewTextHandler(io.Discard, nil)),
		localComputers: caller,
		localComputerGetter: func(context.Context, string) (agentruntimestate.LocalComputer, error) {
			return agentruntimestate.LocalComputer{ComputerID: "comp-1", Status: "online", LastSeenAt: &now,
				Owner: agentruntimestate.LocalComputerOwner{TenantID: "tenant_hc", OwnerActorID: "actor_hc"}}, nil
		},
	}
	engine := gin.New()
	engine.Use(func(c *gin.Context) {
		c.Set("request_id", "req-herdr-read")
		c.Set(principalKey, testPrincipal("acct_hc", "tenant_hc", "actor_hc", "tok_hc_read", now.Add(time.Hour)))
	})
	engine.GET("/:computerId/read", a.readHerdrCoreTerminal)
	engine.POST("/:computerId/send", a.sendHerdrCoreTerminalText)
	engine.POST("/:computerId/keys", a.sendHerdrCoreTerminalKeys)
	rec := httptest.NewRecorder()
	engine.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/comp-1/read?address=t1&conversation_for=314", nil))
	if rec.Code != http.StatusOK || caller.lastCall.Arguments["conversation_for"] != int64(314) || !strings.Contains(rec.Body.String(), `"conversation"`) {
		t.Fatalf("read %d %s %+v", rec.Code, rec.Body.String(), caller.lastCall)
	}
	rec = httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/comp-1/keys", strings.NewReader(`{"address":"t1","keys":["esc"],"blocked":{"created_ms":314,"turn":2,"status_ms":900}}`))
	req.Header.Set("Content-Type", "application/json")
	engine.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || caller.lastCall.ToolName != "keys" || caller.lastCall.Arguments["blocked"] == nil {
		t.Fatalf("keys %d %s %+v", rec.Code, rec.Body.String(), caller.lastCall)
	}
	caller.err = &roomagent.LocalComputerToolError{Code: "terminal_not_blocked", Message: "prompt changed"}
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodPost, "/comp-1/send", strings.NewReader(`{"address":"t1","text":"yes","if":"blocked","turn":2,"blocked":{"created_ms":314,"turn":2,"status_ms":900}}`))
	req.Header.Set("Content-Type", "application/json")
	engine.ServeHTTP(rec, req)
	guard, ok := caller.lastCall.Arguments["blocked"].(*httpapi.HerdrCoreBlockedPrompt)
	if rec.Code != http.StatusConflict || caller.lastCall.ToolName != "send" || !ok || guard.CreatedMs != 314 || guard.Turn != 2 || guard.StatusMs != 900 {
		t.Fatalf("send %d %s %+v", rec.Code, rec.Body.String(), caller.lastCall)
	}
	if _, _, reason := buildHerdrCoreSendArgs(httpapi.HerdrCoreTerminalSendRequest{Address: "t1", Text: "yes", Blocked: guard}); reason == "" {
		t.Fatal("accepted a blocked guard without if=blocked")
	}
}

func TestLabelHerdrCoreTerminalValidatesAndForwardsNormalizedLabels(t *testing.T) {
	t.Parallel()
	now := time.Now().UTC()
	p := testPrincipal("acct_hc_lbl", "tenant_hc_lbl", "actor_hc_lbl", "tok_hc_lbl", time.Now().Add(time.Hour))

	makeApp := func(status string, caller *fakeOwnerHerdrCoreCaller) (*App, *gin.Engine) {
		application := &App{
			logger:         slog.New(slog.NewTextHandler(io.Discard, nil)),
			localComputers: caller,
			localComputerGetter: func(context.Context, string) (agentruntimestate.LocalComputer, error) {
				return agentruntimestate.LocalComputer{
					ComputerID:  "comp-1",
					DisplayName: "Dev Mac",
					Status:      status,
					LastSeenAt:  &now,
					Owner:       agentruntimestate.LocalComputerOwner{TenantID: "tenant_hc_lbl", OwnerActorID: "actor_hc_lbl"},
				}, nil
			},
		}
		engine := gin.New()
		engine.POST("/api/v1/computers/:computerId/herdr-core/terminal/label", func(c *gin.Context) {
			c.Set("request_id", "req-herdr-label")
			c.Set(principalKey, p)
			application.labelHerdrCoreTerminal(c)
		})
		return application, engine
	}

	t.Run("registers route in publicRoutes", func(t *testing.T) {
		found := false
		for _, r := range (&App{}).publicRoutes() {
			if r.method == http.MethodPost && r.path == "/api/v1/computers/:computerId/herdr-core/terminal/label" {
				found = true
				break
			}
		}
		if !found {
			t.Fatal("POST /api/v1/computers/:computerId/herdr-core/terminal/label is not registered in publicRoutes")
		}
	})

	t.Run("rejects invalid payloads", func(t *testing.T) {
		caller := &fakeOwnerHerdrCoreCaller{}
		_, engine := makeApp("online", caller)
		for _, body := range []string{
			`{"address":"","labels":{"herdr.space":"main"}}`,
			`{"address":"t1","labels":{}}`,
			`{"address":"t1","labels":{"   ":"main"}}`,
		} {
			req := httptest.NewRequest(http.MethodPost, "/api/v1/computers/comp-1/herdr-core/terminal/label", strings.NewReader(body))
			req.Header.Set("Content-Type", "application/json")
			rec := httptest.NewRecorder()
			engine.ServeHTTP(rec, req)
			if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), `"INVALID_REQUEST"`) {
				t.Fatalf("body=%s => status=%d resp=%s, want 400 INVALID_REQUEST", body, rec.Code, rec.Body.String())
			}
		}
	})

	t.Run("returns 409 LOCAL_COMPUTER_OFFLINE when computer is offline", func(t *testing.T) {
		caller := &fakeOwnerHerdrCoreCaller{}
		_, engine := makeApp("offline", caller)
		req := httptest.NewRequest(
			http.MethodPost,
			"/api/v1/computers/comp-1/herdr-core/terminal/label",
			strings.NewReader(`{"address":"t1","labels":{"herdr.space":"main"}}`),
		)
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		engine.ServeHTTP(rec, req)
		if rec.Code != http.StatusConflict || !strings.Contains(rec.Body.String(), `"LOCAL_COMPUTER_OFFLINE"`) {
			t.Fatalf("status=%d resp=%s, want 409 LOCAL_COMPUTER_OFFLINE", rec.Code, rec.Body.String())
		}
	})

	t.Run("forwards string values and normalizes null removals to empty strings", func(t *testing.T) {
		caller := &fakeOwnerHerdrCoreCaller{
			result: map[string]any{
				"terminal": map[string]any{
					"address": "vps/t7",
					"labels":  map[string]any{"herdr.space": "sp-main"},
				},
			},
		}
		_, engine := makeApp("online", caller)
		req := httptest.NewRequest(
			http.MethodPost,
			"/api/v1/computers/comp-1/herdr-core/terminal/label",
			strings.NewReader(`{"address":" vps/t7 ","labels":{"herdr.space":"sp-main","obsolete.key":null}}`),
		)
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		engine.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("status=%d resp=%s, want 200", rec.Code, rec.Body.String())
		}
		if rec.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("Cache-Control=%q want no-store", rec.Header().Get("Cache-Control"))
		}
		if caller.lastCall.ToolName != "label" || caller.lastCall.ComputerID != "comp-1" ||
			caller.lastCall.TenantID != "tenant_hc_lbl" || caller.lastCall.OwnerActorID != "actor_hc_lbl" {
			t.Fatalf("unexpected call metadata: %+v", caller.lastCall)
		}
		if caller.lastCall.Arguments["address"] != "vps/t7" {
			t.Fatalf("address=%v want vps/t7", caller.lastCall.Arguments["address"])
		}
		gotLabels, ok := caller.lastCall.Arguments["labels"].(map[string]string)
		if !ok || gotLabels["herdr.space"] != "sp-main" || gotLabels["obsolete.key"] != "" {
			t.Fatalf("labels=%#v want herdr.space=sp-main and obsolete.key=\"\"", caller.lastCall.Arguments["labels"])
		}
	})

	t.Run("maps daemon terminal_not_found to 404 HERDR_CORE_NOT_FOUND", func(t *testing.T) {
		caller := &fakeOwnerHerdrCoreCaller{
			err: &roomagent.LocalComputerToolError{Code: "terminal_not_found", Message: "terminal gone"},
		}
		_, engine := makeApp("online", caller)
		req := httptest.NewRequest(
			http.MethodPost,
			"/api/v1/computers/comp-1/herdr-core/terminal/label",
			strings.NewReader(`{"address":"t-missing","labels":{"herdr.space":"sp-main"}}`),
		)
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		engine.ServeHTTP(rec, req)
		if rec.Code != http.StatusNotFound || !strings.Contains(rec.Body.String(), `"HERDR_CORE_NOT_FOUND"`) {
			t.Fatalf("status=%d resp=%s, want 404 HERDR_CORE_NOT_FOUND", rec.Code, rec.Body.String())
		}
	})
}

func TestHerdrCoreEventsRelay(t *testing.T) {
	t.Parallel()
	for _, mode := range []string{"live", "old", "offline", "revoked"} {
		t.Run(mode, func(t *testing.T) {
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				token := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
				payload, err := base64.RawURLEncoding.DecodeString(strings.Split(token, ".")[0])
				var claims HerdrCoreAttachTokenClaims
				if err != nil || json.Unmarshal(payload, &claims) != nil || !claims.Events || !claims.Observe || claims.Address != "" || claims.ComputerID != "comp-1" {
					t.Error("invalid event claims")
					return
				}
				upgrader := websocket.Upgrader{}
				conn, err := upgrader.Upgrade(w, r, nil)
				if err != nil {
					t.Error(err)
					return
				}
				defer conn.Close()
				if mode != "live" && mode != "revoked" {
					code := "COMPUTER_OFFLINE"
					if mode == "old" {
						code = "INVALID_ARGUMENTS"
					}
					_ = conn.WriteJSON(map[string]string{"type": "error", "code": code})
					return
				}
				for _, kind := range []string{"snapshot", "event", "missed", "heartbeat"} {
					_ = conn.WriteJSON(map[string]any{"type": kind, "data": map[string]any{"seq": 1, "terminals": []string{}}})
				}
				if mode == "revoked" {
					_ = conn.SetReadDeadline(time.Now().Add(3 * time.Second))
					if _, _, err := conn.ReadMessage(); err == nil {
						t.Error("expected the expired stream to close")
					}
				}
			}))
			defer upstream.Close()
			streamsDone, stopStreams := context.WithCancel(context.Background())
			defer stopStreams()
			now := time.Now().UTC()
			p := testPrincipal("acct_hc", "tenant_hc", "actor_hc", "tok_hc_shutdown", time.Now().Add(time.Hour))
			application := &App{
				logger:      slog.New(slog.NewTextHandler(io.Discard, nil)),
				broker:      realtime.NewBroker(16),
				streamsDone: streamsDone,
				stopStreams: stopStreams,
				cfg: config.ForTest(func(c *config.Config) {
					c.NodeServicesURL = upstream.URL
					c.NodeServicesInternalToken = "test-herdr-secret"
				}),
				localComputerGetter: func(context.Context, string) (agentruntimestate.LocalComputer, error) {
					return agentruntimestate.LocalComputer{
						ComputerID:  "comp-1",
						DisplayName: "Dev Mac",
						Status:      "online",
						LastSeenAt:  &now,
						Owner:       agentruntimestate.LocalComputerOwner{TenantID: "tenant_hc", OwnerActorID: "actor_hc"},
					}, nil
				},
				streamSessionChecker: func(context.Context, []byte) (store.GetActiveSessionRow, error) {
					return p.Session, nil
				},
			}

			var checks int
			if mode == "revoked" {
				application.herdrCoreWSOptionsOverride = &wsProxyOptions{
					sessionCheckInterval: 20 * time.Millisecond,
					checkSession: func(context.Context) (time.Time, bool, error) {
						checks++
						return time.Now().Add(time.Hour), checks == 1, nil
					},
				}
			}
			engine := gin.New()
			engine.GET("/api/v1/computers/:computerId/herdr-core/events", func(c *gin.Context) {
				c.Set("request_id", "events-test")
				c.Set(principalKey, p)
				application.streamHerdrCoreEvents(c)
			})
			rec := httptest.NewRecorder()
			engine.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/computers/comp-1/herdr-core/events", nil))
			if mode == "revoked" && checks != 2 {
				t.Fatalf("expected renewal then revocation, got %d checks", checks)
			}
			want := map[string]int{"live": 200, "old": 501, "offline": 503, "revoked": 200}[mode]
			if rec.Code != want {
				t.Fatalf("status=%d, body=%s", rec.Code, rec.Body.String())
			}
			if mode == "live" {
				if rec.Header().Get("Content-Type") != "text/event-stream" {
					t.Fatal(rec.Header())
				}
				for _, kind := range []string{"snapshot", "event", "missed", "heartbeat"} {
					if !strings.Contains(rec.Body.String(), "event: "+kind+"\ndata: {") {
						t.Fatal(rec.Body.String())
					}
				}
			}
		})
	}
}

package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	api "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

func TestLocalDisplayExcludesRemoteAndCompanion(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		peer, host, forward, companion, origin string
		want                                   bool
	}{
		{"127.0.0.1:80", "localhost:8080", "", "", "", true},
		{"[::1]:8012", "127.0.0.1:5062", "127.0.0.1", "", "http://127.0.0.1:5312", true},
		{"127.0.0.1:80", "localhost", "192.168.0.12, 127.0.0.1", "", "", false},
		{"127.0.0.1:80", "localhost", "::1:1234, ::1", "", "", false},
		{"127.0.0.1:80", "localhost", "", "ios", "", false},
		{"192.168.0.1:80", "localhost", "127.0.0.1", "", "", false},
		{"127.0.0.1:80", "example.org", "", "", "", false},
		{"127.0.0.1:80", "localhost", "", "", "https://example.org", false},
	} {
		r := httptest.NewRequest(http.MethodGet, "http://"+tc.host+"/", nil)
		r.RemoteAddr = tc.peer
		if tc.forward != "" {
			r.Header.Set("X-Forwarded-For", tc.forward)
		}
		if tc.companion != "" {
			r.Header.Set("X-Linger-Companion-Platform", tc.companion)
		}
		if tc.origin != "" {
			r.Header.Set("Origin", tc.origin)
		}
		if got := localDisplay(r); got != tc.want {
			t.Errorf("display access %+v: %v", tc, got)
		}
	}

	// Blank and duplicate Origin headers must fail closed even on loopback peers.
	for _, headers := range [][]string{
		{""},
		{"   "},
		{"", "https://evil.example.org"},
		{"http://localhost:3000", "https://evil.example.org"},
		{"http://localhost.:3000"},
		{"http://0177.0.0.1:3000"},
	} {
		r := httptest.NewRequest(http.MethodGet, "http://localhost:8080/", nil)
		r.RemoteAddr = "127.0.0.1:80"
		r.Header["Origin"] = headers
		if localDisplay(r) {
			t.Errorf("localDisplay accepted adversarial Origin headers %q", headers)
		}
	}
}

func TestLocalDisplayRejectsForwardedControls(t *testing.T) {
	t.Parallel()
	a := &App{}
	for _, route := range []struct {
		method, path string
		handle       func(*gin.Context)
	}{
		{http.MethodPut, "/v0/local/airgap", a.setLocalAirgapStatus},
		{http.MethodPut, "/v0/local/runtime-modules", a.setLocalRuntimeModules},
		{http.MethodGet, "/v0/local/network-activity", a.networkActivity},
	} {
		for header, value := range map[string]string{
			"X-Forwarded-For":                "127.0.0.1, 100.64.0.2, 127.0.0.1",
			"X-Forwarded-Host":               "localhost:3000, 192.168.1.5:48210",
			"Forwarded":                      "for=127.0.0.1, for=192.168.1.5",
			"X-Linger-Mesh-Forwarded":        "1",
			"X-Linger-Remote-Forwarded":      "1",
			"X-Linger-Companion-Device-Name": "Phone",
		} {
			w := httptest.NewRecorder()
			c, _ := gin.CreateTestContext(w)
			c.Set("request_id", "test")
			c.Request = httptest.NewRequest(route.method, "http://localhost"+route.path, strings.NewReader(`{"enabled":false}`))
			c.Request.RemoteAddr = "127.0.0.1:4567"
			c.Request.Header.Set("X-Forwarded-For", "127.0.0.1")
			c.Request.Header.Set("X-Forwarded-Host", "localhost:3000")
			c.Request.Header.Add(header, value)
			route.handle(c)
			if w.Code != http.StatusForbidden {
				t.Errorf("%s with %s: got %d, want 403", route.path, header, w.Code)
			}
		}
	}
}

func TestSearchNetworkConsentIsOneShot(t *testing.T) {
	t.Parallel()
	var calls, bytes atomic.Int64
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		n, _ := io.Copy(io.Discard, r.Body)
		bytes.Add(n)
		_, _ = io.WriteString(w, "result")
	}))
	defer srv.Close()
	var s localActivity
	allow := func(room string) bool { return room == "r" }
	control := func(owner, action, id string) bool {
		return s.control(owner, api.NetworkActivityControl{Action: api.NetworkActivityControlAction(action), Id: &id}, allow)
	}
	control("a", "enable", "")
	c := &http.Client{Transport: networkactivity.ServerTransport(nil, "search", "query"), Timeout: 3 * time.Second}
	for i, action := range []string{"deny", "approve", "deny"} {
		ctx := s.context(context.Background(), networkactivity.Scope{Owner: "a", Room: "r", Turn: "t"})
		req, _ := http.NewRequestWithContext(ctx, http.MethodPost, srv.URL+"/sensitive", strings.NewReader("private-query"))
		done := make(chan error, 1)
		go func() {
			resp, err := c.Do(req)
			if err == nil {
				_, err = io.Copy(io.Discard, resp.Body)
				_ = resp.Body.Close()
			}
			done <- err
		}()
		deadline := time.Now().Add(2 * time.Second)
		var events []networkactivity.Event
		for time.Now().Before(deadline) {
			events, _ = s.snapshot("a")
			if len(events) > 0 {
				break
			}
			time.Sleep(time.Millisecond)
		}
		if len(events) != 1 || events[0].Sent != 13 || events[0].Target != strings.TrimPrefix(srv.URL, "http://") || events[0].Kind != "query" {
			t.Fatalf("missing outbound evidence: %+v", events)
		}
		if i < 2 && calls.Load() != 0 {
			t.Fatal("sent before approval")
		}
		id := events[0].ID
		if control("other", "approve", id) || !control("a", action, id) || control("a", "approve", id) {
			t.Fatal("decision owner or single use violated")
		}
		err := <-done
		if action == "deny" && !errors.Is(err, networkactivity.ErrDenied) || action == "approve" && err != nil {
			t.Fatalf("unexpected consent outcome %v", err)
		}
		t.Logf("%s, cumulative requests %d, observed by server %d bytes", action, calls.Load(), bytes.Load())
	}
	if calls.Load() != 1 || bytes.Load() != 13 {
		t.Fatalf("received %d calls, %d bytes", calls.Load(), bytes.Load())
	}
	records := s.ledger.Snapshot("a")
	jsonBytes, _ := json.Marshal(records)
	if strings.Contains(string(jsonBytes), "private-query") || strings.Contains(string(jsonBytes), "sensitive") {
		t.Fatal("retained request contents")
	}
	if !control("a", "clear", "") || len(s.ledger.Snapshot("a")) != 0 {
		t.Fatal("clear failed")
	}
}

func TestNetworkActivityBatchRoomVisibilityAndIsolation(t *testing.T) {
	networkactivity.Device.Clear("")
	t.Cleanup(func() {
		networkactivity.Device.Clear("")
	})

	allowedSet := map[string]bool{}
	wantQueried := make([]string, 0, 20)
	for i := range 20 {
		roomID := fmt.Sprintf("room-%02d", i)
		wantQueried = append(wantQueried, roomID)
		if i%2 == 0 {
			allowedSet[roomID] = true
		}
	}

	nodeEvents := []networkactivity.Event{
		{ID: "node-unscoped", Room: "", State: "blocked", Reason: networkactivity.ReasonBlockedByAirgap},
	}
	for i := 15; i < 18; i++ {
		roomID := fmt.Sprintf("room-%02d", i)
		nodeEvents = append(nodeEvents, networkactivity.Event{
			ID:     fmt.Sprintf("node-%02d", i),
			Room:   roomID,
			State:  "blocked",
			Reason: networkactivity.ReasonBlockedByAirgap,
		})
	}
	nodeSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/internal/v1/local/airgap" && r.Method == http.MethodGet {
			_ = json.NewEncoder(w).Encode(map[string]any{
				"enabled":       true,
				"blocked_count": len(nodeEvents),
				"events":        nodeEvents,
			})
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer nodeSrv.Close()

	var (
		lookupMu    sync.Mutex
		lookupCalls int
		lastOwner   string
		lastRooms   []string
	)
	a := &App{
		cfg: config.Config{
			NodeServicesURL:           nodeSrv.URL,
			NodeServicesInternalToken: "test-token",
		},
		roomParticipationLookup: func(_ context.Context, owner string, roomIDs []string) map[string]bool {
			lookupMu.Lock()
			lookupCalls++
			lastOwner = owner
			lastRooms = slices.Clone(roomIDs)
			lookupMu.Unlock()
			out := make(map[string]bool, len(roomIDs))
			for _, id := range roomIDs {
				if allowedSet[id] {
					out[id] = true
				}
			}
			return out
		},
	}
	defer a.closeNodeServicesLoopbackClient()

	// Owner-scoped App ledger events (rooms 00..07, plus duplicate room-00 and unscoped "").
	a.activity.ledger.RecordTransfer(networkactivity.Scope{Owner: "acct-1", Room: ""}, networkactivity.SourceModel, "prompt", "api.example.com", 10, 20, false, "complete")
	for i := 0; i < 8; i++ {
		roomID := fmt.Sprintf("room-%02d", i)
		a.activity.ledger.RecordTransfer(networkactivity.Scope{Owner: "acct-1", Room: roomID}, networkactivity.SourceSearch, "query", "search.example.com", 10, 20, false, "complete")
	}
	a.activity.ledger.RecordTransfer(networkactivity.Scope{Owner: "acct-1", Room: "room-00"}, networkactivity.SourceSearch, "query", "dup.example.com", 1, 2, false, "complete")

	// Unscoped App ledger airgap-blocked events (rooms 08..11) plus a non-airgap
	// unscoped event whose room must NOT be queried or returned.
	for i := 8; i < 12; i++ {
		roomID := fmt.Sprintf("room-%02d", i)
		a.activity.ledger.RecordBlockedWithReason(networkactivity.Scope{Owner: "", Room: roomID}, networkactivity.SourceModel, "prompt", "blocked.example.com", networkactivity.ReasonBlockedByAirgap)
	}
	a.activity.ledger.RecordBlockedWithReason(networkactivity.Scope{Owner: "", Room: "room-unscoped-non-airgap"}, networkactivity.SourceModel, "prompt", "other.example.com", "other_reason")

	// Global Device ledger airgap-blocked events (rooms 12..14).
	for i := 12; i < 15; i++ {
		roomID := fmt.Sprintf("room-%02d", i)
		networkactivity.Device.RecordBlockedWithReason(networkactivity.Scope{Owner: "", Room: roomID}, networkactivity.SourceSync, "sync", "device.example.com", networkactivity.ReasonBlockedByAirgap)
	}

	// Pending sends (rooms 18..19).
	a.activity.mu.Lock()
	a.activity.waiting = map[string]pendingSend{
		"pending-18": {owner: "acct-1", event: networkactivity.Event{ID: "pending-18", Room: "room-18", State: "pending"}, answer: make(chan bool, 1)},
		"pending-19": {owner: "acct-1", event: networkactivity.Event{ID: "pending-19", Room: "room-19", State: "pending"}, answer: make(chan bool, 1)},
	}
	a.activity.mu.Unlock()

	r := gin.New()
	r.Use(func(c *gin.Context) {
		c.Set("request_id", "test-req")
		c.Set(principalKey, principal{Session: store.GetActiveSessionRow{AccountID: "acct-1"}})
		c.Next()
	})
	r.GET("/v0/local/network-activity", a.networkActivity)

	req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:8080/v0/local/network-activity", nil)
	req.RemoteAddr = "127.0.0.1:54321"
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET network-activity status = %d, want 200; body=%s", rec.Code, rec.Body.String())
	}

	lookupMu.Lock()
	gotCalls := lookupCalls
	gotOwner := lastOwner
	gotRooms := slices.Clone(lastRooms)
	lookupMu.Unlock()

	if gotCalls != 1 {
		t.Fatalf("room visibility batch calls = %d, want 1 (must not perform N+1 queries)", gotCalls)
	}
	if gotOwner != "acct-1" {
		t.Fatalf("lookup owner = %q, want acct-1", gotOwner)
	}
	slices.Sort(gotRooms)
	if !slices.Equal(gotRooms, wantQueried) {
		t.Fatalf("queried rooms = %v, want %v", gotRooms, wantQueried)
	}

	var payload struct {
		Events  []networkactivity.Event `json:"events"`
		Pending []networkactivity.Event `json:"pending"`
		Confirm bool                    `json:"confirm"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &payload); err != nil {
		t.Fatalf("decode response: %v", err)
	}

	// Verify zero leakage from denied rooms and full retention of allowed + unscoped events.
	seenEventRooms := map[string]int{}
	for _, ev := range payload.Events {
		if ev.Room != "" && !allowedSet[ev.Room] {
			t.Fatalf("leaked event from unauthorized room %q: %+v", ev.Room, ev)
		}
		seenEventRooms[ev.Room]++
	}
	// Expect unscoped events from owner ledger + nodeEvents (2), duplicate room-00 (2),
	// and each even room in 02..16 (8 rooms) -> 12 events total.
	if seenEventRooms[""] != 2 {
		t.Fatalf("unscoped event count = %d, want 2", seenEventRooms[""])
	}
	if seenEventRooms["room-00"] != 2 {
		t.Fatalf("room-00 event count = %d, want 2", seenEventRooms["room-00"])
	}
	for i := 2; i < 18; i += 2 {
		roomID := fmt.Sprintf("room-%02d", i)
		if seenEventRooms[roomID] != 1 {
			t.Fatalf("expected allowed room %s event count = 1, got %d", roomID, seenEventRooms[roomID])
		}
	}
	if len(payload.Pending) != 1 || payload.Pending[0].ID != "pending-18" || payload.Pending[0].Room != "room-18" {
		t.Fatalf("pending = %+v, want only [pending-18]", payload.Pending)
	}
}

func TestNetworkActivityEmptyRoomsExecutesZeroVisibilityQueries(t *testing.T) {
	networkactivity.Device.Clear("")
	t.Cleanup(func() {
		networkactivity.Device.Clear("")
	})

	var lookupCalls atomic.Int64
	a := &App{
		roomParticipationLookup: func(_ context.Context, _ string, _ []string) map[string]bool {
			lookupCalls.Add(1)
			return map[string]bool{}
		},
	}

	r := gin.New()
	r.Use(func(c *gin.Context) {
		c.Set("request_id", "test-req")
		c.Set(principalKey, principal{Session: store.GetActiveSessionRow{AccountID: "acct-1"}})
		c.Next()
	})
	r.GET("/v0/local/network-activity", a.networkActivity)

	// 1. Completely empty snapshot -> 0 visibility queries.
	req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:8080/v0/local/network-activity", nil)
	req.RemoteAddr = "127.0.0.1:54321"
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("empty GET status = %d, want 200", rec.Code)
	}
	if lookupCalls.Load() != 0 {
		t.Fatalf("empty snapshot visibility calls = %d, want 0", lookupCalls.Load())
	}

	// 2. Unscoped-only events (Room == "") -> still 0 visibility queries, events returned.
	a.activity.ledger.RecordTransfer(networkactivity.Scope{Owner: "acct-1", Room: ""}, networkactivity.SourceModel, "prompt", "api.example.com", 5, 6, false, "complete")
	networkactivity.Device.RecordBlockedWithReason(networkactivity.Scope{Owner: "", Room: ""}, networkactivity.SourceSync, "sync", "blocked.example.com", networkactivity.ReasonBlockedByAirgap)

	rec2 := httptest.NewRecorder()
	req2 := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:8080/v0/local/network-activity", nil)
	req2.RemoteAddr = "127.0.0.1:54321"
	r.ServeHTTP(rec2, req2)
	if rec2.Code != http.StatusOK {
		t.Fatalf("unscoped GET status = %d, want 200", rec2.Code)
	}
	if lookupCalls.Load() != 0 {
		t.Fatalf("unscoped-only snapshot visibility calls = %d, want 0", lookupCalls.Load())
	}
	var payload struct {
		Events  []networkactivity.Event `json:"events"`
		Pending []networkactivity.Event `json:"pending"`
	}
	if err := json.Unmarshal(rec2.Body.Bytes(), &payload); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if len(payload.Events) != 2 {
		t.Fatalf("unscoped events len = %d, want 2", len(payload.Events))
	}
}

func TestNetworkActivityPostClearAndDecisionVisibility(t *testing.T) {
	networkactivity.Device.Clear("")
	airgap.ResetBlockedCount()
	t.Cleanup(func() {
		networkactivity.Device.Clear("")
		airgap.ResetBlockedCount()
	})

	var clearCalls atomic.Int64
	nodeSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/internal/v1/local/airgap/clear" && r.Method == http.MethodPost {
			clearCalls.Add(1)
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true})
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer nodeSrv.Close()

	var lookupCalls atomic.Int64
	a := &App{
		cfg: config.Config{
			NodeServicesURL:           nodeSrv.URL,
			NodeServicesInternalToken: "test-token",
		},
		roomParticipationLookup: func(_ context.Context, _ string, roomIDs []string) map[string]bool {
			lookupCalls.Add(1)
			out := make(map[string]bool, len(roomIDs))
			for _, id := range roomIDs {
				if id == "room-allowed" {
					out[id] = true
				}
			}
			return out
		},
	}
	defer a.closeNodeServicesLoopbackClient()

	deniedCh := make(chan bool, 1)
	allowedCh := make(chan bool, 1)
	a.activity.mu.Lock()
	a.activity.waiting = map[string]pendingSend{
		"p-denied":  {owner: "acct-1", event: networkactivity.Event{ID: "p-denied", Room: "room-denied", State: "pending"}, answer: deniedCh},
		"p-allowed": {owner: "acct-1", event: networkactivity.Event{ID: "p-allowed", Room: "room-allowed", State: "pending"}, answer: allowedCh},
	}
	a.activity.mu.Unlock()

	r := gin.New()
	r.Use(func(c *gin.Context) {
		c.Set("request_id", "test-req")
		c.Set(principalKey, principal{Session: store.GetActiveSessionRow{AccountID: "acct-1"}})
		c.Next()
	})
	r.POST("/v0/local/network-activity", a.networkActivity)

	// 1. Approving pending decision in a denied room fails with 400.
	reqDenied := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:8080/v0/local/network-activity", strings.NewReader(`{"action":"approve","id":"p-denied"}`))
	reqDenied.RemoteAddr = "127.0.0.1:54321"
	recDenied := httptest.NewRecorder()
	r.ServeHTTP(recDenied, reqDenied)
	if recDenied.Code != http.StatusBadRequest {
		t.Fatalf("denied-room approve status = %d, want 400", recDenied.Code)
	}

	// 2. Approving pending decision in an allowed room succeeds with 204.
	reqAllowed := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:8080/v0/local/network-activity", strings.NewReader(`{"action":"approve","id":"p-allowed"}`))
	reqAllowed.RemoteAddr = "127.0.0.1:54321"
	recAllowed := httptest.NewRecorder()
	r.ServeHTTP(recAllowed, reqAllowed)
	if recAllowed.Code != http.StatusNoContent {
		t.Fatalf("allowed-room approve status = %d, want 204", recAllowed.Code)
	}
	if !<-allowedCh {
		t.Fatal("expected allowed pending decision to receive true")
	}

	// 3. Clear runs 0 additional visibility lookups and notifies Node Services.
	beforeClearLookups := lookupCalls.Load()
	reqClear := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:8080/v0/local/network-activity", strings.NewReader(`{"action":"clear"}`))
	reqClear.RemoteAddr = "127.0.0.1:54321"
	recClear := httptest.NewRecorder()
	r.ServeHTTP(recClear, reqClear)
	if recClear.Code != http.StatusNoContent {
		t.Fatalf("clear status = %d, want 204", recClear.Code)
	}
	if lookupCalls.Load() != beforeClearLookups {
		t.Fatalf("clear triggered %d visibility lookups, want 0", lookupCalls.Load()-beforeClearLookups)
	}
	if clearCalls.Load() != 1 {
		t.Fatalf("node services clear calls = %d, want 1", clearCalls.Load())
	}
}

package app

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	api "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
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
		r.Header.Set("Origin", tc.origin)
		if got := localDisplay(r); got != tc.want {
			t.Errorf("display access %+v: %v", tc, got)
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

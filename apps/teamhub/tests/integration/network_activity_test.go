package integration_test

import (
	"bytes"
	"encoding/base64"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/app"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/websearch"
	api "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestNetworkActivitySearchPermission(t *testing.T) {
	allowParallelIntegrationTest(t)
	var calls, sent atomic.Int64
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n, _ := io.Copy(io.Discard, r.Body)
		calls.Add(1)
		sent.Add(n)
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"results":[{"title":"Result","url":"https://example.org","highlights":["snippet"]}]}`)
	}))
	registerIntegrationServerCleanup(t, provider)
	env, alice, issued, room := newAgentCLIIdentity(t, withConfig(func(cfg *config.Config) {
		cfg.ExternalApps.SecretEncryptionKey = base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{6}, 32))
	}), withDeps(func(d *app.Deps) {
		d.WebSearch = websearch.Endpoints{Exa: provider.URL, Client: provider.Client()}
	}))
	if status, _, body := env.request(alice, http.MethodPut, "/v0/web-search/backends/exa/key", map[string]any{"api_key": "exa-test-key"}, ""); status != http.StatusOK {
		t.Fatalf("save exa key: %d %s", status, body)
	}
	const endpoint = "/v0/local/network-activity"
	control := func(action, id string) int {
		status, _, _ := env.request(alice, http.MethodPost, endpoint, map[string]string{"action": action, "id": id}, "")
		return status
	}
	snapshot := func() api.NetworkActivitySnapshot {
		status, _, body := env.request(alice, http.MethodGet, endpoint, nil, "")
		if status != 200 || strings.Contains(string(body), "canary") || strings.Contains(string(body), "/search") {
			t.Fatalf("snapshot status %d or unsafe metadata", status)
		}
		var data api.NetworkActivitySnapshot
		decode(t, body, &data)
		return data
	}
	if control("enable", "") != 204 || !snapshot().Confirm {
		t.Fatal("could not enable confirmation")
	}
	for i, choice := range []string{"deny", "approve"} {
		result := make(chan int, 1)
		go func() {
			code, _ := postAgentInRoom(t, env, issued.AccessToken, room, "/api/agent/v1/web/search", map[string]any{"backend": "exa", "query": "canary"})
			result <- code
		}()
		var pending []api.NetworkActivityEvent
		limit := time.Now().Add(5 * time.Second)
		for time.Now().Before(limit) {
			pending = snapshot().Pending
			if len(pending) > 0 {
				break
			}
			select {
			case status := <-result:
				t.Fatalf("search returned before approval: %d", status)
			default:
			}
			time.Sleep(15 * time.Millisecond)
		}
		if len(pending) != 1 || calls.Load() != 0 {
			t.Fatalf("pending %d, premature sends %d", len(pending), calls.Load())
		}
		e := pending[0]
		if e.Room == nil || *e.Room != room || e.Sent <= 0 || e.Kind != "query" || e.Target != strings.TrimPrefix(provider.URL, "http://") {
			t.Fatalf("wrong search preview %+v", e)
		}
		if control(choice, e.Id) != 204 || control("approve", e.Id) != 400 {
			t.Fatal("decision was not single-use")
		}
		status := <-result
		if (i == 0 && (status != 403 || calls.Load() != 0)) || (i == 1 && (status != 200 || calls.Load() != 1 || sent.Load() != e.Sent)) {
			t.Fatalf("%s: status=%d, calls=%d, bytes=%d, preview=%d", choice, status, calls.Load(), sent.Load(), e.Sent)
		}
		t.Logf("%s status %d provider calls %d bytes %d", choice, status, calls.Load(), sent.Load())
	}
	var observed int64
	for _, e := range snapshot().Events {
		observed += e.Sent
	}
	if observed != sent.Load() || control("clear", "") != 204 || len(snapshot().Events) > 0 {
		t.Fatalf("observed %d, received %d", observed, sent.Load())
	}
}

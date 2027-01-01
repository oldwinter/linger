package networkactivity

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestStreamRedirectRetryAndMinimization(t *testing.T) {
	var sent atomic.Int64
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n, _ := io.Copy(io.Discard, r.Body)
		sent.Add(n + int64(len(r.URL.RawQuery)))
		if r.URL.Path == "/private-file.pdf" {
			w.Header().Set("Location", "/second?private=secret")
			w.WriteHeader(http.StatusTemporaryRedirect)
			return
		}
		_, _ = io.WriteString(w, "hello")
		w.(http.Flusher).Flush()
		_, _ = io.WriteString(w, "world")
	}))
	defer srv.Close()
	nextID, issuedIDs := newDeterministicTestIDs("cafebabe")
	l := &Ledger{newID: nextID}
	ctx := l.WithScope(context.Background(), Scope{Owner: "account", Room: "r", Turn: "turn"}, nil)
	c := &http.Client{Transport: ServerTransport(nil, "model", "prompt")}
	for i := 0; i < 2; i++ {
		req, _ := http.NewRequestWithContext(ctx, http.MethodPost, srv.URL+"/private-file.pdf?private=secret", strings.NewReader("private prompt"))
		req.Header.Set("Authorization", "private-token")
		resp, err := c.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		if _, err = io.Copy(io.Discard, resp.Body); err != nil {
			t.Fatal(err)
		}
		_ = resp.Body.Close()
	}
	events := l.Snapshot("account")
	ids := map[string]bool{}
	var up, down int64
	for _, e := range events {
		ids[e.ID] = true
		up += e.Sent
		down += e.Received
		if e.Room != "r" || e.Turn != "turn" || e.Boundary != "local" || e.Estimated {
			t.Errorf("incorrect attribution: %+v", e)
		}
	}
	if up != sent.Load() || down != 20 || len(ids) != 4 {
		t.Fatalf("got %d/%d over %d, expected %d/20 over four sends", up, down, len(ids), sent.Load())
	}
	b, err := json.Marshal(events)
	if err != nil {
		t.Fatal(err)
	}
	assertNoSensitiveLeaks(t, b, []string{"secret", "private", "prompt text", "hello", "Authorization", "account", "second", "pdf"}, 0, issuedIDs())
	if len(l.Snapshot("other")) != 0 {
		t.Error("leaked account activity")
	}
	t.Logf("two POSTs with 307 redirects: four network sends, %d bytes sent, %d bytes received", up, down)
}

func TestPeerClassification(t *testing.T) {
	for _, tc := range []struct {
		addr  string
		proxy bool
		want  string
	}{
		{"127.0.0.1", false, "local"}, {"::1", false, "local"}, {"::1", true, "proxy"}, {"192.168.2.9", true, "lan"}, {"127.0.0.1", true, "proxy"}, {"10.1.2.3", false, "lan"}, {"192.168.1.2", false, "lan"}, {"fd00::1", false, "lan"}, {"203.0.113.10", false, "internet"}, {"0.0.0.0", false, "unknown"},
	} {
		if got := boundary(&net.TCPAddr{IP: net.ParseIP(tc.addr)}, tc.proxy); got != tc.want {
			t.Errorf("%s => %s", tc.addr, got)
		}
	}
	if target("tenant-token.sensitive.example") != "…" {
		t.Fatal("retained arbitrary host")
	}
	for _, allowed := range []string{
		"discord.com",
		"gateway.discord.gg",
		"gateway-us-east1-b.discord.gg",
		"us-east1-b.gateway.discord.gg",
		"cdn.discordapp.com",
		"media.discordapp.net",
		"wss-primary.slack.com",
		"wss-backup.slack.com",
		"api.dingtalk.com",
		"oapi.dingtalk.com",
		"wss-open-connection.dingtalk.com",
		"ilinkai.weixin.qq.com",
		"novac2c.cdn.weixin.qq.com",
	} {
		if got := target(allowed); got != allowed {
			t.Errorf("target(%q) = %q, want %q", allowed, got, allowed)
		}
	}
	for _, rejected := range []string{
		"discord.gg",
		"discord.gg.evil.com",
		"a.b.discord.gg",
		"-bad.discord.gg",
		"evil-discord.com",
		"cdn.discordapp.com.evil.com",
		"wss-tenant.slack.com",
		"wss-evil.slack.com",
		"tenant.api.dingtalk.com",
		"wss-tenant.dingtalk.com",
		"evil.cdn.weixin.qq.com",
	} {
		if got := target(rejected); got != "…" {
			t.Errorf("target(%q) = %q, want ellipsis", rejected, got)
		}
	}
}

func TestBoundedConcurrentCaptureAndClear(t *testing.T) {
	l := &Ledger{}
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Go(func() {
			for j := 0; j < 380; j++ {
				l.record(Event{ID: fmt.Sprintf("ev-%d-%d", i, j), owner: "a", Received: 1})
				if j%100 == 0 {
					l.Snapshot("a")
				}
			}
		})
	}
	wg.Wait()
	if n := len(l.Snapshot("a")); n != MaxEvents {
		t.Fatalf("length %d", n)
	}
	l.record(Event{owner: "b", ID: "second"})
	l.Clear("a")
	if len(l.Snapshot("a")) != 0 || len(l.Snapshot("b")) != 1 {
		t.Fatal("clear crossed owner boundary")
	}
	l.prune(time.Now().Add(Retention + time.Second).UnixMilli())
	if len(l.events) > 0 {
		t.Fatal("expired records remain")
	}
}

func TestCancellationKeepsApplicationBytes(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, "chunk")
		w.(http.Flusher).Flush()
		<-r.Context().Done()
	}))
	defer srv.Close()
	l := &Ledger{}
	ctx, cancel := context.WithCancel(l.WithScope(context.Background(), Scope{}, nil))
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, http.MethodPost, srv.URL, strings.NewReader("test"))
	resp, err := (&http.Client{Transport: ServerTransport(nil, "model", "prompt")}).Do(req)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = io.ReadFull(resp.Body, make([]byte, 5)); err != nil {
		t.Fatal(err)
	}
	cancel()
	_ = resp.Body.Close()
	var up, down int64
	events := l.Snapshot("")
	for _, e := range events {
		up += e.Sent
		down += e.Received
	}
	if up != 4 || down != 5 || events[len(events)-1].State != "cancelled" {
		t.Fatalf("unexpected partial transfer: %+v", events)
	}
}

// reportedPeer changes only the peer metadata supplied to httptrace. All
// requests and replies still travel through an actual loopback HTTP server.
type reportedPeer struct {
	net.Conn
	address net.Addr
}

func (c reportedPeer) RemoteAddr() net.Addr { return c.address }

func TestControlledBoundaries(t *testing.T) {
	for _, tc := range []struct {
		peer, want string
		opaque     bool
	}{
		{"192.168.2.5", "lan", false}, {"203.0.113.8", "internet", false}, {"127.0.0.1", "proxy", true},
	} {
		t.Run(tc.want, func(t *testing.T) {
			var read atomic.Int64
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				n, _ := io.Copy(io.Discard, r.Body)
				read.Add(n)
				_, _ = io.WriteString(w, "reply")
			}))
			defer server.Close()
			tr := &http.Transport{DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
				c, err := (&net.Dialer{}).DialContext(ctx, network, addr)
				if err != nil {
					return nil, err
				}
				return reportedPeer{c, &net.TCPAddr{IP: net.ParseIP(tc.peer), Port: 443}}, nil
			}}
			defer tr.CloseIdleConnections()
			l := &Ledger{}
			ctx := l.WithScope(context.Background(), Scope{Room: "r", Turn: "t"}, nil)
			request, _ := http.NewRequestWithContext(ctx, http.MethodPost, server.URL, strings.NewReader("question"))
			client := &http.Client{Transport: DeviceTransport(tr, "model", "prompt", tc.opaque)}
			resp, err := client.Do(request)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := io.Copy(io.Discard, resp.Body); err != nil {
				t.Fatal(err)
			}
			_ = resp.Body.Close()
			var sent, received int64
			for _, event := range l.Snapshot("") {
				if event.Boundary != tc.want || event.Room != "r" || event.Turn != "t" {
					t.Fatalf("wrong path %+v", event)
				}
				sent += event.Sent
				received += event.Received
			}
			if sent != read.Load() || sent != 8 || received != 5 {
				t.Fatalf("server got %d, observed %d/%d", read.Load(), sent, received)
			}
			t.Logf("controlled peer %s, transport sent %d, received %d", tc.want, sent, received)
		})
	}
}

func TestGuardedServerTransportBlocksWithZeroEgress(t *testing.T) {
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		_, _ = io.WriteString(w, "unexpected")
	}))
	defer srv.Close()

	l := &Ledger{}
	for _, src := range []string{SourceSync, SourceRelay, SourceGarden} {
		t.Run(src, func(t *testing.T) {
			ctx := l.WithScope(context.Background(), Scope{Owner: "acct-1"}, nil)
			client := &http.Client{
				Transport: GuardedServerTransport(nil, l, src, "publish", func(context.Context, Event) bool {
					return false
				}),
			}
			req, _ := http.NewRequestWithContext(ctx, http.MethodPost, srv.URL+"/v1/test", strings.NewReader("payload"))
			resp, err := client.Do(req)
			if resp != nil {
				_ = resp.Body.Close()
			}
			if !errors.Is(err, ErrBlocked) || !errors.Is(err, ErrDenied) {
				t.Fatalf("err = %v, want ErrBlocked wrapping ErrDenied", err)
			}
		})
	}
	if hits.Load() != 0 {
		t.Fatalf("upstream received %d requests while blocked, want 0", hits.Load())
	}
	events := l.Snapshot("acct-1")
	if len(events) != 3 {
		t.Fatalf("got %d events, want 3: %+v", len(events), events)
	}
	for _, e := range events {
		if e.State != "blocked" || e.Boundary != "blocked" || e.Sent != 0 || e.Received != 0 {
			t.Fatalf("unexpected blocked event: %+v", e)
		}
	}
}

func TestSourceSocketRecordsRelayFramesAndBlocked(t *testing.T) {
	l := &Ledger{}
	sock := NewSourceSocket(l, Scope{Owner: "acct-relay"}, &net.TCPAddr{IP: net.ParseIP("192.168.1.20"), Port: 7787}, "192.168.1.20", SourceRelay, "lan")
	sock.Frame(128, 0)
	sock.Frame(0, 64)
	sock.RecordBlocked()

	events := l.Snapshot("acct-relay")
	if len(events) != 3 {
		t.Fatalf("got %d events, want 3: %+v", len(events), events)
	}
	if events[0].Source != SourceRelay || events[0].Kind != "lan" || events[0].Boundary != "lan" || events[0].Sent != 128 || events[0].State != "sent" {
		t.Fatalf("unexpected sent frame event: %+v", events[0])
	}
	if events[1].Source != SourceRelay || events[1].Received != 64 || events[1].State != "receiving" {
		t.Fatalf("unexpected received frame event: %+v", events[1])
	}
	if events[2].Source != SourceRelay || events[2].State != "blocked" || events[2].Boundary != "blocked" || events[2].Sent != 0 || events[2].Received != 0 {
		t.Fatalf("unexpected blocked socket event: %+v", events[2])
	}
}

func TestRecordTransferRecordsKnownModelHostsAndBytes(t *testing.T) {
	l := &Ledger{}
	l.RecordTransfer(Scope{}, SourceModel, "model_download", "hf-mirror.com", 0, 4096, false, "complete")
	l.RecordTransfer(Scope{}, SourceModel, "model_download", "modelscope.cn", 0, 8192, false, "complete")
	l.RecordTransfer(Scope{}, SourceModel, "model_download", "unlisted.example.com", 0, 128, true, "complete")

	events := l.Snapshot("")
	if len(events) != 3 {
		t.Fatalf("got %d events, want 3: %+v", len(events), events)
	}
	if events[0].Target != "hf-mirror.com" || events[0].Received != 4096 || events[0].Boundary != "internet" || events[0].State != "complete" {
		t.Fatalf("unexpected hf-mirror transfer event: %+v", events[0])
	}
	if events[1].Target != "modelscope.cn" || events[1].Received != 8192 || events[1].Estimated {
		t.Fatalf("unexpected modelscope transfer event: %+v", events[1])
	}
	if events[2].Target != "…" || !events[2].Estimated {
		t.Fatalf("expected unlisted host redacted to ellipsis: %+v", events[2])
	}
}

package main

import (
	"io"
	"log/slog"
	"net"
	"net/http"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/simplexai-labs/linger/apps/relay/internal/connectoringress"
	"github.com/simplexai-labs/linger/apps/relay/internal/relay"
	"pgregory.net/rapid"
)

// Covers commit: 995aa77f8
// Bug class:
// - relay-concurrent-shutdown-coordination

func TestProperty_ShutdownRelayCoordination_995aa77f8(t *testing.T) {
	t.Parallel()
	key := make([]byte, 32)
	for i := range key {
		key[i] = byte(i + 3)
	}
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))

	rapid.Check(t, func(t *rapid.T) {
		withLongPoll := rapid.Bool().Draw(t, "withLongPoll")
		withSlowHTTP := rapid.Bool().Draw(t, "withSlowHTTP")
		withRelayWS := rapid.Bool().Draw(t, "withRelayWS")
		withConnWS := rapid.Bool().Draw(t, "withConnWS")
		timeoutMs := rapid.IntRange(2, 6).Draw(t, "timeoutMs")
		timeout := time.Duration(timeoutMs) * time.Millisecond

		relaySrv := relay.New(relay.Options{Logger: logger})
		connSvc, err := connectoringress.New(connectoringress.Options{
			HostAuthKey:          key,
			Logger:               logger,
			MaxPollWait:          10 * time.Second,
			HostControlPerMinute: 1000,
		})
		if err != nil {
			t.Fatalf("connectoringress.New: %v", err)
		}

		slowStarted := make(chan struct{})
		slowRelease := make(chan struct{})
		defer close(slowRelease)
		pollEntered := make(chan struct{}, 1)

		connMux := http.NewServeMux()
		connSvc.Register(connMux)

		mux := http.NewServeMux()
		mux.HandleFunc("/v1/connectors/", func(w http.ResponseWriter, r *http.Request) {
			if r.Method == http.MethodGet && len(r.URL.Path) > 5 && r.URL.Path[len(r.URL.Path)-5:] == "/poll" {
				select {
				case pollEntered <- struct{}{}:
				default:
				}
			}
			connMux.ServeHTTP(w, r)
		})
		mux.HandleFunc("GET /slow", func(w http.ResponseWriter, r *http.Request) {
			close(slowStarted)
			select {
			case <-slowRelease:
			case <-r.Context().Done():
			}
			w.WriteHeader(http.StatusOK)
		})
		mux.Handle("/", relaySrv.Handler())

		ln, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatalf("net.Listen: %v", err)
		}
		httpSrv := &http.Server{
			Handler:           mux,
			ReadHeaderTimeout: 5 * time.Second,
		}
		serveDone := make(chan struct{})
		go func() {
			defer close(serveDone)
			_ = httpSrv.Serve(ln)
		}()
		defer func() {
			_ = httpSrv.Close()
			<-serveDone
		}()

		baseURL := "http://" + ln.Addr().String()
		wsBaseURL := "ws://" + ln.Addr().String()
		hostID := "host_main_shutdown"
		token := connectoringress.DeriveHostToken(key, hostID)

		var pollDone chan int
		if withLongPoll {
			pollDone = make(chan int, 1)
			go func() {
				req, reqErr := http.NewRequest(http.MethodGet, baseURL+"/v1/connectors/hosts/"+hostID+"/poll?wait_ms=10000", nil)
				if reqErr != nil {
					pollDone <- -1
					return
				}
				req.Header.Set("Authorization", "Bearer "+token)
				resp, doErr := http.DefaultClient.Do(req)
				if doErr != nil {
					pollDone <- -2
					return
				}
				defer resp.Body.Close()
				_, _ = io.Copy(io.Discard, resp.Body)
				pollDone <- resp.StatusCode
			}()
			// Wait until the long-poll handler has been entered before calling shutdownRelay.
			<-pollEntered
			time.Sleep(500 * time.Microsecond)
		}

		var slowDone chan struct{}
		if withSlowHTTP {
			slowDone = make(chan struct{})
			go func() {
				defer close(slowDone)
				resp, doErr := http.DefaultClient.Get(baseURL + "/slow")
				if doErr == nil && resp != nil {
					_, _ = io.Copy(io.Discard, resp.Body)
					_ = resp.Body.Close()
				}
			}()
			<-slowStarted
		}

		var relayWSClosed atomic.Bool
		if withRelayWS {
			c, resp, dialErr := websocket.DefaultDialer.Dial(wsBaseURL+"/v1/host", nil)
			if resp != nil && resp.Body != nil {
				_ = resp.Body.Close()
			}
			if dialErr != nil {
				t.Fatalf("dial relay ws: %v", dialErr)
			}
			go func() {
				defer c.Close()
				for {
					if _, _, readErr := c.ReadMessage(); readErr != nil {
						relayWSClosed.Store(true)
						return
					}
				}
			}()
		}

		var connWSClosed atomic.Bool
		if withConnWS {
			hdr := http.Header{"Authorization": {"Bearer " + token}}
			c, resp, dialErr := websocket.DefaultDialer.Dial(wsBaseURL+"/v1/connectors/hosts/"+hostID+"/ws", hdr)
			if resp != nil && resp.Body != nil {
				_ = resp.Body.Close()
			}
			if dialErr != nil {
				t.Fatalf("dial connector ws: %v", dialErr)
			}
			go func() {
				defer c.Close()
				for {
					if _, _, readErr := c.ReadMessage(); readErr != nil {
						connWSClosed.Store(true)
						return
					}
				}
			}()
		}

		start := time.Now()
		shutErr := shutdownRelay(httpSrv, relaySrv, connSvc, timeout)
		elapsed := time.Since(start)

		// Even when slow HTTP hits DeadlineExceeded, shutdownRelay forces httpSrv.Close() and returns nil.
		if shutErr != nil {
			t.Fatalf("shutdownRelay returned unexpected error: %v", shutErr)
		}

		// When no stalling HTTP request exists, BeginShutdown unblocks long-polls promptly without waiting 10s.
		if !withSlowHTTP && elapsed > time.Second {
			t.Fatalf("shutdownRelay stalled for %v without slow HTTP handler", elapsed)
		}
		if withSlowHTTP && elapsed > timeout+500*time.Millisecond {
			t.Fatalf("shutdownRelay exceeded bounded timeout %v: took %v", timeout, elapsed)
		}

		if withLongPoll {
			select {
			case code := <-pollDone:
				if code != http.StatusOK && !withSlowHTTP {
					t.Fatalf("long-poll status=%d, want 200", code)
				}
			case <-time.After(time.Second):
				t.Fatalf("long-poll did not terminate during shutdownRelay")
			}
		}

		// WebSockets must be drained concurrently even when a slow HTTP request exhausts shutdownTimeout.
		waitClosed := func(flag *atomic.Bool, name string) {
			deadline := time.Now().Add(500 * time.Millisecond)
			for !flag.Load() && time.Now().Before(deadline) {
				time.Sleep(500 * time.Microsecond)
			}
			if !flag.Load() {
				t.Fatalf("%s WebSocket was not closed during shutdownRelay", name)
			}
		}
		if withRelayWS {
			waitClosed(&relayWSClosed, "relay")
		}
		if withConnWS {
			waitClosed(&connWSClosed, "connector")
		}
		if withSlowHTTP {
			select {
			case <-slowDone:
			case <-time.After(time.Second):
				t.Fatalf("slow HTTP request was not aborted by forced Close")
			}
		}
	})
}

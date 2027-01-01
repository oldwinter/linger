// Command testserver runs a Mobile Gateway on loopback with a fixed key and a
// fake TeamHub, so the Mobile App's session tests can talk to the real Go
// responder. It prints one JSON line with its address, then serves until its
// standard input closes.
package main

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/riverqueue/river"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/mobilegateway"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/mobilepush"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

type phones struct {
	mu    sync.Mutex
	known map[string]mobilegateway.Phone
	spent bool
	// approve plays the Human: it approves a pending phone shortly after it
	// pairs.
	approve func(phoneID string)
}

func (p *phones) Resume(_ context.Context, key []byte) (mobilegateway.Phone, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	phone, ok := p.known[string(key)]
	if !ok {
		return mobilegateway.Phone{}, mobilegateway.ErrUnknownPhone
	}
	return phone, nil
}

func (p *phones) Pair(_ context.Context, request mobilegateway.PairRequest) (mobilegateway.Phone, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.spent || request.Invite != "test-invite" {
		return mobilegateway.Phone{}, mobilegateway.ErrInviteInvalid
	}
	p.spent = true
	p.known[string(request.PublicKey)] = mobilegateway.Phone{ID: "phone_test", SessionDigest: []byte("digest")}
	go func() {
		time.Sleep(200 * time.Millisecond)
		p.approve("phone_test")
	}()
	return mobilegateway.Phone{ID: "phone_test", Pending: true, ConfirmationCode: "123456"}, nil
}

type pushGrantRecord struct {
	phoneID    string
	grant      string
	serviceURL string
	replies    bool
	decisions  bool
	whenActive bool
}

type memPushStore struct {
	mu          sync.Mutex
	records     map[string]*pushGrantRecord
	lastMessage store.GetMobilePushMessageRow
}

func newMemPushStore() *memPushStore {
	return &memPushStore{records: map[string]*pushGrantRecord{}}
}

func (m *memPushStore) setGrant(phoneID, grant, serviceURL string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	rec := m.records[phoneID]
	if rec == nil {
		rec = &pushGrantRecord{phoneID: phoneID, replies: true, decisions: true}
		m.records[phoneID] = rec
	}
	rec.grant = grant
	rec.serviceURL = serviceURL
}

func (m *memPushStore) setPrefs(phoneID string, replies, decisions, whenActive bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	rec := m.records[phoneID]
	if rec == nil {
		rec = &pushGrantRecord{phoneID: phoneID}
		m.records[phoneID] = rec
	}
	rec.replies = replies
	rec.decisions = decisions
	rec.whenActive = whenActive
}

func (m *memPushStore) setMessage(row store.GetMobilePushMessageRow) {
	m.mu.Lock()
	m.lastMessage = row
	m.mu.Unlock()
}

func (m *memPushStore) GetMobilePushMessage(context.Context, string) (store.GetMobilePushMessageRow, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.lastMessage, nil
}

func (m *memPushStore) ListPushTargetsForRoom(context.Context, store.ListPushTargetsForRoomParams) ([]store.ListPushTargetsForRoomRow, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]store.ListPushTargetsForRoomRow, 0, len(m.records))
	for _, rec := range m.records {
		if rec.grant == "" || rec.serviceURL == "" {
			continue
		}
		out = append(out, store.ListPushTargetsForRoomRow{
			ID:             rec.phoneID,
			AccountID:      "account_test",
			HumanActorID:   "actor_human_test",
			PushGrant:      rec.grant,
			PushServiceUrl: rec.serviceURL,
			PushReplies:    rec.replies,
			PushDecisions:  rec.decisions,
			PushWhenActive: rec.whenActive,
		})
	}
	return out, nil
}

func (m *memPushStore) ClearPairedPhonePushGrant(_ context.Context, arg store.ClearPairedPhonePushGrantParams) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if rec := m.records[arg.ID]; rec != nil {
		rec.grant = ""
		rec.serviceURL = ""
	}
	return nil
}

func (m *memPushStore) GetBrowserTakeoverAlertRoom(context.Context, string) (store.GetBrowserTakeoverAlertRoomRow, error) {
	return store.GetBrowserTakeoverAlertRoomRow{}, nil
}

func (m *memPushStore) ListBrowserTakeoverRuns(context.Context, store.ListBrowserTakeoverRunsParams) ([]store.ListBrowserTakeoverRunsRow, error) {
	return nil, nil
}

func (m *memPushStore) GetMobilePushFailedRun(context.Context, string) (store.GetMobilePushFailedRunRow, error) {
	return store.GetMobilePushFailedRunRow{}, nil
}

func handler(pushStore *memPushStore, relays []mobilegateway.Relay) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /v0/me", func(w http.ResponseWriter, r *http.Request) {
		_, ok := mobilegateway.PhoneSession(r.Context())
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"phone_session": ok,
			"account": map[string]any{
				"id":           "account_test",
				"email":        "test@linger.local",
				"display_name": "Test Human",
			},
			"actors": []map[string]any{{
				"id":           "actor_human_test",
				"tenant_id":    "tenant_e2e",
				"kind":         "human",
				"display_name": "Test Human",
			}},
		})
	})
	mux.HandleFunc("GET /v0/tenants", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"items": []map[string]any{{
				"id":   "tenant_e2e",
				"name": "E2E Workspace",
			}},
		})
	})
	mux.HandleFunc("GET /v0/tenants/{tenant}/rooms", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"items": []any{}})
	})
	mux.HandleFunc("GET /v0/tenants/{tenant}/inbox/needs-you", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"generated_at": time.Now().UTC().Format(time.RFC3339),
			"counts":       map[string]int{"needs_you": 2, "waiting": 0, "snoozed": 0},
			"decisions": []map[string]any{{
				"decision_id":                  "dec_e2e_1",
				"message_id":                   "msg_dec_1",
				"room_id":                      "room_e2e",
				"room_name":                    "Engineering",
				"room_kind":                    "group",
				"created_at":                   time.Now().UTC().Format(time.RFC3339),
				"snoozed":                      false,
				"room_member_decision_allowed": true,
				"card":                         map[string]any{"kind": "approval", "title": "Deploy release"},
			}},
			"waiting_work_items": []any{},
			"herdr_terminals": []map[string]any{{
				"id":              "term_e2e_1",
				"computer_id":     "comp_e2e",
				"computer_name":   "Studio Mac",
				"computer_online": true,
				"address":         "main/claude",
				"turn":            "blocked",
				"status_ms":       12000,
				"block_kind":      "permission",
				"block_reason":    "Approve bash tool call",
				"updated_at":      time.Now().UTC().Format(time.RFC3339),
				"snoozed":         false,
			}},
		})
	})
	mux.HandleFunc("GET /v0/library/documents", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"items": []any{}})
	})
	mux.HandleFunc("GET /v0/mobile/relays", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"items": relays})
	})
	mux.HandleFunc("PUT /v0/me/phone/push-grant", func(w http.ResponseWriter, r *http.Request) {
		phoneID, ok := mobilegateway.PhoneID(r.Context())
		if !ok {
			http.Error(w, "phone only", http.StatusForbidden)
			return
		}
		var req struct {
			Grant      string `json:"grant"`
			ServiceURL string `json:"service_url"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil || req.Grant == "" || req.ServiceURL == "" {
			http.Error(w, "invalid request", http.StatusBadRequest)
			return
		}
		pushStore.setGrant(phoneID, req.Grant, req.ServiceURL)
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("DELETE /v0/me/phone/push-grant", func(w http.ResponseWriter, r *http.Request) {
		phoneID, ok := mobilegateway.PhoneID(r.Context())
		if !ok {
			http.Error(w, "phone only", http.StatusForbidden)
			return
		}
		pushStore.setGrant(phoneID, "", "")
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("PUT /v0/me/phone/push-preferences", func(w http.ResponseWriter, r *http.Request) {
		phoneID, ok := mobilegateway.PhoneID(r.Context())
		if !ok {
			http.Error(w, "phone only", http.StatusForbidden)
			return
		}
		var req struct {
			Replies    bool `json:"replies"`
			Decisions  bool `json:"decisions"`
			WhenActive bool `json:"when_active"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, "invalid request", http.StatusBadRequest)
			return
		}
		pushStore.setPrefs(phoneID, req.Replies, req.Decisions, req.WhenActive)
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("POST /v0/rooms/{room}/messages", func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusCreated)
		_, _ = w.Write(body)
	})
	mux.HandleFunc("POST /v0/rooms/{room}/message-attachment-uploads", func(w http.ResponseWriter, r *http.Request) {
		n, _ := io.Copy(io.Discard, r.Body)
		w.Header().Set("Content-Type", "application/json")
		_, _ = fmt.Fprintf(w, `{"bytes":%d}`, n)
	})
	mux.HandleFunc("GET /v0/events", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		for i := range 3 {
			_, _ = fmt.Fprintf(w, "event: tick\ndata: %d\n\n", i)
			w.(http.Flusher).Flush()
			select {
			case <-r.Context().Done():
				return
			case <-time.After(20 * time.Millisecond):
			}
		}
		<-r.Context().Done()
	})
	mux.HandleFunc("GET /v0/documents/{id}/downloads", func(w http.ResponseWriter, r *http.Request) {
		size, _ := strconv.Atoi(r.URL.Query().Get("size"))
		w.Header().Set("Content-Type", "application/octet-stream")
		_, _ = w.Write(bytes.Repeat([]byte("x"), size))
	})
	return mux
}

func buildPushHTTPClient(caPEM string) (*http.Client, error) {
	caPEM = strings.TrimSpace(caPEM)
	if caPEM == "" {
		return &http.Client{Timeout: 10 * time.Second}, nil
	}
	pool := x509.NewCertPool()
	if !pool.AppendCertsFromPEM([]byte(caPEM)) {
		return nil, fmt.Errorf("parse CA cert from -push-ca-pem")
	}
	tr := http.DefaultTransport.(*http.Transport).Clone()
	tr.TLSClientConfig = &tls.Config{
		MinVersion: tls.VersionTLS12,
		RootCAs:    pool,
	}
	return &http.Client{Transport: tr, Timeout: 10 * time.Second}, nil
}

func startControlServer(ctx context.Context, hostID string, pushStore *memPushStore, caPEM string) (string, error) {
	httpClient, err := buildPushHTTPClient(caPEM)
	if err != nil {
		return "", err
	}
	worker := mobilepush.NewWorkerWithStore(pushStore, hostID, httpClient, slog.New(slog.NewTextHandler(io.Discard, nil)), nil)
	mux := http.NewServeMux()
	mux.HandleFunc("POST /trigger/decision", func(w http.ResponseWriter, r *http.Request) {
		pushStore.setMessage(store.GetMobilePushMessageRow{
			EventID:         "evt_decision_e2e",
			TenantID:        "tenant_e2e",
			RoomID:          "room_e2e",
			DeciderActorIds: []string{"actor_human_test"},
		})
		if err := worker.Work(r.Context(), &river.Job[mobilepush.Args]{
			Args: mobilepush.Args{EventID: "evt_decision_e2e", TenantID: "tenant_e2e"},
		}); err != nil {
			http.Error(w, err.Error(), http.StatusBadGateway)
			return
		}
		w.WriteHeader(http.StatusAccepted)
	})
	mux.HandleFunc("POST /trigger/terminal-blocked", func(w http.ResponseWriter, r *http.Request) {
		if err := worker.NotifyBlockedTerminal(r.Context(), mobilepush.BlockedTerminalEvent{
			TenantID:   "tenant_e2e",
			TerminalID: "comp_e2e:main/claude",
			Turn:       "blocked",
		}); err != nil {
			http.Error(w, err.Error(), http.StatusBadGateway)
			return
		}
		w.WriteHeader(http.StatusAccepted)
	})
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return "", err
	}
	srv := &http.Server{Handler: mux, ReadHeaderTimeout: 10 * time.Second}
	go func() {
		<-ctx.Done()
		_ = srv.Close()
	}()
	go func() { _ = srv.Serve(ln) }()
	return "http://" + ln.Addr().String(), nil
}

func main() {
	pinnedRelay := flag.Bool("pinned-relay", false, "read loopback WSS Relay credentials from stdin before starting")
	enablePushTrigger := flag.Bool("push-trigger", false, "enable loopback push trigger control endpoint")
	pushCAPEM := flag.String("push-ca-pem", "", "PEM-encoded CA certificate for local TLS Push Service")
	flag.Parse()

	secret := bytes.Repeat([]byte{0x11}, 32)
	key, err := mobilegateway.NewStaticKey(secret)
	if err != nil {
		panic(err)
	}
	phoneStore := &phones{known: map[string]mobilegateway.Phone{}}
	pushStore := newMemPushStore()
	// A Relay URL as the first argument also links the gateway to that Relay,
	// so a test can reach it through a real Relay.
	var relays []mobilegateway.Relay
	if *pinnedRelay {
		var input struct{ URL, Pin, Identity, Token string }
		if err := json.NewDecoder(os.Stdin).Decode(&input); err != nil {
			panic("expected test Relay credentials")
		}
		origin, err := url.Parse(input.URL)
		if err != nil || origin.Scheme != "wss" || !net.ParseIP(origin.Hostname()).IsLoopback() || input.Pin == "" || input.Identity == "" || input.Token == "" {
			panic("expected a pinned loopback WSS Relay")
		}
		relays = []mobilegateway.Relay{{ID: "relay_companion", URL: input.URL, Label: "Companion", SPKIPins: []string{input.Pin}, StaticPublicKey: input.Identity, AuthToken: input.Token}}
	} else if flag.NArg() > 0 && strings.TrimSpace(flag.Arg(0)) != "" {
		relays = []mobilegateway.Relay{{ID: "relay_test", URL: flag.Arg(0), Label: "Test Relay"}}
	}
	gateway := mobilegateway.New(mobilegateway.Config{Key: key, ComputerName: "Test Computer", Relays: relays}, handler(pushStore, relays),
		phoneStore, slog.New(slog.NewTextHandler(io.Discard, nil)))
	phoneStore.approve = func(phoneID string) { gateway.Approve(phoneID, []byte("digest")) }
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		panic(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	go func() {
		_, _ = io.Copy(io.Discard, os.Stdin)
		cancel()
	}()
	controlURL := ""
	if *enablePushTrigger {
		controlURL, err = startControlServer(ctx, gateway.HostID(), pushStore, *pushCAPEM)
		if err != nil {
			panic(err)
		}
	}
	address := listener.Addr().String()
	info := map[string]string{
		"url":      "ws://" + address + "/v1/connect/" + gateway.HostID(),
		"host_key": hex.EncodeToString(gateway.PublicKey()),
		"host_id":  gateway.HostID(),
	}
	if controlURL != "" {
		info["control_url"] = controlURL
	}
	line, _ := json.Marshal(info)
	fmt.Println(string(line))
	if len(relays) > 0 {
		go gateway.Run(ctx)
	}
	gateway.ServeLAN(ctx, listener)
}

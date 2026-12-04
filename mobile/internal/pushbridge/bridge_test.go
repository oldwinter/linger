package pushbridge

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/config"
)

type fakeProvider struct {
	token      string
	regErr     error
	onTokenFn  func(string)
	onMsgFn    func([]byte)
	onOpenedFn func([]byte)
}

func (f *fakeProvider) Configure(context.Context, FirebaseConfig) error { return nil }
func (f *fakeProvider) Register(context.Context) (string, error) {
	if f.regErr != nil {
		return "", f.regErr
	}
	return f.token, nil
}
func (f *fakeProvider) OnToken(fn func(string)) func()   { f.onTokenFn = fn; return func() {} }
func (f *fakeProvider) OnMessage(fn func([]byte)) func() { f.onMsgFn = fn; return func() {} }
func (f *fakeProvider) OnOpened(fn func([]byte)) func()  { f.onOpenedFn = fn; return func() {} }

func TestParsePushHandleAndTokenClassification(t *testing.T) {
	flat := []byte(`{"kind":"terminal_blocked","host_id":"0123456789abcdef0123456789abcdef","room_id":"needs_you","event_id":"term_1"}`)
	h, ok := ParsePushHandle(flat)
	if !ok || h.Kind != "terminal_blocked" || h.RoomID != "needs_you" || h.EventID != "term_1" {
		t.Fatalf("flat parse failed: ok=%v h=%+v", ok, h)
	}

	nested := []byte(`{"aps":{"alert":"Linger"},"data":{"kind":"decision","host_id":"0123456789abcdef0123456789abcdef","room_id":"room_9","event_id":"evt_9"}}`)
	h2, ok := ParsePushHandle(nested)
	if !ok || h2.Kind != "decision" || h2.RoomID != "room_9" {
		t.Fatalf("nested parse failed: ok=%v h=%+v", ok, h2)
	}

	expo := "ExpoPush" + "Token[abcdefgh12345678]"
	if ClassifyToken(expo) != TokenKindExpo {
		t.Fatalf("expected expo token classification")
	}
	apns := "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
	if ClassifyToken(apns) != TokenKindAPNs {
		t.Fatalf("expected apns token classification")
	}
	if MaskToken(expo) == expo || MaskToken(expo) == "" {
		t.Fatalf("MaskToken did not mask token safely: %q", MaskToken(expo))
	}
}

func TestManagerSyncHostGrantAndRevoke(t *testing.T) {
	prefs := config.NewMemoryPreferencesBackend()
	secrets := config.NewMemorySecretsBackend()
	cfgStore := config.NewStore(prefs, secrets)

	const hostID = "0123456789abcdef0123456789abcdef"
	var gotGrant, gotServiceURL string
	var gotPrefs api.PushPreferences
	var deleted bool

	pushSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/push/grants" {
			http.NotFound(w, r)
			return
		}
		var req map[string]string
		_ = json.NewDecoder(r.Body).Decode(&req)
		if req["host_id"] != hostID || req["language"] != "zh-CN" {
			http.Error(w, "bad grant request", http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"grant":"sealed_grant_xyz","expires_at":"2026-12-31T00:00:00Z"}`))
	}))
	defer pushSrv.Close()

	teamhubSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPut && r.URL.Path == "/v0/me/phone/push-grant":
			var req map[string]string
			_ = json.NewDecoder(r.Body).Decode(&req)
			gotGrant = req["grant"]
			gotServiceURL = req["service_url"]
			w.WriteHeader(http.StatusNoContent)
		case r.Method == http.MethodDelete && r.URL.Path == "/v0/me/phone/push-grant":
			deleted = true
			w.WriteHeader(http.StatusNoContent)
		case r.Method == http.MethodPut && r.URL.Path == "/v0/me/phone/push-preferences":
			_ = json.NewDecoder(r.Body).Decode(&gotPrefs)
			w.WriteHeader(http.StatusNoContent)
		default:
			http.NotFound(w, r)
		}
	}))
	defer teamhubSrv.Close()

	client, err := api.NewClient(api.ClientConfig{
		BaseURL:        teamhubSrv.URL,
		Mode:           api.AuthModeCompanion,
		Token:          "comp_" + "unit_tok",
		AllowPlainHTTP: true,
	})
	if err != nil {
		t.Fatal(err)
	}

	apnsHex := "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
	prov := &fakeProvider{token: apnsHex}
	mgr := NewManager(Options{
		ConfigStore: cfgStore,
		Provider:    prov,
		HTTPClient:  pushSrv.Client(),
		Exchanger: func(_ context.Context, kind TokenKind, _ string) (string, error) {
			if kind != TokenKindAPNs {
				return "", errors.New("expected apns")
			}
			return "ExpoPush" + "Token[bridged_apns_1234]", nil
		},
	})
	defer mgr.Close()

	var opened PushHandle
	mgr.Start(nil, nil, func(h PushHandle) { opened = h })
	prov.onOpenedFn([]byte(`{"kind":"decision","host_id":"` + hostID + `","room_id":"room_1","event_id":"evt_1"}`))
	if opened.RoomID != "room_1" || opened.Kind != "decision" {
		t.Fatalf("OnOpened callback mismatch: %+v", opened)
	}

	replies := true
	decisions := true
	host := config.HostProfile{
		ID:             "host_1",
		Name:           "Studio Mac",
		PrimaryURL:     teamhubSrv.URL,
		RelayHostID:    hostID,
		PushServiceURL: pushSrv.URL,
		PushEnabled:    true,
		PushReplies:    &replies,
		PushDecisions:  &decisions,
		PushWhenActive: false,
	}

	st, err := mgr.SyncHostGrant(context.Background(), client, host, "zh-Hans")
	if err != nil {
		t.Fatalf("SyncHostGrant: %v", err)
	}
	if !st.GrantActive || gotGrant != "sealed_grant_xyz" || gotServiceURL != pushSrv.URL || !gotPrefs.Decisions {
		t.Fatalf("unexpected sync result: st=%+v grant=%q svc=%q prefs=%+v", st, gotGrant, gotServiceURL, gotPrefs)
	}
	savedGrant, err := cfgStore.LoadPushGrant(host.ID)
	if err != nil || savedGrant != "sealed_grant_xyz" {
		t.Fatalf("grant not stored in keychain: got=%q err=%v", savedGrant, err)
	}

	// Disabling push revokes grant both remotely and locally.
	host.PushEnabled = false
	st, err = mgr.SyncHostGrant(context.Background(), client, host, "zh-Hans")
	if err != nil || st.GrantActive || !deleted {
		t.Fatalf("revoke failed: st=%+v deleted=%v err=%v", st, deleted, err)
	}
	if _, err := cfgStore.LoadPushGrant(host.ID); !errors.Is(err, config.ErrSecretNotFound) {
		t.Fatalf("expected local grant deleted, got %v", err)
	}
}

package integration_test

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestQuickAskRetryAfterLostResponseCommitsOneMessage(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice, _ := newAnotherMeEnv(t)
	connectAnotherMeComputer(t, env, acmeTenant, "actor_acme_alice")
	roomID := anotherMeRoomID(t, env.pool, "actor_acme_alice")
	const text = "Quick Ask offline replay"
	const key = "pn_f5e8fbaa396a869b0945820c"
	path := "/v0/tenants/" + acmeTenant + "/quick-ask"
	payload := map[string]any{"utterance": text, "source": "mobile", "timeout_ms": 1000}
	first := dropCommittedResponse(t, env, alice, http.MethodPost, path, payload, key)
	status, _, body := env.request(alice, http.MethodPost, path, payload, key)
	if status != http.StatusOK {
		t.Fatalf("retry status=%d body=%s", status, body)
	}
	var a, b struct {
		MessageID string `json:"message_id"`
	}
	decode(t, first, &a)
	decode(t, body, &b)
	if a.MessageID == "" || a.MessageID != b.MessageID {
		t.Fatalf("message IDs differ: %q and %q", a.MessageID, b.MessageID)
	}
	if n := countRows(t, env, "SELECT count(*) FROM messages WHERE room_id=$1 AND body=$2", roomID, text); n != 1 {
		t.Fatalf("committed messages=%d", n)
	}
}

func TestPocketNotesRetryAfterLostResponseKeepsOriginalRevision(t *testing.T) {
	allowParallelIntegrationTest(t)
	env := newRoomMembershipEnv(t)
	alice := env.login("alice", alicePassword)
	path := "/v0/tenants/" + acmeTenant + "/me/pocket-notes"
	status, _, body := env.request(alice, http.MethodGet, path, nil, "")
	if status != http.StatusOK {
		t.Fatalf("list status=%d", status)
	}
	var page struct{ Today string }
	decode(t, body, &page)
	path += "/today?expected_date=" + page.Today
	payload := map[string]string{"text": "original draft", "expected_updated_at": ""}
	first := dropCommittedResponse(t, env, alice, http.MethodPut, path, payload, "")
	status, _, body = env.request(alice, http.MethodPut, path, payload, "")
	if status != http.StatusConflict {
		t.Fatalf("retry status=%d body=%s", status, body)
	}
	var note struct {
		UpdatedAt string `json:"updated_at"`
	}
	decode(t, first, &note)
	if n := countRows(t, env, `
		SELECT count(*) FROM pocket_notes
		WHERE tenant_id=$1 AND note_date=$2::text::date AND body=$3 AND updated_at=$4::text::timestamptz
	`, acmeTenant, page.Today, payload["text"], note.UpdatedAt); n != 1 {
		t.Fatalf("committed notes with original revision=%d", n)
	}
}

func dropCommittedResponse(t *testing.T, env *testEnv, alice *http.Client, method, path string, payload any, key string) []byte {
	t.Helper()
	raw, err := json.Marshal(payload)
	if err != nil {
		t.Fatal(err)
	}

	// Let the real handler commit, then drop its response before any bytes reach the client.
	committed := make(chan *httptest.ResponseRecorder, 1)
	drop := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		response := httptest.NewRecorder()
		env.server.Config.Handler.ServeHTTP(response, r)
		committed <- response
		panic(http.ErrAbortHandler)
	}))
	defer drop.Close()
	req, err := http.NewRequestWithContext(t.Context(), method, drop.URL+path, bytes.NewReader(raw))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	if key != "" {
		req.Header.Set("Idempotency-Key", key)
	}
	if resp, err := alice.Do(req); err == nil {
		_ = resp.Body.Close()
		t.Fatal("first response reached the client")
	} else if !errors.Is(err, io.EOF) {
		t.Fatalf("expected dropped response: %v", err)
	}
	var first *httptest.ResponseRecorder
	select {
	case first = <-committed:
	default:
		t.Fatal("connection closed before the handler returned")
	}
	if first.Code != http.StatusOK {
		t.Fatalf("first request status=%d body=%s", first.Code, first.Body)
	}
	return first.Body.Bytes()
}

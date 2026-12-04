package googleoauth

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func newTestAdapterManager(t *testing.T, handler http.Handler) (*Manager, string) {
	t.Helper()
	srv := httptest.NewServer(handler)
	t.Cleanup(srv.Close)

	ep, err := TestEndpoints(Endpoints{
		TokenURL:     srv.URL + "/token",
		RevokeURL:    srv.URL + "/revoke",
		GmailBase:    srv.URL,
		CalendarBase: srv.URL,
		DriveBase:    srv.URL,
	})
	if err != nil {
		t.Fatalf("TestEndpoints: %v", err)
	}
	store := NewFileStore(t.TempDir(), WithPrivateFSOnly())
	tok := syntheticSecret("bearer", "tok", "live")
	ref := syntheticSecret("refresh", "tok", "live")
	if err := store.Save(context.Background(), Record{
		Credentials: Credentials{
			ClientID:     "111222333444-adapter.apps.googleusercontent.com",
			ClientSecret: syntheticSecret("sec", "adapter", "01"),
			Scopes:       []string{ScopeGmailReadonly, ScopeGmailCompose, ScopeCalendarReadonly, ScopeDriveReadonly},
		},
		Token: TokenSet{
			AccessToken:  tok,
			RefreshToken: ref,
			TokenType:    "Bearer",
			Scopes:       []string{ScopeGmailReadonly, ScopeGmailCompose, ScopeCalendarReadonly, ScopeDriveReadonly},
			ExpiresAt:    time.Now().Add(time.Hour).UTC(),
		},
	}); err != nil {
		t.Fatalf("seed store: %v", err)
	}
	mgr, err := NewManager(store, WithEndpoints(ep))
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	return mgr, tok
}

func TestGmailCalendarDriveAdapters(t *testing.T) {
	ctx := context.Background()
	refreshedToken := syntheticSecret("bearer", "tok", "after401")
	var gmailAuthExpiredOnce atomic.Bool

	mux := http.NewServeMux()
	mux.HandleFunc("/token", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"access_token":"`+refreshedToken+`","token_type":"Bearer","expires_in":3600}`)
	})
	mux.HandleFunc("/gmail/v1/users/me/messages", func(w http.ResponseWriter, r *http.Request) {
		if !gmailAuthExpiredOnce.Swap(true) {
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = io.WriteString(w, `{"error":{"code":401,"message":"Invalid Credentials","status":"UNAUTHENTICATED"}}`)
			return
		}
		if r.Header.Get("Authorization") != "Bearer "+refreshedToken {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		if r.URL.Query().Get("q") != "from:boss" {
			t.Errorf("unexpected gmail query: %s", r.URL.RawQuery)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"messages":[{"id":"msg-1","threadId":"thr-1"}],"resultSizeEstimate":1}`)
	})
	mux.HandleFunc("/gmail/v1/users/me/messages/msg-1", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"id":"msg-1","threadId":"thr-1","snippet":"Quarterly review"}`)
	})
	mux.HandleFunc("/gmail/v1/users/me/drafts", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		var payload struct {
			Message struct {
				Raw string `json:"raw"`
			} `json:"message"`
		}
		if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		decoded, err := base64.RawURLEncoding.DecodeString(payload.Message.Raw)
		if err != nil || !strings.Contains(string(decoded), "Subject: Status Update") {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"id":"draft-99","message":{"id":"msg-99","threadId":"thr-99"}}`)
	})
	mux.HandleFunc("/calendar/v3/users/me/calendarList", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"items":[{"id":"primary","summary":"Work","primary":true}]}`)
	})
	mux.HandleFunc("/calendar/v3/calendars/primary/events", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("q") != "standup" {
			t.Errorf("unexpected calendar query: %s", r.URL.RawQuery)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"items":[{"id":"evt-1","summary":"Daily Standup"}]}`)
	})
	mux.HandleFunc("/calendar/v3/calendars/primary/events/evt-1", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"id":"evt-1","summary":"Daily Standup","location":"Room A"}`)
	})
	mux.HandleFunc("/drive/v3/files", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("q") != "name contains 'Q4'" {
			t.Errorf("unexpected drive query: %s", r.URL.RawQuery)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"files":[{"id":"file-1","name":"Q4 Plan","mimeType":"application/vnd.google-apps.document"}]}`)
	})
	mux.HandleFunc("/drive/v3/files/file-1", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("alt") == "media" {
			_, _ = io.WriteString(w, "hello-drive-bytes")
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"id":"file-1","name":"Q4 Plan","mimeType":"text/plain"}`)
	})
	mux.HandleFunc("/drive/v3/files/file-1/export", func(w http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(w, strings.Repeat("A", 128))
	})
	mux.HandleFunc("/drive/v3/files/redirect-test", func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "https://evil.example.com/steal", http.StatusFound)
	})

	mgr, _ := newTestAdapterManager(t, mux)

	gmail := NewGmailClient(mgr)
	// First call triggers automatic 401 refresh + single retry.
	msgs, err := gmail.ListMessages(ctx, ListMessagesOptions{Query: "from:boss", MaxResults: 10})
	if err != nil {
		t.Fatalf("Gmail.ListMessages: %v", err)
	}
	if len(msgs.Messages) != 1 || msgs.Messages[0].ID != "msg-1" {
		t.Fatalf("unexpected Gmail messages: %+v", msgs)
	}
	msg, err := gmail.GetMessage(ctx, "msg-1", "full")
	if err != nil || msg.Snippet != "Quarterly review" {
		t.Fatalf("Gmail.GetMessage: msg=%+v err=%v", msg, err)
	}
	draft, err := gmail.CreateDraft(ctx, GmailDraftInput{
		To:       []string{"teammate@example.test"},
		Subject:  "Status Update",
		BodyText: "All checks green.",
	})
	if err != nil || draft.ID != "draft-99" {
		t.Fatalf("Gmail.CreateDraft: draft=%+v err=%v", draft, err)
	}
	// Header CRLF injection must fail closed before any network call.
	if _, err := gmail.CreateDraft(ctx, GmailDraftInput{
		To:      []string{"ok@example.test"},
		Subject: "Bad\r\nBcc: attacker@evil.test",
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for CRLF header injection, got %v", err)
	}
	// Path traversal in message ID must fail closed.
	if _, err := gmail.GetMessage(ctx, "../evil", "full"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for path traversal ID, got %v", err)
	}

	cal := NewCalendarClient(mgr)
	cals, err := cal.ListCalendars(ctx, ListCalendarsOptions{MaxResults: 10})
	if err != nil || len(cals.Items) != 1 || !cals.Items[0].Primary {
		t.Fatalf("Calendar.ListCalendars: %+v err=%v", cals, err)
	}
	events, err := cal.ListEvents(ctx, "", ListEventsOptions{Query: "standup", SingleEvents: true})
	if err != nil || len(events.Items) != 1 || events.Items[0].ID != "evt-1" {
		t.Fatalf("Calendar.ListEvents: %+v err=%v", events, err)
	}
	evt, err := cal.GetEvent(ctx, "primary", "evt-1")
	if err != nil || evt.Location != "Room A" {
		t.Fatalf("Calendar.GetEvent: %+v err=%v", evt, err)
	}

	drive := NewDriveClient(mgr)
	files, err := drive.ListFiles(ctx, ListFilesOptions{Query: "name contains 'Q4'", PageSize: 20})
	if err != nil || len(files.Files) != 1 || files.Files[0].ID != "file-1" {
		t.Fatalf("Drive.ListFiles: %+v err=%v", files, err)
	}
	meta, err := drive.GetFile(ctx, "file-1")
	if err != nil || meta.Name != "Q4 Plan" {
		t.Fatalf("Drive.GetFile: %+v err=%v", meta, err)
	}
	raw, err := drive.DownloadFile(ctx, "file-1", 1024)
	if err != nil || string(raw) != "hello-drive-bytes" {
		t.Fatalf("Drive.DownloadFile: %q err=%v", string(raw), err)
	}
	// Response exceeding cap must fail closed with ErrResponseTooLarge.
	if _, err := drive.ExportFile(ctx, "file-1", "text/plain", 32); !errors.Is(err, ErrResponseTooLarge) {
		t.Fatalf("expected ErrResponseTooLarge for capped export, got %v", err)
	}
	// Redirects must be blocked so bearer tokens never leak off-origin.
	if _, err := drive.GetFile(ctx, "redirect-test"); err == nil {
		t.Fatal("expected redirect refusal error")
	}
}

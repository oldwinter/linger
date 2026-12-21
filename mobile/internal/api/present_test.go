package api_test

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"os"
	"strings"
	"testing"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/relaytransport"
)

func TestPresentErrorHumanizes413AndStructuredErrors(t *testing.T) {
	t.Cleanup(func() {
		i18n.SetPreference(config.LanguageEN)
	})
	i18n.SetPreference(config.LanguageEN)

	// TeamHub 413 PAYLOAD_TOO_LARGE with structured details[0].limit_bytes (25 MB)
	err413 := &api.APIError{
		StatusCode: http.StatusRequestEntityTooLarge,
		Code:       "PAYLOAD_TOO_LARGE",
		Message:    "request body exceeds size limit",
		Details:    json.RawMessage(`[{"field":"content","code":"too_large","reason":"file exceeds limit","limit_bytes":26214400}]`),
	}
	if limit, ok := err413.LimitBytes(); !ok || limit != 26214400 {
		t.Fatalf("LimitBytes() = (%d, %v), want (26214400, true)", limit, ok)
	}
	gotEN := api.PresentError(err413)
	if !strings.Contains(gotEN, "25 MB") || strings.Contains(gotEN, "PAYLOAD_TOO_LARGE") || strings.Contains(gotEN, "api 413") {
		t.Fatalf("unexpected EN 413 presentation: %q", gotEN)
	}

	// Verify zh-Hans localization of 413 with limit_bytes.
	i18n.SetPreference(config.LanguageZhHans)
	gotZH := api.PresentError(err413)
	if !strings.Contains(gotZH, "25 MB") || strings.Contains(gotZH, "PAYLOAD_TOO_LARGE") {
		t.Fatalf("unexpected zh-Hans 413 presentation: %q", gotZH)
	}

	i18n.SetPreference(config.LanguageEN)

	// 413 without limit_bytes falls back cleanly.
	err413NoLimit := &api.APIError{
		StatusCode: http.StatusRequestEntityTooLarge,
		Code:       "DOCUMENT_ASSET_TOO_LARGE",
		Message:    "too big",
	}
	if got := api.PresentError(err413NoLimit); strings.Contains(got, "api 413") || strings.Contains(got, "DOCUMENT_ASSET_TOO_LARGE") {
		t.Fatalf("unexpected 413 fallback presentation: %q", got)
	}

	// 401 / 403 / 404 / 429 / 503 / timeout / network errors never leak raw "api NNN CODE:" prefixes.
	cases := []struct {
		name string
		err  error
	}{
		{"401", &api.APIError{StatusCode: 401, Code: "SESSION_EXPIRED", Message: "expired"}},
		{"403", &api.APIError{StatusCode: 403, Code: "FORBIDDEN", Message: "denied"}},
		{"404", &api.APIError{StatusCode: 404, Code: "NOT_FOUND", Message: "missing"}},
		{"429", &api.APIError{StatusCode: 429, Code: "RATE_LIMITED", Message: "slow down"}},
		{"503", &api.APIError{StatusCode: 503, Code: "UNAVAILABLE", Message: "restarting"}},
		{"tls", api.ErrTLSFingerprintMismatch},
		{"plain_http", api.ErrPlainHTTPDisallowed},
		{"timeout", context.DeadlineExceeded},
		{"net_op", &net.OpError{Op: "dial", Net: "tcp", Err: errors.New("connection refused")}},
	}
	for _, tc := range cases {
		got := api.PresentError(tc.err)
		if got == "" {
			t.Errorf("%s: empty presentation", tc.name)
		}
		if strings.HasPrefix(got, "api ") {
			t.Errorf("%s: leaked raw API prefix: %q", tc.name, got)
		}
	}
}

func TestLimitBytesHandlesMalformedAndNonArrayDetails(t *testing.T) {
	var nilErr *api.APIError
	if limit, ok := nilErr.LimitBytes(); ok || limit != 0 {
		t.Fatalf("nil LimitBytes() = (%d, %v), want (0, false)", limit, ok)
	}
	if nilErr.IsUnauthenticated() || nilErr.IsConflict() || nilErr.IsPayloadTooLarge() {
		t.Fatal("nil APIError predicates must return false")
	}

	cases := []struct {
		name      string
		details   json.RawMessage
		wantLimit int64
		wantOK    bool
	}{
		{"empty", nil, 0, false},
		{"null", json.RawMessage(`null`), 0, false},
		{"malformed_json", json.RawMessage(`[{broken`), 0, false},
		{"primitive_string", json.RawMessage(`"25MB"`), 0, false},
		{"primitive_number", json.RawMessage(`1024`), 0, false},
		{"zero_limit", json.RawMessage(`[{"limit_bytes":0}]`), 0, false},
		{"negative_limit", json.RawMessage(`[{"limit_bytes":-512}]`), 0, false},
		{"object_form", json.RawMessage(`{"field":"file","limit_bytes":5242880}`), 5242880, true},
		{"mixed_array", json.RawMessage(`[{"field":"name","code":"required"},{"field":"file","limit_bytes":10485760}]`), 10485760, true},
	}
	for _, tc := range cases {
		e := &api.APIError{
			StatusCode: http.StatusRequestEntityTooLarge,
			Code:       "PAYLOAD_TOO_LARGE",
			Details:    tc.details,
		}
		gotLimit, gotOK := e.LimitBytes()
		if gotOK != tc.wantOK || gotLimit != tc.wantLimit {
			t.Errorf("%s: LimitBytes() = (%d, %v), want (%d, %v)", tc.name, gotLimit, gotOK, tc.wantLimit, tc.wantOK)
		}
		presented := api.PresentError(e)
		if presented == "" || strings.HasPrefix(presented, "api ") {
			t.Errorf("%s: unexpected PresentError: %q", tc.name, presented)
		}
	}
}

func TestPresentErrorKeepsServerDetailLocalized(t *testing.T) {
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })
	serverErr := &api.APIError{
		StatusCode: http.StatusUnprocessableEntity,
		Code:       "VALIDATION_FAILED",
		Message:    "field content is required",
	}

	i18n.SetPreference(config.LanguageEN)
	gotEN := api.PresentError(serverErr)
	if !strings.HasPrefix(gotEN, i18n.Tp(i18n.LocaleEN, "err.request_failed", map[string]any{"code": "VALIDATION_FAILED"})) {
		t.Fatalf("EN message is not the localized generic: %q", gotEN)
	}
	if !strings.Contains(gotEN, "field content is required") || !strings.Contains(gotEN, "Details:") {
		t.Fatalf("EN presentation lost the server detail: %q", gotEN)
	}
	if detail := api.PresentErrorDetail(serverErr); detail != "field content is required" {
		t.Fatalf("PresentErrorDetail = %q", detail)
	}

	i18n.SetPreference(config.LanguageZhHans)
	gotZH := api.PresentError(serverErr)
	if !strings.HasPrefix(gotZH, i18n.Tp(i18n.LocaleZhHans, "err.request_failed", map[string]any{"code": "VALIDATION_FAILED"})) {
		t.Fatalf("zh-Hans message is not the localized generic: %q", gotZH)
	}
	if !strings.Contains(gotZH, "field content is required") || !strings.Contains(gotZH, "\u8be6\u60c5") {
		t.Fatalf("zh-Hans presentation lost the server detail: %q", gotZH)
	}

	// A conflict already tells the user to reload; repeating the server's
	// revision text adds noise instead of action.
	i18n.SetPreference(config.LanguageEN)
	conflict := &api.APIError{StatusCode: http.StatusConflict, Code: "REVISION_CONFLICT", Message: "revision 7 is stale"}
	gotConflict := api.PresentError(conflict)
	if gotConflict != i18n.Tp(i18n.LocaleEN, "err.conflict", nil) {
		t.Fatalf("conflict presentation = %q", gotConflict)
	}
	if detail := api.PresentErrorDetail(conflict); detail != "" {
		t.Fatalf("conflict detail = %q, want empty", detail)
	}

	// Server 5xx bodies keep their diagnostic text.
	i18n.SetPreference(config.LanguageEN)
	server5xx := &api.APIError{StatusCode: http.StatusInternalServerError, Code: "INTERNAL", Message: "workspace index rebuild failed"}
	got5xx := api.PresentError(server5xx)
	if !strings.HasPrefix(got5xx, i18n.Tp(i18n.LocaleEN, "err.server_error", nil)) || !strings.Contains(got5xx, "workspace index rebuild failed") {
		t.Fatalf("5xx presentation = %q", got5xx)
	}

	// Local decoding and filesystem plumbing never reaches the user.
	for _, implementationErr := range []error{
		&json.SyntaxError{Offset: 12},
		&json.UnmarshalTypeError{Value: "object", Type: nil},
		&os.PathError{Op: "open", Path: "/tmp/cache.db", Err: errors.New("permission denied")},
	} {
		if got := api.PresentError(implementationErr); got != i18n.Tp(i18n.LocaleEN, "err.unexpected", nil) {
			t.Fatalf("implementation detail presentation = %q", got)
		}
		if got := api.PresentErrorDetail(implementationErr); got != "" {
			t.Fatalf("implementation detail = %q, want empty", got)
		}
	}

	// Session expiry has actionable localized copy and no noisy detail.
	expired := &api.APIError{StatusCode: http.StatusUnauthorized, Code: "SESSION_EXPIRED", Message: "expired"}
	if got := api.PresentError(expired); strings.Contains(got, "Details:") {
		t.Fatalf("session expiry should not append detail: %q", got)
	}

	// Unknown client errors are localized with the raw text kept as detail.
	raw := errors.New("json: cannot unmarshal object")
	gotRaw := api.PresentError(raw)
	if !strings.HasPrefix(gotRaw, i18n.Tp(i18n.LocaleEN, "err.unexpected", nil)) || !strings.Contains(gotRaw, "cannot unmarshal") {
		t.Fatalf("unexpected error presentation = %q", gotRaw)
	}
	if got := api.PresentError(context.DeadlineExceeded); strings.Contains(got, "Details:") {
		t.Fatalf("timeout should not append detail: %q", got)
	}
	if got := api.PresentErrorDetail(context.DeadlineExceeded); got != "" {
		t.Fatalf("PresentErrorDetail(timeout) = %q, want empty", got)
	}
}

func TestIsConflictMatchesPresentedConflictCopy(t *testing.T) {
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })
	i18n.SetPreference(config.LanguageEN)
	cases := []struct {
		name     string
		err      *api.APIError
		conflict bool
	}{
		{"status_409", &api.APIError{StatusCode: http.StatusConflict, Code: "ANY", Message: "stale"}, true},
		{"code_conflict", &api.APIError{StatusCode: http.StatusUnprocessableEntity, Code: "CONFLICT", Message: "stale"}, true},
		{"code_revision", &api.APIError{StatusCode: http.StatusUnprocessableEntity, Code: "REVISION_CONFLICT", Message: "stale"}, true},
		{"code_stale", &api.APIError{StatusCode: http.StatusUnprocessableEntity, Code: "STALE_REVISION", Message: "stale"}, true},
		{"other_422", &api.APIError{StatusCode: http.StatusUnprocessableEntity, Code: "VALIDATION_FAILED", Message: "bad field"}, false},
	}
	for _, tc := range cases {
		if got := tc.err.IsConflict(); got != tc.conflict {
			t.Errorf("%s: IsConflict = %v, want %v", tc.name, got, tc.conflict)
		}
		if tc.conflict {
			if got := api.PresentError(tc.err); got != i18n.Tp(i18n.LocaleEN, "err.conflict", nil) {
				t.Errorf("%s: conflict copy = %q", tc.name, got)
			}
			if detail := api.PresentErrorDetail(tc.err); detail != "" {
				t.Errorf("%s: conflict detail = %q, want empty", tc.name, detail)
			}
		}
	}
}

func TestPresentErrorDistinguishesPairingErrorsFromExpiredSession(t *testing.T) {
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })

	pairingCases := []struct {
		name    string
		err     *api.APIError
		wantKey string
	}{
		{
			name:    "invalid_code_401",
			err:     &api.APIError{StatusCode: http.StatusUnauthorized, Code: "INVALID_CODE", Message: "Invalid pairing code or PIN."},
			wantKey: "err.pairing_invalid_code",
		},
		{
			name:    "invalid_pin_401",
			err:     &api.APIError{StatusCode: http.StatusUnauthorized, Code: "INVALID_PIN", Message: "Invalid PIN."},
			wantKey: "err.pairing_invalid_code",
		},
		{
			name:    "invalid_pairing_secret_401",
			err:     &api.APIError{StatusCode: http.StatusUnauthorized, Code: "INVALID_PAIRING_SECRET", Message: "invalid pairing code or PIN"},
			wantKey: "err.pairing_invalid_code",
		},
		{
			name:    "generic_401_pairing_message",
			err:     &api.APIError{StatusCode: http.StatusUnauthorized, Code: "Unauthorized", Message: "Invalid pairing code or PIN."},
			wantKey: "err.pairing_invalid_code",
		},
		{
			name:    "pairing_closed_403",
			err:     &api.APIError{StatusCode: http.StatusForbidden, Code: "PAIRING_CLOSED", Message: "Pairing is currently closed on this desktop."},
			wantKey: "err.pairing_closed",
		},
		{
			name:    "pairing_locked_403",
			err:     &api.APIError{StatusCode: http.StatusForbidden, Code: "PAIRING_LOCKED", Message: "Too many failed pairing attempts."},
			wantKey: "err.pairing_locked",
		},
		{
			name:    "session_unavailable_503",
			err:     &api.APIError{StatusCode: http.StatusServiceUnavailable, Code: "SESSION_UNAVAILABLE", Message: "Sign in to Linger on this desktop."},
			wantKey: "err.pairing_session_unavailable",
		},
	}

	for _, loc := range []config.LanguagePreference{config.LanguageEN, config.LanguageZhHans} {
		i18n.SetPreference(loc)
		sessionExpired := i18n.T("err.session_expired")
		for _, tc := range pairingCases {
			if !tc.err.IsPairingError() {
				t.Errorf("%s (%s): IsPairingError() = false, want true", tc.name, loc)
			}
			if tc.err.IsUnauthenticated() {
				t.Errorf("%s (%s): IsUnauthenticated() = true, want false", tc.name, loc)
			}
			if errors.Is(tc.err, api.ErrUnauthorized) {
				t.Errorf("%s (%s): errors.Is(ErrUnauthorized) = true, want false", tc.name, loc)
			}
			got := api.PresentError(tc.err)
			want := i18n.T(tc.wantKey)
			if got != want {
				t.Errorf("%s (%s): PresentError = %q, want %q", tc.name, loc, got, want)
			}
			if got == sessionExpired {
				t.Errorf("%s (%s): pairing error misclassified as session expired: %q", tc.name, loc, got)
			}
			if detail := api.PresentErrorDetail(tc.err); detail != "" {
				t.Errorf("%s (%s): PresentErrorDetail = %q, want empty", tc.name, loc, detail)
			}
		}

		// Genuine expired session 401 must remain classified as session expired.
		expired := &api.APIError{StatusCode: http.StatusUnauthorized, Code: "SESSION_EXPIRED", Message: "expired"}
		if !expired.IsUnauthenticated() || !errors.Is(expired, api.ErrUnauthorized) {
			t.Errorf("genuine SESSION_EXPIRED (%s) lost unauthenticated classification", loc)
		}
		if got := api.PresentError(expired); got != sessionExpired {
			t.Errorf("genuine SESSION_EXPIRED (%s) = %q, want %q", loc, got, sessionExpired)
		}

		// CloseRefused with PAIRING_EXPIRED reason must present as pairing closed, not session expired.
		closeExpired := &relaytransport.CloseError{Code: relaytransport.CloseRefused, Reason: "PAIRING_EXPIRED"}
		if got, want := api.PresentError(closeExpired), i18n.T("err.pairing_closed"); got != want {
			t.Errorf("CloseRefused(PAIRING_EXPIRED) (%s) = %q, want %q", loc, got, want)
		}
		closeRemoved := &relaytransport.CloseError{Code: relaytransport.CloseRefused, Reason: "PHONE_REMOVED"}
		if got, want := api.PresentError(closeRemoved), sessionExpired; got != want {
			t.Errorf("CloseRefused(PHONE_REMOVED) (%s) = %q, want %q", loc, got, want)
		}
	}
}

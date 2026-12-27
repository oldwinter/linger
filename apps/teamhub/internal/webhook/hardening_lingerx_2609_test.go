package webhook

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func TestHardeningLingerX2609DecodeUseNumberAndScalarEqual(t *testing.T) {
	t.Run("decodeWebhookObject preserves 64-bit integer IDs without float64 collision", func(t *testing.T) {
		docA, err := decodeWebhookObject([]byte(`{"id":9007199254740993,"nested":{"id":9007199254740993}}`))
		if err != nil {
			t.Fatalf("decodeWebhookObject docA: %v", err)
		}
		docB, err := decodeWebhookObject([]byte(`{"id":9007199254740992,"nested":{"id":9007199254740992}}`))
		if err != nil {
			t.Fatalf("decodeWebhookObject docB: %v", err)
		}

		if scalarEqual(docA["id"], docB["id"]) {
			t.Fatalf("64-bit integer IDs collided after decodeWebhookObject: %T(%v) vs %T(%v)", docA["id"], docA["id"], docB["id"], docB["id"])
		}
		if MatchWhere(docA, []WhereRule{{Path: "id", Op: "eq", Value: int64(9007199254740992)}}) {
			t.Fatal("MatchWhere falsely equated 9007199254740993 with int64(9007199254740992)")
		}
		if !MatchWhere(docA, []WhereRule{{Path: "id", Op: "eq", Value: int64(9007199254740993)}}) {
			t.Fatal("MatchWhere failed to match 9007199254740993 with int64(9007199254740993)")
		}
		if !MatchWhere(docA, []WhereRule{{Path: "id", Op: "eq", Value: json.Number("9007199254740993")}}) {
			t.Fatal("MatchWhere failed to match 9007199254740993 with json.Number")
		}
		if MatchWhere(docA, []WhereRule{{Path: "id", Op: "in", Values: []any{json.Number("9007199254740992")}}}) {
			t.Fatal("MatchWhere in rule falsely matched 9007199254740993 against 9007199254740992")
		}
		if !MatchWhere(docA, []WhereRule{{Path: "id", Op: "neq", Value: int64(9007199254740992)}}) {
			t.Fatal("MatchWhere neq rule failed for 9007199254740993 vs 9007199254740992")
		}
		if got := ExtractSubject(docA, "id"); got != "9007199254740993" {
			t.Fatalf("ExtractSubject(docA, id) = %q, want 9007199254740993", got)
		}
		if got := int64At(docA, "nested.id"); got != 9007199254740993 {
			t.Fatalf("int64At(docA, nested.id) = %d, want 9007199254740993", got)
		}
	})

	t.Run("uint64 and exact decimal json.Number comparisons avoid float64 collision while keeping 1 == 1.0", func(t *testing.T) {
		docU1, err := decodeWebhookObject([]byte(`{"id":18446744073709551615}`))
		if err != nil {
			t.Fatalf("decodeWebhookObject docU1: %v", err)
		}
		docU2, err := decodeWebhookObject([]byte(`{"id":18446744073709551614}`))
		if err != nil {
			t.Fatalf("decodeWebhookObject docU2: %v", err)
		}
		if scalarEqual(docU1["id"], docU2["id"]) {
			t.Fatalf("uint64 IDs collided: %v vs %v", docU1["id"], docU2["id"])
		}
		if !scalarEqual(docU1["id"], json.Number("18446744073709551615")) {
			t.Fatal("equal uint64 json.Numbers failed to match")
		}
		if !scalarEqual(json.Number("1"), json.Number("1.0")) {
			t.Fatal("expected json.Number(1) == json.Number(1.0)")
		}
		if !scalarEqual(json.Number("1"), float64(1.0)) {
			t.Fatal("expected json.Number(1) == float64(1.0)")
		}
		if !scalarEqual(json.Number("9007199254740993.0"), json.Number("9007199254740993")) {
			t.Fatal("expected 9007199254740993.0 == 9007199254740993")
		}
		if scalarEqual(json.Number("9007199254740993.0"), json.Number("9007199254740992")) {
			t.Fatal("9007199254740993.0 must not equal 9007199254740992")
		}
		if !scalarEqual(json.Number("0.1"), float64(0.1)) {
			t.Fatal("expected json.Number(0.1) == float64(0.1)")
		}
		if !scalarEqual(json.Number("1e2"), int64(100)) {
			t.Fatal("expected json.Number(1e2) == int64(100)")
		}
	})

	t.Run("out-of-bound json.Number literals fail closed instead of falling back to lossy float64", func(t *testing.T) {
		overBoundNear100 := json.Number("100." + strings.Repeat("0", 60) + "1") // 65 bytes
		if len(overBoundNear100) != 65 {
			t.Fatalf("overBoundNear100 len = %d, want 65", len(overBoundNear100))
		}
		if scalarEqual(overBoundNear100, int64(100)) {
			t.Fatal("65-byte decimal 100.<60 zeros>1 falsely equaled int64(100)")
		}
		if scalarEqual(overBoundNear100, float64(100)) {
			t.Fatal("65-byte decimal 100.<60 zeros>1 falsely equaled float64(100)")
		}
		if scalarEqual(overBoundNear100, json.Number("100")) {
			t.Fatal("65-byte decimal 100.<60 zeros>1 falsely equaled json.Number(100)")
		}
		if scalarEqual(int64(100), overBoundNear100) {
			t.Fatal("int64(100) falsely equaled 65-byte decimal 100.<60 zeros>1")
		}
		docNear100, err := decodeWebhookObject([]byte(`{"x":` + string(overBoundNear100) + `}`))
		if err != nil {
			t.Fatalf("decodeWebhookObject(65-byte decimal): %v", err)
		}
		if MatchWhere(docNear100, []WhereRule{{Path: "x", Op: "eq", Value: int64(100)}}) {
			t.Fatal("MatchWhere falsely matched 65-byte 100.<60 zeros>1 against eq 100")
		}
		if MatchWhere(docNear100, []WhereRule{{Path: "x", Op: "eq", Value: json.Number("100")}}) {
			t.Fatal("MatchWhere falsely matched 65-byte 100.<60 zeros>1 against json.Number(100)")
		}

		bigIntA := json.Number("1" + strings.Repeat("0", 63) + "1") // 65 digits
		bigIntB := json.Number("1" + strings.Repeat("0", 63) + "2") // 65 digits
		if scalarEqual(bigIntA, bigIntB) {
			t.Fatal("distinct 65-digit integers collided via float64 fallback")
		}

		tinyNonZero := json.Number("0." + strings.Repeat("0", 400) + "1")
		if scalarEqual(tinyNonZero, int64(0)) || scalarEqual(tinyNonZero, float64(0)) || scalarEqual(tinyNonZero, json.Number("0")) {
			t.Fatal("0.<400 zeros>1 falsely equaled zero")
		}
		if scalarEqual(json.Number("100.00000000001"), float64(100)) {
			t.Fatal("bounded non-integer 100.00000000001 falsely equaled float64(100)")
		}
		if scalarEqual(json.Number("0.00000000001"), float64(0)) {
			t.Fatal("bounded non-integer 0.00000000001 falsely equaled float64(0)")
		}
	})

	t.Run("rejects out-of-range JSON number exponents and oversized numeric literals", func(t *testing.T) {
		badPayloads := []string{
			`{"x":1e200000}`,
			`{"x":1e-200000}`,
			`{"x":0e200000}`,
			`{"x":2e308}`,
			`{"nested":[{"x":1e200000}]}`,
			`{"x":1.` + strings.Repeat("0", 2000) + `1}`,
		}
		for _, raw := range badPayloads {
			if _, err := decodeWebhookObject([]byte(raw)); !errors.Is(err, ErrPayloadInvalid) {
				t.Errorf("decodeWebhookObject(%q) err=%v, want ErrPayloadInvalid", raw[:min(len(raw), 40)], err)
			}
			if _, err := DecodeCheckPayload([]byte(raw)); !errors.Is(err, ErrPayloadInvalid) {
				t.Errorf("DecodeCheckPayload(%q) err=%v, want ErrPayloadInvalid", raw[:min(len(raw), 40)], err)
			}
		}

		for _, badVal := range []json.Number{
			json.Number("1e200000"),
			json.Number("0e200000"),
			json.Number("1." + strings.Repeat("0", 2000) + "1"),
		} {
			if _, err := NormalizeFilterConfig(FilterConfig{
				Where: []WhereRule{{Path: "x", Op: "eq", Value: badVal}},
			}); !errors.Is(err, ErrInvalid) {
				t.Errorf("NormalizeFilterConfig(%q) err=%v, want ErrInvalid", badVal[:min(len(badVal), 32)], err)
			}
		}

		// Defense-in-depth: sanitizeWebhookJSONMap scrubs unsafe json.Number values
		// before recordDelivery marshals payload_summary into PostgreSQL jsonb.
		sanitized := sanitizeWebhookJSONMap(map[string]any{
			"bad":  json.Number("1e200000"),
			"good": json.Number("9007199254740993"),
		})
		if sanitized["bad"] != nil {
			t.Fatalf("expected unsafe json.Number scrubbed to nil, got %T(%v)", sanitized["bad"], sanitized["bad"])
		}
		if sanitized["good"] != json.Number("9007199254740993") {
			t.Fatalf("expected safe json.Number preserved, got %T(%v)", sanitized["good"], sanitized["good"])
		}
	})

	t.Run("ExtractSubject canonicalizes integer-valued bounded numbers while keeping 64-bit ints exact", func(t *testing.T) {
		cases := map[string]string{
			`{"id":1.0}`:                  "1",
			`{"id":1.00}`:                 "1",
			`{"id":1e2}`:                  "100",
			`{"id":1.5e2}`:                "150",
			`{"id":-0.0}`:                 "0",
			`{"id":9007199254740993}`:     "9007199254740993",
			`{"id":9007199254740993.0}`:   "9007199254740993",
			`{"id":18446744073709551615}`: "18446744073709551615",
			`{"id":3.14}`:                 "3.14",
			`{"id":1e100}`:                "1e100",
		}
		for raw, want := range cases {
			doc, err := decodeWebhookObject([]byte(raw))
			if err != nil {
				t.Fatalf("decodeWebhookObject(%s): %v", raw, err)
			}
			if got := ExtractSubject(doc, "id"); got != want {
				t.Errorf("ExtractSubject(%s, id) = %q, want %q", raw, got, want)
			}
		}
	})

	t.Run("decodeWebhookObject rejects trailing JSON tokens", func(t *testing.T) {
		for _, bad := range []string{`{"id":1}{"id":2}`, `{"id":1} trailing`} {
			if _, err := decodeWebhookObject([]byte(bad)); !errors.Is(err, ErrPayloadInvalid) {
				t.Errorf("decodeWebhookObject(%q) err=%v, want ErrPayloadInvalid", bad, err)
			}
		}
	})

	t.Run("endpointFromStore and deliveryFromStore preserve 64-bit integer precision", func(t *testing.T) {
		ep, err := endpointFromStore(store.WebhookEndpoint{
			ID:          "wh_0123456789abcdef",
			Adapter:     string(AdapterStandard),
			FiltersJson: []byte(`{"where":[{"path":"id","op":"eq","value":9007199254740993}]}`),
		})
		if err != nil {
			t.Fatalf("endpointFromStore: %v", err)
		}
		docWrong, _ := decodeWebhookObject([]byte(`{"id":9007199254740992}`))
		docRight, _ := decodeWebhookObject([]byte(`{"id":9007199254740993}`))
		if MatchWhere(docWrong, ep.Filters.Where) {
			t.Fatal("endpointFromStore lost 64-bit precision and matched 9007199254740992")
		}
		if !MatchWhere(docRight, ep.Filters.Where) {
			t.Fatal("endpointFromStore failed to match 9007199254740993")
		}

		del := deliveryFromStore(store.WebhookDelivery{
			ID:             "whd_64bit",
			WebhookID:      ep.ID,
			Adapter:        string(AdapterStandard),
			Status:         "accepted",
			PayloadSummary: []byte(`{"id":9007199254740993}`),
		})
		itemWrong := EvaluateDeliveryCheck(ep, del, FilterConfig{
			Where: []WhereRule{{Path: "id", Op: "eq", Value: int64(9007199254740992)}},
		})
		if itemWrong.Matched {
			t.Fatalf("deliveryFromStore lost 64-bit precision and matched 9007199254740992: %+v", itemWrong)
		}
		itemRight := EvaluateDeliveryCheck(ep, del, FilterConfig{
			Where: []WhereRule{{Path: "id", Op: "eq", Value: int64(9007199254740993)}},
		})
		if !itemRight.Matched {
			t.Fatalf("deliveryFromStore failed to match 9007199254740993: %+v", itemRight)
		}
	})
}

func TestHardeningLingerX2609RedactionBypasses(t *testing.T) {
	t.Run("containsSecretMaterial catches multi-round percent-encoding invisible runes and unicode spaces", func(t *testing.T) {
		cases := map[string]string{
			"whsec_percent_underscore":        "whsec%5Fsupersecretvalue1234",
			"whsec_double_percent":            "whsec%255Fsupersecretvalue1234",
			"whsec_quad_percent":              "whsec%2525255Fsupersecretvalue1234",
			"whsec_oct_percent":               "whsec%252525252525255Fsupersecretvalue1234",
			"url_creds_percent_at":            "https://user:supersecret%40example.com/hook",
			"url_creds_percent_colon_at":      "https://user%3Asupersecret%40example.com/hook",
			"url_creds_double_percent":        "https://user:supersecret%2540example.com/hook",
			"github_token_percent":            "ghp%5F1234567890abcdef",
			"openai_key_percent":              "sk%2Dproj%2D1234567890abcdef",
			"linear_key_percent":              "lin%5Fapi%5F1234567890abcdef",
			"bearer_percent_space":            "Bearer%20eyJhbGciOiJIUzI1NiJ9",
			"bearer_quad_percent_space":       "Bearer%25252520eyJhbGciOiJIUzI1NiJ9",
			"bearer_nbsp":                     "Bearer\u00a0eyJhbGciOiJIUzI1NiJ9",
			"bearer_ideographic_space":        "Bearer\u3000eyJhbGciOiJIUzI1NiJ9",
			"bearer_percent_ideographic":      "Bearer%E3%80%80eyJhbGciOiJIUzI1NiJ9",
			"basic_percent_space":             "Basic%20dXNlcjpwYXNz",
			"basic_nbsp":                      "Basic\u00a0dXNlcjpwYXNz",
			"basic_ideographic_space":         "Basic\u3000dXNlcjpwYXNz",
			"basic_percent_ideographic":       "Basic%E3%80%80dXNlcjpwYXNz",
			"whsec_zero_width":                "wh\u200bsec_1234567890abcdef",
			"whsec_variation_selector":        "wh\ufe0fsec_1234567890abcdef",
			"whsec_hangul_filler":             "wh\u3164sec_1234567890abcdef",
			"url_creds_zero_width":            "https://user:supersecret\u200b@example.com/hook",
			"github_token_zero_width":         "ghp_\u200c12345678\u200d90abcdef",
			"whsec_percent_encoded_zwsp":      "wh%E2%80%8Bsec_1234567890abcdef",
			"whsec_quad_percent_encoded_zwsp": "wh%25252525E2%2525252580%252525258Bsec_1234567890abcdef",
			"whsec_interleaved_pct_and_zwsp":  "whsec%25%E2%80%8B5F1234567890abcdef",
			"whsec_zwsp_inside_percent_hex":   "whsec%\u200b5F1234567890abcdef",
			"ingest_path_zero_width":          "/v0/webhooks/\u200bingest/slug_abc",
		}
		for name, raw := range cases {
			if !containsSecretMaterial(raw) {
				t.Errorf("%s: containsSecretMaterial(%q) = false, want true", name, raw)
			}
			if got := RedactAgentText(raw); got != RedactedPreviewValue {
				t.Errorf("%s: RedactAgentText(%q) = %q, want %q", name, raw, got, RedactedPreviewValue)
			}
			if got := redactPreviewValue(raw); got != RedactedPreviewValue {
				t.Errorf("%s: redactPreviewValue(%q) = %v, want %q", name, raw, got, RedactedPreviewValue)
			}
			if got := RedactSubjectKey(raw); got != RedactedPreviewValue {
				t.Errorf("%s: RedactSubjectKey(%q) = %q, want %q", name, raw, got, RedactedPreviewValue)
			}
		}
	})

	t.Run("containsWebhookIDMaterial catches 4x percent-encoding variation selectors and fillers", func(t *testing.T) {
		cases := map[string]string{
			"zwsp_after_prefix":    "wh_\u200b0123456789abcdef",
			"zwsp_inside_prefix":   "w\u200bh_0123456789abcdef",
			"variation_selector":   "wh\ufe0f_0123456789abcdef",
			"hangul_filler":        "wh\u3164_0123456789abcdef",
			"halfwidth_filler":     "wh\uffa0_0123456789abcdef",
			"braille_blank":        "wh\u2800_0123456789abcdef",
			"mixed_invisible_cf":   "wh\u200b_\u200c0123\u200d4567\ufeff89ab\u2060cd\u00adef",
			"percent_encoded_zwsp": "wh_%E2%80%8B0123456789abcdef",
			"quad_percent_id":      "wh%2525255F0123456789abcdef",
			"quad_percent_zwsp":    "wh_%25252525E2%2525252580%252525258B0123456789abcdef",
			"interleaved_pct_zwsp": "wh%25%E2%80%8B5F0123456789abcdef",
			"zwsp_inside_pct_hex":  "wh%\u200b5f0123456789abcdef",
			"zwsp_plus_whitespace": "wh_\u200b 0123\n4567 89ab cdef",
			"unicode_space_split":  "wh\u3000_\u00a00123456789abcdef",
			"soft_hyphen_and_bom":  "\ufeffwh_0123\u00ad456789abcdef",
		}
		for name, raw := range cases {
			if !containsWebhookIDMaterial(raw) {
				t.Errorf("%s: containsWebhookIDMaterial(%q) = false, want true", name, raw)
			}
			if got := RedactAgentText(raw); got != RedactedPreviewValue {
				t.Errorf("%s: RedactAgentText(%q) = %q, want %q", name, raw, got, RedactedPreviewValue)
			}
			if got := RedactSubjectKey(raw); got != RedactedPreviewValue {
				t.Errorf("%s: RedactSubjectKey(%q) = %q, want %q", name, raw, got, RedactedPreviewValue)
			}
		}

		// Zero-width and filler split custom secret token must also be redacted.
		for _, obfuscated := range []string{"tok_\u200bcustom_99887766", "tok_\ufe0fcustom_\u316499887766"} {
			if got := RedactSensitiveToken(obfuscated, "tok_custom_99887766"); got != RedactedPreviewValue {
				t.Fatalf("RedactSensitiveToken missed obfuscated token %q: got %q", obfuscated, got)
			}
		}
	})

	t.Run("RedactSubjectKey redacts raw and obfuscated wh_ IDs without over-redacting benign keys", func(t *testing.T) {
		for _, sensitive := range []string{
			"wh_0123456789abcdef",
			"wh_0123456789abcdef0123456789abcdef:inc-777",
			"wh%5F0123456789abcdef",
			"wh%2525255F0123456789abcdef",
			"wh_\u200b0123456789abcdef",
			"wh\ufe0f_0123456789abcdef",
			"wh\u3164_0123456789abcdef",
		} {
			if got := RedactSubjectKey(sensitive); got != RedactedPreviewValue {
				t.Errorf("RedactSubjectKey(%q) = %q, want %q", sensitive, got, RedactedPreviewValue)
			}
		}
		for _, benign := range []string{
			"oldwinter/linger#42",
			"eng-123",
			"deploy/prod",
			"50% done",
			"what_if_subject",
			"basic plan upgraded",
			"malformed %ZZ percent",
			"https://example.com/users/alice%40example.com",
		} {
			if got := RedactSubjectKey(benign); got != benign {
				t.Errorf("RedactSubjectKey over-redacted benign subject %q -> %q", benign, got)
			}
		}
	})
}

func TestHardeningLingerX2609PublicOriginValidation(t *testing.T) {
	t.Run("rejects bare intranet hostnames malformed dot labels and reserved local TLDs", func(t *testing.T) {
		rejected := []string{
			"https://metadata",
			"https://teamhub:8080",
			"https://internal-service",
			"https://.example.com",
			"https://example.com.",
			"https://a..b",
			"https://sub..example.com",
			"https://-bad.example.com",
			"https://bad-.example.com",
			"https://bad_host.example.com",
			"https://a.b",
			"https://foo.123",
			"https://svc.alt",
			"https://example.alt",
			"https://svc.internal",
			"https://svc.local",
			"https://svc.localhost",
			"https://svc.localdomain",
			"https://svc.lan",
			"https://svc.home.arpa",
			"https://" + strings.Repeat("a", 64) + ".example.com",
			"https://[teamhub.example.com]",
		}
		for _, raw := range rejected {
			if got, err := validatePublicWebhookOrigin(raw, false); err == nil {
				t.Errorf("validatePublicWebhookOrigin(%q, false) = %q, nil; want error", raw, got)
			}
		}
	})

	t.Run("preserves valid public HTTPS FQDNs public IP literals and test-mode loopback", func(t *testing.T) {
		accepted := map[string]string{
			"https://teamhub.example.com":           "https://teamhub.example.com",
			"https://teamhub.example.com:8443/base": "https://teamhub.example.com:8443",
			"https://hooks.my-app.io":               "https://hooks.my-app.io",
			"https://teamhub.example.test":          "https://teamhub.example.test",
			"https://xn--bcher-kva.example.de":      "https://xn--bcher-kva.example.de",
			"https://8.8.8.8":                       "https://8.8.8.8",
			"https://[2606:4700:4700::1111]":        "https://[2606:4700:4700::1111]",
		}
		for raw, want := range accepted {
			got, err := validatePublicWebhookOrigin(raw, false)
			if err != nil || got != want {
				t.Errorf("validatePublicWebhookOrigin(%q, false) = (%q, %v), want (%q, nil)", raw, got, err, want)
			}
		}
		if got, err := validatePublicWebhookOrigin("http://127.0.0.1:8080/hook", true); err != nil || got != "http://127.0.0.1:8080" {
			t.Errorf("test-mode loopback failed: got (%q, %v)", got, err)
		}
		if got, err := validatePublicWebhookOrigin("http://localhost:3000", true); err != nil || got != "http://localhost:3000" {
			t.Errorf("test-mode localhost failed: got (%q, %v)", got, err)
		}
	})
}

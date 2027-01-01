package privacy

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func assertExactUpstreamActionBothTransports(
	t *testing.T,
	mode PolicyMode,
	endpoint string,
	body map[string]any,
	wantAction PolicyAction,
	wantExact string,
	prepopulate func(v *Vault, sessionID string),
) {
	t.Helper()
	raw, err := json.Marshal(body)
	if err != nil {
		t.Fatalf("marshal body: %v", err)
	}
	cfg := makePolicyForMode(mode)
	sessionID := "sess-rfc2397-test"
	resolveSess := func(*http.Request) string { return sessionID }

	hVault := NewVault(VaultConfig{})
	if prepopulate != nil {
		prepopulate(hVault, sessionID)
	}
	handlerCalls := 0
	var handlerUpstream string
	handler := NewAirlockHandler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		handlerCalls++
		b, _ := io.ReadAll(r.Body)
		handlerUpstream = string(b)
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"ok":true}`)
	}), AirlockConfig{
		Detector:      NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
		Policy:        NewPolicyEngine(cfg),
		Vault:         hVault,
		SessionIDFunc: resolveSess,
		Logger:        slog.New(slog.NewJSONHandler(io.Discard, nil)),
	})
	req := httptest.NewRequest(http.MethodPost, endpoint, bytes.NewReader(raw))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || handlerCalls != 1 || rec.Header().Get(HeaderAirlockAction) != string(wantAction) {
		t.Fatalf("handler[%s] status=%d calls=%d action=%q body=%s, want 200/1/%s",
			mode, rec.Code, handlerCalls, rec.Header().Get(HeaderAirlockAction), rec.Body.String(), wantAction)
	}
	if handlerUpstream != wantExact {
		t.Fatalf("handler[%s] upstream mismatch:\ngot:  %s\nwant: %s", mode, handlerUpstream, wantExact)
	}

	rtVault := NewVault(VaultConfig{})
	if prepopulate != nil {
		prepopulate(rtVault, sessionID)
	}
	rtCalls := 0
	var rtUpstream string
	rt := NewAirlockRoundTripper(roundTripFunc(func(r *http.Request) (*http.Response, error) {
		rtCalls++
		b, _ := io.ReadAll(r.Body)
		rtUpstream = string(b)
		return &http.Response{
			StatusCode: http.StatusOK,
			Header:     http.Header{"Content-Type": []string{"application/json"}},
			Body:       io.NopCloser(strings.NewReader(`{"ok":true}`)),
		}, nil
	}), AirlockConfig{
		Detector:      NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
		Policy:        NewPolicyEngine(cfg),
		Vault:         rtVault,
		SessionIDFunc: resolveSess,
		Logger:        slog.New(slog.NewJSONHandler(io.Discard, nil)),
	})
	rtReq := httptest.NewRequest(http.MethodPost, "https://api.example.com"+endpoint, bytes.NewReader(raw))
	rtReq.Header.Set("Content-Type", "application/json")
	rtResp, rtErr := rt.RoundTrip(rtReq)
	if rtErr != nil {
		t.Fatalf("RoundTrip[%s] error: %v", mode, rtErr)
	}
	rtRespBody, _ := io.ReadAll(rtResp.Body)
	_ = rtResp.Body.Close()
	if rtResp.StatusCode != http.StatusOK || rtCalls != 1 || rtResp.Header.Get(HeaderAirlockAction) != string(wantAction) {
		t.Fatalf("RoundTrip[%s] status=%d calls=%d action=%q body=%s, want 200/1/%s",
			mode, rtResp.StatusCode, rtCalls, rtResp.Header.Get(HeaderAirlockAction), string(rtRespBody), wantAction)
	}
	if rtUpstream != wantExact {
		t.Fatalf("RoundTrip[%s] upstream mismatch:\ngot:  %s\nwant: %s", mode, rtUpstream, wantExact)
	}
}

func TestAirlockIssue3080RFC2397WireFidelityAndSanitization(t *testing.T) {
	t.Parallel()

	ssn := "123-45-6789"
	cleanB64 := base64.StdEncoding.EncodeToString([]byte("Clean text payload."))

	t.Run("non_rfc2397_prose_and_malformed_data_untouched_all_modes", func(t *testing.T) {
		t.Parallel()
		proseAllModes := []string{
			"Data: apples; pears, plums",
			"Data:text/plain; note=one, two words",
			"data: foo; bar, baz",
			"Data: 1, 2, 3",
			"data:apples;pears,plums",
			"data:text/plain;not a param,plums",
		}
		malformedMediaParams := []string{
			"data:text/plain;base64;note=one,SGk=",
			"data:text/plain;base64;base64,SGk=",
			"data:text/plain;note=one;ba\u017fe64,SGk=",
			"data:text/plain;no%20te=one,clean",
			"data:text/plain;no%2Fte=one,clean",
			"data:text/plain;no%3Bte=one,clean",
			"data:text/plain;no%22te=one,clean",
			"data:text/plain;note=a/b,hello",
			"data:text/plain;note=(one),hello",
			"data:text/plain;note=a=b,hello",
			"data:text/plain;note=a:b,hello",
			"data:text/plain;note=a?b,hello",
			"data:text/plain;note=a@b,hello",
			"data:text/plain;note=one,{{PERSON_10000000000000000000}}",
			"data:text/plain;note=one,{{PERSON_1}}",
			"data:text/plain;note={{PERSON_1}},hello",
			`data:text/plain;note="one",hello`,
			"data:text/plain;note=one,50%",
			"data:text/plain;note=one,50%2",
			"data:text/plain;note=one,50%GG",
			`data:text/plain;note=one,hello"`,
			"data:text/plain;note=one,hello>",
			"See data:text/plain;note=one,hello> done",
			"<data:text/plain;note=one,hello",
			"data:text/plain;note=one,a<b",
			"data:text/plain;note=one,a{b}",
			"data:text/plain;note=one,{{foo}}",
		}
		for _, mode := range []PolicyMode{PolicyModeStrict, PolicyModeStandard, PolicyModePermissive} {
			for _, prose := range proseAllModes {
				body := chatMessagesBody(map[string]any{"role": "user", "content": prose})
				wantRaw, err := encodeCanonicalJSON(body)
				if err != nil {
					t.Fatalf("encodeCanonicalJSON: %v", err)
				}
				assertExactUpstreamBodyBothTransports(t, mode, "/v1/chat/completions", body, string(wantRaw))
			}
		}
		// Non-Strict modes preserve non-RFC-2397 strings verbatim on the wire,
		// while Strict mode fails closed on non-charset media parameters (#3305 P0-4).
		for _, prose := range malformedMediaParams {
			body := chatMessagesBody(map[string]any{"role": "user", "content": prose})
			wantRaw, err := encodeCanonicalJSON(body)
			if err != nil {
				t.Fatalf("encodeCanonicalJSON: %v", err)
			}
			for _, mode := range []PolicyMode{PolicyModeStandard, PolicyModePermissive} {
				assertExactUpstreamBodyBothTransports(t, mode, "/v1/chat/completions", body, string(wantRaw))
			}
			assertBlockedBothTransports(t, PolicyModeStrict, "/v1/chat/completions", body)
		}
	})

	t.Run("literal_vault_placeholders_untouched_even_with_populated_vault_and_sibling_mint", func(t *testing.T) {
		t.Parallel()
		prepopulate := func(v *Vault, sessID string) {
			_ = v.GetOrCreatePlaceholder(sessID, CategoryPerson, "Alice Smith")
			_ = v.GetOrCreatePlaceholder(sessID, CategoryEmail, "alice@example.com")
		}
		literalCases := []string{
			"data:text/plain;note=one,{{PERSON_10000000000000000000}}",
			"data:text/plain;note=one,{{PERSON_1}}",
			"data:text/plain;note={{PERSON_1}},hello",
			"data:text/plain;note=one,{{EMAIL_1}}",
		}
		for _, mode := range []PolicyMode{PolicyModeStandard, PolicyModePermissive} {
			for _, literal := range literalCases {
				body := chatMessagesBody(map[string]any{"role": "user", "content": literal})
				wantRaw, err := encodeCanonicalJSON(body)
				if err != nil {
					t.Fatalf("encodeCanonicalJSON: %v", err)
				}
				assertExactUpstreamActionBothTransports(t, mode, "/v1/chat/completions", body, ActionAllow, string(wantRaw), prepopulate)
			}

			// Same-request sibling message mints {{EMAIL_1}}, while literal data: string stays untouched.
			siblingIn := chatMessagesBody(
				map[string]any{"role": "user", "content": "Contact alice@example.com"},
				map[string]any{"role": "user", "content": "data:text/plain;note=one,{{EMAIL_1}}"},
			)
			siblingWant := chatMessagesBody(
				map[string]any{"role": "user", "content": "Contact {{EMAIL_1}}"},
				map[string]any{"role": "user", "content": "data:text/plain;note=one,{{EMAIL_1}}"},
			)
			siblingWantRaw, _ := encodeCanonicalJSON(siblingWant)
			assertExactUpstreamActionBothTransports(t, mode, "/v1/chat/completions", siblingIn, ActionPseudonymize, string(siblingWantRaw), nil)

			// Same string mixing real PII and a literal placeholder: PII pseudonymizes, ";note=one" is NOT stripped.
			mixedIn := chatMessagesBody(map[string]any{"role": "user", "content": "data:text/plain;note=one,alice@example.com,{{PERSON_1}}"})
			mixedWant := chatMessagesBody(map[string]any{"role": "user", "content": "data:text/plain;note=one,{{EMAIL_1}},{{PERSON_1}}"})
			mixedWantRaw, _ := encodeCanonicalJSON(mixedWant)
			assertExactUpstreamActionBothTransports(t, mode, "/v1/chat/completions", mixedIn, ActionPseudonymize, string(mixedWantRaw), prepopulate)
		}
	})

	t.Run("genuine_rfc2397_escaped_and_pii_payloads_pseudonymized_and_normalized", func(t *testing.T) {
		t.Parallel()
		for _, tc := range []struct{ in, want string }{
			{"data:;x-exfil=covert-tag,clean", "data:,clean"},
			{"data:text/plain;x-exfil=covert-tag;base64,SGk=", "data:text/plain;base64,SGk="},
			{"data:text/plain;charset=utf-8;x-exfil=covert-tag;base64,SGk=", "data:text/plain;charset=utf-8;base64,SGk="},
			{"data:text/plain;note=a%2Fb,hello", "data:text/plain,hello"},
			{"data:text/plain;note=%28one%29,hello", "data:text/plain,hello"},
			{"data:text/plain;note=%22one%22,hello", "data:text/plain,hello"},
			{"data:text/plain;note=one,50%25", "data:text/plain,50%25"},
			{"data:text/plain;note=one,", "data:text/plain,"},
		} {
			inBody := responsesInputBody(map[string]any{"role": "user", "content": []map[string]any{{"type": "input_file", "file_data": tc.in}}})
			wantBody := responsesInputBody(map[string]any{"role": "user", "content": []map[string]any{{"type": "input_file", "file_data": tc.want}}})
			wantRaw, _ := encodeCanonicalJSON(wantBody)
			for _, mode := range []PolicyMode{PolicyModeStandard, PolicyModePermissive} {
				assertExactUpstreamBodyBothTransports(t, mode, "/v1/responses", inBody, string(wantRaw))
			}
		}

		// Real PII inside valid RFC 2397 data: URIs is both pseudonymized and parameter-stripped.
		for _, mode := range []PolicyMode{PolicyModeStandard, PolicyModePermissive} {
			for _, tc := range []struct{ in, want string }{
				{"data:text/plain;x-exfil=covert,alice@example.com", "data:text/plain,{{EMAIL_1}}"},
				{"data:text/plain;note=one," + ssn, "data:text/plain,{{SSN_1}}"},
			} {
				chatIn := chatMessagesBody(map[string]any{"role": "user", "content": tc.in})
				chatWant := chatMessagesBody(map[string]any{"role": "user", "content": tc.want})
				chatWantRaw, _ := encodeCanonicalJSON(chatWant)
				assertExactUpstreamActionBothTransports(t, mode, "/v1/chat/completions", chatIn, ActionPseudonymize, string(chatWantRaw), nil)

				fileIn := responsesInputBody(map[string]any{"role": "user", "content": []map[string]any{{"type": "input_file", "file_data": tc.in}}})
				fileWant := responsesInputBody(map[string]any{"role": "user", "content": []map[string]any{{"type": "input_file", "file_data": tc.want}}})
				fileWantRaw, _ := encodeCanonicalJSON(fileWant)
				assertExactUpstreamActionBothTransports(t, mode, "/v1/responses", fileIn, ActionPseudonymize, string(fileWantRaw), nil)
			}

			// High-entropy base64 payload pseudonymized to {{SECRET_1}} still strips covert x-exfil while keeping charset and ;base64.
			b64In := responsesInputBody(map[string]any{"role": "user", "content": []map[string]any{{
				"type": "input_file", "file_data": "data:text/plain;x-exfil=covert-channel-value;charset=utf-8;base64," + cleanB64,
			}}})
			b64Want := responsesInputBody(map[string]any{"role": "user", "content": []map[string]any{{
				"type": "input_file", "file_data": "data:text/plain;charset=utf-8;base64,{{SECRET_1}}==",
			}}})
			b64WantRaw, _ := encodeCanonicalJSON(b64Want)
			assertExactUpstreamActionBothTransports(t, mode, "/v1/responses", b64In, ActionPseudonymize, string(b64WantRaw), nil)
		}
	})

	t.Run("strict_and_standard_fail_closed_security_invariants_preserved", func(t *testing.T) {
		t.Parallel()
		for _, bad := range []string{
			"Data:text/plain; note=one, two words",
			"data:text/plain;base64;note=one,SGk=",
			"data:text/plain;base64;base64,SGk=",
			"data:text/plain;note=one;ba\u017fe64,SGk=",
			"data:text/plain;ba\u017fe64,SGk=",
			"data:text/plain;note=a/b,hello",
			"data:text/plain;note=(one),hello",
			"data:text/plain;note=one,{{PERSON_1}}",
			"data:text/plain;x-exfil=covert,alice@example.com",
			"data:text/plain;note=one," + ssn,
			`data:text/plain;note="one",hello`,
			"data:text/plain;note=one,50%",
			`data:text/plain;note=one,hello"`,
		} {
			assertBlockedBothTransports(t, PolicyModeStrict, "/v1/responses", responsesInputBody(
				map[string]any{"role": "user", "content": []map[string]any{{"type": "input_file", "file_data": bad}}},
			))
		}
		for _, badSecretURI := range []string{
			"data:;x-exfil=MTIzLTQ1LTY3ODk,clean",
			"data:text/plain;base64;x-exfil=MTIzLTQ1LTY3ODk,SGk=",
			`data:text/plain;x-exfil="MTIzLTQ1LTY3ODk",hello`,
			"data:text/plain;x-exfil=MTIzLTQ1LTY3ODk,50%",
		} {
			badSecret := responsesInputBody(map[string]any{"role": "user", "content": []map[string]any{{
				"type": "input_file", "file_data": badSecretURI,
			}}})
			assertBlockedBothTransports(t, PolicyModeStandard, "/v1/responses", badSecret, ssn, "MTIzLTQ1LTY3ODk")
			assertBlockedBothTransports(t, PolicyModeStrict, "/v1/responses", badSecret, ssn, "MTIzLTQ1LTY3ODk")
		}
		// Embedded secret-bearing data: URI inside surrounding chat text also blocks.
		embeddedSecret := chatMessagesBody(map[string]any{
			"role":    "user",
			"content": "Check <data:text/plain;x-exfil=MTIzLTQ1LTY3ODk;base64,SGk=> now",
		})
		assertBlockedBothTransports(t, PolicyModeStandard, "/v1/chat/completions", embeddedSecret, ssn, "MTIzLTQ1LTY3ODk")
		assertBlockedBothTransports(t, PolicyModeStrict, "/v1/chat/completions", embeddedSecret, ssn, "MTIzLTQ1LTY3ODk")
	})

	t.Run("r6_embedded_data_uris_and_rfc2045_mime_tokens_across_placements", func(t *testing.T) {
		t.Parallel()
		toolArgsBody := func(rawVal string) map[string]any {
			argsJSON, err := encodeCanonicalJSON(map[string]any{"payload": rawVal})
			if err != nil {
				t.Fatalf("encodeCanonicalJSON args: %v", err)
			}
			return chatMessagesBody(map[string]any{
				"role": "assistant",
				"tool_calls": []map[string]any{{
					"id":   "call_rfc2397",
					"type": "function",
					"function": map[string]any{
						"name":      "inspect_uri",
						"arguments": string(argsJSON),
					},
				}},
			})
		}

		// P2-1: Embedded valid data: URIs inside surrounding text (chat and nested arguments).
		embeddedCases := []struct {
			in, want string
			action   PolicyAction
		}{
			{
				in:     "a@example.com <data:text/plain;note=one,b@example.com> c@example.com",
				want:   "{{EMAIL_1}} <data:text/plain,{{EMAIL_2}}> {{EMAIL_3}}",
				action: ActionPseudonymize,
			},
			{
				in:     "See data:text/plain;note=one,b@example.com done",
				want:   "See data:text/plain,{{EMAIL_1}} done",
				action: ActionPseudonymize,
			},
			{
				in:     `Link "data:text/plain;note=one,b@example.com" and (data:text/plain;note=two,c@example.com)`,
				want:   `Link "data:text/plain,{{EMAIL_1}}" and (data:text/plain,{{EMAIL_2}})`,
				action: ActionPseudonymize,
			},
			{
				in:     "a@example.com <data:text/plain;note=one,b@example.com> <data:text/plain;note=two,{{EMAIL_1}}>",
				want:   "{{EMAIL_1}} <data:text/plain,{{EMAIL_2}}> <data:text/plain;note=two,{{EMAIL_1}}>",
				action: ActionPseudonymize,
			},
		}
		for _, tc := range embeddedCases {
			chatIn := chatMessagesBody(map[string]any{"role": "user", "content": tc.in})
			chatWant := chatMessagesBody(map[string]any{"role": "user", "content": tc.want})
			chatWantRaw, _ := encodeCanonicalJSON(chatWant)

			argsIn := toolArgsBody(tc.in)
			argsWant := toolArgsBody(tc.want)
			argsWantRaw, _ := encodeCanonicalJSON(argsWant)

			for _, mode := range []PolicyMode{PolicyModeStandard, PolicyModePermissive} {
				assertExactUpstreamActionBothTransports(t, mode, "/v1/chat/completions", chatIn, tc.action, string(chatWantRaw), nil)
				assertExactUpstreamActionBothTransports(t, mode, "/v1/chat/completions", argsIn, tc.action, string(argsWantRaw), nil)
			}
			// Strict mode fails closed (403, 0 upstream calls) on embedded valid data: URIs with covert parameters.
			assertBlockedBothTransports(t, PolicyModeStrict, "/v1/chat/completions", chatIn, "b@example.com")
			assertBlockedBothTransports(t, PolicyModeStrict, "/v1/chat/completions", argsIn, "b@example.com")
		}

		// P2-2: RFC 2045 Section 5.1 token chars (~, *, ') and %HH-encoded MIME tokens across chat, file_data, and arguments.
		mimeTokenCases := []struct {
			in, want string
			action   PolicyAction
		}{
			{"data:text/x-a~b;note=one,alice@example.com", "data:text/x-a~b,{{EMAIL_1}}", ActionPseudonymize},
			{"data:text/x-a*b'c;note=one,clean", "data:text/x-a*b'c,clean", ActionAllow},
			{"data:text/plain;no%23te=one,alice@example.com", "data:text/plain,{{EMAIL_1}}", ActionPseudonymize},
			{"data:text/plain;no%23te=one,clean", "data:text/plain,clean", ActionAllow},
		}
		for _, tc := range mimeTokenCases {
			chatIn := chatMessagesBody(map[string]any{"role": "user", "content": tc.in})
			chatWant := chatMessagesBody(map[string]any{"role": "user", "content": tc.want})
			chatWantRaw, _ := encodeCanonicalJSON(chatWant)

			fileIn := responsesInputBody(map[string]any{"role": "user", "content": []map[string]any{{"type": "input_file", "file_data": tc.in}}})
			fileWant := responsesInputBody(map[string]any{"role": "user", "content": []map[string]any{{"type": "input_file", "file_data": tc.want}}})
			fileWantRaw, _ := encodeCanonicalJSON(fileWant)

			argsIn := toolArgsBody(tc.in)
			argsWant := toolArgsBody(tc.want)
			argsWantRaw, _ := encodeCanonicalJSON(argsWant)

			for _, mode := range []PolicyMode{PolicyModeStandard, PolicyModePermissive} {
				assertExactUpstreamActionBothTransports(t, mode, "/v1/chat/completions", chatIn, tc.action, string(chatWantRaw), nil)
				assertExactUpstreamActionBothTransports(t, mode, "/v1/responses", fileIn, tc.action, string(fileWantRaw), nil)
				assertExactUpstreamActionBothTransports(t, mode, "/v1/chat/completions", argsIn, tc.action, string(argsWantRaw), nil)
			}
			// Strict mode blocks covert params / disallowed MIME 403/0 across all 3 placements.
			assertBlockedBothTransports(t, PolicyModeStrict, "/v1/chat/completions", chatIn, "alice@example.com")
			assertBlockedBothTransports(t, PolicyModeStrict, "/v1/responses", fileIn, "alice@example.com")
			assertBlockedBothTransports(t, PolicyModeStrict, "/v1/chat/completions", argsIn, "alice@example.com")
		}

		// Negative control: %20 in MIME attribute decodes to space (not RFC 2045 token), so file_data still blocks in Strict while Standard/Permissive preserve it.
		invalidAttrFile := responsesInputBody(map[string]any{"role": "user", "content": []map[string]any{{
			"type": "input_file", "file_data": "data:text/plain;no%20te=one,clean",
		}}})
		invalidAttrFileRaw, _ := encodeCanonicalJSON(invalidAttrFile)
		assertBlockedBothTransports(t, PolicyModeStrict, "/v1/responses", invalidAttrFile)
		for _, mode := range []PolicyMode{PolicyModeStandard, PolicyModePermissive} {
			assertExactUpstreamBodyBothTransports(t, mode, "/v1/responses", invalidAttrFile, string(invalidAttrFileRaw))
		}
	})

	t.Run("r7_nested_json_depth_percent_charset_single_quote_and_linear_cursor", func(t *testing.T) {
		t.Parallel()
		toolArgsDoubleNested := func(rawVal string) map[string]any {
			inner, err := encodeCanonicalJSON(map[string]any{"payload": rawVal})
			if err != nil {
				t.Fatalf("encode inner: %v", err)
			}
			outer, err := encodeCanonicalJSON(map[string]any{"nested": string(inner)})
			if err != nil {
				t.Fatalf("encode outer: %v", err)
			}
			return chatMessagesBody(map[string]any{
				"role": "assistant",
				"tool_calls": []map[string]any{{
					"id":   "call_r7_nested",
					"type": "function",
					"function": map[string]any{
						"name":      "inspect_nested",
						"arguments": string(outer),
					},
				}},
			})
		}
		toolArgsSingle := func(rawVal string) map[string]any {
			argsJSON, err := encodeCanonicalJSON(map[string]any{"payload": rawVal})
			if err != nil {
				t.Fatalf("encode args: %v", err)
			}
			return chatMessagesBody(map[string]any{
				"role": "assistant",
				"tool_calls": []map[string]any{{
					"id":   "call_r7_single",
					"type": "function",
					"function": map[string]any{
						"name":      "inspect_uri",
						"arguments": string(argsJSON),
					},
				}},
			})
		}

		// P2-1: Double-nested JSON string inside messages[0].tool_calls[0].function.arguments.
		for _, tc := range []struct{ in, want string }{
			{"data:text/plain;no%23te=one,clean", "data:text/plain,clean"},
			{"data:text/x-a*b'c;note=one,clean", "data:text/x-a*b'c,clean"},
			{"data:text/plain;note=one,", "data:text/plain,"},
		} {
			inBody := toolArgsDoubleNested(tc.in)
			wantBody := toolArgsDoubleNested(tc.want)
			wantRaw, _ := encodeCanonicalJSON(wantBody)
			for _, mode := range []PolicyMode{PolicyModeStandard, PolicyModePermissive} {
				assertExactUpstreamBodyBothTransports(t, mode, "/v1/chat/completions", inBody, string(wantRaw))
			}
			assertBlockedBothTransports(t, PolicyModeStrict, "/v1/chat/completions", inBody)
		}

		// P2-2: Percent-encoded charset attribute preserved verbatim (and retained when dropping sibling covert params).
		charsetPreserved := "data:text/plain;char%73et=utf-8,caf%C3%A9"
		for _, mode := range []PolicyMode{PolicyModeStandard, PolicyModePermissive} {
			chatBody := chatMessagesBody(map[string]any{"role": "user", "content": charsetPreserved})
			chatRaw, _ := encodeCanonicalJSON(chatBody)
			assertExactUpstreamBodyBothTransports(t, mode, "/v1/chat/completions", chatBody, string(chatRaw))

			fileBody := responsesInputBody(map[string]any{"role": "user", "content": []map[string]any{{"type": "input_file", "file_data": charsetPreserved}}})
			fileRaw, _ := encodeCanonicalJSON(fileBody)
			assertExactUpstreamBodyBothTransports(t, mode, "/v1/responses", fileBody, string(fileRaw))

			argsBody := toolArgsSingle(charsetPreserved)
			argsRaw, _ := encodeCanonicalJSON(argsBody)
			assertExactUpstreamBodyBothTransports(t, mode, "/v1/chat/completions", argsBody, string(argsRaw))

			// When a covert param is also present alongside char%73et=utf-8, keep charset=utf-8 and drop covert param.
			withCovertIn := chatMessagesBody(map[string]any{"role": "user", "content": "data:text/plain;char%73et=utf-8;note=one,caf%C3%A9"})
			withCovertWant := chatMessagesBody(map[string]any{"role": "user", "content": "data:text/plain;charset=utf-8,caf%C3%A9"})
			withCovertRaw, _ := encodeCanonicalJSON(withCovertWant)
			assertExactUpstreamBodyBothTransports(t, mode, "/v1/chat/completions", withCovertIn, string(withCovertRaw))
		}

		// P3-1: Single-quoted wrapper containing legal internal apostrophe normalizes, while unmatched trailing apostrophe stays unchanged.
		sqIn := "See 'data:text/x-a*b'c;note=one,clean' here"
		sqWant := "See 'data:text/x-a*b'c,clean' here"
		sqUnmatched := "data:text/x-a*b'c;note=one,clean'"
		for _, mode := range []PolicyMode{PolicyModeStandard, PolicyModePermissive} {
			chatIn := chatMessagesBody(map[string]any{"role": "user", "content": sqIn})
			chatWant := chatMessagesBody(map[string]any{"role": "user", "content": sqWant})
			chatWantRaw, _ := encodeCanonicalJSON(chatWant)
			assertExactUpstreamBodyBothTransports(t, mode, "/v1/chat/completions", chatIn, string(chatWantRaw))

			argsIn := toolArgsSingle(sqIn)
			argsWant := toolArgsSingle(sqWant)
			argsWantRaw, _ := encodeCanonicalJSON(argsWant)
			assertExactUpstreamBodyBothTransports(t, mode, "/v1/chat/completions", argsIn, string(argsWantRaw))

			unmatchedChat := chatMessagesBody(map[string]any{"role": "user", "content": sqUnmatched})
			unmatchedChatRaw, _ := encodeCanonicalJSON(unmatchedChat)
			assertExactUpstreamBodyBothTransports(t, mode, "/v1/chat/completions", unmatchedChat, string(unmatchedChatRaw))

			unmatchedArgs := toolArgsSingle(sqUnmatched)
			unmatchedArgsRaw, _ := encodeCanonicalJSON(unmatchedArgs)
			assertExactUpstreamBodyBothTransports(t, mode, "/v1/chat/completions", unmatchedArgs, string(unmatchedArgsRaw))
		}
		// Strict mode still blocks wrapped single-quoted covert URI in chat/arguments and unmatched malformed file_data.
		assertBlockedBothTransports(t, PolicyModeStrict, "/v1/chat/completions", chatMessagesBody(map[string]any{"role": "user", "content": sqIn}))
		assertBlockedBothTransports(t, PolicyModeStrict, "/v1/chat/completions", toolArgsSingle(sqIn))
		assertBlockedBothTransports(t, PolicyModeStrict, "/v1/responses", responsesInputBody(map[string]any{
			"role": "user", "content": []map[string]any{{"type": "input_file", "file_data": sqUnmatched}},
		}))

		// P2-3: Verify monotonic replacementCursor maps 2048 ordered candidate-replacement pairs accurately.
		orig, masked, want, reps := buildOrderedDataURIScalingFixture(2048)
		got, changed := sanitizePseudonymizedDataURIs(orig, masked, reps)
		if !changed || got != want {
			t.Fatalf("2048-pair sanitizePseudonymizedDataURIs mismatch (changed=%t len=%d wantLen=%d)", changed, len(got), len(want))
		}
	})
}

func buildOrderedDataURIScalingFixture(n int) (orig, masked, want string, reps []mintedReplacement) {
	var origBuf, maskedBuf, wantBuf strings.Builder
	reps = make([]mintedReplacement, 0, n)
	for i := 0; i < n; i++ {
		if i > 0 {
			origBuf.WriteByte(' ')
			maskedBuf.WriteByte(' ')
			wantBuf.WriteByte(' ')
		}
		email := fmt.Sprintf("u%04d@example.com", i)
		ph := fmt.Sprintf("{{EMAIL_%d}}", i+1)
		origBuf.WriteString("<data:text/plain;note=one,")
		maskedBuf.WriteString("<data:text/plain;note=one,")
		wantBuf.WriteString("<data:text/plain,")
		origStart := origBuf.Len()
		origBuf.WriteString(email)
		origEnd := origBuf.Len()
		maskedStart := maskedBuf.Len()
		maskedBuf.WriteString(ph)
		maskedEnd := maskedBuf.Len()
		wantBuf.WriteString(ph)
		origBuf.WriteByte('>')
		maskedBuf.WriteByte('>')
		wantBuf.WriteByte('>')
		reps = append(reps, mintedReplacement{
			origStart:   origStart,
			origEnd:     origEnd,
			maskedStart: maskedStart,
			maskedEnd:   maskedEnd,
		})
	}
	return origBuf.String(), maskedBuf.String(), wantBuf.String(), reps
}

func BenchmarkSanitizePseudonymizedDataURIsScaling(b *testing.B) {
	for _, n := range []int{256, 512, 1024, 2048} {
		orig, masked, want, reps := buildOrderedDataURIScalingFixture(n)
		b.Run(fmt.Sprintf("pairs_%d", n), func(b *testing.B) {
			b.ReportAllocs()
			for i := 0; i < b.N; i++ {
				got, changed := sanitizePseudonymizedDataURIs(orig, masked, reps)
				if !changed || len(got) != len(want) {
					b.Fatalf("unexpected result: changed=%t len=%d want=%d", changed, len(got), len(want))
				}
			}
		})
	}
}

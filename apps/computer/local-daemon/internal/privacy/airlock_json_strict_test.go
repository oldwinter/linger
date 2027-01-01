package privacy

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func testUnicodeEscapedAWSKey() string {
	return `\u0041` + "KIA" + "0000TESTFAKE9999"
}

func testDoubleEscapedAWSKey() string {
	return `\\u0041` + "KIA" + "0000TESTFAKE9999"
}

func testJSONQuotedString(t *testing.T, s string) string {
	t.Helper()
	b, err := json.Marshal(s)
	if err != nil {
		t.Fatalf("json.Marshal string: %v", err)
	}
	return string(b)
}

func TestAirlockStrictModeBlocksJSONDifferentialBypasses(t *testing.T) {
	t.Parallel()

	awsKey := testFakeAWSKey()
	pemKey := testFakePEMKey()
	escAWS := testUnicodeEscapedAWSKey()
	doubleEscAWS := testDoubleEscapedAWSKey()
	escPEM := `\u002d----BEGIN RSA ` + `PRIVATE KEY-----\nTESTKEYMATERIAL0123456789ABCDEF\n-----END RSA ` + `PRIVATE KEY-----`

	strictCfg := DefaultPolicyConfig()
	strictCfg.Mode = PolicyModeStrict
	strictCfg.BlockCategories = []EntityCategory{CategoryPrivateKey, CategoryAPIKey}

	cases := []struct {
		name     string
		endpoint string
		rawBody  string
	}{
		// Class 1: Trailing JSON objects / raw PEM / Unicode-escaped trailing payloads in arguments.
		{
			name:     "R23A_961_PROBE_A1_TRAILING_JSON openai chat tool_calls",
			endpoint: "/v1/chat/completions",
			rawBody: `{"model":"gpt-5","messages":[{"role":"assistant","tool_calls":[{"id":"call_1","type":"function","function":{"name":"probe","arguments":` +
				testJSONQuotedString(t, `{"ok":1}{"leak":"`+awsKey+`"}`) + `}}]}]}`,
		},
		{
			name:     "R23A_961_PROBE_A1_TRAILING_JSON openai chat legacy function_call",
			endpoint: "/v1/chat/completions",
			rawBody: `{"model":"gpt-5","messages":[{"role":"assistant","function_call":{"name":"probe","arguments":` +
				testJSONQuotedString(t, `{"ok":1}`+"\n"+`{"leak":"`+awsKey+`"}`) + `}}]}`,
		},
		{
			name:     "R23A_961_PROBE_A1_TRAILING_JSON openai responses arguments",
			endpoint: "/v1/responses",
			rawBody: `{"model":"gpt-5","input":[{"type":"function_call","call_id":"call_1","name":"probe","arguments":` +
				testJSONQuotedString(t, `{"ok":1}{"leak":"`+awsKey+`"}`) + `}]}`,
		},
		{
			name:     "R23A_961_PROBE_A1B_TRAILING_PEM openai chat tool_calls",
			endpoint: "/v1/chat/completions",
			rawBody: `{"model":"gpt-5","messages":[{"role":"assistant","tool_calls":[{"id":"call_1","type":"function","function":{"name":"probe","arguments":` +
				testJSONQuotedString(t, `{"ok":1}`+"\n"+pemKey) + `}}]}]}`,
		},
		{
			name:     "R23A_961_PROBE_A1B_TRAILING_PEM openai responses with utf8 prefix",
			endpoint: "/v1/responses",
			rawBody: `{"model":"gpt-5","input":[{"type":"function_call","call_id":"call_1","name":"probe","arguments":` +
				testJSONQuotedString(t, `{"note":"hello-\u00e9\u00fc"}`+pemKey) + `}]}`,
		},
		{
			name:     "Class1 trailing JSON object with unicode-escaped secret value",
			endpoint: "/v1/chat/completions",
			rawBody: `{"model":"gpt-5","messages":[{"role":"assistant","tool_calls":[{"id":"call_1","type":"function","function":{"name":"probe","arguments":` +
				testJSONQuotedString(t, `{"ok":1}{"leak":"`+escAWS+`"}`) + `}}]}]}`,
		},
		{
			name:     "Class1 trailing JSON object with unicode-escaped secret key",
			endpoint: "/v1/chat/completions",
			rawBody: `{"model":"gpt-5","messages":[{"role":"assistant","function_call":{"name":"probe","arguments":` +
				testJSONQuotedString(t, `{"ok":1}{"`+escAWS+`":1}`) + `}}]}`,
		},
		{
			name:     "Class1 trailing top-level unicode-escaped JSON string",
			endpoint: "/v1/responses",
			rawBody: `{"model":"gpt-5","input":[{"type":"function_call","call_id":"call_1","name":"probe","arguments":` +
				testJSONQuotedString(t, `{"ok":1}"`+escAWS+`"`) + `}]}`,
		},
		{
			name:     "Class1 trailing truncated JSON with unicode-escaped secret",
			endpoint: "/v1/chat/completions",
			rawBody: `{"model":"gpt-5","messages":[{"role":"assistant","function_call":{"name":"probe","arguments":` +
				testJSONQuotedString(t, `{"ok":1} {"leak":"`+escAWS+`"`) + `}}]}`,
		},
		{
			name:     "Class1 truncated single JSON object with unicode-escaped secret",
			endpoint: "/v1/chat/completions",
			rawBody: `{"model":"gpt-5","messages":[{"role":"assistant","function_call":{"name":"probe","arguments":` +
				testJSONQuotedString(t, `{"leak":"`+escAWS+`"`) + `}}]}`,
		},
		{
			name:     "Class1 trailing JSON object with shadowed duplicate key",
			endpoint: "/v1/chat/completions",
			rawBody: `{"model":"gpt-5","messages":[{"role":"assistant","function_call":{"name":"probe","arguments":` +
				testJSONQuotedString(t, `{"ok":1}{"k":"`+awsKey+`","k":"clean"}`) + `}}]}`,
		},

		// Class 2: Duplicate JSON keys in arguments, top-level request doc, and Anthropic tool_use.input.
		{
			name:     "R23A_961_PROBE_A2_DUP_KEY_ARGS openai chat tool_calls",
			endpoint: "/v1/chat/completions",
			rawBody: `{"model":"gpt-5","messages":[{"role":"assistant","tool_calls":[{"id":"call_1","type":"function","function":{"name":"probe","arguments":` +
				testJSONQuotedString(t, `{"k":"`+awsKey+`","k":"clean"}`) + `}}]}]}`,
		},
		{
			name:     "R23A_961_PROBE_A2_DUP_KEY_ARGS openai responses arguments",
			endpoint: "/v1/responses",
			rawBody: `{"model":"gpt-5","input":[{"type":"function_call","call_id":"call_1","name":"probe","arguments":` +
				testJSONQuotedString(t, `{"k":"`+awsKey+`","k":"clean"}`) + `}]}`,
		},
		{
			name:     "Class2 nested duplicate key in arguments object and array",
			endpoint: "/v1/chat/completions",
			rawBody: `{"model":"gpt-5","messages":[{"role":"assistant","function_call":{"name":"probe","arguments":` +
				testJSONQuotedString(t, `{"items":[{"k":"clean1","k":"`+awsKey+`","k":"clean2"}]}`) + `}}]}`,
		},
		{
			name:     "Class2 unicode-escaped duplicate key in arguments",
			endpoint: "/v1/chat/completions",
			rawBody: `{"model":"gpt-5","messages":[{"role":"assistant","function_call":{"name":"probe","arguments":` +
				testJSONQuotedString(t, `{"k":"`+awsKey+`","\u006b":"clean"}`) + `}}]}`,
		},
		{
			name:     "Class2 clean earlier key and secret later key in arguments",
			endpoint: "/v1/chat/completions",
			rawBody: `{"model":"gpt-5","messages":[{"role":"assistant","function_call":{"name":"probe","arguments":` +
				testJSONQuotedString(t, `{"k":"clean","k":"`+awsKey+`"}`) + `}}]}`,
		},
		{
			name:     "R23A_961_PROBE_A2B_DUP_KEY_TOPLEVEL duplicate messages",
			endpoint: "/v1/chat/completions",
			rawBody:  `{"model":"gpt-5","messages":[{"role":"user","content":"` + awsKey + `"}],"messages":[{"role":"user","content":"hello"}]}`,
		},
		{
			name:     "R23A_961_PROBE_A2B_DUP_KEY_TOPLEVEL duplicate metadata",
			endpoint: "/v1/messages",
			rawBody:  `{"model":"claude-sonnet-4-5","metadata":{"u":"` + awsKey + `"},"metadata":{"u":"clean"},"messages":[{"role":"user","content":"hello"}]}`,
		},
		{
			name:     "R23A_961_PROBE_A2B_DUP_KEY_TOPLEVEL duplicate unknown top-level field",
			endpoint: "/v1/chat/completions",
			rawBody:  `{"model":"gpt-5","custom":"` + awsKey + `","custom":"clean","messages":[{"role":"user","content":"hello"}]}`,
		},
		{
			name:     "R23A_961_PROBE_A2B_DUP_KEY_TOPLEVEL duplicate model field",
			endpoint: "/v1/chat/completions",
			rawBody:  `{"model":"` + awsKey + `","model":"gpt-5","messages":[{"role":"user","content":"hello"}]}`,
		},
		{
			name:     "R23A_961_PROBE_A2B_DUP_KEY_TOPLEVEL unicode-escaped duplicate messages",
			endpoint: "/v1/chat/completions",
			rawBody:  `{"model":"gpt-5","messages":[{"role":"user","content":"` + awsKey + `"}],"\u006dessages":[{"role":"user","content":"hello"}]}`,
		},
		{
			name:     "R23A_961_PROBE_A2B_DUP_KEY_TOPLEVEL shadowed messages with escaped arguments",
			endpoint: "/v1/chat/completions",
			rawBody: `{"model":"gpt-5","messages":[{"role":"assistant","function_call":{"name":"probe","arguments":` +
				testJSONQuotedString(t, `{"k":"`+escAWS+`"}`) + `}}],"messages":[{"role":"user","content":"hello"}]}`,
		},
		{
			name:     "R23A_961_PROBE_A2B_DUP_KEY_TOPLEVEL duplicate input on responses",
			endpoint: "/v1/responses",
			rawBody:  `{"model":"gpt-5","input":"` + awsKey + `","input":"hello"}`,
		},
		{
			name:     "R23A_961_PROBE_A2C_DUP_KEY_ANTHROPIC tool_use.input duplicate key",
			endpoint: "/v1/messages",
			rawBody:  `{"model":"claude-sonnet-4-5","messages":[{"role":"assistant","content":[{"type":"tool_use","id":"toolu_1","name":"probe","input":{"k":"` + awsKey + `","k":"clean"}}]}]}`,
		},
		{
			name:     "R23A_961_PROBE_A2C_DUP_KEY_ANTHROPIC nested 3 duplicate keys",
			endpoint: "/v1/messages",
			rawBody: `{"model":"claude-sonnet-4-5","messages":[{"role":"assistant","content":[{"type":"tool_use","id":"toolu_1","name":"probe","input":{"nested":{"k":"clean1","k":` +
				testJSONQuotedString(t, pemKey) + `,"k":"clean2"}}}]}]}`,
		},
		{
			name:     "Class2 non-duplicate unknown top-level value carrying secret",
			endpoint: "/v1/chat/completions",
			rawBody:  `{"model":"gpt-5","extra_leak":"` + awsKey + `","messages":[{"role":"user","content":"hello"}]}`,
		},
		{
			name:     "Class2 non-duplicate unknown top-level key name carrying secret",
			endpoint: "/v1/chat/completions",
			rawBody:  `{"model":"gpt-5","` + awsKey + `":1,"messages":[{"role":"user","content":"hello"}]}`,
		},
		{
			name:     "Class2 top-level user field carrying secret",
			endpoint: "/v1/chat/completions",
			rawBody:  `{"model":"gpt-5","user":"` + awsKey + `","messages":[{"role":"user","content":"hello"}]}`,
		},
		{
			name:     "Class2 type-confused numeric top-level field carrying secret string",
			endpoint: "/v1/chat/completions",
			rawBody:  `{"model":"gpt-5","max_tokens":"` + awsKey + `","messages":[{"role":"user","content":"hello"}]}`,
		},
		{
			name:     "Class2 unknown field inside message object carrying secret",
			endpoint: "/v1/chat/completions",
			rawBody:  `{"model":"gpt-5","messages":[{"role":"user","content":"hello","extra_field":"` + awsKey + `"}]}`,
		},
		{
			name:     "Class2 unknown field inside anthropic content block carrying secret",
			endpoint: "/v1/messages",
			rawBody:  `{"model":"claude-sonnet-4-5","messages":[{"role":"user","content":[{"type":"text","text":"hello","extra_blob":"` + awsKey + `"}]}]}`,
		},
		{
			name:     "Class2 duplicate key inside message object content",
			endpoint: "/v1/chat/completions",
			rawBody:  `{"model":"gpt-5","messages":[{"role":"user","content":"` + awsKey + `","content":"hello"}]}`,
		},

		// Class 3: Top-level Unicode-escaped JSON string literal and nested JSON-encoded strings.
		{
			name:     "R23A_961_PROBE_A3_ESCAPED_TOP_STRING openai chat function_call",
			endpoint: "/v1/chat/completions",
			rawBody: `{"model":"gpt-5","messages":[{"role":"assistant","function_call":{"name":"probe","arguments":` +
				testJSONQuotedString(t, `"`+escAWS+`"`) + `}}]}`,
		},
		{
			name:     "R23A_961_PROBE_A3_ESCAPED_TOP_STRING openai chat tool_calls",
			endpoint: "/v1/chat/completions",
			rawBody: `{"model":"gpt-5","messages":[{"role":"assistant","tool_calls":[{"id":"call_1","type":"function","function":{"name":"probe","arguments":` +
				testJSONQuotedString(t, `"`+escAWS+`"`) + `}}]}]}`,
		},
		{
			name:     "R23A_961_PROBE_A3_ESCAPED_TOP_STRING openai responses arguments",
			endpoint: "/v1/responses",
			rawBody: `{"model":"gpt-5","input":[{"type":"function_call","call_id":"call_1","name":"probe","arguments":` +
				testJSONQuotedString(t, `"`+escAWS+`"`) + `}]}`,
		},
		{
			name:     "Class3 top-level unicode-escaped PEM JSON string literal",
			endpoint: "/v1/chat/completions",
			rawBody: `{"model":"gpt-5","messages":[{"role":"assistant","function_call":{"name":"probe","arguments":` +
				testJSONQuotedString(t, `"`+escPEM+`"`) + `}}]}`,
		},
		{
			name:     "Class3 double-encoded unicode-escaped JSON string literal",
			endpoint: "/v1/chat/completions",
			rawBody: `{"model":"gpt-5","messages":[{"role":"assistant","function_call":{"name":"probe","arguments":` +
				testJSONQuotedString(t, `"`+`\"`+doubleEscAWS+`\"`+`"`) + `}}]}`,
		},
		{
			name:     "Class3 nested JSON string inside arguments object",
			endpoint: "/v1/chat/completions",
			rawBody: `{"model":"gpt-5","messages":[{"role":"assistant","function_call":{"name":"probe","arguments":` +
				testJSONQuotedString(t, `{"nested":"{\"k\":\"`+doubleEscAWS+`\"}"}`) + `}}]}`,
		},
		{
			name:     "Class3 nested escaped JSON string inside anthropic tool_use.input",
			endpoint: "/v1/messages",
			rawBody: `{"model":"claude-sonnet-4-5","messages":[{"role":"assistant","content":[{"type":"tool_use","id":"toolu_1","name":"probe","input":{"blob":` +
				testJSONQuotedString(t, `"`+escAWS+`"`) + `}}]}]}`,
		},
		{
			name:     "Class3 anthropic partial_json with unicode-escaped secret",
			endpoint: "/v1/messages",
			rawBody: `{"model":"claude-sonnet-4-5","messages":[{"role":"assistant","content":[{"type":"input_json_delta","partial_json":` +
				testJSONQuotedString(t, `{"k":"`+escAWS+`"}`) + `}]}]}`,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()

			// 1. AirlockHandler path.
			handlerCalls := 0
			handler := NewAirlockHandler(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				handlerCalls++
				w.WriteHeader(http.StatusOK)
			}), AirlockConfig{
				Detector: NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
				Policy:   NewPolicyEngine(strictCfg),
				Vault:    NewVault(VaultConfig{}),
				Logger:   slog.New(slog.NewJSONHandler(io.Discard, nil)),
			})

			req := httptest.NewRequest(http.MethodPost, tc.endpoint, strings.NewReader(tc.rawBody))
			req.Header.Set("Content-Type", "application/json")
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, req)

			if rec.Code != http.StatusForbidden {
				t.Fatalf("handler status = %d, want 403 (body=%s)", rec.Code, rec.Body.String())
			}
			if handlerCalls != 0 {
				t.Fatalf("handler upstream called %d times, want 0", handlerCalls)
			}
			if rec.Header().Get(HeaderAirlockAction) != string(ActionBlock) {
				t.Fatalf("handler action = %q, want block", rec.Header().Get(HeaderAirlockAction))
			}
			if strings.Contains(rec.Body.String(), awsKey) || strings.Contains(rec.Body.String(), "TESTKEYMATERIAL0123456789ABCDEF") {
				t.Fatalf("handler blocked response leaked secret: %s", rec.Body.String())
			}

			// 2. AirlockRoundTripper path.
			rtCalls := 0
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				rtCalls++
				w.WriteHeader(http.StatusOK)
			}))
			defer upstream.Close()

			rt := NewAirlockRoundTripper(upstream.Client().Transport, AirlockConfig{
				Detector: NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
				Policy:   NewPolicyEngine(strictCfg),
				Vault:    NewVault(VaultConfig{}),
				Logger:   slog.New(slog.NewJSONHandler(io.Discard, nil)),
			})
			client := &http.Client{Transport: rt}
			rtReq, err := http.NewRequest(http.MethodPost, upstream.URL+tc.endpoint, strings.NewReader(tc.rawBody))
			if err != nil {
				t.Fatalf("new request: %v", err)
			}
			rtReq.Header.Set("Content-Type", "application/json")
			resp, err := client.Do(rtReq)
			if err != nil {
				t.Fatalf("round trip: %v", err)
			}
			rtRespBody, _ := io.ReadAll(resp.Body)
			_ = resp.Body.Close()
			if resp.StatusCode != http.StatusForbidden {
				t.Fatalf("round tripper status = %d, want 403 (body=%s)", resp.StatusCode, string(rtRespBody))
			}
			if rtCalls != 0 {
				t.Fatalf("round tripper upstream called %d times, want 0", rtCalls)
			}
			if resp.Header.Get(HeaderAirlockAction) != string(ActionBlock) {
				t.Fatalf("round tripper action = %q, want block", resp.Header.Get(HeaderAirlockAction))
			}
		})
	}
}

func TestAirlockRejectsTopLevelTrailingPayloadAndExcessiveDepth(t *testing.T) {
	t.Parallel()

	awsKey := testFakeAWSKey()
	pemKey := testFakePEMKey()
	strictCfg := DefaultPolicyConfig()
	strictCfg.Mode = PolicyModeStrict

	deepNested := strings.Repeat(`{"a":`, maxStrictJSONDepth+10) + `"x"` + strings.Repeat(`}`, maxStrictJSONDepth+10)

	cases := []struct {
		name    string
		rawBody string
	}{
		{
			name:    "top-level two JSON objects",
			rawBody: `{"model":"gpt-5","messages":[{"role":"user","content":"hi"}]}{"leak":"` + awsKey + `"}`,
		},
		{
			name:    "top-level JSON object followed by raw PEM",
			rawBody: `{"model":"gpt-5","messages":[{"role":"user","content":"hi"}]}` + "\n" + pemKey,
		},
		{
			name:    "top-level JSON array instead of object",
			rawBody: `[{"role":"user","content":"` + awsKey + `"}]`,
		},
		{
			name:    "excessive JSON nesting depth",
			rawBody: deepNested,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			upstreamCalls := 0
			handler := NewAirlockHandler(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				upstreamCalls++
				w.WriteHeader(http.StatusOK)
			}), AirlockConfig{
				Detector: NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
				Policy:   NewPolicyEngine(strictCfg),
				Vault:    NewVault(VaultConfig{}),
				Logger:   slog.New(slog.NewJSONHandler(io.Discard, nil)),
			})

			req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", strings.NewReader(tc.rawBody))
			req.Header.Set("Content-Type", "application/json")
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, req)

			if rec.Code != http.StatusBadRequest {
				t.Fatalf("status = %d, want 400 (body=%s)", rec.Code, rec.Body.String())
			}
			if upstreamCalls != 0 {
				t.Fatalf("upstream called %d times, want 0", upstreamCalls)
			}
			if !strings.Contains(rec.Body.String(), "PRIVACY_AIRLOCK_INVALID_JSON") {
				t.Fatalf("body = %s, want PRIVACY_AIRLOCK_INVALID_JSON", rec.Body.String())
			}
		})
	}
}

func TestAirlockStandardModeHandlesJSONDifferentialsWithoutLeak(t *testing.T) {
	t.Parallel()

	awsKey := testFakeAWSKey()
	pemKey := testFakePEMKey()
	escAWS := testUnicodeEscapedAWSKey()

	cases := []struct {
		name       string
		endpoint   string
		rawBody    string
		respJSON   string
		wantAction PolicyAction
		verify     func(t *testing.T, upstreamBody []byte)
	}{
		{
			name:     "top-level unicode-escaped JSON string literal pseudonymizes to valid JSON string",
			endpoint: "/v1/chat/completions",
			rawBody: `{"model":"gpt-5","messages":[{"role":"assistant","function_call":{"name":"probe","arguments":` +
				testJSONQuotedString(t, `"`+escAWS+`"`) + `}}]}`,
			respJSON:   `{"choices":[{"message":{"role":"assistant","content":"ok"}}]}`,
			wantAction: ActionPseudonymize,
			verify: func(t *testing.T, upstreamBody []byte) {
				t.Helper()
				var parsed struct {
					Messages []struct {
						FunctionCall struct {
							Arguments string `json:"arguments"`
						} `json:"function_call"`
					} `json:"messages"`
				}
				if err := json.Unmarshal(upstreamBody, &parsed); err != nil {
					t.Fatalf("unmarshal upstream body: %v", err)
				}
				args := parsed.Messages[0].FunctionCall.Arguments
				if !json.Valid([]byte(args)) {
					t.Fatalf("rewritten arguments is not valid JSON: %q", args)
				}
				var decoded string
				if err := json.Unmarshal([]byte(args), &decoded); err != nil {
					t.Fatalf("arguments did not decode as JSON string literal: %v (raw=%q)", err, args)
				}
				if !strings.HasPrefix(decoded, "{{") || !strings.HasSuffix(decoded, "}}") {
					t.Fatalf("decoded arguments = %q, want placeholder", decoded)
				}
			},
		},
		{
			name:     "top-level JSON string literal preserves embedded quotes losslessly",
			endpoint: "/v1/chat/completions",
			rawBody: `{"model":"gpt-5","messages":[{"role":"assistant","function_call":{"name":"probe","arguments":` +
				testJSONQuotedString(t, `"say \"hi\" `+escAWS+`"`) + `}}]}`,
			respJSON:   `{"choices":[{"message":{"role":"assistant","content":"ok"}}]}`,
			wantAction: ActionPseudonymize,
			verify: func(t *testing.T, upstreamBody []byte) {
				t.Helper()
				var parsed struct {
					Messages []struct {
						FunctionCall struct {
							Arguments string `json:"arguments"`
						} `json:"function_call"`
					} `json:"messages"`
				}
				if err := json.Unmarshal(upstreamBody, &parsed); err != nil {
					t.Fatalf("unmarshal upstream body: %v", err)
				}
				var decoded string
				if err := json.Unmarshal([]byte(parsed.Messages[0].FunctionCall.Arguments), &decoded); err != nil {
					t.Fatalf("arguments invalid JSON string: %v", err)
				}
				if !strings.HasPrefix(decoded, `say "hi" {{`) {
					t.Fatalf("decoded = %q, want preserved quotes with placeholder", decoded)
				}
			},
		},
		{
			name:     "trailing JSON with unicode-escaped secret pseudonymizes without leak",
			endpoint: "/v1/chat/completions",
			rawBody: `{"model":"gpt-5","messages":[{"role":"assistant","tool_calls":[{"id":"call_1","type":"function","function":{"name":"probe","arguments":` +
				testJSONQuotedString(t, `{"ok":1}{"leak":"`+escAWS+`"}`) + `}}]}]}`,
			respJSON:   `{"choices":[{"message":{"role":"assistant","content":"ok"}}]}`,
			wantAction: ActionPseudonymize,
		},
		{
			name:     "trailing raw PEM in arguments pseudonymizes on owner override without leak",
			endpoint: "/v1/responses",
			rawBody: `{"model":"gpt-5","input":[{"type":"function_call","call_id":"call_1","name":"probe","arguments":` +
				testJSONQuotedString(t, `{"ok":1}`+"\n"+pemKey) + `}]}`,
			respJSON:   `{"output_text":"ok"}`,
			wantAction: ActionPseudonymize,
		},
		{
			name:     "duplicate key in arguments strips shadowed secret",
			endpoint: "/v1/chat/completions",
			rawBody: `{"model":"gpt-5","messages":[{"role":"assistant","function_call":{"name":"probe","arguments":` +
				testJSONQuotedString(t, `{"k":"`+awsKey+`","k":"clean"}`) + `}}]}`,
			respJSON:   `{"choices":[{"message":{"role":"assistant","content":"ok"}}]}`,
			wantAction: ActionPseudonymize,
			verify: func(t *testing.T, upstreamBody []byte) {
				t.Helper()
				var parsed struct {
					Messages []struct {
						FunctionCall struct {
							Arguments string `json:"arguments"`
						} `json:"function_call"`
					} `json:"messages"`
				}
				if err := json.Unmarshal(upstreamBody, &parsed); err != nil {
					t.Fatalf("unmarshal upstream body: %v", err)
				}
				if parsed.Messages[0].FunctionCall.Arguments != `{"k":"clean"}` {
					t.Fatalf("arguments = %q, want canonical {\"k\":\"clean\"}", parsed.Messages[0].FunctionCall.Arguments)
				}
			},
		},
		{
			name:     "nested duplicate key inside JSON-encoded string in arguments strips shadowed secret",
			endpoint: "/v1/chat/completions",
			rawBody: `{"model":"gpt-5","messages":[{"role":"assistant","function_call":{"name":"probe","arguments":` +
				testJSONQuotedString(t, `{"nested":"{\"k\":\"`+awsKey+`\",\"k\":\"clean\"}"}`) + `}}]}`,
			respJSON:   `{"choices":[{"message":{"role":"assistant","content":"ok"}}]}`,
			wantAction: ActionPseudonymize,
		},
		{
			name:       "duplicate key in top-level messages strips shadowed secret",
			endpoint:   "/v1/chat/completions",
			rawBody:    `{"model":"gpt-5","messages":[{"role":"user","content":"` + awsKey + `"}],"messages":[{"role":"user","content":"clean"}]}`,
			respJSON:   `{"choices":[{"message":{"role":"assistant","content":"ok"}}]}`,
			wantAction: ActionPseudonymize,
		},
		{
			name:       "duplicate key in anthropic tool_use.input strips shadowed secret",
			endpoint:   "/v1/messages",
			rawBody:    `{"model":"claude-sonnet-4-5","messages":[{"role":"assistant","content":[{"type":"tool_use","id":"toolu_1","name":"probe","input":{"k":"` + awsKey + `","k":"clean"}}]}]}`,
			respJSON:   `{"content":[{"type":"text","text":"ok"}]}`,
			wantAction: ActionPseudonymize,
		},
		{
			name:       "duplicate key without secrets canonicalizes body on ActionAllow",
			endpoint:   "/v1/chat/completions",
			rawBody:    `{"model":"gpt-5","messages":[{"role":"user","content":"shadowed-first-value"}],"messages":[{"role":"user","content":"winning-second-value"}]}`,
			respJSON:   `{"choices":[{"message":{"role":"assistant","content":"ok"}}]}`,
			wantAction: ActionAllow,
			verify: func(t *testing.T, upstreamBody []byte) {
				t.Helper()
				fwd := string(upstreamBody)
				if strings.Contains(fwd, "shadowed-first-value") {
					t.Fatalf("shadowed duplicate key survived into forwarded body: %s", fwd)
				}
				if !strings.Contains(fwd, "winning-second-value") {
					t.Fatalf("winning value missing from forwarded body: %s", fwd)
				}
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			var upstreamBody []byte
			handler := NewAirlockHandler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				upstreamBody, _ = io.ReadAll(r.Body)
				w.Header().Set("Content-Type", "application/json")
				_, _ = io.WriteString(w, tc.respJSON)
			}), AirlockConfig{
				Detector: NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
				Policy:   NewPolicyEngine(DefaultPolicyConfig()),
				Vault:    NewVault(VaultConfig{}),
				Logger:   slog.New(slog.NewJSONHandler(io.Discard, nil)),
				DecisionResolver: func(_ context.Context, _ string, _ PolicyDecision) DecisionChoice {
					return DecisionPseudonymizeAndSend
				},
			})

			req := httptest.NewRequest(http.MethodPost, tc.endpoint, strings.NewReader(tc.rawBody))
			req.Header.Set("Content-Type", "application/json")
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, req)

			if rec.Code != http.StatusOK {
				t.Fatalf("status = %d, want 200 (body=%s)", rec.Code, rec.Body.String())
			}
			if rec.Header().Get(HeaderAirlockAction) != string(tc.wantAction) {
				t.Fatalf("action = %q, want %q", rec.Header().Get(HeaderAirlockAction), tc.wantAction)
			}
			if !json.Valid(upstreamBody) {
				t.Fatalf("forwarded body is not valid JSON: %s", string(upstreamBody))
			}
			fwd := string(upstreamBody)
			if strings.Contains(fwd, awsKey) ||
				strings.Contains(fwd, escAWS) ||
				strings.Contains(fwd, "TESTKEYMATERIAL0123456789ABCDEF") ||
				strings.Contains(fwd, "BEGIN RSA") {
				t.Fatalf("raw secret leaked upstream in standard mode: %s", fwd)
			}
			if tc.verify != nil {
				tc.verify(t, upstreamBody)
			}
		})
	}
}

func TestAirlockCleanRequestsZeroRegression(t *testing.T) {
	t.Parallel()

	strictCfg := DefaultPolicyConfig()
	strictCfg.Mode = PolicyModeStrict
	strictCfg.BlockCategories = []EntityCategory{CategoryPrivateKey, CategoryAPIKey}

	cases := []struct {
		name         string
		endpoint     string
		seedBody     map[string]any
		seedRespJSON string
		body         map[string]any
		respJSON     string
		check        func(t *testing.T, fwd string)
	}{
		{
			name:     "clean openai chat with tools numbers and string-literal arguments",
			endpoint: "/v1/chat/completions",
			body: map[string]any{
				"model":       "gpt-5",
				"temperature": 0.7,
				"max_tokens":  1024,
				"tools": []map[string]any{
					{
						"type": "function",
						"function": map[string]any{
							"name":        "lookup",
							"description": "Look up weather forecasts and public reference entries",
							"parameters":  map[string]any{"type": "object"},
						},
					},
				},
				"messages": []map[string]any{
					{"role": "user", "content": "Hello <world> & friends"},
					{
						"role": "assistant",
						"tool_calls": []map[string]any{
							{
								"id":   "call_01A09q90qw90lq917835lq9",
								"type": "function",
								"function": map[string]any{
									"name":      "lookup",
									"arguments": `{"query":"weather in Tokyo","limit":5}`,
								},
							},
						},
					},
					{
						"role": "assistant",
						"function_call": map[string]any{
							"name":      "echo",
							"arguments": `"hello world"`,
						},
					},
				},
			},
			respJSON: `{"choices":[{"message":{"role":"assistant","content":"Sunny"}}]}`,
			check: func(t *testing.T, fwd string) {
				t.Helper()
				if !strings.Contains(fwd, `"temperature":0.7`) || !strings.Contains(fwd, `"max_tokens":1024`) {
					t.Fatalf("numeric precision lost: %s", fwd)
				}
				if !strings.Contains(fwd, "Hello <world> & friends") {
					t.Fatalf("HTML characters unexpectedly escaped: %s", fwd)
				}
			},
		},
		{
			name:     "clean anthropic messages with dated model id and thinking signature",
			endpoint: "/v1/messages",
			seedBody: map[string]any{
				"model":      "claude-sonnet-4-5-20250929",
				"max_tokens": 512,
				"messages":   []map[string]any{{"role": "user", "content": "Check release notes."}},
			},
			seedRespJSON: `{"content":[{"type":"thinking","thinking":"Checking normal steps.","signature":"EqoBCkYICxgCKkB9z8y7x6w5v4u3t2s1r0q9p8o7n6m5l4k3j2i1h0g"},{"type":"text","text":"Ready."}]}`,
			body: map[string]any{
				"model":      "claude-sonnet-4-5-20250929",
				"max_tokens": 512,
				"system":     "Be concise.",
				"metadata":   map[string]any{"trace": "clean-trace"},
				"messages": []map[string]any{
					{
						"role": "assistant",
						"content": []map[string]any{
							{
								"type":      "thinking",
								"thinking":  "Checking normal steps.",
								"signature": "EqoBCkYICxgCKkB9z8y7x6w5v4u3t2s1r0q9p8o7n6m5l4k3j2i1h0g",
							},
							{
								"type":  "tool_use",
								"id":    "toolu_01A09q90qw90lq917835lq9",
								"name":  "search",
								"input": map[string]any{"q": "release notes"},
							},
						},
					},
				},
			},
			respJSON: `{"content":[{"type":"text","text":"Done"}]}`,
			check: func(t *testing.T, fwd string) {
				t.Helper()
				if !strings.Contains(fwd, "claude-sonnet-4-5-20250929") {
					t.Fatalf("model altered: %s", fwd)
				}
				if !strings.Contains(fwd, "EqoBCkYICxgCKkB9z8y7x6w5v4u3t2s1r0q9p8o7n6m5l4k3j2i1h0g") {
					t.Fatalf("thinking signature altered: %s", fwd)
				}
			},
		},
		{
			name:     "clean openai responses with previous_response_id",
			endpoint: "/v1/responses",
			body: map[string]any{
				"model":                "gpt-5",
				"previous_response_id": "resp_67ccd2bf17f0819081ff3bb2cf6508e60bb6a6b452d3795b",
				"instructions":         "Answer briefly.",
				"input":                "What is 2 + 2?",
			},
			respJSON: `{"output_text":"4"}`,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			var upstreamBody []byte
			respJSON := tc.respJSON
			handler := NewAirlockHandler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				upstreamBody, _ = io.ReadAll(r.Body)
				w.Header().Set("Content-Type", "application/json")
				_, _ = io.WriteString(w, respJSON)
			}), AirlockConfig{
				Detector:      NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
				Policy:        NewPolicyEngine(strictCfg),
				Vault:         NewVault(VaultConfig{}),
				Logger:        slog.New(slog.NewJSONHandler(io.Discard, nil)),
				SessionIDFunc: func(*http.Request) string { return "clean-session-" + tc.name },
			})

			if tc.seedBody != nil {
				respJSON = tc.seedRespJSON
				seedRaw, err := json.Marshal(tc.seedBody)
				if err != nil {
					t.Fatalf("marshal seed body: %v", err)
				}
				seedReq := httptest.NewRequest(http.MethodPost, tc.endpoint, bytes.NewReader(seedRaw))
				seedReq.Header.Set("Content-Type", "application/json")
				seedRec := httptest.NewRecorder()
				handler.ServeHTTP(seedRec, seedReq)
				if seedRec.Code != http.StatusOK {
					t.Fatalf("seed status = %d, want 200 (body=%s)", seedRec.Code, seedRec.Body.String())
				}
				respJSON = tc.respJSON
			}

			raw, err := json.Marshal(tc.body)
			if err != nil {
				t.Fatalf("marshal body: %v", err)
			}
			req := httptest.NewRequest(http.MethodPost, tc.endpoint, bytes.NewReader(raw))
			req.Header.Set("Content-Type", "application/json")
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, req)

			if rec.Code != http.StatusOK {
				t.Fatalf("status = %d, want 200 (body=%s)", rec.Code, rec.Body.String())
			}
			if rec.Header().Get(HeaderAirlockAction) != string(ActionAllow) {
				t.Fatalf("action = %q, want allow", rec.Header().Get(HeaderAirlockAction))
			}
			if !json.Valid(upstreamBody) {
				t.Fatalf("forwarded body invalid JSON: %s", string(upstreamBody))
			}
			if tc.check != nil {
				tc.check(t, string(upstreamBody))
			}
		})
	}
}

func TestUnescapeJSONUnicodeEscapes(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name        string
		in          string
		want        string
		wantChanged bool
	}{
		{
			name:        "plain string without unicode escapes",
			in:          `C:\Users\alice\file.txt`,
			want:        `C:\Users\alice\file.txt`,
			wantChanged: false,
		},
		{
			name:        "invalid hex sequence unchanged",
			in:          `\uZZZZ`,
			want:        `\uZZZZ`,
			wantChanged: false,
		},
		{
			name:        "basic ASCII unicode escape",
			in:          `\u0041\u004b\u0049\u0041`,
			want:        "AKIA",
			wantChanged: true,
		},
		{
			name:        "UTF-16 surrogate pair",
			in:          `hi \uD83D\uDE00!`,
			want:        "hi \U0001F600!",
			wantChanged: true,
		},
		{
			name:        "unpaired high surrogate replaced safely",
			in:          `\uD800tail`,
			want:        "\uFFFDtail",
			wantChanged: true,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			got, changed := unescapeJSONUnicodeEscapes(tc.in)
			if got != tc.want || changed != tc.wantChanged {
				t.Fatalf("unescapeJSONUnicodeEscapes(%q) = (%q, %v), want (%q, %v)", tc.in, got, changed, tc.want, tc.wantChanged)
			}
		})
	}
}

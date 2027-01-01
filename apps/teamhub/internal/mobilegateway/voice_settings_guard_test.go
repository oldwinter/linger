package mobilegateway

import (
	"encoding/binary"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"
)

func TestAllowedVoiceSettingsAndWikiSuggestionsRoutes(t *testing.T) {
	for _, tc := range []struct {
		method string
		path   string
		want   bool
	}{
		{"GET", "/v0/tenants/tenant_1/voice-settings", true},
		{"PATCH", "/v0/tenants/tenant_1/voice-settings", true},
		{"GET", "/v0/tenants/tenant_1/voice-settings/vocabulary/wiki-suggestions", true},
		// PUT/POST/DELETE on voice-settings stay blocked.
		{"PUT", "/v0/tenants/tenant_1/voice-settings", false},
		{"POST", "/v0/tenants/tenant_1/voice-settings", false},
		{"DELETE", "/v0/tenants/tenant_1/voice-settings", false},
		// wiki-suggestions is strictly read-only GET.
		{"POST", "/v0/tenants/tenant_1/voice-settings/vocabulary/wiki-suggestions", false},
		{"PUT", "/v0/tenants/tenant_1/voice-settings/vocabulary/wiki-suggestions", false},
		{"PATCH", "/v0/tenants/tenant_1/voice-settings/vocabulary/wiki-suggestions", false},
		{"DELETE", "/v0/tenants/tenant_1/voice-settings/vocabulary/wiki-suggestions", false},
		// Extra segments, traversal, encoded delimiters, and provider keys stay blocked.
		{"GET", "/v0/tenants/tenant_1/voice-settings/extra", false},
		{"GET", "/v0/tenants/tenant_1/voice-settings/vocabulary/wiki-suggestions/extra", false},
		{"GET", "/v0/tenants/../voice-settings", false},
		{"PATCH", "/v0/tenants/%2e%2e/voice-settings", false},
		{"PATCH", "/v0/tenants/ten_1%2fadmin/voice-settings", false},
		{"GET", "/v0/tenants/ten_1%5cadmin/voice-settings/vocabulary/wiki-suggestions", false},
		{"PATCH", "/v0/tenants/ten_1/voice-settings/", false},
		{"GET", "/v0/tenants//voice-settings", false},
		{"GET", "/v0/voice-provider-keys", false},
		{"PUT", "/v0/voice-provider-keys/soniox", false},
	} {
		if got := allowed(tc.method, tc.path); got != tc.want {
			t.Errorf("allowed(%q, %q) = %v, want %v", tc.method, tc.path, got, tc.want)
		}
	}
}

func TestDispatchVoiceSettingsPatchStrictFieldAllowlistAndSmugglingGuard(t *testing.T) {
	var (
		upstreamHits  int
		lastMethod    string
		lastPath      string
		lastBody      string
		lastEncoding  string
		lastMediaType string
	)
	g := newTestGateway(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamHits++
		lastMethod = r.Method
		lastPath = r.URL.Path
		lastEncoding = r.Header.Get("Content-Encoding")
		lastMediaType = r.Header.Get("Content-Type")
		body, _ := io.ReadAll(r.Body)
		lastBody = string(body)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"speech_provider":"auto","language":"auto","custom_vocabulary":["Linger"],"spoken_languages":["en","zh"],"summary_output_language":"auto_dominant"}`))
	}), &fakePhones{known: map[string]Phone{}, invites: map[string]bool{"inv": true}})

	phone, _ := startSession(t, g, helloPayload{Type: "pair", Invite: "inv"}, phoneKey(t))

	send := func(id uint32, method, path string, headers map[string][]string, body []byte) (responseHead, string) {
		rawHead, err := json.Marshal(requestHead{
			Method:  method,
			Path:    path,
			Headers: headers,
		})
		if err != nil {
			t.Fatal(err)
		}
		phone.write(frameRequest, id, rawHead)
		window := streamWindow
		for offset := 0; offset < len(body); offset += 16 * 1024 {
			end := min(offset+16*1024, len(body))
			for window < end-offset {
				f := phone.next()
				if f.stream != id {
					continue
				}
				switch f.kind {
				case frameWindow:
					if len(f.payload) != 4 || binary.BigEndian.Uint32(f.payload) == 0 {
						t.Fatalf("invalid window update for stream %d", id)
					}
					window += int(binary.BigEndian.Uint32(f.payload))
				case frameResponse:
					// The gateway can reply without reading the rest of the upload.
					var head responseHead
					if err := json.Unmarshal(f.payload, &head); err != nil {
						t.Fatal(err)
					}
					phone.write(frameEnd, id, nil)
					_, responseBody := phone.response(id)
					return head, responseBody
				case frameReset:
					t.Fatalf("stream %d reset: %s", id, f.payload)
				default:
					t.Fatalf("unexpected frame %d waiting for stream %d credit", f.kind, id)
				}
			}
			phone.write(frameData, id, body[offset:end])
			window -= end - offset
		}
		phone.write(frameEnd, id, nil)
		return phone.response(id)
	}

	nextID := uint32(1)
	allocID := func() uint32 {
		id := nextID
		nextID += 2
		return id
	}

	// 1. Valid isolated PATCH requests pass and are canonically re-encoded.
	for _, tc := range []struct {
		name     string
		body     string
		wantBody string
	}{
		{
			name:     "custom_vocabulary only",
			body:     ` { "custom_vocabulary" : [ "Linger" , "Soniox" , "\u4f60\u597d" ] } `,
			wantBody: `{"custom_vocabulary":["Linger","Soniox","` + "\u4f60\u597d" + `"]}`,
		},
		{
			name:     "custom_vocabulary empty clear",
			body:     `{"custom_vocabulary":[]}`,
			wantBody: `{"custom_vocabulary":[]}`,
		},
		{
			name:     "spoken_languages only",
			body:     `{"spoken_languages":["en","zh"]}`,
			wantBody: `{"spoken_languages":["en","zh"]}`,
		},
		{
			name:     "summary_output_language only",
			body:     `{"summary_output_language":"auto_dominant"}`,
			wantBody: `{"summary_output_language":"auto_dominant"}`,
		},
		{
			name:     "summary_output_language strict code",
			body:     `{"summary_output_language":"zh-CN"}`,
			wantBody: `{"summary_output_language":"zh-CN"}`,
		},
	} {
		upstreamHits = 0
		resp, _ := send(allocID(), http.MethodPatch, "/v0/tenants/ten_1/voice-settings", map[string][]string{
			"Content-Type": {"application/json"},
		}, []byte(tc.body))
		if resp.Status != http.StatusOK {
			t.Fatalf("%s: status=%d want 200", tc.name, resp.Status)
		}
		if upstreamHits != 1 || lastMethod != http.MethodPatch || lastPath != "/v0/tenants/ten_1/voice-settings" {
			t.Fatalf("%s: unexpected upstream call hits=%d method=%s path=%s", tc.name, upstreamHits, lastMethod, lastPath)
		}
		if lastBody != tc.wantBody {
			t.Fatalf("%s: canonical upstream body=%s want %s", tc.name, lastBody, tc.wantBody)
		}
		if lastEncoding != "" || !strings.HasPrefix(lastMediaType, "application/json") {
			t.Fatalf("%s: unexpected upstream headers encoding=%q content-type=%q", tc.name, lastEncoding, lastMediaType)
		}
	}

	// 2. GET voice-settings and GET wiki-suggestions pass cleanly with zero credential fields.
	upstreamHits = 0
	getResp, getBody := send(allocID(), http.MethodGet, "/v0/tenants/ten_1/voice-settings", nil, nil)
	if getResp.Status != http.StatusOK || upstreamHits != 1 {
		t.Fatalf("GET voice-settings status=%d hits=%d", getResp.Status, upstreamHits)
	}
	for _, secretKey := range []string{"api_key", "secret", "token", "password"} {
		if strings.Contains(strings.ToLower(getBody), secretKey) {
			t.Fatalf("GET voice-settings response leaked sensitive keyword %q: %s", secretKey, getBody)
		}
	}

	upstreamHits = 0
	wikiResp, _ := send(allocID(), http.MethodGet, "/v0/tenants/ten_1/voice-settings/vocabulary/wiki-suggestions", nil, nil)
	if wikiResp.Status != http.StatusOK || upstreamHits != 1 {
		t.Fatalf("GET wiki-suggestions status=%d hits=%d", wikiResp.Status, upstreamHits)
	}

	// 3. Adversarial PATCH payloads MUST be rejected BEFORE ever hitting upstream TeamHub!
	rejectCases := []struct {
		name       string
		headers    map[string][]string
		body       []byte
		wantStatus int
	}{
		// Forbidden provider / model / STT / TTS / API-key / endpoint fields.
		{"speech_provider injection", nil, []byte(`{"speech_provider":"cloud"}`), http.StatusForbidden},
		{"mixed allowed + speech_provider", nil, []byte(`{"custom_vocabulary":["Linger"],"speech_provider":"local"}`), http.StatusForbidden},
		{"api_key injection", nil, []byte(`{"api_key":"sk-live-secret"}`), http.StatusForbidden},
		{"endpoint injection", nil, []byte(`{"endpoint":"https://evil.example"}`), http.StatusForbidden},
		{"local_computer_id injection", nil, []byte(`{"local_computer_id":"comp_1"}`), http.StatusForbidden},
		{"local_model_id injection", nil, []byte(`{"local_model_id":"whisper-large"}`), http.StatusForbidden},
		{"legacy language injection", nil, []byte(`{"language":"en"}`), http.StatusForbidden},
		{"tts_engine injection", nil, []byte(`{"tts_engine":"cloud"}`), http.StatusForbidden},
		{"tts_model_id injection", nil, []byte(`{"tts_model_id":"kokoro"}`), http.StatusForbidden},
		{"tts_voice injection", nil, []byte(`{"tts_voice":"af_heart"}`), http.StatusForbidden},
		{"tts_speed injection", nil, []byte(`{"tts_speed":1.2}`), http.StatusForbidden},
		{"use_gpu injection", nil, []byte(`{"use_gpu":false}`), http.StatusForbidden},
		{"unknown field", nil, []byte(`{"unknown_field":true}`), http.StatusForbidden},
		// Mixed-case & Unicode-escaped key smuggling.
		{"mixed-case key", nil, []byte(`{"Custom_Vocabulary":["Linger"]}`), http.StatusForbidden},
		{"uppercase key", nil, []byte(`{"SPOKEN_LANGUAGES":["en"]}`), http.StatusForbidden},
		{"escaped allowed key smuggling", nil, []byte(`{"custom\u005fvocabulary":["Linger"]}`), http.StatusForbidden},
		{"escaped speech_provider smuggling", nil, []byte(`{"\u0073peech_provider":"local"}`), http.StatusForbidden},
		// Duplicate keys.
		{"duplicate custom_vocabulary", nil, []byte(`{"custom_vocabulary":["a"],"custom_vocabulary":["b"]}`), http.StatusBadRequest},
		{"duplicate summary_output_language", nil, []byte(`{"summary_output_language":"en","summary_output_language":"zh-CN"}`), http.StatusBadRequest},
		// Non-object / empty / trailing tokens / malformed / BOM / NUL / invalid UTF-8 / type confusion.
		{"empty body", nil, nil, http.StatusBadRequest},
		{"empty object", nil, []byte(`{}`), http.StatusBadRequest},
		{"array body", nil, []byte(`["Linger"]`), http.StatusBadRequest},
		{"null body", nil, []byte(`null`), http.StatusBadRequest},
		{"string body", nil, []byte(`"custom_vocabulary"`), http.StatusBadRequest},
		{"trailing second object smuggling", nil, []byte(`{"custom_vocabulary":[]}{"speech_provider":"local"}`), http.StatusBadRequest},
		{"trailing garbage", nil, []byte(`{"custom_vocabulary":[]} trailing`), http.StatusBadRequest},
		{"trailing comma", nil, []byte(`{"custom_vocabulary":[],}`), http.StatusBadRequest},
		{"utf8 BOM prefix", nil, append([]byte{0xEF, 0xBB, 0xBF}, []byte(`{"custom_vocabulary":[]}`)...), http.StatusBadRequest},
		{"nul byte smuggling", nil, []byte("{\"custom_vocabulary\":[\"a\x00b\"]}"), http.StatusBadRequest},
		{"escaped nul smuggling", nil, []byte(`{"custom_vocabulary":["a\u0000b"]}`), http.StatusBadRequest},
		{"invalid utf8", nil, []byte{0x7b, 0xff, 0x7d}, http.StatusBadRequest},
		{"custom_vocabulary null rejected", nil, []byte(`{"custom_vocabulary":null}`), http.StatusBadRequest},
		{"custom_vocabulary non-string elem", nil, []byte(`{"custom_vocabulary":[123]}`), http.StatusBadRequest},
		{"spoken_languages object rejected", nil, []byte(`{"spoken_languages":{}}`), http.StatusBadRequest},
		{"summary_output_language null rejected", nil, []byte(`{"summary_output_language":null}`), http.StatusBadRequest},
		{"summary_output_language auto rejected", nil, []byte(`{"summary_output_language":"auto"}`), http.StatusBadRequest},
		{"summary_output_language empty rejected", nil, []byte(`{"summary_output_language":"   "}`), http.StatusBadRequest},
		// Content-Encoding smuggling.
		{"gzip content-encoding", map[string][]string{"Content-Encoding": {"gzip"}}, []byte(`{"custom_vocabulary":[]}`), http.StatusBadRequest},
		{"multi-value content-encoding smuggling", map[string][]string{"Content-Encoding": {"identity, gzip"}}, []byte(`{"custom_vocabulary":[]}`), http.StatusBadRequest},
		// Oversized body (> 256 KiB).
		{"oversized body", nil, []byte(`{"custom_vocabulary":["` + strings.Repeat("a", maxVoiceSettingsPatchBytes+64) + `"]}`), http.StatusBadRequest},
	}

	for _, tc := range rejectCases {
		upstreamHits = 0
		resp, respBody := send(allocID(), http.MethodPatch, "/v0/tenants/ten_1/voice-settings", tc.headers, tc.body)
		if resp.Status != tc.wantStatus {
			t.Errorf("%s: status=%d want %d (body=%s)", tc.name, resp.Status, tc.wantStatus, respBody)
		}
		if upstreamHits != 0 {
			t.Errorf("%s: blocked PATCH reached upstream TeamHub handler (hits=%d)", tc.name, upstreamHits)
		}
	}

	// 4. PUT /voice-settings and POST /wiki-suggestions remain 404 NOT_AVAILABLE_ON_MOBILE.
	for _, tc := range []struct {
		method string
		path   string
	}{
		{http.MethodPut, "/v0/tenants/ten_1/voice-settings"},
		{http.MethodPost, "/v0/tenants/ten_1/voice-settings/vocabulary/wiki-suggestions"},
		{http.MethodPatch, "/v0/tenants/ten_1/voice-settings/vocabulary/wiki-suggestions"},
		{http.MethodDelete, "/v0/tenants/ten_1/voice-settings/vocabulary/wiki-suggestions"},
	} {
		upstreamHits = 0
		resp, _ := send(allocID(), tc.method, tc.path, nil, []byte(`{"custom_vocabulary":[]}`))
		if resp.Status != http.StatusNotFound || upstreamHits != 0 {
			t.Errorf("%s %s: status=%d hits=%d, want 404 and 0 hits", tc.method, tc.path, resp.Status, upstreamHits)
		}
	}
}

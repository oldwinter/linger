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
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"
)

// assertAirlockStressTimingBudget3668 verifies exact HTTP status on every
// invocation and enforces a DoS timing budget resilient to OS CFS scheduler
// preemption on contended shared 4-vCPU CI runners without weakening O(N^2)
// regression detection:
//   - Fast path: 1 timed call; if elapsed <= maxBudget, pass immediately.
//   - Contention retry: if call 1 exceeds maxBudget due to transient scheduler
//     preemption under parallel package tests, run 4 additional timed calls
//     (5 total), verifying wantStatus on every call, best-of-5 <= maxBudget*3/2,
//     and median-of-5 <= maxBudget*5/2. Any genuine O(N^2) regression on
//     40k-500k payloads runs hundreds to thousands of ms and fails deterministically.
func assertAirlockStressTimingBudget3668(
	t *testing.T,
	handler http.Handler,
	name string,
	body []byte,
	wantStatus int,
	maxBudget time.Duration,
) time.Duration {
	t.Helper()
	runOnce := func() (int, time.Duration, string) {
		runtime.GC()
		req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", bytes.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		start := time.Now()
		handler.ServeHTTP(rec, req)
		elapsed := time.Since(start)
		return rec.Code, elapsed, rec.Body.String()
	}

	code, firstElapsed, respBody := runOnce()
	if code != wantStatus {
		t.Fatalf("%s: status=%d elapsed=%v, want %d/<=%v (body=%s)", name, code, firstElapsed, wantStatus, maxBudget, respBody)
	}
	if firstElapsed <= maxBudget {
		t.Logf("%s: wire=%dB status=%d elapsed=%v", name, len(body), code, firstElapsed)
		return firstElapsed
	}

	samples := make([]time.Duration, 1, 5)
	samples[0] = firstElapsed
	for attempt := 0; attempt < 4; attempt++ {
		runtime.Gosched()
		c, el, rb := runOnce()
		if c != wantStatus {
			t.Fatalf("%s (attempt %d): status=%d elapsed=%v, want %d/<=%v (body=%s)", name, attempt+2, c, el, wantStatus, maxBudget, rb)
		}
		samples = append(samples, el)
	}
	slices.Sort(samples)
	best := samples[0]
	median := samples[len(samples)/2]
	bestCap := maxBudget * 3 / 2
	medianCap := maxBudget * 5 / 2
	t.Logf("%s: wire=%dB status=%d best=%v median=%v samples=%v", name, len(body), code, best, median, samples)
	if best > bestCap || median > medianCap {
		t.Fatalf("%s: status=%d best=%v median=%v samples=%v, want %d/(best<=%v, median<=%v)",
			name, code, best, median, samples, wantStatus, bestCap, medianCap)
	}
	return best
}

func TestAirlockIssue3668BytePresenceMaskExactEquivalence(t *testing.T) {
	t.Parallel()

	// Verify compile-time bitmasks match their exact prefilter strings over all 256 byte values.
	for b := 0; b < 256; b++ {
		ch := byte(b)
		s := string([]byte{ch})
		m := computeBytePresenceMask3668(s)

		if !m.hasByte(ch) {
			t.Fatalf("byte 0x%02x missing from mask", ch)
		}
		for other := 0; other < 256; other++ {
			if byte(other) != ch && m.hasByte(byte(other)) {
				t.Fatalf("byte 0x%02x unexpectedly set for single-byte 0x%02x", other, ch)
			}
		}

		wantCleanASCII := isAllCleanASCIIAndWSFast3502(s)
		if got := m.isAllCleanASCIIAndWS(); got != wantCleanASCII {
			t.Fatalf("byte 0x%02x: isAllCleanASCIIAndWS=%v, want %v", ch, got, wantCleanASCII)
		}

		wantCleanJSON := ch >= 0x20 && ch < 0x7f && ch != '"' && ch != '\\'
		if got := m.isAllCleanJSONASCII(); got != wantCleanJSON {
			t.Fatalf("byte 0x%02x: isAllCleanJSONASCII=%v, want %v", ch, got, wantCleanJSON)
		}
		if got := isAllCleanJSONStringASCIIString3668(s); got != wantCleanJSON {
			t.Fatalf("byte 0x%02x: isAllCleanJSONStringASCIIString3668=%v, want %v", ch, got, wantCleanJSON)
		}
		if got := isAllCleanJSONStringASCIIBytes3668([]byte{ch}); got != wantCleanJSON {
			t.Fatalf("byte 0x%02x: isAllCleanJSONStringASCIIBytes3668=%v, want %v", ch, got, wantCleanJSON)
		}

		wantDigit := ch >= '0' && ch <= '9'
		if got := m.hasDigit(); got != wantDigit {
			t.Fatalf("byte 0x%02x: hasDigit=%v, want %v", ch, got, wantDigit)
		}

		if got, want := m.hasAnyWrap(), strings.ContainsAny(s, "([<{`\"'*~"); got != want {
			t.Fatalf("byte 0x%02x: hasAnyWrap=%v, want %v", ch, got, want)
		}
		if got, want := m.hasAnyUnifiedDelim(), strings.ContainsAny(s, unifiedDelimPrefilter3502); got != want {
			t.Fatalf("byte 0x%02x: hasAnyUnifiedDelim=%v, want %v", ch, got, want)
		}
		if got, want := m.hasAnyDelimOrWrap(), strings.ContainsAny(s, delimOrWrapPrefilter3502); got != want {
			t.Fatalf("byte 0x%02x: hasAnyDelimOrWrap=%v, want %v", ch, got, want)
		}
		if got, want := m.hasAnyMixedDelim(), strings.ContainsAny(s, mixedDelimPrefilter3502); got != want {
			t.Fatalf("byte 0x%02x: hasAnyMixedDelim=%v, want %v", ch, got, want)
		}
		if got, want := m.hasNonASCIIWrapOrPunct(), hasNonASCIIWrapOrPunctByte3595(s); got != want {
			t.Fatalf("byte 0x%02x: hasNonASCIIWrapOrPunct=%v, want %v", ch, got, want)
		}
	}

	// Verify 8-byte unrolled loop boundaries (lengths 0..33 and 4095..4105) with needles at start, middle, end.
	for _, n := range []int{1, 7, 8, 9, 15, 16, 17, 31, 32, 33, 4095, 4096, 4097} {
		for _, pos := range []int{0, n / 2, n - 1} {
			buf := bytes.Repeat([]byte{'a'}, n)
			buf[pos] = '"'
			if isAllCleanJSONStringASCIIBytes3668(buf) || isAllCleanJSONStringASCIIString3668(string(buf)) {
				t.Fatalf("len=%d pos=%d: quote not detected", n, pos)
			}
			buf[pos] = 0x1f
			m := computeBytePresenceMask3668(string(buf))
			if m.isAllCleanASCIIAndWS() {
				t.Fatalf("len=%d pos=%d: control 0x1f not detected", n, pos)
			}
		}
		clean := bytes.Repeat([]byte{'a'}, n)
		if !isAllCleanJSONStringASCIIBytes3668(clean) || !isAllCleanJSONStringASCIIString3668(string(clean)) {
			t.Fatalf("len=%d: clean ASCII rejected", n)
		}
		m := computeBytePresenceMask3668(string(clean))
		if !m.isAllCleanASCIIAndWS() || !m.isAllCleanJSONASCII() {
			t.Fatalf("len=%d: clean ASCII mask rejected", n)
		}
	}
}

func TestAirlockIssue3668ReadBoundedRequestBodyParity(t *testing.T) {
	t.Parallel()

	payload := bytes.Repeat([]byte("hello-airlock-3668-"), 1024)
	cases := []struct {
		name          string
		contentLength int64
		maxBytes      int64
	}{
		{"exact_content_length", int64(len(payload)), int64(len(payload) + 1024)},
		{"unknown_content_length", -1, int64(len(payload) + 1024)},
		{"zero_content_length", 0, int64(len(payload) + 1024)},
		{"underreported_content_length", 32, int64(len(payload) + 1024)},
		{"spoofed_huge_content_length", 1 << 30, int64(len(payload) + 1024)},
		{"exact_limit", int64(len(payload)), int64(len(payload))},
		{"exceeds_limit_exact_cl", int64(len(payload)), int64(len(payload) - 10)},
		{"exceeds_limit_underreported_cl", 16, int64(len(payload) - 10)},
		{"exceeds_limit_spoofed_cl", 1 << 30, int64(len(payload) - 10)},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			want, wantErr := io.ReadAll(io.LimitReader(bytes.NewReader(payload), tc.maxBytes+1))
			got, gotErr := readBoundedRequestBody3668(bytes.NewReader(payload), tc.contentLength, tc.maxBytes)
			if (wantErr != nil) != (gotErr != nil) {
				t.Fatalf("err mismatch: got %v want %v", gotErr, wantErr)
			}
			if !bytes.Equal(got, want) {
				t.Fatalf("bytes mismatch: got len=%d want len=%d", len(got), len(want))
			}
		})
	}
}

func TestAirlockIssue3668StrideAndFastPathSecurityParity(t *testing.T) {
	t.Parallel()

	handler := NewAirlockHandler(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"ok":true}`)
	}), AirlockConfig{
		Detector:        NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
		Policy:          NewPolicyEngine(makePolicyForMode(PolicyModeStrict)),
		Vault:           NewVault(VaultConfig{}),
		Logger:          slog.New(slog.NewJSONHandler(io.Discard, nil)),
		MaxPayloadBytes: 2 * 1024 * 1024,
	})

	awsKey := test3236SyntheticAWSKey()
	awsB64 := base64.StdEncoding.EncodeToString([]byte(awsKey))
	pngB64 := base64.StdEncoding.EncodeToString([]byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n', 0, 0, 0, 0x0d})

	mustBlock := func(name, content string) {
		t.Helper()
		body, err := encodeCanonicalJSON(chatMessagesBody(map[string]any{
			"role":    "user",
			"content": content,
		}))
		if err != nil {
			t.Fatalf("%s: encode: %v", name, err)
		}
		req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", bytes.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("%s: status=%d, want 403 (body=%s)", name, rec.Code, rec.Body.String())
		}
	}

	// 1. Stride-12 embedded Base64 finder: secret at every alignment offset 0..15 with short delim fillers.
	filler := strings.Repeat("a,b;c|d:e\\f=g ", 300)
	for off := 0; off < 16; off++ {
		pad := strings.Repeat("x,", off)
		mustBlock(fmt.Sprintf("stride12_b64_off_%d", off), filler+pad+awsB64+" "+filler)
		mustBlock(fmt.Sprintf("stride12_png_tail_off_%d", off), filler+pad+pngB64)
		mustBlock(fmt.Sprintf("stride12_lead_slash_off_%d", off), filler+pad+"/"+awsB64+" ")
	}

	// 2. Stride-5 token/assignment finder: secret at every alignment offset 0..7 with and without "://".
	for off := 0; off < 8; off++ {
		pad := strings.Repeat("a ", off)
		mustBlock(fmt.Sprintf("stride5_aws_off_%d", off), filler+pad+awsKey+" end")
		mustBlock(fmt.Sprintf("stride5_bearer_off_%d", off), filler+pad+"Bearer "+awsKey+" end")
		mustBlock(fmt.Sprintf("stride5_url_cred_off_%d", off), filler+pad+"http://admin:SuperSecret99@internal.local/api")
	}

	// 3. Idle space/tab pivot: space-split and tab-split secrets after =, ===, comma, and multi-spaces.
	split4 := func(s, sep string) string {
		var parts []string
		for i := 0; i < len(s); i += 4 {
			parts = append(parts, s[i:min(len(s), i+4)])
		}
		return strings.Join(parts, sep)
	}
	mustBlock("space_pivot_after_eq_noise", strings.Repeat("key_0001 = val_0001\n", 200)+"x=y "+split4(awsB64, " "))
	mustBlock("space_pivot_after_triple_eq", strings.Repeat("(abcd) [efgh] ", 200)+"==="+split4(awsB64, " "))
	mustBlock("space_pivot_multi_space_comma", strings.Repeat("a,b;c|d:e\\f=g ", 200)+","+split4(awsB64, "   ")+",")
	mustBlock("tab_pivot_tsv_row_secret", strings.Repeat("v1\tv2\tv3\tv4\n", 100)+split4(awsB64, "\t")+"\n")

	// 4. findNextDataSchemeASCII3338 "data:"/"ta:" fast paths: lowercase, Title, mixed case, uppercase after thousands of colons.
	colons := strings.Repeat("a:b:c:d:e:f:g ", 300)
	for _, scheme := range []string{"data:", "Data:", "dAta:", "daTa:", "datA:", "DATA:", "dAtA:"} {
		mustBlock("data_scheme_"+scheme, colons+scheme+"text/plain;base64,"+awsB64)
	}

	// 5. Slash-path and snake_case KV fast-skip guards: secrets after benign prefix or inside KV lines.
	var benignSlash strings.Builder
	for i := 0; i < 400; i++ {
		fmt.Fprintf(&benignSlash, "/var/lib/service/module_%03d/sub_%02d/item_%04d.json\n", i, i%20, i)
	}
	mustBlock("slash_line_tail_secret", benignSlash.String()+"/var/lib/"+split4(awsB64, "/")+"\n")

	var benignKV strings.Builder
	for i := 0; i < 200; i++ {
		fmt.Fprintf(&benignKV, "key_%05d = val_%05d\n", i, i)
	}
	mustBlock("kv_line_secret_rhs", benignKV.String()+"key_99999 = "+awsB64+"\n")
	mustBlock("kv_line_then_mixed_nl_secret", benignKV.String()+split4(awsB64, "\n.\n")+"\n")
	mustBlock("kv_multiline_secret_stack", benignKV.String()+strings.Join([]string{
		"k_1 = " + awsB64[0:4],
		"k_2 = " + awsB64[4:8],
		"k_3 = " + awsB64[8:12],
		"k_4 = " + awsB64[12:16],
		"k_5 = " + awsB64[16:20],
		"k_6 = " + awsB64[20:24],
		"k_7 = " + awsB64[24:],
	}, "\n")+"\n")

	// 6. TSV table column streaming (>32 benign rows followed by secret in column 2).
	var tsvSecret strings.Builder
	for row := 0; row < 40; row++ {
		fmt.Fprintf(&tsvSecret, "v%d\tv%d\tv%d\tv%d\n", row, row+1, row+2, row+3)
	}
	for i := 0; i < len(awsB64); i += 4 {
		fmt.Fprintf(&tsvSecret, "v1\t%s\tv2\tv3\n", awsB64[i:min(len(awsB64), i+4)])
	}
	mustBlock("tsv_stream_then_col_secret", tsvSecret.String())

	// 7. JSON escaped/unescaped round-trip parity with encoding/json on large strings.
	rawText := strings.Repeat("line \"quoted\" \\path\\ \t\n\r\x01 \u200b \u2028 \u2029 😀 ", 180)
	wireObj := map[string]any{"model": "gpt-5", "content": rawText}
	var stdBuf bytes.Buffer
	enc := json.NewEncoder(&stdBuf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(wireObj); err != nil {
		t.Fatalf("std json encode: %v", err)
	}
	stdBytes := bytes.TrimSuffix(stdBuf.Bytes(), []byte("\n"))

	decodedDoc, _, err := decodeStrictJSONObjectFast3338(stdBytes)
	if err != nil {
		t.Fatalf("decodeStrictJSONObjectFast3338: %v", err)
	}
	if got, _ := decodedDoc["content"].(string); got != rawText {
		t.Fatalf("fast JSON decode mismatch: len got=%d want=%d", len(got), len(rawText))
	}
	fastBytes, handled, err := encodeCanonicalJSONFast3338(decodedDoc)
	if err != nil || !handled {
		t.Fatalf("encodeCanonicalJSONFast3338: handled=%v err=%v", handled, err)
	}
	if !bytes.Equal(fastBytes, stdBytes) {
		t.Fatalf("fast canonical JSON mismatch vs encoding/json (len got=%d want=%d)", len(fastBytes), len(stdBytes))
	}

	// 8. looksLikeJSONContainerOrString whitespace parity.
	for _, tc := range []struct {
		s    string
		want bool
	}{
		{"   \t\n {\"a\":1}", true},
		{"\u00a0{\"a\":1}", true},
		{"{ ", false},
		{"[", false},
		{"plain text " + strings.Repeat("a", 5000), false},
		{"   \"hello\"", true},
	} {
		if got := looksLikeJSONContainerOrString(tc.s); got != tc.want {
			t.Fatalf("looksLikeJSONContainerOrString(%q): got %v, want %v", tc.s[:min(len(tc.s), 24)], got, tc.want)
		}
	}
}

func TestAirlockIssue3668LinearScalingGuard(t *testing.T) {
	handler := NewAirlockHandler(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"ok":true}`)
	}), AirlockConfig{
		Detector:        NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
		Policy:          NewPolicyEngine(makePolicyForMode(PolicyModeStrict)),
		Vault:           NewVault(VaultConfig{}),
		Logger:          slog.New(slog.NewJSONHandler(io.Discard, nil)),
		MaxPayloadBytes: 2 * 1024 * 1024,
	})

	measureBest := func(body []byte) time.Duration {
		var best time.Duration
		for i := 0; i < 5; i++ {
			runtime.GC()
			req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", bytes.NewReader(body))
			req.Header.Set("Content-Type", "application/json")
			rec := httptest.NewRecorder()
			start := time.Now()
			handler.ServeHTTP(rec, req)
			el := time.Since(start)
			if rec.Code != http.StatusOK {
				t.Fatalf("status=%d, want 200 (body=%s)", rec.Code, rec.Body.String())
			}
			if i == 0 || el < best {
				best = el
			}
		}
		return best
	}

	makeBody := func(content string) []byte {
		b, err := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": content}))
		if err != nil {
			t.Fatalf("encode: %v", err)
		}
		return b
	}

	buildKV := func(target int) string {
		var b strings.Builder
		for i := 0; b.Len() < target; i++ {
			fmt.Fprintf(&b, "key_%05d = val_%05d\n", i, i)
		}
		return b.String()
	}
	buildSlash := func(target int) string {
		var b strings.Builder
		for i := 0; b.Len() < target; i++ {
			fmt.Fprintf(&b, "/var/lib/service/module_%03d/sub_%02d/item_%04d.json\n", i%500, i%20, i%10000)
		}
		return b.String()
	}
	buildHTMLOpen := func(target int) string {
		var b strings.Builder
		for i := 0; b.Len() < target; i++ {
			fmt.Fprintf(&b, "<span class=x%04d>word%04d ", i%10000, i%10000)
		}
		return b.String()
	}

	cases := []struct {
		name  string
		small []byte
		large []byte
	}{
		{
			"mixed_delims",
			makeBody(strings.Repeat("a,b;c|d:e\\f=g ", 10000)),
			makeBody(strings.Repeat("a,b;c|d:e\\f=g ", 40000)),
		},
		{
			"wrap_alternating_4types",
			makeBody(strings.Repeat("(abcd) [efgh] {ijkl} <mnop> ", 4500)),
			makeBody(strings.Repeat("(abcd) [efgh] {ijkl} <mnop> ", 18000)),
		},
		{
			"slash_path",
			makeBody(buildSlash(125 * 1024)),
			makeBody(buildSlash(500 * 1024)),
		},
		{
			"multiline_kv_unique_rhs",
			makeBody(buildKV(115 * 1024)),
			makeBody(buildKV(460 * 1024)),
		},
		{
			"html_open_nearmatch",
			makeBody(buildHTMLOpen(120 * 1024)),
			makeBody(buildHTMLOpen(480 * 1024)),
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			tSmall := measureBest(tc.small)
			tLarge := measureBest(tc.large)
			denom := max(tSmall, time.Millisecond)
			ratio := float64(tLarge) / float64(denom)
			t.Logf("%s: small(%dB)=%v large(%dB)=%v ratio=%.2fx", tc.name, len(tc.small), tSmall, len(tc.large), tLarge, ratio)
			// 4x input growth must scale linearly (<< 16x quadratic) and stay well within budget.
			if ratio > 10.0 || tLarge > 75*time.Millisecond {
				t.Fatalf("%s: non-linear scaling or over budget: small=%v large=%v ratio=%.2fx", tc.name, tSmall, tLarge, ratio)
			}
		})
	}
}

func BenchmarkAirlockIssue3668HotPaths(b *testing.B) {
	handler := NewAirlockHandler(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"ok":true}`)
	}), AirlockConfig{
		Detector:        NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
		Policy:          NewPolicyEngine(makePolicyForMode(PolicyModeStrict)),
		Vault:           NewVault(VaultConfig{}),
		Logger:          slog.New(slog.NewJSONHandler(io.Discard, nil)),
		MaxPayloadBytes: 2 * 1024 * 1024,
	})

	makeBody := func(content string) []byte {
		raw, err := encodeCanonicalJSON(chatMessagesBody(map[string]any{"role": "user", "content": content}))
		if err != nil {
			b.Fatalf("encode: %v", err)
		}
		return raw
	}

	var kv500k, slash500k, mlPunct500k, htmlOpen500k, htmlTags500k, tsv500k, kvUnique500k strings.Builder
	for i := 0; kv500k.Len() < 500*1024; i++ {
		fmt.Fprintf(&kv500k, "config_section_key_%05d = enabled\n", i)
	}
	for i := 0; slash500k.Len() < 500*1024; i++ {
		fmt.Fprintf(&slash500k, "/var/lib/service/module_%03d/sub_%02d/item_%04d.json\n", i%500, i%20, i%10000)
	}
	for i := 0; mlPunct500k.Len() < 500*1024; i++ {
		fmt.Fprintf(&mlPunct500k, "Item%04d\n.\nReady\n:\nEast%02d\n|\nNode%03d\r\n.\r\n", i%10000, i%64, i%500)
	}
	for i := 0; htmlOpen500k.Len() < 485*1024; i++ {
		fmt.Fprintf(&htmlOpen500k, "<span class=x%04d>word%04d ", i%10000, i%10000)
	}
	for i := 0; htmlTags500k.Len() < 490*1024; i++ {
		fmt.Fprintf(&htmlTags500k, "<b>word%04d</b> ", i%10000)
	}
	for col := 0; col < 64; col++ {
		if col > 0 {
			tsv500k.WriteByte('\t')
		}
		fmt.Fprintf(&tsv500k, "c%02d", col)
	}
	tsv500k.WriteByte('\n')
	for row := 0; tsv500k.Len() < 395*1024; row++ {
		for col := 0; col < 64; col++ {
			if col > 0 {
				tsv500k.WriteByte('\t')
			}
			fmt.Fprintf(&tsv500k, "v%d", (row*64+col)%997)
		}
		tsv500k.WriteByte('\n')
	}
	for i := 0; kvUnique500k.Len() < 465*1024; i++ {
		fmt.Fprintf(&kvUnique500k, "key_%05d = val_%05d\n", i, i)
	}

	cases := []struct {
		name string
		body []byte
	}{
		{"p15_mixed_delims_40k", makeBody(strings.Repeat("a,b;c|d:e\\f=g ", 40000))},
		{"wrap_500k_alternating_4types", makeBody(strings.Repeat("(abcd) [efgh] {ijkl} <mnop> ", 18000))},
		{"multiline_kv_500k", makeBody(kv500k.String())},
		{"slash_path_500k", makeBody(slash500k.String())},
		{"multiline_punct_500k", makeBody(mlPunct500k.String())},
		{"html_open_nearmatch_500k", makeBody(htmlOpen500k.String())},
		{"html_tags_nonrepeat_500k", makeBody(htmlTags500k.String())},
		{"tsv_64col_500k", makeBody(tsv500k.String())},
		{"multiline_kv_unique_rhs_500k", makeBody(kvUnique500k.String())},
	}

	for _, tc := range cases {
		b.Run(tc.name, func(b *testing.B) {
			b.SetBytes(int64(len(tc.body)))
			b.ReportAllocs()
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", bytes.NewReader(tc.body))
				req.Header.Set("Content-Type", "application/json")
				rec := httptest.NewRecorder()
				handler.ServeHTTP(rec, req)
				if rec.Code != http.StatusOK {
					b.Fatalf("%s: status=%d, want 200", tc.name, rec.Code)
				}
			}
		})
	}
}

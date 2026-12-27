package webhook

import (
	"strings"
	"testing"
)

var benchmarkRedactionSink any

func makeBenignASCIIPayload(targetBytes int) string {
	// Realistic multiline webhook body with mixed case, underscores, percents,
	// URLs, emails, and punctuation without any secret material.
	const chunk = "Release notes for service_worker_v2: 95% complete.\n" +
		"Contact ops@example.com or see https://example.com/docs/releases/v2 for details.\n" +
		"Summary: what_if checks passed across region asia-northeast1 with desk-lamp-123456.\n" +
		"Basic plan upgraded cleanly; no action required for standard_webhook_delivery.\n"
	reps := (targetBytes / len(chunk)) + 1
	return strings.Repeat(chunk, reps)[:targetBytes]
}

func makeBenignUTF8CJKPayload(targetBytes int) string {
	// Escaped CJK ideographs, accented Latin, and emoji keep source files ASCII-clean
	// while exercising multi-byte UTF-8 paths at full payload scale.
	const chunk = "\u672c\u6b21\u53d1\u5e03\u5305\u542b\u6027\u80fd\u4f18\u5316\u4e0e\u7a33\u5b9a\u6027\u6539\u8fdb\u3002\n" +
		"\u8bf7\u67e5\u770b https://example.com/docs/release_v2 \u6216\u8054\u7cfb team@example.com (98% \u5df2\u5b8c\u6210) \U0001f680 caf\u00e9.\n"
	reps := (targetBytes / len(chunk)) + 1
	s := strings.Repeat(chunk, reps)
	// Trim cleanly on a UTF-8 rune boundary at or just below targetBytes.
	if len(s) > targetBytes {
		cut := targetBytes
		for cut > 0 && (s[cut]&0xc0) == 0x80 {
			cut--
		}
		s = s[:cut]
	}
	return s
}

func makeSecretBearingPayload(targetBytes int) string {
	const secret = " token=sk-proj-1234567890abcdef1234567890"
	prefix := makeBenignASCIIPayload(max(targetBytes-len(secret), 0))
	return prefix + secret
}

func BenchmarkWebhookRedactionLargePayload(b *testing.B) {
	const hookID = "wh_0123456789abcdef0123456789abcdef"
	cases := []struct {
		name string
		body string
	}{
		{name: "64KB_BenignASCII", body: makeBenignASCIIPayload(64 << 10)},
		{name: "256KB_BenignASCII", body: makeBenignASCIIPayload(256 << 10)},
		{name: "1MiB_BenignASCII", body: makeBenignASCIIPayload(MaxInboundBodyBytes)},
		{name: "1MiB_BenignUTF8CJK", body: makeBenignUTF8CJKPayload(MaxInboundBodyBytes)},
		{name: "1MiB_SecretBearing", body: makeSecretBearingPayload(MaxInboundBodyBytes)},
	}

	for _, tc := range cases {
		b.Run(tc.name, func(b *testing.B) {
			payload := map[string]any{
				"event": "release.published",
				"body":  tc.body,
			}
			b.ReportAllocs()
			b.SetBytes(int64(len(tc.body)))
			b.ResetTimer()
			for b.Loop() {
				preview := RedactPreviewMap(payload)
				benchmarkRedactionSink = RedactSensitiveTokenInMap(preview, hookID)
			}
		})
	}
}

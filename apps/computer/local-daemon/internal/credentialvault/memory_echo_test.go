package credentialvault

import (
	"encoding/base64"
	"encoding/json"
	"testing"
)

func TestScrubNestedTextEchoes(t *testing.T) {
	s := NewSecretScrubber(0, 0)
	defer s.Clear()
	const fixture = "Sample@&<>!\""
	s.Register([]byte(fixture))
	s.Register([]byte("sample🌻"))
	for _, echo := range []string{
		"Sample@&AMP;&LT;&GT;!&QUOT;",
		"Sample&commat;&amp;&lt;&gt;&excl;&quot;",
		"Sample\\u0040\\u0026\\u003C\\u003E!\\u0022",
		"Sample\\\\u0040\\\\u0026\\\\u003C\\\\u003E!\\\\u0022",
		"Sample\\x40\\x26\\x3c\\x3e\\x21\\x22",
		"sample\\ud83c\\udf3b",
		base64.StdEncoding.EncodeToString([]byte(fixture)),
		base64.RawURLEncoding.EncodeToString([]byte("sample🌻")),
	} {
		const prefix, suffix = "prefix &unknown; ", " suffix %20"
		want := prefix + RedactedPlaceholder + suffix
		if got := s.ScrubString(prefix + echo + suffix); got != want {
			t.Errorf("encoded span not scrubbed: %q", got)
		}
		raw, err := json.Marshal(map[string]string{"text": prefix + echo + suffix})
		if err != nil {
			t.Fatal(err)
		}
		var result map[string]string
		if err := json.Unmarshal(s.ScrubJSONBytes(raw), &result); err != nil || result["text"] != want {
			t.Errorf("incorrect nested text redaction: %v, %v", result, err)
		}
	}
}

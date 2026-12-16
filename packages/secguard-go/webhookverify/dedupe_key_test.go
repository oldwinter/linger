package webhookverify

import (
	"encoding/json"
	"strings"
	"testing"
	"unicode/utf8"
)

func TestSignedDedupeKeyBoundedAndStable(t *testing.T) {
	for _, provider := range []Provider{ProviderStripe, ProviderPagerDuty, ProviderSlack, ProviderStandard} {
		key := func(id string) string {
			body, err := json.Marshal(map[string]any{"event": map[string]string{"id": id}, "event_id": id, "id": id})
			if err != nil {
				t.Fatal(err)
			}
			return SignedDedupeKey(provider, nil, body)
		}
		for _, id := range []string{"event\x00id", strings.Repeat("a", 311), strings.Repeat("\u2605", 300)} {
			first := key(id)
			if first == "" || first != key(id) || first != NormalizeDedupeKey(first) || strings.ContainsRune(first, 0) || !utf8.ValidString(first) || utf8.RuneCountInString(first) > 256 || first == key(id+"2") {
				t.Errorf("%s invalid key %q", provider, first)
			}
		}
	}
	if key := NormalizeDedupeKey("invalid\xffid"); !utf8.ValidString(key) || key == "" {
		t.Fatalf("invalid key %q", key)
	}
}

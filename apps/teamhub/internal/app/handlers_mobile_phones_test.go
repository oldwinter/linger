package app

import (
	"bytes"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestCompanionIdentityRequiresSignedLocalRequest(t *testing.T) {
	t.Parallel()
	a := &App{}
	a.cfg.CookieName = "teamhub_session"
	key := bytes.Repeat([]byte{42}, 32)
	a.cfg.LocalIdentityKey = base64.StdEncoding.EncodeToString(key)
	now := time.Unix(1800000000, 0)
	r := httptest.NewRequest(http.MethodPut, "/v0/me/phone/push-preferences", nil)
	r.RemoteAddr = "[::1]:4567"
	r.AddCookie(&http.Cookie{Name: a.cfg.CookieName, Value: "dedicated-session"})
	const prefix = "X-Linger-Companion-"
	r.Header.Set(prefix+"Device-Id", "phone-1")
	r.Header.Set(prefix+"Device-Name", "Test%20Phone")
	r.Header.Set(prefix+"Platform", "ios")
	r.Header.Set(prefix+"Timestamp", "1800000000")
	r.Header.Set("X-Forwarded-For", "192.168.1.11")
	if _, _, _, ok := a.companionIdentity(r, now); ok {
		t.Fatal("accepted an unsigned browser request")
	}
	mac := hmac.New(sha256.New, key)
	mac.Write([]byte("linger-companion-v1\n1800000000\nPUT\n/v0/me/phone/push-preferences\ndedicated-session\nphone-1\nTest%20Phone\nios"))
	r.Header.Set(prefix+"Signature", hex.EncodeToString(mac.Sum(nil)))
	if id, name, platform, ok := a.companionIdentity(r, now); !ok || id != "phone-1" || name != "Test Phone" || platform != "ios" {
		t.Fatal("rejected a signed dedicated session")
	}
	for what, change := range map[string]func(*http.Request){
		"remote":    func(r *http.Request) { r.RemoteAddr = "192.168.1.5:1234" },
		"mesh":      func(r *http.Request) { r.Header.Set("X-Linger-Mesh-Forwarded", "1") },
		"session":   func(r *http.Request) { r.Header.Set("Cookie", "teamhub_session=browser") },
		"device":    func(r *http.Request) { r.Header.Set(prefix+"Device-Id", "phone-2") },
		"duplicate": func(r *http.Request) { r.Header.Add(prefix+"Platform", "android") },
		"route":     func(r *http.Request) { r.RequestURI = "/v0/me/phone/push-grant" },
		"method":    func(r *http.Request) { r.Method = http.MethodDelete },
	} {
		other := r.Clone(r.Context())
		change(other)
		if _, _, _, ok := a.companionIdentity(other, now); ok {
			t.Errorf("accepted changed %s", what)
		}
	}
	if _, _, _, ok := a.companionIdentity(r, now.Add(61*time.Second)); ok {
		t.Fatal("accepted stale signature")
	}
	a.cfg.LocalIdentityKey = ""
	if _, _, _, ok := a.companionIdentity(r, now); ok {
		t.Fatal("accepted signature without a configured key")
	}
}

func TestOptionalNullableStringAndPushKeyParsing(t *testing.T) {
	type payload struct {
		Key optionalNullableString `json:"push_public_key"`
	}

	var omitted payload
	if err := json.Unmarshal([]byte(`{}`), &omitted); err != nil {
		t.Fatal(err)
	}
	if update, key, ok := parseOptionalPushPublicKey(omitted.Key); !ok || update || key != nil {
		t.Fatalf("omitted: update=%v key=%v ok=%v", update, key, ok)
	}

	var explicitNull payload
	if err := json.Unmarshal([]byte(`{"push_public_key":null}`), &explicitNull); err != nil {
		t.Fatal(err)
	}
	if update, key, ok := parseOptionalPushPublicKey(explicitNull.Key); !ok || !update || key != nil {
		t.Fatalf("null: update=%v key=%v ok=%v", update, key, ok)
	}

	var emptyStr payload
	if err := json.Unmarshal([]byte(`{"push_public_key":""}`), &emptyStr); err != nil {
		t.Fatal(err)
	}
	if update, key, ok := parseOptionalPushPublicKey(emptyStr.Key); !ok || !update || key != nil {
		t.Fatalf("empty: update=%v key=%v ok=%v", update, key, ok)
	}

	var validKey payload
	if err := json.Unmarshal([]byte(`{"push_public_key":"eaYx7t4b-cmPEgMs3q3Q56B5OY_HhriMyEbsia-FpRo"}`), &validKey); err != nil {
		t.Fatal(err)
	}
	if update, key, ok := parseOptionalPushPublicKey(validKey.Key); !ok || !update || len(key) != 32 {
		t.Fatalf("valid: update=%v len=%d ok=%v", update, len(key), ok)
	}

	var invalidKey payload
	if err := json.Unmarshal([]byte(`{"push_public_key":"not-a-valid-key"}`), &invalidKey); err != nil {
		t.Fatal(err)
	}
	if _, _, ok := parseOptionalPushPublicKey(invalidKey.Key); ok {
		t.Fatal("accepted invalid push_public_key")
	}

	var wrongType payload
	if err := json.Unmarshal([]byte(`{"push_public_key":123}`), &wrongType); err == nil {
		t.Fatal("accepted non-string push_public_key")
	}
}

func TestParseOptionalPushLanguage(t *testing.T) {
	if lang, ok := parseOptionalPushLanguage(nil); !ok || lang != "" {
		t.Fatalf("nil: lang=%q ok=%v", lang, ok)
	}
	for _, valid := range []string{"en", "zh-CN", "zh_Hans"} {
		v := valid
		if lang, ok := parseOptionalPushLanguage(&v); !ok || lang != valid {
			t.Fatalf("%q: lang=%q ok=%v", valid, lang, ok)
		}
	}
	for _, bad := range []string{"", "   ", "zh CN", strings.Repeat("a", 17), "en/US"} {
		v := bad
		if _, ok := parseOptionalPushLanguage(&v); ok {
			t.Fatalf("accepted invalid language %q", bad)
		}
	}
}

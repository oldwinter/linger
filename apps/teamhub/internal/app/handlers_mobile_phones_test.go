package app

import (
	"bytes"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"net/http"
	"net/http/httptest"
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

package secretbox

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"strings"
	"testing"
)

type signedPayload struct {
	Name string `json:"n"`
}

func TestSignVerifyRoundTripAndRejections(t *testing.T) {
	key := []byte("test-key")
	value, err := Sign(key, "test/v1", signedPayload{Name: "alice"})
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(value, "/") {
		t.Fatalf("signed value %q must stay one path segment", value)
	}
	var got signedPayload
	if !Verify(key, "test/v1", value, &got) || got.Name != "alice" {
		t.Fatalf("Verify(signed)=%+v", got)
	}
	encoded, mac, _ := strings.Cut(value, ".")
	forged, _ := json.Marshal(signedPayload{Name: "mallory"})
	for name, candidate := range map[string]string{
		"tampered payload": base64.RawURLEncoding.EncodeToString(forged) + "." + mac,
		"tampered mac":     encoded + "." + base64.RawURLEncoding.EncodeToString([]byte("not the mac")),
		"no separator":     encoded,
		"extra segment":    value + ".x",
		"oversized":        strings.Repeat("a", MaxSignedLength+1),
	} {
		if Verify(key, "test/v1", candidate, &got) {
			t.Errorf("%s verified", name)
		}
	}
	if Verify([]byte("other-key"), "test/v1", value, &got) {
		t.Error("value verified under another key")
	}
	if Verify(key, "test/v2", value, &got) {
		t.Error("value verified under another domain")
	}
	// JSON escapes "<" as six bytes, so a short name can still overflow.
	if _, err := Sign(key, "test/v1", signedPayload{Name: strings.Repeat("<", 300)}); !errors.Is(err, ErrTooLong) {
		t.Errorf("Sign(oversized)=%v, want ErrTooLong", err)
	}
	if Verify(nil, "test/v1", value, &got) {
		t.Error("value verified without a key")
	}
}

func TestSignVerifyWithPrefixAndDomainSeparation(t *testing.T) {
	key := []byte("run-token-test-signing-key-32-bytes!")
	token, err := SignWithPrefix(key, RunTokenDomain, RunTokenPrefix, signedPayload{Name: "run_1"})
	if err != nil {
		t.Fatalf("SignWithPrefix: %v", err)
	}
	if !strings.HasPrefix(token, RunTokenPrefix) {
		t.Fatalf("token %q missing prefix %q", token, RunTokenPrefix)
	}
	var got signedPayload
	if !VerifyWithPrefix(key, RunTokenDomain, RunTokenPrefix, token, &got) || got.Name != "run_1" {
		t.Fatalf("VerifyWithPrefix failed: got=%+v", got)
	}
	if VerifyWithPrefix(key, "other.domain.v1", RunTokenPrefix, token, &got) {
		t.Fatal("token verified under wrong domain")
	}
	if VerifyWithPrefix(key, RunTokenDomain, "th_other_", token, &got) {
		t.Fatal("token verified under wrong prefix")
	}
	if VerifyWithPrefix([]byte("wrong-key"), RunTokenDomain, RunTokenPrefix, token, &got) {
		t.Fatal("token verified under wrong key")
	}
	if _, err := SignWithPrefix(nil, RunTokenDomain, RunTokenPrefix, signedPayload{Name: "x"}); !errors.Is(err, ErrEmptyKey) {
		t.Fatalf("SignWithPrefix(nil key) = %v, want ErrEmptyKey", err)
	}
}

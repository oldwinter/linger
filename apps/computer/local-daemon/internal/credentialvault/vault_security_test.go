package credentialvault

import (
	"bytes"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func testMasterKey(t *testing.T) []byte {
	t.Helper()
	key := make([]byte, 32)
	if _, err := rand.Read(key); err != nil {
		t.Fatalf("generate master key: %v", err)
	}
	return key
}

func TestMemoryZeroingAndRedactedStringers(t *testing.T) {
	t.Parallel()

	secretText := "SuperSecretPass!98765"
	sec := NewSecureBytesFromString(secretText)
	backing := sec.Bytes()
	if string(backing) != secretText {
		t.Fatalf("unexpected secret bytes: %q", string(backing))
	}
	if formatted := fmt.Sprintf("%s %v %#v", sec, sec, sec); strings.Contains(formatted, secretText) {
		t.Fatalf("SecureBytes formatting leaked plaintext: %q", formatted)
	}

	sec.Clear()
	for i, b := range backing {
		if b != 0 {
			t.Fatalf("backing byte %d was not zeroed: got %x", i, b)
		}
	}
	if sec.Len() != 0 || sec.Bytes() != nil {
		t.Fatalf("cleared SecureBytes still non-empty")
	}

	payload := SecretPayload{Username: "alice", Password: secretText, TOTPSecret: "JBSWY3DPEHPK3PXP"}
	saveReq := SaveEntryRequest{Kind: KindLogin, Title: "ERP", Domains: []string{"erp.acme.com"}, Password: secretText}
	revealed := RevealedSecret{VaultRef: "vault_erp", Kind: KindLogin, Password: secretText}
	sfReq := SecureFormFillRequest{
		TargetDomain: "erp.acme.com",
		Fields:       []SecureFormFieldInput{{ID: "pw", FieldType: "password", Value: secretText}},
	}
	for name, out := range map[string]string{
		"SecretPayload":         fmt.Sprintf("%s %#v", payload, payload),
		"SaveEntryRequest":      saveReq.String(),
		"RevealedSecret":        revealed.String(),
		"SecureFormFillRequest": sfReq.String(),
	} {
		if strings.Contains(out, secretText) || strings.Contains(out, "JBSWY3DPEHPK3PXP") {
			t.Fatalf("%s stringer leaked secret plaintext: %q", name, out)
		}
	}
}

func TestSecretScrubberScrubsVariantsAndZeroesOnClear(t *testing.T) {
	t.Parallel()

	scrubber := NewSecretScrubber(time.Minute, 16)
	rawSecret := `P@ss"w0rd/123&x=1`
	scrubber.Register([]byte(rawSecret))

	if scrubber.Count() == 0 {
		t.Fatal("expected scrubber entries to be registered")
	}

	sample := fmt.Sprintf(
		`raw=%s url=https://example.com/?p=P%%40ss%%22w0rd%%2F123%%26x%%3D1 json="P@ss\"w0rd/123&x=1"`,
		rawSecret,
	)
	scrubbed := scrubber.ScrubString(sample)
	if strings.Contains(scrubbed, rawSecret) ||
		strings.Contains(scrubbed, "P%40ss") ||
		strings.Contains(scrubbed, `P@ss\"w0rd`) {
		t.Fatalf("scrubber failed to redact all secret encodings: %q", scrubbed)
	}
	if !strings.Contains(scrubbed, RedactedPlaceholder) {
		t.Fatalf("expected redaction marker in %q", scrubbed)
	}

	scrubber.Clear()
	if scrubber.Count() != 0 {
		t.Fatalf("expected scrubber count 0 after Clear, got %d", scrubber.Count())
	}
}

func TestSecretScrubberEncodedEchoes1544(t *testing.T) {
	s := NewSecretScrubber(time.Minute, 128)
	defer s.Clear()
	for _, secret := range []string{"MyP@ss&word<2026>!", "correct horse battery", "abc<>&\"'", "space + slash/"} {
		s.Register([]byte(secret))
	}
	for _, echo := range []string{
		"MyP@ss&#x26;word&#x3c;2026&#x3e;!",
		"MyP@ss&#X26;word&#X3C;2026&#X3E;!",
		"MyP@ss&#x0026;word&#x003C;2026&#x003e;!",
		"MyP@ss&#38;word&#60;2026&#62;!",
		"abc&#60;&#62;&#38;&#34;&#39;", "abc&#x3C;&#x3E;&#x26;&#x22;&#x27;",
		"correct%2520horse%2520battery", "correct%2Bhorse%2Bbattery",
		"space%2B%252B%2Bslash%252F", "space%2b%252b%2bslash%252f", "space%2520%252B%2520slash%252f",
		"MyP%2540ss&#00038;word%3c2026&#X03E;!",
	} {
		const prefix, suffix = "100% <p>", "</p> %20"
		if got := s.ScrubString(prefix + echo + suffix); got != prefix+RedactedPlaceholder+suffix {
			t.Errorf("incorrect redaction for %q: %q", echo, got)
		}
		if got := s.ScrubString(echo + "/" + echo); got != RedactedPlaceholder+"/"+RedactedPlaceholder {
			t.Errorf("incorrect repeated redaction for %q: %q", echo, got)
		}
	}
}

func TestRFC6238TOTPVectorsAndOtpauthParsing(t *testing.T) {
	t.Parallel()

	// Official RFC 6238 Appendix B test vectors.
	sha1Key := []byte("12345678901234567890")
	sha256Key := []byte("12345678901234567890123456789012")
	sha512Key := []byte("1234567890123456789012345678901234567890123456789012345678901234")

	vectors := []struct {
		unixSec int64
		algo    string
		key     []byte
		want8   string
	}{
		{59, "SHA1", sha1Key, "94287082"},
		{59, "SHA256", sha256Key, "46119246"},
		{59, "SHA512", sha512Key, "90693936"},
		{1111111109, "SHA1", sha1Key, "07081804"},
		{1234567890, "SHA1", sha1Key, "89005924"},
		{1234567890, "SHA256", sha256Key, "91819424"},
		{1234567890, "SHA512", sha512Key, "93441116"},
		{2000000000, "SHA1", sha1Key, "69279037"},
	}
	for _, tc := range vectors {
		codeBuf, remaining, err := GenerateTOTPBytes(tc.key, time.Unix(tc.unixSec, 0).UTC(), 8, 30, tc.algo)
		if err != nil {
			t.Fatalf("GenerateTOTPBytes(%s, %d): %v", tc.algo, tc.unixSec, err)
		}
		got := string(codeBuf.Bytes())
		codeBuf.Clear()
		if got != tc.want8 {
			t.Fatalf("RFC6238 %s @ %d = %q, want %q", tc.algo, tc.unixSec, got, tc.want8)
		}
		if remaining < 1 || remaining > 30 {
			t.Fatalf("remaining seconds out of bounds: %d", remaining)
		}
	}

	parsed, err := ParseTOTPInput(
		"otpauth://totp/GitHub:alice@acme.com?secret=JBSWY3DPEHPK3PXP&issuer=GitHub&digits=6&period=30&algorithm=SHA1",
		0, 0, "",
	)
	if err != nil {
		t.Fatalf("ParseTOTPInput otpauth: %v", err)
	}
	defer parsed.Clear()
	if parsed.Issuer != "GitHub" || parsed.AccountLabel != "alice@acme.com" || parsed.Digits != 6 || parsed.Period != 30 {
		t.Fatalf("unexpected parsed otpauth metadata: %+v", parsed)
	}
	code6, _, err := GenerateTOTPFromBase32(parsed.SecretBase32.Bytes(), time.Unix(1234567890, 0).UTC(), 6, 30, "SHA1")
	if err != nil {
		t.Fatalf("GenerateTOTPFromBase32: %v", err)
	}
	defer code6.Clear()
	if len(code6.Bytes()) != 6 {
		t.Fatalf("expected 6-digit TOTP code, got %d bytes", len(code6.Bytes()))
	}
}

func TestStrictDomainBindingAndCrossDomainRejection(t *testing.T) {
	t.Parallel()

	invalidPatterns := []string{
		"",
		"*",
		"*.com",
		"*.co.uk",
		"https://erp.acme.com",
		"erp.acme.com/login",
		"erp.acme.com:8443",
		"user@erp.acme.com",
		"sub.*.acme.com",
		"*.localhost",
		"192.168.1.10",
		"*.127.0.0.1",
	}
	for _, pat := range invalidPatterns {
		if got, err := NormalizeDomainPattern(pat); err == nil {
			t.Fatalf("NormalizeDomainPattern(%q) unexpectedly succeeded with %q", pat, got)
		}
	}

	cases := []struct {
		name    string
		pageURL string
		pattern string
		want    bool
	}{
		{"exact match", "https://erp.acme.com/login?next=/home", "erp.acme.com", true},
		{"trailing dot host", "https://erp.acme.com./login", "erp.acme.com", true},
		{"case insensitive", "https://ERP.ACME.COM/login", "erp.acme.com", true},
		{"wildcard subdomain", "https://auth.acme.com/sso", "*.acme.com", true},
		{"nested wildcard subdomain", "https://a.b.acme.com/sso", "*.acme.com", true},
		{"wildcard does not match apex", "https://acme.com/login", "*.acme.com", false},
		{"cross domain", "https://evil.com/login", "erp.acme.com", false},
		{"suffix spoofing", "https://evil-erp.acme.com/login", "erp.acme.com", false},
		{"prefix spoofing", "https://erp.acme.com.evil.com/login", "erp.acme.com", false},
		{"lookalike wildcard", "https://notacme.com/login", "*.acme.com", false},
		{"userinfo spoofing", "https://erp.acme.com@evil.com/login", "erp.acme.com", false},
		{"javascript scheme", "javascript://erp.acme.com/%0aalert(1)", "erp.acme.com", false},
		{"data scheme", "data:text/html,erp.acme.com", "erp.acme.com", false},
		{"file scheme", "file:///erp.acme.com", "erp.acme.com", false},
		{"about blank", "about:blank", "erp.acme.com", false},
		{"empty url", "", "erp.acme.com", false},
		{"loopback exact match", "http://127.0.0.1:4173/login", "127.0.0.1", true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := MatchDomain(tc.pageURL, tc.pattern); got != tc.want {
				t.Fatalf("MatchDomain(%q, %q) = %v, want %v", tc.pageURL, tc.pattern, got, tc.want)
			}
		})
	}
}

func TestEncryptedVaultAtRestAndDomainIsolation(t *testing.T) {
	t.Parallel()

	stateDir := t.TempDir()
	fixedNow := time.Unix(1700000000, 0).UTC()
	svc, err := NewService(ServiceOptions{
		StateDirectory:         stateDir,
		AllowPrivateFSFallback: false,
		Now:                    func() time.Time { return fixedNow },
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer svc.Close()

	key := testMasterKey(t)
	if err := svc.UnlockWithMasterKey(key, BackendSafeStorage); err != nil {
		t.Fatalf("UnlockWithMasterKey: %v", err)
	}

	secretPassword := "UltraSecretERP#2026!"
	secretTOTP := "JBSWY3DPEHPK3PXP"
	secretPhone := "+1-555-0199-8877"

	loginMeta, err := svc.SaveEntry(SaveEntryRequest{
		VaultRef: "vault_erp_prod",
		Kind:     KindLogin,
		Title:    "ERP Production",
		Domains:  []string{"erp.acme.com"},
		Tags:     []string{"work", "finance"},
		Username: "alice@acme.com",
		Password: secretPassword,
	})
	if err != nil {
		t.Fatalf("SaveEntry login: %v", err)
	}
	if loginMeta.VaultRef != "vault_erp_prod" {
		t.Fatalf("unexpected login vault_ref: %q", loginMeta.VaultRef)
	}

	totpMeta, err := svc.SaveEntry(SaveEntryRequest{
		VaultRef:  "vault_erp_2fa",
		Kind:      KindTOTP,
		Title:     "ERP 2FA",
		Domains:   []string{"erp.acme.com"},
		TOTPInput: "otpauth://totp/ERP:alice?secret=" + secretTOTP + "&digits=6&period=30",
	})
	if err != nil {
		t.Fatalf("SaveEntry totp: %v", err)
	}
	if totpMeta.TOTPDigits != 6 {
		t.Fatalf("unexpected totp digits: %d", totpMeta.TOTPDigits)
	}

	_, err = svc.SaveEntry(SaveEntryRequest{
		VaultRef:       "vault_contact_private",
		Kind:           KindContact,
		Title:          "Private Contact",
		Domains:        []string{"checkout.shop.example"},
		AllowAgentRead: false,
		ContactFields:  map[string]string{"phone": secretPhone, "full_name": "Alice Hidden"},
	})
	if err != nil {
		t.Fatalf("SaveEntry private contact: %v", err)
	}

	_, err = svc.SaveEntry(SaveEntryRequest{
		VaultRef:       "vault_contact_readable",
		Kind:           KindContact,
		Title:          "Work Contact",
		Domains:        []string{"forms.acme.com"},
		AllowAgentRead: true,
		ContactFields:  map[string]string{"full_name": "Alice Public", "email": "alice@acme.com"},
	})
	if err != nil {
		t.Fatalf("SaveEntry readable contact: %v", err)
	}

	// Verify disk files contain ZERO plaintext secrets.
	encBytes, err := os.ReadFile(filepath.Join(stateDir, vaultSubdirName, encryptedVaultFile))
	if err != nil {
		t.Fatalf("read encrypted vault: %v", err)
	}
	metaBytes, err := os.ReadFile(filepath.Join(stateDir, vaultSubdirName, metadataIndexFile))
	if err != nil {
		t.Fatalf("read metadata index: %v", err)
	}
	for _, needle := range []string{secretPassword, secretTOTP, secretPhone, "Alice Hidden"} {
		if bytes.Contains(encBytes, []byte(needle)) {
			t.Fatalf("encrypted vault file leaked plaintext %q", needle)
		}
		if bytes.Contains(metaBytes, []byte(needle)) {
			t.Fatalf("metadata index file leaked plaintext %q", needle)
		}
	}

	// Verify ListMetadata for Agent hides login/totp/private-contact values while
	// honoring allow_agent_read=true on readable contacts.
	agentList, err := svc.ListMetadata(ListFilter{IncludeReadableContacts: true})
	if err != nil {
		t.Fatalf("ListMetadata: %v", err)
	}
	encodedAgentList, _ := json.Marshal(agentList)
	for _, forbidden := range []string{secretPassword, secretTOTP, secretPhone, "Alice Hidden"} {
		if bytes.Contains(encodedAgentList, []byte(forbidden)) {
			t.Fatalf("agent metadata list leaked secret %q: %s", forbidden, string(encodedAgentList))
		}
	}
	if !bytes.Contains(encodedAgentList, []byte("Alice Public")) {
		t.Fatalf("expected readable contact full_name to be visible when allow_agent_read=true")
	}

	// Cross-domain fill MUST be rejected with VAULT_DOMAIN_MISMATCH.
	_, err = svc.ResolveForFill("vault_erp_prod", "https://evil-erp.acme.com/login", []string{"password"})
	var vErr *VaultError
	if !errors.As(err, &vErr) || vErr.Code != "VAULT_DOMAIN_MISMATCH" {
		t.Fatalf("cross-domain fill err = %v, want VAULT_DOMAIN_MISMATCH", err)
	}

	// Matched domain fill succeeds and computes live TOTP code.
	fillLogin, err := svc.ResolveForFill("vault_erp_prod", "https://erp.acme.com/login", []string{"username", "password"})
	if err != nil {
		t.Fatalf("ResolveForFill login: %v", err)
	}
	if string(fillLogin.Fields["password"].Bytes()) != secretPassword {
		t.Fatalf("resolved login password mismatch")
	}
	fillLogin.Clear()

	fillTOTP, err := svc.ResolveForFill("vault_erp_2fa", "https://erp.acme.com/mfa", []string{"totp_code"})
	if err != nil {
		t.Fatalf("ResolveForFill totp: %v", err)
	}
	if len(fillTOTP.Fields["totp_code"].Bytes()) != 6 {
		t.Fatalf("expected 6-digit TOTP code, got %d bytes", len(fillTOTP.Fields["totp_code"].Bytes()))
	}
	fillTOTP.Clear()

	// Wrong master key must be refused on reopen.
	reopened, err := NewService(ServiceOptions{StateDirectory: stateDir, AllowPrivateFSFallback: false})
	if err != nil {
		t.Fatalf("reopen NewService: %v", err)
	}
	defer reopened.Close()
	wrongKey := testMasterKey(t)
	if err := reopened.UnlockWithMasterKey(wrongKey, BackendSafeStorage); err == nil {
		t.Fatal("expected VAULT_KEY_MISMATCH when unlocking with wrong master key")
	}
	if err := reopened.UnlockWithMasterKey(key, BackendSafeStorage); err != nil {
		t.Fatalf("UnlockWithMasterKey with original key: %v", err)
	}

	// HTTP handler rejects cross-origin requests and supports ClearAll.
	handler := reopened.HTTPHandler()
	originReq := httptest.NewRequest(http.MethodGet, "/credential-vault/status", nil)
	originReq.Header.Set("Origin", "https://evil.example")
	originRec := httptest.NewRecorder()
	handler.ServeHTTP(originRec, originReq)
	if originRec.Code != http.StatusForbidden {
		t.Fatalf("Origin header should be rejected with 403, got %d", originRec.Code)
	}

	// Unlock via HTTP handler + ClearAll.
	unlockBody, _ := json.Marshal(map[string]any{
		"master_key_base64": base64.StdEncoding.EncodeToString(key),
		"backend":           BackendSafeStorage,
	})
	uReq := httptest.NewRequest(http.MethodPost, "/credential-vault/unlock", bytes.NewReader(unlockBody))
	uReq.Header.Set("Content-Type", "application/json")
	uRec := httptest.NewRecorder()
	handler.ServeHTTP(uRec, uReq)
	if uRec.Code != http.StatusOK {
		t.Fatalf("HTTP unlock status=%d body=%s", uRec.Code, uRec.Body.String())
	}

	clearReq := httptest.NewRequest(http.MethodPost, "/credential-vault/clear", bytes.NewReader([]byte(`{}`)))
	clearReq.Header.Set("Content-Type", "application/json")
	clearRec := httptest.NewRecorder()
	handler.ServeHTTP(clearRec, clearReq)
	if clearRec.Code != http.StatusOK {
		t.Fatalf("HTTP clear status=%d body=%s", clearRec.Code, clearRec.Body.String())
	}
	if st := reopened.Status(); st.EntryCount != 0 {
		t.Fatalf("expected 0 entries after clear, got %d", st.EntryCount)
	}
}

func TestSecretScrubberBlocksJSONHTMLEscapeAndEncodeURIComponentBypasses(t *testing.T) {
	t.Parallel()

	scrubber := NewSecretScrubber(time.Minute, 32)
	htmlPass := `MyP@ss&word<2026>!`
	spacePass := `correct horse battery`
	scrubber.Register([]byte(htmlPass))
	scrubber.Register([]byte(spacePass))

	// 1. Go default json.Marshal HTML-escapes &, <, > as \u0026, \u003c, \u003e.
	rawSnap, err := json.Marshal(map[string]any{
		"content": []any{
			map[string]string{
				"type": "text",
				"text": "### Page\n- Page URL: https://erp.acme.com/search\n### Snapshot\n```yaml\n- textbox \"Search\": \"" + htmlPass + "\"\n```",
			},
		},
	})
	if err != nil {
		t.Fatalf("json.Marshal: %v", err)
	}

	// Both ScrubString (on raw HTML-escaped JSON) and ScrubJSONBytes must leave zero plaintext after JSON decoding.
	for name, out := range map[string][]byte{
		"ScrubBytes":     scrubber.ScrubBytes(rawSnap),
		"ScrubJSONBytes": scrubber.ScrubJSONBytes(rawSnap),
	} {
		var decoded struct {
			Content []struct {
				Text string `json:"text"`
			} `json:"content"`
		}
		if err := json.Unmarshal(out, &decoded); err != nil {
			t.Fatalf("%s produced invalid JSON: %v (%s)", name, err, string(out))
		}
		if len(decoded.Content) != 1 || strings.Contains(decoded.Content[0].Text, htmlPass) || strings.Contains(string(out), `\u0026`) {
			t.Fatalf("%s leaked HTML-escaped secret: raw=%s decoded=%q", name, string(out), decoded.Content[0].Text)
		}
	}

	// 2. Arbitrary \uXXXX JSON unicode escape (e.g. \u004d for 'M') must still be caught by ScrubJSONBytes.
	unicodeEscapedJSON := []byte(`{"content":[{"type":"text","text":"\u004dyP@ss\u0026word\u003c2026\u003e!"}]}`)
	scrubbedUnicode := scrubber.ScrubJSONBytes(unicodeEscapedJSON)
	var decodedUnicode struct {
		Content []struct {
			Text string `json:"text"`
		} `json:"content"`
	}
	if err := json.Unmarshal(scrubbedUnicode, &decodedUnicode); err != nil {
		t.Fatalf("unmarshal scrubbed unicode JSON: %v", err)
	}
	if strings.Contains(decodedUnicode.Content[0].Text, htmlPass) || !strings.Contains(decodedUnicode.Content[0].Text, RedactedPlaceholder) {
		t.Fatalf("ScrubJSONBytes failed to scrub arbitrary JSON unicode escapes: %q", decodedUnicode.Content[0].Text)
	}

	// 3. JS encodeURIComponent (%20 for spaces) and HTML entities (&amp;, &lt;, &gt;) must be scrubbed.
	for name, sample := range map[string]string{
		"encodeURIComponent": "https://erp.acme.com/echo?q=correct%20horse%20battery",
		"htmlEntities":       "<div>MyP@ss&amp;word&lt;2026&gt;!</div>",
	} {
		scrubbed := scrubber.ScrubString(sample)
		if strings.Contains(scrubbed, "correct%20horse") || strings.Contains(scrubbed, "MyP@ss") || !strings.Contains(scrubbed, RedactedPlaceholder) {
			t.Fatalf("ScrubString(%s) failed to redact: %q", name, scrubbed)
		}
	}
}

func TestClearAllDeletesFallbackKeyAndZeroesInMemoryMasterKey(t *testing.T) {
	t.Parallel()

	stateDir := t.TempDir()
	svc, err := NewService(ServiceOptions{
		StateDirectory:         stateDir,
		AllowPrivateFSFallback: true,
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer svc.Close()

	if _, err := svc.SaveEntry(SaveEntryRequest{
		VaultRef: "vault_clear_test",
		Kind:     KindLogin,
		Title:    "Clear Test",
		Domains:  []string{"erp.acme.com"},
		Username: "alice",
		Password: "ClearMePassword!1",
	}); err != nil {
		t.Fatalf("SaveEntry: %v", err)
	}

	fallbackPath := filepath.Join(stateDir, vaultSubdirName, fallbackKeyFile)
	if _, err := os.Stat(fallbackPath); err != nil {
		t.Fatalf("expected fallback key file before ClearAll: %v", err)
	}

	removed, err := svc.ClearAll()
	if err != nil {
		t.Fatalf("ClearAll: %v", err)
	}
	if removed != 1 {
		t.Fatalf("ClearAll removed=%d, want 1", removed)
	}
	if _, err := os.Stat(fallbackPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("fallback key file must be removed by ClearAll, stat err=%v", err)
	}

	// Also verify in-memory masterKey and keyFingerprint are cleared on a safe_storage service.
	strictDir := t.TempDir()
	strictSvc, err := NewService(ServiceOptions{
		StateDirectory:         strictDir,
		AllowPrivateFSFallback: false,
	})
	if err != nil {
		t.Fatalf("NewService strict: %v", err)
	}
	defer strictSvc.Close()
	if err := strictSvc.UnlockWithMasterKey(testMasterKey(t), BackendSafeStorage); err != nil {
		t.Fatalf("UnlockWithMasterKey: %v", err)
	}
	if _, err := strictSvc.SaveEntry(SaveEntryRequest{
		VaultRef: "vault_strict_clear",
		Kind:     KindLogin,
		Title:    "Strict",
		Domains:  []string{"erp.acme.com"},
		Username: "bob",
		Password: "StrictPassword!2",
	}); err != nil {
		t.Fatalf("SaveEntry strict: %v", err)
	}
	if _, err := strictSvc.ClearAll(); err != nil {
		t.Fatalf("ClearAll strict: %v", err)
	}
	// After ClearAll, strict service has wiped in-memory key and refuses writes with VAULT_LOCKED.
	_, err = strictSvc.SaveEntry(SaveEntryRequest{
		VaultRef: "vault_after_clear",
		Kind:     KindLogin,
		Title:    "After Clear",
		Domains:  []string{"erp.acme.com"},
		Username: "bob",
		Password: "StrictPassword!3",
	})
	var vErr *VaultError
	if !errors.As(err, &vErr) || vErr.Code != "VAULT_LOCKED" {
		t.Fatalf("expected VAULT_LOCKED after ClearAll wipes masterKey, got %v", err)
	}
}

func TestHTTPDowngradeRejectedForNonLoopbackAndExpectedPageURLMatching(t *testing.T) {
	t.Parallel()

	// 1. ExtractVerifiedHost / MatchDomain MUST reject plaintext http:// on non-loopback domains (#1545).
	domainCases := []struct {
		name    string
		pageURL string
		pattern string
		wantOK  bool
	}{
		{"non-loopback http downgrade rejected", "http://bank.acme.com/login", "bank.acme.com", false},
		{"non-loopback http with port rejected", "http://bank.acme.com:8080/login", "bank.acme.com", false},
		{"non-loopback https accepted", "https://bank.acme.com/login", "bank.acme.com", true},
		{"localhost http accepted", "http://localhost:3000/login", "localhost", true},
		{"ipv4 loopback http accepted", "http://127.0.0.1:4173/login", "127.0.0.1", true},
		{"ipv6 loopback http accepted", "http://[::1]:8080/login", "::1", true},
		{"spoofed localhost subdomain http rejected", "http://localhost.evil.com/login", "localhost.evil.com", false},
	}
	for _, tc := range domainCases {
		if got := MatchDomain(tc.pageURL, tc.pattern); got != tc.wantOK {
			t.Errorf("%s: MatchDomain(%q, %q) = %v, want %v", tc.name, tc.pageURL, tc.pattern, got, tc.wantOK)
		}
	}

	// Verify ResolveForFill end-to-end rejects http://bank.acme.com/login even when bank.acme.com is bound.
	svc, err := NewService(ServiceOptions{
		StateDirectory:         t.TempDir(),
		AllowPrivateFSFallback: false,
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer svc.Close()
	if err := svc.UnlockWithMasterKey(testMasterKey(t), BackendSafeStorage); err != nil {
		t.Fatalf("UnlockWithMasterKey: %v", err)
	}
	if _, err := svc.SaveEntry(SaveEntryRequest{
		VaultRef: "vault_bank_prod",
		Kind:     KindLogin,
		Title:    "Bank Prod",
		Domains:  []string{"bank.acme.com"},
		Username: "cfo",
		Password: "BankPassword!2026",
	}); err != nil {
		t.Fatalf("SaveEntry: %v", err)
	}
	if _, err := svc.ResolveForFill("vault_bank_prod", "http://bank.acme.com/login", []string{"password"}); err == nil {
		t.Fatal("ResolveForFill MUST reject plaintext http://bank.acme.com/login")
	}
	fill, err := svc.ResolveForFill("vault_bank_prod", "https://bank.acme.com/login", []string{"password"})
	if err != nil {
		t.Fatalf("ResolveForFill over https should succeed: %v", err)
	}
	fill.Clear()

	// 2. MatchExpectedPageURL enforces exact scheme, canonical host, effective port, and non-root path (#1545).
	expectedCases := []struct {
		name        string
		liveURL     string
		expectedURL string
		wantErr     bool
	}{
		{"exact full match with query", "https://bank.acme.com:8443/login?next=/home", "https://bank.acme.com:8443/login", false},
		{"trailing slash match", "https://bank.acme.com:8443/login/", "https://bank.acme.com:8443/login", false},
		{"default https port equivalence", "https://bank.acme.com:443/login", "https://bank.acme.com/login", false},
		{"origin-only expected allows login path", "https://bank.acme.com:8443/login", "https://bank.acme.com:8443", false},
		{"root-slash expected allows login path", "https://bank.acme.com/login", "https://bank.acme.com/", false},
		{"scheme downgrade mismatch", "http://bank.acme.com/public-feedback", "https://bank.acme.com:8443/login", true},
		{"port mismatch", "https://bank.acme.com/login", "https://bank.acme.com:8443/login", true},
		{"path mismatch", "https://bank.acme.com:8443/public-feedback", "https://bank.acme.com:8443/login", true},
		{"host mismatch", "https://evil.acme.com:8443/login", "https://bank.acme.com:8443/login", true},
		{"loopback scheme mismatch", "http://localhost:3000/login", "https://localhost:3000/login", true},
		{"loopback port mismatch", "http://localhost:3001/login", "http://localhost:3000/login", true},
		{"loopback exact match", "http://localhost:3000/login", "http://localhost:3000", false},
	}
	for _, tc := range expectedCases {
		err := MatchExpectedPageURL(tc.liveURL, tc.expectedURL)
		if (err != nil) != tc.wantErr {
			t.Errorf("%s: MatchExpectedPageURL(%q, %q) err=%v, wantErr=%v", tc.name, tc.liveURL, tc.expectedURL, err, tc.wantErr)
		}
	}
}

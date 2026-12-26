package credentialvault

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"
)

type failingReadCloser struct {
	err error
}

func (f failingReadCloser) Read(_ []byte) (int, error) { return 0, f.err }
func (f failingReadCloser) Close() error               { return nil }

func TestHardeningScrubberEvictsOldestNotLongestSecret(t *testing.T) {
	t.Parallel()

	now := time.Unix(1700000000, 0).UTC()
	s := NewSecretScrubber(10*time.Minute, 16)
	s.now = func() time.Time { return now }
	defer s.Clear()

	// Register an older short secret first.
	oldSecret := "Old1"
	s.Register([]byte(oldSecret))

	// Advance time and register a newer long secret with special chars.
	now = now.Add(time.Minute)
	newLongSecret := "BrandNewSuperLongPassword!@#2026&<>?"
	s.Register([]byte(newLongSecret))

	// Register several more short secrets to trigger capacity eviction.
	// Because s.entries is sorted longest-first, evicting s.entries[0] evicts
	// newLongSecret (including its raw form) while keeping oldSecret ("Old1").
	for _, pin := range []string{"Pin01", "Pin02", "Pin03", "Pin04", "Pin05", "Pin06"} {
		now = now.Add(time.Second)
		s.Register([]byte(pin))
	}

	got := s.ScrubString("leak=" + newLongSecret)
	if strings.Contains(got, newLongSecret) {
		t.Fatalf("newer long secret was evicted ahead of older short secret: %q", got)
	}
}

func TestHardeningScrubberPlusQueryEchoAndSecureBytesCapZero(t *testing.T) {
	t.Parallel()

	s := NewSecretScrubber(time.Minute, 32)
	defer s.Clear()
	s.Register([]byte("correct horse battery"))

	// Mixed '+' and space without '%', '&', or '\' must still be scrubbed.
	got := s.ScrubString("query=correct+horse battery end")
	if strings.Contains(got, "correct") || strings.Contains(got, "battery") || !strings.Contains(got, RedactedPlaceholder) {
		t.Errorf("ScrubString missed '+'-encoded space echo without %%&\\: %q", got)
	}

	// SecureBytes.Clear must zero spare backing capacity if resliced.
	buf := make([]byte, 4, 16)
	copy(buf[:16], []byte("0123456789abcdef"))
	sec := &SecureBytes{buf: buf}
	fullBacking := buf[:cap(buf)]
	sec.Clear()
	for i, b := range fullBacking {
		if b != 0 {
			t.Fatalf("SecureBytes.Clear left non-zero byte at capacity index %d: 0x%02x", i, b)
		}
	}
}

func TestHardeningDomainNumericIPBypassPortsAndWildcardQuery(t *testing.T) {
	t.Parallel()

	// Non-canonical IPv4 and numeric TLD forms must be rejected just like raw IPs.
	disallowedPatterns := []string{
		"3232235786",
		"0177.0.0.1",
		"0300.0250.0001.0012",
		"192.168.266",
		"127.1",
		"0xc0a8010a",
		"0xc0.0xa8.0x01.0x0a",
		"*.0177.0.0.1",
		"*.127.0.0.01",
		"*.a.123",
	}
	for _, pat := range disallowedPatterns {
		if norm, err := NormalizeDomainPattern(pat); err == nil {
			t.Errorf("NormalizeDomainPattern(%q) unexpectedly accepted %q", pat, norm)
		}
	}

	disallowedURLs := []string{
		"https://3232235786/login",
		"https://0177.0.0.1/login",
		"https://127.1/login",
		"https://0xc0a8010a/login",
		"https://erp.acme.com:0/login",
		"https://erp.acme.com:99999/login",
	}
	for _, rawURL := range disallowedURLs {
		if host, err := ExtractVerifiedHost(rawURL); err == nil {
			t.Errorf("ExtractVerifiedHost(%q) unexpectedly accepted %q", rawURL, host)
		}
	}

	// Canonical port comparison must treat :0443 identically to default :443.
	if err := MatchExpectedPageURL("https://erp.acme.com:0443/login", "https://erp.acme.com/login"); err != nil {
		t.Errorf("MatchExpectedPageURL failed on canonical leading-zero port :0443: %v", err)
	}

	// Wildcard queries in HostMatchesQuery must match the wildcard pattern and
	// subdomains, but NOT the apex domain.
	if !HostMatchesQuery("*.acme.com", []string{"*.acme.com"}) {
		t.Errorf("HostMatchesQuery(*.acme.com, [*.acme.com]) = false, want true")
	}
	if !HostMatchesQuery("*.acme.com", []string{"erp.acme.com"}) {
		t.Errorf("HostMatchesQuery(*.acme.com, [erp.acme.com]) = false, want true")
	}
	if HostMatchesQuery("*.acme.com", []string{"acme.com"}) {
		t.Errorf("HostMatchesQuery(*.acme.com, [acme.com]) = true, want false (wildcard does not match apex)")
	}
}

func TestHardeningTOTPValidationNegativeTimeAndSecretRedaction(t *testing.T) {
	t.Parallel()

	// Negative overrides must fail closed instead of silently using defaults.
	if _, err := ParseTOTPInput("JBSWY3DPEHPK3PXP", -6, 0, ""); !errors.Is(err, ErrInvalidTOTP) {
		t.Errorf("ParseTOTPInput accepted negative digits: err=%v", err)
	}
	if _, err := ParseTOTPInput("JBSWY3DPEHPK3PXP", 0, -30, ""); !errors.Is(err, ErrInvalidTOTP) {
		t.Errorf("ParseTOTPInput accepted negative period: err=%v", err)
	}

	// Malformed otpauth query, duplicate parameters, userinfo, fragment, and bogus Base32 padding must fail closed.
	badInputs := []string{
		"otpauth://totp/App:user?secret=JBSWY3DPEHPK3PXP&bad=%ZZ",
		"otpauth://totp/App:user?secret=JBSWY3DPEHPK3PXP&secret=KRSXG5CTMVRXEZLU",
		"otpauth://totp/App:user?secret=JBSWY3DPEHPK3PXP&digits=6&digits=8",
		"otpauth://totp/App:user?secret=JBSWY3DPEHPK3PXP&period=30&period=60",
		"otpauth://attacker@totp/App:user?secret=JBSWY3DPEHPK3PXP",
		"otpauth://totp/App:user?secret=JBSWY3DPEHPK3PXP#frag",
		"JBSWY3DPEHPK3PXP==========",
		"JBSWY3DPEHPK3PX==",
	}
	for _, in := range badInputs {
		if _, err := ParseTOTPInput(in, 0, 0, ""); !errors.Is(err, ErrInvalidTOTP) {
			t.Errorf("ParseTOTPInput(%q) unexpectedly succeeded: err=%v", in, err)
		}
	}

	// Unsupported algorithm errors must never echo untrusted input (which could be a mis-pasted secret).
	const fakeSecret = "SECRET_NEVER_ECHO_999"
	_, algoErr := ParseTOTPInput("JBSWY3DPEHPK3PXP", 6, 30, fakeSecret)
	if !errors.Is(algoErr, ErrInvalidTOTP) {
		t.Fatalf("expected ErrInvalidTOTP for unsupported algorithm, got %v", algoErr)
	}
	if strings.Contains(algoErr.Error(), fakeSecret) {
		t.Errorf("ParseTOTPInput error echoed untrusted algorithm value: %v", algoErr)
	}

	// Negative Unix timestamps and zero time.Time{} must fail closed instead of silently clamping to epoch 0.
	key := []byte("12345678901234567890")
	if _, _, err := GenerateTOTPBytes(key, time.Time{}, 6, 30, "SHA1"); !errors.Is(err, ErrInvalidTOTP) {
		t.Errorf("GenerateTOTPBytes accepted zero time.Time{}: err=%v", err)
	}
	if _, _, err := GenerateTOTPBytes(key, time.Unix(-1, 0).UTC(), 6, 30, "SHA1"); !errors.Is(err, ErrInvalidTOTP) {
		t.Errorf("GenerateTOTPBytes accepted negative Unix timestamp: err=%v", err)
	}
}

func TestHardeningUnlockVerifiesAEADAndRejectsInvalidBackend(t *testing.T) {
	t.Parallel()

	stateDir := t.TempDir()
	svc, err := NewService(ServiceOptions{
		StateDirectory:         stateDir,
		AllowPrivateFSFallback: false,
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer svc.Close()

	origKey := testMasterKey(t)
	if err := svc.UnlockWithMasterKey(origKey, BackendSafeStorage); err != nil {
		t.Fatalf("UnlockWithMasterKey: %v", err)
	}
	if _, err := svc.SaveEntry(SaveEntryRequest{
		VaultRef: "vault_aead",
		Kind:     KindLogin,
		Title:    "AEAD Check",
		Domains:  []string{"erp.acme.com"},
		Username: "alice",
		Password: "AEADPassword!1",
	}); err != nil {
		t.Fatalf("SaveEntry: %v", err)
	}

	// Tamper the unauthenticated key_fingerprint in the on-disk JSON envelope to
	// match a different key (or clear it). UnlockWithMasterKey MUST still fail
	// closed via AES-256-GCM authentication.
	wrongKey := testMasterKey(t)
	encPath := filepath.Join(stateDir, vaultSubdirName, encryptedVaultFile)
	rawEnv, err := os.ReadFile(encPath)
	if err != nil {
		t.Fatalf("read encrypted vault: %v", err)
	}
	var envMap map[string]any
	if err := json.Unmarshal(rawEnv, &envMap); err != nil {
		t.Fatalf("unmarshal envelope: %v", err)
	}
	envMap["key_fingerprint"] = fingerprintKey(wrongKey)
	tampered, _ := json.Marshal(envMap)
	if err := os.WriteFile(encPath, tampered, 0o600); err != nil {
		t.Fatalf("write tampered envelope: %v", err)
	}

	reopened, err := NewService(ServiceOptions{
		StateDirectory:         stateDir,
		AllowPrivateFSFallback: false,
	})
	if err != nil {
		t.Fatalf("reopen NewService: %v", err)
	}
	defer reopened.Close()

	if err := reopened.UnlockWithMasterKey(wrongKey, BackendSafeStorage); err == nil {
		t.Fatalf("UnlockWithMasterKey succeeded with wrong key when unauthenticated key_fingerprint was spoofed")
	}
	if st := reopened.Status(); !st.Locked {
		t.Fatalf("vault must remain locked after failed unlock, got %+v", st)
	}

	// Unknown StorageBackend values must be rejected.
	if err := reopened.UnlockWithMasterKey(origKey, StorageBackend("arbitrary_evil_backend")); err == nil {
		t.Fatalf("UnlockWithMasterKey accepted invalid StorageBackend")
	}
}

func TestHardeningKeychainIsolationBundleVersionAndCorruptStatus(t *testing.T) {
	t.Parallel()

	// 1. Existing BackendKeychain vault must NOT allow privatefs fallback key creation.
	stateDir := t.TempDir()
	keychainSvc, err := NewService(ServiceOptions{
		StateDirectory:         stateDir,
		AllowPrivateFSFallback: false,
	})
	if err != nil {
		t.Fatalf("NewService keychain: %v", err)
	}
	if err := keychainSvc.UnlockWithMasterKey(testMasterKey(t), BackendKeychain); err != nil {
		t.Fatalf("UnlockWithMasterKey keychain: %v", err)
	}
	if _, err := keychainSvc.SaveEntry(SaveEntryRequest{
		VaultRef: "vault_kc",
		Kind:     KindLogin,
		Title:    "Keychain Entry",
		Domains:  []string{"erp.acme.com"},
		Username: "alice",
		Password: "KeychainPassword!1",
	}); err != nil {
		t.Fatalf("SaveEntry keychain: %v", err)
	}
	keychainSvc.Close()

	// Reopen with AllowPrivateFSFallback=true: must stay locked and NEVER create fallback.key.
	reopened, err := NewService(ServiceOptions{
		StateDirectory:         stateDir,
		AllowPrivateFSFallback: true,
	})
	if err != nil {
		t.Fatalf("reopen keychain: %v", err)
	}
	defer reopened.Close()

	_, saveErr := reopened.SaveEntry(SaveEntryRequest{
		VaultRef: "vault_kc_2",
		Kind:     KindLogin,
		Title:    "Should Be Locked",
		Domains:  []string{"erp.acme.com"},
		Username: "bob",
		Password: "ShouldFail!2",
	})
	var vErr *VaultError
	if !errors.As(saveErr, &vErr) || vErr.Code != "VAULT_LOCKED" {
		t.Fatalf("expected VAULT_LOCKED on BackendKeychain vault even with AllowPrivateFSFallback=true, got %v", saveErr)
	}
	fallbackPath := filepath.Join(stateDir, vaultSubdirName, fallbackKeyFile)
	if _, statErr := os.Stat(fallbackPath); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("fallback key file must not be created for BackendKeychain vault, stat err=%v", statErr)
	}

	// Even if a stale fallback.key exists on disk, ListMetadata must NOT poison
	// s.masterKey or fail with VAULT_DECRYPT_FAILED.
	staleKey := base64.StdEncoding.EncodeToString(testMasterKey(t)) + "\n"
	if err := os.WriteFile(fallbackPath, []byte(staleKey), 0o600); err != nil {
		t.Fatalf("write stale fallback key: %v", err)
	}
	items, listErr := reopened.ListMetadata(ListFilter{})
	if listErr != nil {
		t.Fatalf("ListMetadata with stale fallback key on keychain vault failed: %v", listErr)
	}
	if len(items) != 1 || items[0].VaultRef != "vault_kc" {
		t.Fatalf("expected 1 metadata item from index, got %+v", items)
	}
	if st := reopened.Status(); !st.Locked {
		t.Fatalf("keychain vault must stay locked after ListMetadata, got %+v", st)
	}

	// 2. Corrupt on-disk vault must surface DegradedReason in Status() and report Available=false.
	corruptDir := t.TempDir()
	vaultDir := filepath.Join(corruptDir, vaultSubdirName)
	if err := os.MkdirAll(vaultDir, 0o700); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(vaultDir, encryptedVaultFile), []byte("{corrupt-json"), 0o600); err != nil {
		t.Fatalf("write corrupt vault: %v", err)
	}
	corruptSvc, err := NewService(ServiceOptions{
		StateDirectory:         corruptDir,
		AllowPrivateFSFallback: true,
	})
	if err != nil {
		t.Fatalf("NewService corrupt: %v", err)
	}
	defer corruptSvc.Close()

	corruptStatus := corruptSvc.Status()
	if corruptStatus.Available || corruptStatus.DegradedReason == "" {
		t.Fatalf("corrupt vault Status() must report Available=false and non-empty DegradedReason, got %+v", corruptStatus)
	}
	if strings.Contains(corruptStatus.DegradedReason, corruptDir) {
		t.Fatalf("Status().DegradedReason leaked host filesystem path: %q", corruptStatus.DegradedReason)
	}

	// 3. All-zero fallback key on disk must be rejected fail-closed.
	zeroDir := t.TempDir()
	zeroVaultDir := filepath.Join(zeroDir, vaultSubdirName)
	if err := os.MkdirAll(zeroVaultDir, 0o700); err != nil {
		t.Fatalf("mkdir zero: %v", err)
	}
	zeroKeyB64 := base64.StdEncoding.EncodeToString(make([]byte, masterKeyBytes)) + "\n"
	if err := os.WriteFile(filepath.Join(zeroVaultDir, fallbackKeyFile), []byte(zeroKeyB64), 0o600); err != nil {
		t.Fatalf("write zero key: %v", err)
	}
	zeroSvc, err := NewService(ServiceOptions{
		StateDirectory:         zeroDir,
		AllowPrivateFSFallback: true,
	})
	if err != nil {
		t.Fatalf("NewService zero: %v", err)
	}
	defer zeroSvc.Close()
	if _, err := zeroSvc.SaveEntry(SaveEntryRequest{
		VaultRef: "vault_zero",
		Kind:     KindLogin,
		Title:    "Zero Key",
		Domains:  []string{"erp.acme.com"},
		Password: "ZeroPassword!1",
	}); err == nil {
		t.Fatalf("SaveEntry must reject all-zero fallback key on disk")
	}

	// 4. Unsupported plaintext bundle version must be rejected fail-closed.
	verDir := t.TempDir()
	verSvc, err := NewService(ServiceOptions{
		StateDirectory:         verDir,
		AllowPrivateFSFallback: false,
	})
	if err != nil {
		t.Fatalf("NewService ver: %v", err)
	}
	defer verSvc.Close()
	verKey := testMasterKey(t)
	if err := verSvc.UnlockWithMasterKey(verKey, BackendSafeStorage); err != nil {
		t.Fatalf("UnlockWithMasterKey ver: %v", err)
	}
	verSvc.mu.Lock()
	err = verSvc.persistBundleLocked(verKey, BackendSafeStorage, &vaultPlaintextBundle{
		Version: 99,
		Entries: map[string]storedEntry{},
	})
	verSvc.mu.Unlock()
	if err != nil {
		t.Fatalf("persistBundleLocked future version: %v", err)
	}
	if _, err := verSvc.ListMetadata(ListFilter{}); err == nil {
		t.Fatalf("loadBundleLocked must reject unsupported bundle version 99")
	}
}

func TestHardeningSaveEntryTOTPUpdateKindImmutabilityAndResolveDupes(t *testing.T) {
	t.Parallel()

	stateDir := t.TempDir()
	fixedNow := time.Unix(1700000000, 0).UTC()
	svc, err := NewService(ServiceOptions{
		StateDirectory:         stateDir,
		AllowPrivateFSFallback: true,
		Now:                    func() time.Time { return fixedNow },
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer svc.Close()

	// 1. Save a non-default TOTP entry (8 digits, 60s, SHA256, Issuer, AccountLabel).
	if _, err := svc.SaveEntry(SaveEntryRequest{
		VaultRef:  "vault_totp_custom",
		Kind:      KindTOTP,
		Title:     "Corp SSO 2FA",
		Domains:   []string{"sso.acme.com"},
		TOTPInput: "otpauth://totp/AcmeCorp:alice@acme.com?secret=JBSWY3DPEHPK3PXP&digits=8&period=60&algorithm=SHA256",
	}); err != nil {
		t.Fatalf("SaveEntry custom TOTP: %v", err)
	}

	// Update only Title and Domains without re-supplying TOTPInput or params.
	updated, err := svc.SaveEntry(SaveEntryRequest{
		VaultRef: "vault_totp_custom",
		Kind:     KindTOTP,
		Title:    "Corp SSO 2FA Updated",
		Domains:  []string{"sso.acme.com", "login.acme.com"},
	})
	if err != nil {
		t.Fatalf("SaveEntry metadata-only TOTP update: %v", err)
	}
	if updated.TOTPDigits != 8 || updated.TOTPPeriod != 60 || updated.TOTPAlgorithm != "SHA256" {
		t.Fatalf("metadata-only TOTP update corrupted TOTP params: digits=%d period=%d algo=%q",
			updated.TOTPDigits, updated.TOTPPeriod, updated.TOTPAlgorithm)
	}
	if updated.Issuer != "AcmeCorp" || updated.AccountLabel != "alice@acme.com" {
		t.Fatalf("metadata-only TOTP update wiped issuer/account_label: issuer=%q account=%q",
			updated.Issuer, updated.AccountLabel)
	}

	// 2. Changing entry Kind for an existing vault_ref must be rejected.
	if _, err := svc.SaveEntry(SaveEntryRequest{
		VaultRef: "vault_totp_custom",
		Kind:     KindLogin,
		Title:    "Mutated Kind",
		Domains:  []string{"sso.acme.com"},
		Username: "alice",
		Password: "NewPassword!1",
	}); err == nil {
		t.Fatalf("SaveEntry allowed changing Kind of existing vault_ref")
	}

	// 3. Control characters in Title must be rejected.
	if _, err := svc.SaveEntry(SaveEntryRequest{
		VaultRef: "vault_ctrl_title",
		Kind:     KindLogin,
		Title:    "Bad\r\nTitle",
		Domains:  []string{"erp.acme.com"},
		Username: "alice",
		Password: "PassWord!1",
	}); err == nil {
		t.Fatalf("SaveEntry accepted control characters in Title")
	}

	// 4. ResolveForFill with duplicate fields must not orphan unzeroed buffers.
	if _, err := svc.SaveEntry(SaveEntryRequest{
		VaultRef: "vault_dup_test",
		Kind:     KindLogin,
		Title:    "Dup Fields",
		Domains:  []string{"erp.acme.com"},
		Username: "alice",
		Password: "DupSecretPassword!1",
	}); err != nil {
		t.Fatalf("SaveEntry dup: %v", err)
	}
	fill, err := svc.ResolveForFill("vault_dup_test", "https://erp.acme.com/login", []string{"password", "PASSWORD"})
	if err != nil {
		t.Fatalf("ResolveForFill dup: %v", err)
	}
	if string(fill.Fields["password"].Bytes()) != "DupSecretPassword!1" {
		t.Fatalf("unexpected resolved password")
	}
	fill.Clear()
}

func TestHardeningClearAllRefusesSymlinkDirAndWipesRAM(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink directory test requires POSIX symlink privileges")
	}
	t.Parallel()

	victimDir := t.TempDir()
	victimFile := filepath.Join(victimDir, encryptedVaultFile)
	if err := os.WriteFile(victimFile, []byte("precious-unrelated-data"), 0o600); err != nil {
		t.Fatalf("write victim file: %v", err)
	}

	stateDir := t.TempDir()
	symlinkVaultDir := filepath.Join(stateDir, vaultSubdirName)
	if err := os.Symlink(victimDir, symlinkVaultDir); err != nil {
		t.Fatalf("symlink vault dir: %v", err)
	}

	svc, err := NewService(ServiceOptions{
		StateDirectory:         stateDir,
		AllowPrivateFSFallback: false,
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer svc.Close()

	// Seed in-memory secrets to ensure ClearAll wipes RAM even when refusing symlinked dir.
	svc.mu.Lock()
	svc.masterKey = testMasterKey(t)
	svc.keyFingerprint = fingerprintKey(svc.masterKey)
	svc.backend = BackendSafeStorage
	svc.mu.Unlock()
	svc.Scrubber().Register([]byte("InMemorySecret!99"))

	if _, clearErr := svc.ClearAll(); clearErr == nil {
		t.Fatalf("ClearAll must refuse deleting files through a symlinked vault directory")
	}
	// Victim file inside symlink target MUST remain untouched!
	if data, err := os.ReadFile(victimFile); err != nil || string(data) != "precious-unrelated-data" {
		t.Fatalf("ClearAll deleted or modified file through symlinked vault dir! err=%v data=%q", err, string(data))
	}
	// In-memory masterKey and scrubber MUST still be wiped!
	svc.mu.Lock()
	keyLen := len(svc.masterKey)
	svc.mu.Unlock()
	if keyLen != 0 || svc.Scrubber().Count() != 0 {
		t.Fatalf("ClearAll failed to wipe in-memory key/scrubber on error: keyLen=%d scrubberCount=%d", keyLen, svc.Scrubber().Count())
	}
}

func TestHardeningHTTPHandlerBodyLimitsContentTypeNullAndHeaders(t *testing.T) {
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
	handler := svc.HTTPHandler()

	// 1. Non-JSON Content-Type (CSRF simple request types) must return 415.
	for _, ct := range []string{"text/plain", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x"} {
		req := httptest.NewRequest(http.MethodPost, "/credential-vault/entries/delete", strings.NewReader(`{"vault_ref":"vault_x"}`))
		req.Header.Set("Content-Type", ct)
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		if rec.Code != http.StatusUnsupportedMediaType {
			t.Errorf("Content-Type %q status = %d, want 415", ct, rec.Code)
		}
	}

	// 2. JSON Content-Type with charset parameter must still be accepted.
	okCTReq := httptest.NewRequest(http.MethodPost, "/credential-vault/clear", strings.NewReader(`{}`))
	okCTReq.Header.Set("Content-Type", "application/json; charset=utf-8")
	okCTRec := httptest.NewRecorder()
	handler.ServeHTTP(okCTRec, okCTReq)
	if okCTRec.Code != http.StatusOK {
		t.Errorf("application/json; charset=utf-8 status = %d, want 200 body=%s", okCTRec.Code, okCTRec.Body.String())
	}

	// 3. Stream read error (not payload size overflow) must return 400, NOT 413.
	errReq := httptest.NewRequest(http.MethodPost, "/credential-vault/entries/delete", nil)
	errReq.Body = failingReadCloser{err: io.ErrUnexpectedEOF}
	errRec := httptest.NewRecorder()
	handler.ServeHTTP(errRec, errReq)
	if errRec.Code != http.StatusBadRequest {
		t.Errorf("body read error status = %d, want 400 (not 413)", errRec.Code)
	}

	// 4. Oversized payload on /entries and /clear must return 413.
	oversized := bytes.Repeat([]byte("a"), maxControlBodyBytes+64)
	for _, path := range []string{"/credential-vault/entries", "/credential-vault/clear"} {
		req := httptest.NewRequest(http.MethodPost, path, bytes.NewReader(oversized))
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		if rec.Code != http.StatusRequestEntityTooLarge {
			t.Errorf("oversized POST %s status = %d, want 413", path, rec.Code)
		}
	}

	// 5. Top-level JSON null and trailing garbage must return 400 INVALID_REQUEST
	// and never reach ExecuteSecureFormFill.
	fillerCalled := false
	svc.SetSecureFormFiller(func(req SecureFormFillRequest) (SecureFormFillResult, error) {
		fillerCalled = true
		return SecureFormFillResult{Status: "filled"}, nil
	})
	for _, body := range []string{`null`, `{"target_domain":"erp.acme.com"} {"extra":1}`, `not-json`} {
		req := httptest.NewRequest(http.MethodPost, "/credential-vault/secure-fill", strings.NewReader(body))
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		if rec.Code != http.StatusBadRequest {
			t.Errorf("malformed body %q on /secure-fill status = %d, want 400", body, rec.Code)
		}
	}
	if fillerCalled {
		t.Errorf("SecureFormFiller was invoked for malformed/null JSON body")
	}

	// 6. Malformed body on /clear must return 400, while empty body returns 200.
	badClearReq := httptest.NewRequest(http.MethodPost, "/credential-vault/clear", strings.NewReader(`not-json`))
	badClearRec := httptest.NewRecorder()
	handler.ServeHTTP(badClearRec, badClearReq)
	if badClearRec.Code != http.StatusBadRequest {
		t.Errorf("malformed POST /clear status = %d, want 400", badClearRec.Code)
	}
	emptyClearReq := httptest.NewRequest(http.MethodPost, "/credential-vault/clear", nil)
	emptyClearRec := httptest.NewRecorder()
	handler.ServeHTTP(emptyClearRec, emptyClearReq)
	if emptyClearRec.Code != http.StatusOK {
		t.Errorf("empty POST /clear status = %d, want 200", emptyClearRec.Code)
	}

	// 7. Cross-site Sec-Fetch-Site must be blocked with 403.
	secFetchReq := httptest.NewRequest(http.MethodGet, "/credential-vault/status", nil)
	secFetchReq.Header.Set("Sec-Fetch-Site", "cross-site")
	secFetchRec := httptest.NewRecorder()
	handler.ServeHTTP(secFetchRec, secFetchReq)
	if secFetchRec.Code != http.StatusForbidden {
		t.Errorf("Sec-Fetch-Site: cross-site status = %d, want 403", secFetchRec.Code)
	}

	// 8. Security response headers (Cache-Control, Pragma, X-Content-Type-Options) and Allow on 405.
	statusReq := httptest.NewRequest(http.MethodGet, "/credential-vault/status", nil)
	statusRec := httptest.NewRecorder()
	handler.ServeHTTP(statusRec, statusReq)
	if statusRec.Header().Get("Cache-Control") != "no-store" ||
		statusRec.Header().Get("Pragma") != "no-cache" ||
		statusRec.Header().Get("X-Content-Type-Options") != "nosniff" {
		t.Errorf("missing security headers on response: %+v", statusRec.Header())
	}

	methodReq := httptest.NewRequest(http.MethodDelete, "/credential-vault/status", nil)
	methodRec := httptest.NewRecorder()
	handler.ServeHTTP(methodRec, methodReq)
	if methodRec.Code != http.StatusMethodNotAllowed || methodRec.Header().Get("Allow") != http.MethodGet {
		t.Errorf("405 response code=%d Allow=%q, want 405 and Allow=GET", methodRec.Code, methodRec.Header().Get("Allow"))
	}
}

func TestHardeningConcurrentVaultAndScrubberRaceSafety(t *testing.T) {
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
		VaultRef: "vault_race_base",
		Kind:     KindLogin,
		Title:    "Race Base",
		Domains:  []string{"erp.acme.com"},
		Username: "alice",
		Password: "RaceBasePassword!1",
	}); err != nil {
		t.Fatalf("SaveEntry base: %v", err)
	}

	var wg sync.WaitGroup
	for g := 0; g < 6; g++ {
		workerID := g
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := 0; i < 8; i++ {
				svc.Scrubber().Register([]byte("ConcurrentSecret!#" + string(rune('A'+workerID)) + string(rune('0'+i))))
				_ = svc.Scrubber().ScrubString("&nGt; ConcurrentSecret!#A0 &nLt;a&nLt;")
				_, _ = svc.ListMetadata(ListFilter{Domain: "erp.acme.com"})
				if fill, fErr := svc.ResolveForFill("vault_race_base", "https://erp.acme.com/login", []string{"password", "username"}); fErr == nil {
					fill.Clear()
				}
				_ = svc.Status()
			}
		}()
	}
	wg.Wait()
}

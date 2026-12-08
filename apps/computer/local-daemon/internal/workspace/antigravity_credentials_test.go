package workspace

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func makeTestJWT(t *testing.T, claims map[string]any) string {
	t.Helper()
	header, err := json.Marshal(map[string]any{"alg": "RS256", "typ": "JWT"})
	if err != nil {
		t.Fatal(err)
	}
	payload, err := json.Marshal(claims)
	if err != nil {
		t.Fatal(err)
	}
	return base64.RawURLEncoding.EncodeToString(header) + "." +
		base64.RawURLEncoding.EncodeToString(payload) + "." +
		base64.RawURLEncoding.EncodeToString([]byte("synthetic-test-signature-bytes"))
}

type memoryAntigravityStore struct {
	mu            sync.Mutex
	mode          AntigravityCredentialStorageMode
	data          []byte
	present       bool
	readErr       error
	writeErr      error
	deleteErr     error
	corruptRead   bool
	rollbackErr   error
	writeCalls    int
	deleteCalls   int
	failNextWrite bool
	onWrite       func(payload []byte)
}

func (m *memoryAntigravityStore) StorageMode() AntigravityCredentialStorageMode {
	if m.mode == "" {
		return AntigravityStorageKeychain
	}
	return m.mode
}

func (m *memoryAntigravityStore) Read(context.Context) ([]byte, bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.readErr != nil {
		return nil, false, m.readErr
	}
	if !m.present {
		return nil, false, nil
	}
	if m.corruptRead {
		return []byte(`{"access_token":"corrupted-readback-value"}`), true, nil
	}
	return append([]byte(nil), m.data...), true, nil
}

func (m *memoryAntigravityStore) Write(_ context.Context, payload []byte) error {
	m.mu.Lock()
	m.writeCalls++
	if m.failNextWrite {
		m.failNextWrite = false
		err := m.writeErr
		m.mu.Unlock()
		return err
	}
	if m.writeCalls > 1 && m.rollbackErr != nil {
		err := m.rollbackErr
		m.mu.Unlock()
		return err
	}
	m.data = append([]byte(nil), payload...)
	m.present = true
	cb := m.onWrite
	m.mu.Unlock()
	if cb != nil {
		cb(payload)
	}
	return nil
}

func (m *memoryAntigravityStore) Delete(context.Context) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.deleteCalls++
	if m.deleteErr != nil {
		return m.deleteErr
	}
	m.data = nil
	m.present = false
	return nil
}

func TestParseAntigravityNativeCredentialAndRedaction(t *testing.T) {
	const (
		secretAccess  = "ya29.TEST_SUPER_SECRET_ACCESS_TOKEN_VALUE_987654321"
		secretRefresh = "1//TEST_SUPER_SECRET_REFRESH_TOKEN_VALUE_123456789"
	)
	jwt := makeTestJWT(t, map[string]any{
		"sub":   "google-sub-alice-001",
		"email": "Alice@Example.com",
		"name":  "Alice Example",
		"exp":   1800000000,
	})
	rawPayload, err := json.Marshal(map[string]any{
		"access_token":  secretAccess,
		"refresh_token": secretRefresh,
		"id_token":      jwt,
		"expiry_date":   int64(1800000000000),
	})
	if err != nil {
		t.Fatal(err)
	}

	summary, err := ParseAntigravityNativeCredential(rawPayload)
	if err != nil {
		t.Fatalf("ParseAntigravityNativeCredential: %v", err)
	}
	if summary.Email != "Alice@Example.com" || summary.Subject != "google-sub-alice-001" || summary.DisplayName != "Alice Example" {
		t.Fatalf("unexpected identity claims: %+v", summary)
	}
	if !summary.HasAccessToken || !summary.HasRefreshToken || !summary.HasIDToken {
		t.Fatalf("expected all token flags true: %+v", summary)
	}
	if summary.ExpiresAt == nil || !summary.ExpiresAt.Equal(time.Unix(1800000000, 0).UTC()) {
		t.Fatalf("ExpiresAt = %v, want 1800000000 UTC", summary.ExpiresAt)
	}
	if len(summary.AccountKeyHash) != 64 || len(summary.PayloadDigest) != 64 {
		t.Fatalf("invalid hashes: %+v", summary)
	}

	// Refreshing access_token for the same subject preserves AccountKeyHash
	// while changing PayloadDigest.
	refreshedPayload, _ := json.Marshal(map[string]any{
		"access_token":  "ya29.DIFFERENT_REFRESHED_ACCESS_TOKEN",
		"refresh_token": secretRefresh,
		"id_token":      jwt,
	})
	refreshedSummary, err := ParseAntigravityNativeCredential(refreshedPayload)
	if err != nil {
		t.Fatalf("ParseAntigravityNativeCredential(refreshed): %v", err)
	}
	if refreshedSummary.AccountKeyHash != summary.AccountKeyHash {
		t.Fatalf("AccountKeyHash changed across token refresh: %q vs %q", refreshedSummary.AccountKeyHash, summary.AccountKeyHash)
	}
	if refreshedSummary.PayloadDigest == summary.PayloadDigest {
		t.Fatal("PayloadDigest did not change after access_token refresh")
	}

	// Nested camelCase hex-encoded Keychain payload parses cleanly.
	nested := "{\n  \"token\": {\n    \"accessToken\": \"nested-tok\",\n    \"email\": \"bob@example.com\",\n    \"authMethod\": \"oauth-personal\"\n  }\n}"
	nestedSummary, err := ParseAntigravityNativeCredential([]byte(hex.EncodeToString([]byte(nested))))
	if err != nil {
		t.Fatalf("nested hex parse: %v", err)
	}
	if nestedSummary.Email != "bob@example.com" || nestedSummary.AuthMethod != "oauth-personal" || !nestedSummary.HasAccessToken {
		t.Fatalf("unexpected nested summary: %+v", nestedSummary)
	}

	// Invalid payloads fail cleanly without leaking payload content into errors.
	for _, bad := range [][]byte{
		nil,
		[]byte(""),
		[]byte("not-json-" + secretAccess),
		[]byte(`["not-an-object"]`),
		[]byte(`{"email":"no-tokens@example.com"}`),
	} {
		_, parseErr := ParseAntigravityNativeCredential(bad)
		if !errors.Is(parseErr, ErrAntigravityCredentialInvalid) {
			t.Fatalf("bad payload %q err = %v, want ErrAntigravityCredentialInvalid", string(bad), parseErr)
		}
		if strings.Contains(parseErr.Error(), secretAccess) {
			t.Fatalf("error leaked raw secret: %v", parseErr)
		}
	}

	// AntigravityNativeCredential String/GoString/LogValue must never expose raw tokens.
	cred := AntigravityNativeCredential{
		raw:         rawPayload,
		Summary:     summary,
		StorageMode: AntigravityStorageKeychain,
	}
	var logBuf bytes.Buffer
	logger := slog.New(slog.NewJSONHandler(&logBuf, nil))
	logger.Info("inspect_credential", "cred", cred)
	combined := fmt.Sprintf("%s\n%#v\n%s", cred.String(), cred, logBuf.String())
	for _, secret := range []string{secretAccess, secretRefresh, jwt} {
		if strings.Contains(combined, secret) {
			t.Fatalf("redacted output leaked secret %q in:\n%s", secret, combined)
		}
	}
}

func TestAntigravityCredentialSwitcherCASVerificationRollbackAndConcurrency(t *testing.T) {
	const (
		tokA = "ya29.SECRET_ACCOUNT_A_TOKEN"
		tokB = "ya29.SECRET_ACCOUNT_B_TOKEN"
		tokC = "ya29.SECRET_ACCOUNT_C_TOKEN"
	)
	payloadA := []byte(`{"access_token":"` + tokA + `","refresh_token":"ref-A","email":"a@example.com"}`)
	payloadB := []byte(`{"access_token":"` + tokB + `","refresh_token":"ref-B","email":"b@example.com"}`)
	payloadC := []byte(`{"access_token":"` + tokC + `","refresh_token":"ref-C","email":"c@example.com"}`)
	summaryA, _ := ParseAntigravityNativeCredential(payloadA)
	summaryB, _ := ParseAntigravityNativeCredential(payloadB)

	t.Run("cas_switch_readback_and_conflict", func(t *testing.T) {
		store := &memoryAntigravityStore{data: payloadA, present: true}
		var logBuf bytes.Buffer
		logger := slog.New(slog.NewJSONHandler(&logBuf, nil))
		var rev atomic.Value
		rev.Store("rev-1")
		var invalidatedCount atomic.Int32

		switcher := NewAntigravityCredentialSwitcher(AntigravityCredentialSwitcherOptions{
			ResolveStore: func(map[string]string) (AntigravityCredentialStore, error) { return store, nil },
			Revision:     func(map[string]string) string { return rev.Load().(string) },
			Logger:       logger,
			OnSwitched: func(res AntigravityCredentialSwitchResult) error {
				invalidatedCount.Add(1)
				return nil
			},
		})

		// Wrong ExpectedRevision fails before write.
		_, err := switcher.Switch(context.Background(), AntigravityCredentialSwitchRequest{
			TargetPayload:    payloadB,
			ExpectedRevision: "stale-rev",
		})
		if !errors.Is(err, ErrAntigravityCredentialCASConflict) {
			t.Fatalf("stale revision err = %v, want ErrAntigravityCredentialCASConflict", err)
		}
		if store.writeCalls != 0 || invalidatedCount.Load() != 0 {
			t.Fatalf("stale revision mutated store (writes=%d invalidations=%d)", store.writeCalls, invalidatedCount.Load())
		}

		// Wrong ExpectedPayloadDigest fails before write.
		_, err = switcher.Switch(context.Background(), AntigravityCredentialSwitchRequest{
			TargetPayload:         payloadB,
			ExpectedPayloadDigest: summaryB.PayloadDigest,
		})
		if !errors.Is(err, ErrAntigravityCredentialCASConflict) {
			t.Fatalf("stale digest err = %v, want ErrAntigravityCredentialCASConflict", err)
		}

		// Matching ExpectedRevision + ExpectedPayloadDigest switches cleanly.
		store.onWrite = func([]byte) { rev.Store("rev-2") }
		res, err := switcher.Switch(context.Background(), AntigravityCredentialSwitchRequest{
			TargetPayload:         payloadB,
			ExpectedRevision:      "rev-1",
			ExpectedPayloadDigest: summaryA.PayloadDigest,
		})
		if err != nil {
			t.Fatalf("Switch A->B: %v", err)
		}
		if !res.Changed || !res.InvalidatedOK || res.Account.Email != "b@example.com" || res.PreviousHash != summaryA.PayloadDigest || res.Revision != "rev-2" {
			t.Fatalf("unexpected switch result: %+v", res)
		}
		if invalidatedCount.Load() != 1 {
			t.Fatalf("invalidatedCount = %d, want 1", invalidatedCount.Load())
		}

		// Switching to the already-active payload is a safe no-op.
		noopRes, err := switcher.Switch(context.Background(), AntigravityCredentialSwitchRequest{
			TargetPayload:         payloadB,
			ExpectedPayloadDigest: summaryB.PayloadDigest,
		})
		if err != nil || noopRes.Changed {
			t.Fatalf("noop switch = (%+v, %v), want Changed=false err=nil", noopRes, err)
		}

		// Ensure no secret ever reached structured logs.
		for _, secret := range []string{tokA, tokB, "ref-A", "ref-B"} {
			if strings.Contains(logBuf.String(), secret) {
				t.Fatalf("switcher logs leaked secret %q:\n%s", secret, logBuf.String())
			}
		}
	})

	t.Run("automatic_rollback_on_write_and_verify_failure", func(t *testing.T) {
		// 1. Write failure rolls back to previous credential.
		writeErr := errors.New("keychain write I/O failure")
		store := &memoryAntigravityStore{
			data:          payloadA,
			present:       true,
			failNextWrite: true,
			writeErr:      writeErr,
		}
		invalidations := 0
		switcher := NewAntigravityCredentialSwitcher(AntigravityCredentialSwitcherOptions{
			ResolveStore: func(map[string]string) (AntigravityCredentialStore, error) { return store, nil },
			OnSwitched: func(AntigravityCredentialSwitchResult) error {
				invalidations++
				return nil
			},
		})
		res, err := switcher.Switch(context.Background(), AntigravityCredentialSwitchRequest{
			TargetPayload:         payloadB,
			ExpectedPayloadDigest: summaryA.PayloadDigest,
		})
		if !errors.Is(err, writeErr) || !res.RolledBack || invalidations != 0 {
			t.Fatalf("write failure = (%+v, %v, inv=%d), want writeErr + RolledBack=true + inv=0", res, err, invalidations)
		}
		if !bytes.Equal(store.data, payloadA) {
			t.Fatalf("store not rolled back to payloadA: %q", store.data)
		}

		// 2. Read-back verification mismatch rolls back to previous credential.
		storeVerify := &memoryAntigravityStore{
			data:        payloadA,
			present:     true,
			corruptRead: false,
		}
		storeVerify.onWrite = func(p []byte) {
			if bytes.Equal(p, payloadB) {
				storeVerify.mu.Lock()
				storeVerify.corruptRead = true
				storeVerify.mu.Unlock()
			}
		}
		switcherVerify := NewAntigravityCredentialSwitcher(AntigravityCredentialSwitcherOptions{
			ResolveStore: func(map[string]string) (AntigravityCredentialStore, error) { return storeVerify, nil },
			OnSwitched: func(AntigravityCredentialSwitchResult) error {
				invalidations++
				return nil
			},
		})
		resVerify, errVerify := switcherVerify.Switch(context.Background(), AntigravityCredentialSwitchRequest{
			TargetPayload:         payloadB,
			ExpectedPayloadDigest: summaryA.PayloadDigest,
		})
		if !errors.Is(errVerify, ErrAntigravityCredentialVerifyFailed) || !resVerify.RolledBack || invalidations != 0 {
			t.Fatalf("verify failure = (%+v, %v, inv=%d), want VerifyFailed + RolledBack=true + inv=0", resVerify, errVerify, invalidations)
		}
		if !bytes.Equal(storeVerify.data, payloadA) {
			t.Fatalf("store not rolled back after verify failure: %q", storeVerify.data)
		}

		// 3. Verify failure when previously absent rolls back by deleting item.
		storeAbsent := &memoryAntigravityStore{present: false}
		storeAbsent.onWrite = func([]byte) {
			storeAbsent.mu.Lock()
			storeAbsent.corruptRead = true
			storeAbsent.mu.Unlock()
		}
		switcherAbsent := NewAntigravityCredentialSwitcher(AntigravityCredentialSwitcherOptions{
			ResolveStore: func(map[string]string) (AntigravityCredentialStore, error) { return storeAbsent, nil },
		})
		resAbsent, errAbsent := switcherAbsent.Switch(context.Background(), AntigravityCredentialSwitchRequest{
			TargetPayload: payloadB,
			RequireAbsent: true,
		})
		if !errors.Is(errAbsent, ErrAntigravityCredentialVerifyFailed) || !resAbsent.RolledBack || storeAbsent.present || storeAbsent.deleteCalls != 1 {
			t.Fatalf("absent rollback = (%+v, %v, present=%v, deletes=%d)", resAbsent, errAbsent, storeAbsent.present, storeAbsent.deleteCalls)
		}

		// 4. Rollback failure surfaces ErrAntigravityCredentialRollbackFailed.
		storeBadRB := &memoryAntigravityStore{
			data:        payloadA,
			present:     true,
			rollbackErr: errors.New("rollback denied"),
		}
		storeBadRB.onWrite = func(p []byte) {
			if bytes.Equal(p, payloadB) {
				storeBadRB.mu.Lock()
				storeBadRB.corruptRead = true
				storeBadRB.mu.Unlock()
			}
		}
		switcherBadRB := NewAntigravityCredentialSwitcher(AntigravityCredentialSwitcherOptions{
			ResolveStore: func(map[string]string) (AntigravityCredentialStore, error) { return storeBadRB, nil },
		})
		resBadRB, errBadRB := switcherBadRB.Switch(context.Background(), AntigravityCredentialSwitchRequest{
			TargetPayload:         payloadB,
			ExpectedPayloadDigest: summaryA.PayloadDigest,
		})
		if !errors.Is(errBadRB, ErrAntigravityCredentialVerifyFailed) || !errors.Is(errBadRB, ErrAntigravityCredentialRollbackFailed) || resBadRB.RolledBack {
			t.Fatalf("rollback failure = (%+v, %v)", resBadRB, errBadRB)
		}
	})

	t.Run("serialized_concurrent_cas_allows_exactly_one_winner", func(t *testing.T) {
		store := &memoryAntigravityStore{data: payloadA, present: true}
		switcher := NewAntigravityCredentialSwitcher(AntigravityCredentialSwitcherOptions{
			ResolveStore: func(map[string]string) (AntigravityCredentialStore, error) { return store, nil },
		})

		const racers = 12
		var wg sync.WaitGroup
		var winners atomic.Int32
		var conflicts atomic.Int32
		var unexpected atomic.Int32
		payloads := [][]byte{payloadB, payloadC}

		for i := range racers {
			wg.Add(1)
			go func(idx int) {
				defer wg.Done()
				_, err := switcher.Switch(context.Background(), AntigravityCredentialSwitchRequest{
					TargetPayload:         payloads[idx%len(payloads)],
					ExpectedPayloadDigest: summaryA.PayloadDigest,
				})
				switch {
				case err == nil:
					winners.Add(1)
				case errors.Is(err, ErrAntigravityCredentialCASConflict):
					conflicts.Add(1)
				default:
					unexpected.Add(1)
				}
			}(i)
		}
		wg.Wait()

		if winners.Load() != 1 || conflicts.Load() != racers-1 || unexpected.Load() != 0 {
			t.Fatalf("concurrent CAS outcomes: winners=%d conflicts=%d unexpected=%d", winners.Load(), conflicts.Load(), unexpected.Load())
		}
	})

	t.Run("real_file_store_isolated_home_roundtrip", func(t *testing.T) {
		profileDir := filepath.Join(t.TempDir(), "isolated-agy")
		env := map[string]string{"ANTIGRAVITY_HOME": profileDir}
		switcher := NewAntigravityCredentialSwitcher(AntigravityCredentialSwitcherOptions{})

		if _, present, err := switcher.ReadCurrent(context.Background(), env); err != nil || present {
			t.Fatalf("initial ReadCurrent = (present=%v, err=%v), want false/nil", present, err)
		}

		res1, err := switcher.Switch(context.Background(), AntigravityCredentialSwitchRequest{
			Environment:   env,
			TargetPayload: payloadA,
			RequireAbsent: true,
		})
		if err != nil || !res1.Changed || res1.StorageMode != AntigravityStorageIsolatedHome {
			t.Fatalf("initial file Switch = (%+v, %v)", res1, err)
		}

		cur, present, err := switcher.ReadCurrent(context.Background(), env)
		if err != nil || !present || cur.Summary.PayloadDigest != summaryA.PayloadDigest {
			t.Fatalf("ReadCurrent after write = (%v, %v, %v)", cur, present, err)
		}

		res2, err := switcher.Switch(context.Background(), AntigravityCredentialSwitchRequest{
			Environment:           env,
			TargetPayload:         payloadB,
			ExpectedRevision:      res1.Revision,
			ExpectedPayloadDigest: cur.Summary.PayloadDigest,
		})
		if err != nil || !res2.Changed || res2.Revision == res1.Revision {
			t.Fatalf("second file Switch = (%+v, %v), prevRev=%q", res2, err, res1.Revision)
		}

		rawOnDisk, err := os.ReadFile(filepath.Join(profileDir, antigravityOAuthTokenFile))
		if err != nil || !bytes.Equal(rawOnDisk, payloadB) {
			t.Fatalf("disk token = %q err=%v, want %q", rawOnDisk, err, payloadB)
		}
	})
}

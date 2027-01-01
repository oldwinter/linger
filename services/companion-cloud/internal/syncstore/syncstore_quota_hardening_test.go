package syncstore

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/oldwinter/lingerx-companion-cloud/internal/auth"
	"github.com/oldwinter/lingerx-companion-cloud/internal/config"
)

func TestP1_1_AppendCommitDeviceIDAndSiblingValidationAndBilling(t *testing.T) {
	// Quota gives exact headroom beyond the default test vault header (34B).
	const headroom int64 = 120
	forEachSyncBackend(t, defaultTestVaultHeaderBytes+headroom, func(t *testing.T, env *syncTestEnv) {
		ctx := context.Background()
		reg, vaultID := registerUserAndVault(t, env, "p11_cmt")

		mux := http.NewServeMux()
		env.syncSvc.RegisterRoutes(mux, env.authSvc)

		postCommitHTTP := func(body map[string]any) *httptest.ResponseRecorder {
			t.Helper()
			raw, err := json.Marshal(body)
			if err != nil {
				t.Fatalf("marshal commit body: %v", err)
			}
			req := httptest.NewRequest(http.MethodPost, "/v1/sync/vaults/"+vaultID+"/commits", bytes.NewReader(raw))
			req.Header.Set("Authorization", "Bearer "+reg.AccessToken)
			req.Header.Set("Content-Type", "application/json")
			rec := httptest.NewRecorder()
			mux.ServeHTTP(rec, req)
			return rec
		}

		// 1. Oversized and malformed device_id values fail closed with ErrInvalidIdentifier / HTTP 400.
		badDeviceIDs := []string{
			strings.Repeat("d", 129),
			strings.Repeat("D", 256*1024),
			"../escape",
			"dev with space",
			"dev\x00null",
			"dev/slash",
		}
		for i, badDev := range badDeviceIDs {
			_, _, err := env.syncSvc.AppendCommit(ctx, reg.User.ID, config.PlanFree, reg.Device.ID, vaultID, AppendCommitRequest{
				CommitID:         fmt.Sprintf("cmt_bad_dev_%d", i),
				DeviceID:         badDev,
				CiphertextCommit: "AA",
			})
			if !errors.Is(err, ErrInvalidIdentifier) {
				t.Fatalf("bad device_id #%d (%d bytes) err = %v, want ErrInvalidIdentifier", i, len(badDev), err)
			}

			rec := postCommitHTTP(map[string]any{
				"commit_id":         fmt.Sprintf("cmt_http_bad_dev_%d", i),
				"device_id":         badDev,
				"ciphertext_commit": "AA",
			})
			if rec.Code != http.StatusBadRequest {
				t.Fatalf("HTTP bad device_id #%d status = %d, want 400 (body=%s)", i, rec.Code, rec.Body.String())
			}
		}

		// 2. Empty device_id with empty defaultDeviceID also fails closed with ErrInvalidIdentifier.
		if _, _, err := env.syncSvc.AppendCommit(ctx, reg.User.ID, config.PlanFree, "", vaultID, AppendCommitRequest{
			CommitID:         "cmt_empty_dev",
			DeviceID:         "   ",
			CiphertextCommit: "AA",
		}); !errors.Is(err, ErrInvalidIdentifier) {
			t.Fatalf("empty device_id and defaultDeviceID err = %v, want ErrInvalidIdentifier", err)
		}

		// 3. Oversized / invalid expected_parent_commit_id and commit_id fail closed with ErrInvalidIdentifier.
		if _, _, err := env.syncSvc.AppendCommit(ctx, reg.User.ID, config.PlanFree, reg.Device.ID, vaultID, AppendCommitRequest{
			ExpectedParentCommitID: strings.Repeat("p", 129),
			CommitID:               "cmt_bad_parent",
			DeviceID:               reg.Device.ID,
			CiphertextCommit:       "AA",
		}); !errors.Is(err, ErrInvalidIdentifier) {
			t.Fatalf("oversized expected_parent_commit_id err = %v, want ErrInvalidIdentifier", err)
		}
		if _, _, err := env.syncSvc.AppendCommit(ctx, reg.User.ID, config.PlanFree, reg.Device.ID, vaultID, AppendCommitRequest{
			CommitID:         strings.Repeat("c", 129),
			DeviceID:         reg.Device.ID,
			CiphertextCommit: "AA",
		}); !errors.Is(err, ErrInvalidIdentifier) {
			t.Fatalf("oversized commit_id err = %v, want ErrInvalidIdentifier", err)
		}

		// 4. Valid 128-byte device_id is billed in commitSize and rejected when it pushes past quota.
		maxSafeDev := strings.Repeat("d", 128)
		if _, _, err := env.syncSvc.AppendCommit(ctx, reg.User.ID, config.PlanFree, reg.Device.ID, vaultID, AppendCommitRequest{
			CommitID:         "cmt_dev_over",
			DeviceID:         maxSafeDev,
			CiphertextCommit: "AA",
		}); !errors.Is(err, ErrStorageQuotaExceeded) {
			t.Fatalf("128B device_id exceeding 120B headroom err = %v, want ErrStorageQuotaExceeded", err)
		}
		recOver := postCommitHTTP(map[string]any{
			"commit_id":         "cmt_http_dev_over",
			"device_id":         maxSafeDev,
			"ciphertext_commit": "AA",
		})
		if recOver.Code != http.StatusPaymentRequired {
			t.Fatalf("HTTP 128B device_id over quota status = %d, want 402 (body=%s)", recOver.Code, recOver.Body.String())
		}

		// Confirm zero commits were persisted across all rejected attempts.
		if used := totalUserStorageBytes(t, ctx, env.db, reg.User.ID); used != defaultTestVaultHeaderBytes {
			t.Fatalf("storage usage after rejected commits = %d, want %d", used, defaultTestVaultHeaderBytes)
		}

		// 5. Trimmed valid device_id is persisted trimmed and billed accurately in SizeBytes and quota.
		trimmedDev := "dev_trimmed_01"
		commitID := "cmt_valid_01"
		ciphertext := "Y2lwaGVydGV4dA"
		rec1, idemp, err := env.syncSvc.AppendCommit(ctx, reg.User.ID, config.PlanFree, reg.Device.ID, vaultID, AppendCommitRequest{
			CommitID:         "  " + commitID + "  ",
			DeviceID:         "  " + trimmedDev + "  ",
			CiphertextCommit: ciphertext,
		})
		if err != nil || idemp {
			t.Fatalf("valid commit failed: rec=%+v idemp=%v err=%v", rec1, idemp, err)
		}
		if rec1.DeviceID != trimmedDev || rec1.CommitID != commitID {
			t.Fatalf("stored trimmed IDs mismatch: device_id=%q commit_id=%q", rec1.DeviceID, rec1.CommitID)
		}
		wantSize := int64(len(ciphertext) + len("[]") + len(trimmedDev) + len(commitID))
		if rec1.SizeBytes != wantSize {
			t.Fatalf("commit SizeBytes = %d, want %d", rec1.SizeBytes, wantSize)
		}
		if used := totalUserStorageBytes(t, ctx, env.db, reg.User.ID); used != defaultTestVaultHeaderBytes+wantSize {
			t.Fatalf("total usage = %d, want %d", used, defaultTestVaultHeaderBytes+wantSize)
		}

		// 6. Second commit with snapshot_meta bills both commit row and snapshot row (including commit_id).
		// Remaining headroom = 120 - wantSize (120 - 42 = 78B).
		// Build a second commit whose commitSize fits alone, but commitSize + snapSize exceeds remaining headroom.
		meta := json.RawMessage(`{"k":"12345678901234567890"}`) // 28B
		if _, _, err := env.syncSvc.AppendCommit(ctx, reg.User.ID, config.PlanFree, reg.Device.ID, vaultID, AppendCommitRequest{
			ExpectedParentCommitID: commitID,
			CommitID:               "cmt_valid_02",
			DeviceID:               "dev_2",
			CiphertextCommit:       "AA",
			SnapshotMeta:           meta,
		}); !errors.Is(err, ErrStorageQuotaExceeded) {
			t.Fatalf("commit + snapshot_meta over quota err = %v, want ErrStorageQuotaExceeded", err)
		}
	})
}

func TestP1_1_CreateSnapshotCommitIDValidationAndBilling(t *testing.T) {
	const headroom int64 = 100
	forEachSyncBackend(t, defaultTestVaultHeaderBytes+headroom, func(t *testing.T, env *syncTestEnv) {
		ctx := context.Background()
		reg, vaultID := registerUserAndVault(t, env, "p11_snap")

		mux := http.NewServeMux()
		env.syncSvc.RegisterRoutes(mux, env.authSvc)

		postSnapHTTP := func(body map[string]any) *httptest.ResponseRecorder {
			t.Helper()
			raw, err := json.Marshal(body)
			if err != nil {
				t.Fatalf("marshal snapshot body: %v", err)
			}
			req := httptest.NewRequest(http.MethodPost, "/v1/sync/vaults/"+vaultID+"/snapshots", bytes.NewReader(raw))
			req.Header.Set("Authorization", "Bearer "+reg.AccessToken)
			req.Header.Set("Content-Type", "application/json")
			rec := httptest.NewRecorder()
			mux.ServeHTTP(rec, req)
			return rec
		}

		// 1. Oversized and malformed commit_id values fail closed with ErrInvalidIdentifier / HTTP 400.
		badCommitIDs := []string{
			"",
			"   ",
			strings.Repeat("c", 129),
			strings.Repeat("C", 256*1024),
			"../bad",
			"cmt with space",
			"cmt/slash",
			"cmt\x00null",
		}
		for i, badCommit := range badCommitIDs {
			_, err := env.syncSvc.CreateSnapshot(ctx, reg.User.ID, config.PlanFree, vaultID, CreateSnapshotRequest{
				ServerSeq:          int64(i + 1),
				CommitID:           badCommit,
				ManifestCiphertext: "MM",
			})
			if !errors.Is(err, ErrInvalidIdentifier) {
				t.Fatalf("bad commit_id #%d (%d bytes) err = %v, want ErrInvalidIdentifier", i, len(badCommit), err)
			}

			rec := postSnapHTTP(map[string]any{
				"server_seq":          i + 1,
				"commit_id":           badCommit,
				"manifest_ciphertext": "MM",
			})
			if rec.Code != http.StatusBadRequest {
				t.Fatalf("HTTP bad commit_id #%d status = %d, want 400 (body=%s)", i, rec.Code, rec.Body.String())
			}
		}

		// 2. Negative server_seq is rejected.
		if _, err := env.syncSvc.CreateSnapshot(ctx, reg.User.ID, config.PlanFree, vaultID, CreateSnapshotRequest{
			ServerSeq:          -1,
			CommitID:           "cmt_neg_seq",
			ManifestCiphertext: "MM",
		}); err == nil {
			t.Fatal("expected negative server_seq to be rejected")
		}

		// 3. Valid 128-byte commit_id exceeds 100B headroom -> ErrStorageQuotaExceeded / HTTP 402.
		maxSafeCommit := strings.Repeat("c", 128)
		if _, err := env.syncSvc.CreateSnapshot(ctx, reg.User.ID, config.PlanFree, vaultID, CreateSnapshotRequest{
			ServerSeq:          1,
			CommitID:           maxSafeCommit,
			ManifestCiphertext: "MM",
		}); !errors.Is(err, ErrStorageQuotaExceeded) {
			t.Fatalf("128B commit_id over 100B headroom err = %v, want ErrStorageQuotaExceeded", err)
		}
		recOver := postSnapHTTP(map[string]any{
			"server_seq":          1,
			"commit_id":           maxSafeCommit,
			"manifest_ciphertext": "MM",
		})
		if recOver.Code != http.StatusPaymentRequired {
			t.Fatalf("HTTP 128B commit_id over quota status = %d, want 402 (body=%s)", recOver.Code, recOver.Body.String())
		}

		// 4. Trimmed valid commit_id is stored trimmed and billed accurately.
		snap, err := env.syncSvc.CreateSnapshot(ctx, reg.User.ID, config.PlanFree, vaultID, CreateSnapshotRequest{
			ServerSeq:          1,
			CommitID:           "  cmt_snap_ok_01  ",
			ManifestCiphertext: "  " + strings.Repeat("M", 50) + "  ",
		})
		if err != nil {
			t.Fatalf("valid CreateSnapshot failed: %v", err)
		}
		wantSize := int64(len("cmt_snap_ok_01") + 50)
		if snap.CommitID != "cmt_snap_ok_01" || snap.ManifestCiphertext != strings.Repeat("M", 50) || snap.SizeBytes != wantSize {
			t.Fatalf("unexpected snapshot record: %+v (want size %d)", snap, wantSize)
		}
		if used := totalUserStorageBytes(t, ctx, env.db, reg.User.ID); used != defaultTestVaultHeaderBytes+wantSize {
			t.Fatalf("total usage = %d, want %d", used, defaultTestVaultHeaderBytes+wantSize)
		}

		// Second snapshot (64B) exceeds remaining 36B headroom -> ErrStorageQuotaExceeded.
		if _, err := env.syncSvc.CreateSnapshot(ctx, reg.User.ID, config.PlanFree, vaultID, CreateSnapshotRequest{
			ServerSeq:          2,
			CommitID:           "cmt_snap_ok_02",
			ManifestCiphertext: strings.Repeat("M", 50),
		}); !errors.Is(err, ErrStorageQuotaExceeded) {
			t.Fatalf("second snapshot over quota err = %v, want ErrStorageQuotaExceeded", err)
		}
	})
}

func TestP1_2_PutHeaderQuotaCapVaultLimitAndConcurrency(t *testing.T) {
	// Subtests 1-3: quota enforcement at 100%, header growth vs same/smaller rotation, and header size cap.
	quotaBytes := defaultTestVaultHeaderBytes + blobRowMetadataBytes(sampleTestVaultID("p12_quota"), "blob_fill_100") + 66
	forEachSyncBackend(t, quotaBytes, func(t *testing.T, env *syncTestEnv) {
		ctx := context.Background()
		reg, vaultID := registerUserAndVault(t, env, "p12_quota")

		mux := http.NewServeMux()
		env.syncSvc.RegisterRoutes(mux, env.authSvc)

		putHeaderHTTP := func(token, vid string, body map[string]any) *httptest.ResponseRecorder {
			t.Helper()
			raw, err := json.Marshal(body)
			if err != nil {
				t.Fatalf("marshal header: %v", err)
			}
			req := httptest.NewRequest(http.MethodPut, "/v1/sync/vaults/"+vid+"/header", bytes.NewReader(raw))
			req.Header.Set("Authorization", "Bearer "+token)
			req.Header.Set("Content-Type", "application/json")
			rec := httptest.NewRecorder()
			mux.ServeHTTP(rec, req)
			return rec
		}

		// Fill user to exact 100/100B quota with a 66B blob.
		if _, err := env.syncSvc.PutBlob(ctx, reg.User.ID, config.PlanFree, vaultID, "blob_fill_100", bytes.Repeat([]byte("F"), 66)); err != nil {
			t.Fatalf("fill quota blob: %v", err)
		}
		if used := totalUserStorageBytes(t, ctx, env.db, reg.User.ID); used != quotaBytes {
			t.Fatalf("usage before PutHeader = %d, want %d", used, quotaBytes)
		}

		// 1. Creating a new vault at 100% quota MUST fail with ErrStorageQuotaExceeded (HTTP 402).
		if _, err := env.syncSvc.PutHeader(ctx, reg.User.ID, config.PlanFree, vaultID+"_new", VaultHeaderRequest{
			WrappedVMKPassphrase: "w",
			KeyCheck:             "k",
		}); !errors.Is(err, ErrStorageQuotaExceeded) {
			t.Fatalf("new vault at 100%% quota err = %v, want ErrStorageQuotaExceeded", err)
		}
		recNew := putHeaderHTTP(reg.AccessToken, vaultID+"_new_http", map[string]any{
			"wrapped_vmk_passphrase": "w",
			"key_check":              "k",
		})
		if recNew.Code != http.StatusPaymentRequired {
			t.Fatalf("HTTP new vault at 100%% quota status = %d, want 402 (body=%s)", recNew.Code, recNew.Body.String())
		}

		// 2. Updating existing vault header that GROWS (+1 byte) at 100% quota MUST fail with ErrStorageQuotaExceeded.
		if _, err := env.syncSvc.PutHeader(ctx, reg.User.ID, config.PlanFree, vaultID, VaultHeaderRequest{
			HeaderVersion:        2,
			WrappedVMKPassphrase: "wrapped-pass!", // 13B (+1B over 12B)
			WrappedVMKRecovery:   "wrapped-rec",
			KeyCheck:             "key-check",
		}); !errors.Is(err, ErrStorageQuotaExceeded) {
			t.Fatalf("growing existing header at 100%% quota err = %v, want ErrStorageQuotaExceeded", err)
		}
		// Original header remains untouched.
		gotUnchanged, err := env.syncSvc.GetHeader(ctx, reg.User.ID, vaultID)
		if err != nil || gotUnchanged.WrappedVMKPassphrase != "wrapped-pass" {
			t.Fatalf("failed header growth altered persisted header: got=%+v err=%v", gotUnchanged, err)
		}

		// 3. Same-size and smaller updates on existing vault at 100% quota SUCCEED (recovery/passphrase rotation).
		rotSame, err := env.syncSvc.PutHeader(ctx, reg.User.ID, config.PlanFree, vaultID, VaultHeaderRequest{
			HeaderVersion:        2,
			WrappedVMKPassphrase: "rotated-pass", // exact same 12B
			WrappedVMKRecovery:   "rotated-rec",  // exact same 11B
			KeyCheck:             "new-check",    // exact same 9B
		})
		if err != nil || rotSame.WrappedVMKPassphrase != "rotated-pass" || rotSame.HeaderVersion != 2 {
			t.Fatalf("same-size header rotation at 100%% quota failed: hdr=%+v err=%v", rotSame, err)
		}
		rotSmaller, err := env.syncSvc.PutHeader(ctx, reg.User.ID, config.PlanFree, vaultID, VaultHeaderRequest{
			HeaderVersion:        3,
			WrappedVMKPassphrase: "short", // 5B (frees 7B)
			WrappedVMKRecovery:   "rec",   // 3B (frees 8B)
			KeyCheck:             "chk",   // 3B (frees 6B)
		})
		if err != nil || rotSmaller.WrappedVMKPassphrase != "short" {
			t.Fatalf("smaller header update at 100%% quota failed: hdr=%+v err=%v", rotSmaller, err)
		}
		// Freed 21B now allows creating a small new vault (10B <= 21B), then blocks a second 20B vault.
		if _, err := env.syncSvc.PutHeader(ctx, reg.User.ID, config.PlanFree, vaultID+"_small", VaultHeaderRequest{
			WrappedVMKPassphrase: "abcd",
			KeyCheck:             "efgh",
		}); err != nil {
			t.Fatalf("small new vault within freed quota failed: %v", err)
		}
		if _, err := env.syncSvc.PutHeader(ctx, reg.User.ID, config.PlanFree, vaultID+"_over2", VaultHeaderRequest{
			WrappedVMKPassphrase: strings.Repeat("Z", 20),
			KeyCheck:             "k",
		}); !errors.Is(err, ErrStorageQuotaExceeded) {
			t.Fatalf("second new vault exceeding freed quota err = %v, want ErrStorageQuotaExceeded", err)
		}

		// 4. Oversized headers (> maxVaultHeaderBytes and > maxVaultHeaderJSONBytes) fail with ErrVaultHeaderTooLarge / HTTP 413.
		if _, err := env.syncSvc.PutHeader(ctx, reg.User.ID, config.PlanSelfHosted, vaultID+"_huge", VaultHeaderRequest{
			WrappedVMKPassphrase: strings.Repeat("H", int(maxVaultHeaderBytes)),
			KeyCheck:             "k",
		}); !errors.Is(err, ErrVaultHeaderTooLarge) {
			t.Fatalf("header > maxVaultHeaderBytes err = %v, want ErrVaultHeaderTooLarge", err)
		}
		recHugePayload := putHeaderHTTP(reg.AccessToken, vaultID+"_huge_http", map[string]any{
			"wrapped_vmk_passphrase": strings.Repeat("H", int(maxVaultHeaderBytes)),
			"key_check":              "k",
		})
		if recHugePayload.Code != http.StatusRequestEntityTooLarge {
			t.Fatalf("HTTP header > 16KiB status = %d, want 413 (body=%s)", recHugePayload.Code, recHugePayload.Body.String())
		}
		recHugeJSON := putHeaderHTTP(reg.AccessToken, vaultID+"_huge_json", map[string]any{
			"wrapped_vmk_passphrase": strings.Repeat("H", 200*1024),
			"key_check":              "k",
		})
		if recHugeJSON.Code != http.StatusRequestEntityTooLarge {
			t.Fatalf("HTTP 200KiB JSON header status = %d, want 413 (body=%s)", recHugeJSON.Code, recHugeJSON.Body.String())
		}

		// 5. Missing user fails closed on PutHeader.
		if _, err := env.syncSvc.PutHeader(ctx, "usr_nonexistent", config.PlanFree, vaultID+"_ghost", VaultHeaderRequest{
			WrappedVMKPassphrase: "w",
			KeyCheck:             "k",
		}); !errors.Is(err, ErrVaultNotFound) {
			t.Fatalf("missing user PutHeader err = %v, want ErrVaultNotFound", err)
		}

		// 6. Multi-byte UTF-8 characters in kdf_params are billed by exact UTF-8 byte length (not rune count) on SQLite & PG17.
		// Currently user has 100 - 21 + 10 = 89B used, leaving 11B free.
		// "{\"a\":\"\xc3\xa9\xc3\xa9\"}" is 10 runes / 12 UTF-8 bytes; total header = 12 + 1 + 1 = 14B > 11B free -> MUST fail!
		utf8Over := json.RawMessage("{\"a\":\"\xc3\xa9\xc3\xa9\"}") // 12 UTF-8 bytes (10 runes)
		if _, err := env.syncSvc.PutHeader(ctx, reg.User.ID, config.PlanFree, vaultID+"_utf8_over", VaultHeaderRequest{
			KDFParams:            utf8Over,
			WrappedVMKPassphrase: "w",
			KeyCheck:             "k",
		}); !errors.Is(err, ErrStorageQuotaExceeded) {
			t.Fatalf("UTF-8 byte-length quota check err = %v, want ErrStorageQuotaExceeded (len=%d)", err, len(utf8Over))
		}
		// "{\"a\":\"\xc3\xa9\"}" is 9 runes / 10 UTF-8 bytes; update existing small vault (was 10B -> now 10+1+1=12B, delta=+2B <= 11B free).
		utf8Fit := json.RawMessage("{\"a\":\"\xc3\xa9\"}") // 10 UTF-8 bytes (9 runes)
		if _, err := env.syncSvc.PutHeader(ctx, reg.User.ID, config.PlanFree, vaultID+"_small", VaultHeaderRequest{
			KDFParams:            utf8Fit,
			WrappedVMKPassphrase: "w",
			KeyCheck:             "k",
		}); err != nil {
			t.Fatalf("UTF-8 header update within quota failed: %v", err)
		}
		// Confirm SQL accounting matches Go len() byte-for-byte (freed 21B, added 10B vault, then +2B UTF-8 delta = quotaBytes - 9).
		if used := totalUserStorageBytes(t, ctx, env.db, reg.User.ID); used != quotaBytes-9 {
			t.Fatalf("UTF-8 SQL byte accounting = %d, want %d", used, quotaBytes-9)
		}
	})

	// Subtest 6: Concurrent PutHeader vault creation against tight storage quota on SQLite + PG17.
	const concurrentHeaderQuota int64 = 100
	forEachSyncBackend(t, concurrentHeaderQuota, func(t *testing.T, env *syncTestEnv) {
		ctx := context.Background()
		warmDBPool(ctx, env.db, 16)

		reg, err := env.authSvc.Register(ctx, authReq("p12_race_quota"))
		if err != nil {
			t.Fatalf("register: %v", err)
		}
		const workers = 12
		start := make(chan struct{})
		var (
			succeeded atomic.Int32
			quotaErrs atomic.Int32
			wg        sync.WaitGroup
		)
		for i := 0; i < workers; i++ {
			wg.Add(1)
			go func(idx int) {
				defer wg.Done()
				<-start
				// Header bytes: "{}" (2) + 50 + "keycheck" (8) = 60B -> strictly 1 fits in 100B quota!
				_, err := env.syncSvc.PutHeader(ctx, reg.User.ID, config.PlanFree, fmt.Sprintf("v_qrace_%s_%02d", reg.User.ID[4:12], idx), VaultHeaderRequest{
					WrappedVMKPassphrase: strings.Repeat("P", 50),
					KeyCheck:             "keycheck",
				})
				switch {
				case err == nil:
					succeeded.Add(1)
				case errors.Is(err, ErrStorageQuotaExceeded):
					quotaErrs.Add(1)
				default:
					t.Errorf("PutHeader quota race worker %d unexpected err: %v", idx, err)
				}
			}(i)
		}
		close(start)
		wg.Wait()

		used := totalUserStorageBytes(t, ctx, env.db, reg.User.ID)
		if succeeded.Load() != 1 || quotaErrs.Load() != workers-1 || used != 60 {
			t.Fatalf("PutHeader quota race: succeeded=%d quotaErrs=%d used=%d (want 1/%d/60)", succeeded.Load(), quotaErrs.Load(), used, workers-1)
		}
	})

	// Subtest 7: Concurrent PutHeader against per-user maxVaultsPerUser cap on SQLite + PG17.
	forEachSyncBackend(t, 10*1024*1024, func(t *testing.T, env *syncTestEnv) {
		ctx := context.Background()
		warmDBPool(ctx, env.db, 16)

		reg, err := env.authSvc.Register(ctx, authReq("p12_vault_cap"))
		if err != nil {
			t.Fatalf("register: %v", err)
		}
		prefix := "vcap_" + reg.User.ID[4:12] + "_"
		// Pre-create (maxVaultsPerUser - 2) vaults so exactly 2 slots remain.
		for i := 0; i < maxVaultsPerUser-2; i++ {
			if _, err := env.syncSvc.PutHeader(ctx, reg.User.ID, config.PlanFree, fmt.Sprintf("%spre_%02d", prefix, i), VaultHeaderRequest{
				WrappedVMKPassphrase: "w",
				KeyCheck:             "k",
			}); err != nil {
				t.Fatalf("pre-create vault %d: %v", i, err)
			}
		}

		const workers = 10
		start := make(chan struct{})
		var (
			succeeded atomic.Int32
			limitErrs atomic.Int32
			wg        sync.WaitGroup
		)
		for i := 0; i < workers; i++ {
			wg.Add(1)
			go func(idx int) {
				defer wg.Done()
				<-start
				_, err := env.syncSvc.PutHeader(ctx, reg.User.ID, config.PlanFree, fmt.Sprintf("%srace_%02d", prefix, idx), VaultHeaderRequest{
					WrappedVMKPassphrase: "w",
					KeyCheck:             "k",
				})
				switch {
				case err == nil:
					succeeded.Add(1)
				case errors.Is(err, ErrVaultLimitReached):
					limitErrs.Add(1)
				default:
					t.Errorf("PutHeader vault cap worker %d unexpected err: %v", idx, err)
				}
			}(i)
		}
		close(start)
		wg.Wait()

		vaults, err := env.syncSvc.ListVaults(ctx, reg.User.ID)
		if err != nil {
			t.Fatalf("ListVaults: %v", err)
		}
		if succeeded.Load() != 2 || limitErrs.Load() != workers-2 || len(vaults) != maxVaultsPerUser {
			t.Fatalf("PutHeader vault cap race: succeeded=%d limitErrs=%d totalVaults=%d (want 2/%d/%d)",
				succeeded.Load(), limitErrs.Load(), len(vaults), workers-2, maxVaultsPerUser)
		}

		// Updating an EXISTING vault while at maxVaultsPerUser still succeeds.
		if _, err := env.syncSvc.PutHeader(ctx, reg.User.ID, config.PlanFree, prefix+"pre_00", VaultHeaderRequest{
			HeaderVersion:        2,
			WrappedVMKPassphrase: "w2",
			KeyCheck:             "k2",
		}); err != nil {
			t.Fatalf("updating existing vault at maxVaultsPerUser failed: %v", err)
		}

		// HTTP check: creating 33rd vault returns HTTP 429 VAULT_LIMIT_REACHED.
		mux := http.NewServeMux()
		env.syncSvc.RegisterRoutes(mux, env.authSvc)
		raw, _ := json.Marshal(map[string]any{"wrapped_vmk_passphrase": "w", "key_check": "k"})
		req := httptest.NewRequest(http.MethodPut, "/v1/sync/vaults/"+prefix+"over/header", bytes.NewReader(raw))
		req.Header.Set("Authorization", "Bearer "+reg.AccessToken)
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, req)
		if rec.Code != http.StatusTooManyRequests {
			t.Fatalf("HTTP 33rd vault status = %d, want 429 (body=%s)", rec.Code, rec.Body.String())
		}
	})

	// Subtest 8: Concurrent cross-user PutHeader race on the same vault_id yields 1 owner and 1 ErrVaultForbidden.
	forEachSyncBackend(t, 1024*1024, func(t *testing.T, env *syncTestEnv) {
		ctx := context.Background()
		warmDBPool(ctx, env.db, 8)

		userA, err := env.authSvc.Register(ctx, authReq("p12_xuser_a"))
		if err != nil {
			t.Fatalf("register A: %v", err)
		}
		userB, err := env.authSvc.Register(ctx, authReq("p12_xuser_b"))
		if err != nil {
			t.Fatalf("register B: %v", err)
		}
		sharedVaultID := "v_shared_" + userA.User.ID[4:14]

		start := make(chan struct{})
		var (
			errA, errB error
			wg         sync.WaitGroup
		)
		wg.Add(2)
		go func() {
			defer wg.Done()
			<-start
			_, errA = env.syncSvc.PutHeader(ctx, userA.User.ID, config.PlanFree, sharedVaultID, VaultHeaderRequest{
				WrappedVMKPassphrase: "userA", KeyCheck: "kA",
			})
		}()
		go func() {
			defer wg.Done()
			<-start
			_, errB = env.syncSvc.PutHeader(ctx, userB.User.ID, config.PlanFree, sharedVaultID, VaultHeaderRequest{
				WrappedVMKPassphrase: "userB", KeyCheck: "kB",
			})
		}()
		close(start)
		wg.Wait()

		switch {
		case errA == nil && errors.Is(errB, ErrVaultForbidden):
		case errB == nil && errors.Is(errA, ErrVaultForbidden):
		default:
			t.Fatalf("cross-user PutHeader race: errA=%v errB=%v (want one nil and one ErrVaultForbidden)", errA, errB)
		}
	})
}

func authReq(tag string) auth.RegisterRequest {
	suffix, _ := randomHexID("")
	return auth.RegisterRequest{
		Email:    fmt.Sprintf("%s-%s@example.test", tag, suffix),
		Password: "strong-password-123",
	}
}

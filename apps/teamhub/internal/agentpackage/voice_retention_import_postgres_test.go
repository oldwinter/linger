package agentpackage

import (
	"sync"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voice"
)

// TestR5ImportVoiceSettingsPreservesForeverRetentionUnderConcurrencyPostgres
// verifies [P1-3]: workspace package import (importVoiceSettings) serializes on
// the per-(tenant, account) audio_retention_policy advisory lock and uses
// UpsertVoiceSettingsPreservingRetention so a user switching retention to
// "forever" can NEVER be overwritten back to a stale short retention policy.
func TestR5ImportVoiceSettingsPreservesForeverRetentionUnderConcurrencyPostgres(t *testing.T) {
	pool := setupIsolatedMigratedPool(t)
	ctx := t.Context()

	const (
		tenantID  = "tenant_r5_p1_3"
		accountID = "acc_r5_p1_3"
	)
	if _, err := pool.Exec(ctx, `INSERT INTO accounts(id, email, password_hash) VALUES ($1, 'r5@example.test', 'hash')`, accountID); err != nil {
		t.Fatalf("seed account: %v", err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO voice_settings(
			account_id, tenant_id, speech_provider, language, audio_retention_policy,
			custom_vocabulary, spoken_languages
		) VALUES ($1, $2, 'cloud', 'en', '1d', '["LingerX"]'::jsonb, '["en","zh"]'::jsonb)
	`, accountID, tenantID); err != nil {
		t.Fatalf("seed voice_settings: %v", err)
	}

	pkgSvc := &Service{pool: pool}
	voiceSvc := voice.New(voice.Deps{Pool: pool})
	queries := store.New(pool)

	// 1. Hold the advisory lock inside a transaction switching retention '1d' -> 'forever'
	// while importVoiceSettings starts concurrently; importVoiceSettings MUST block until
	// the switch commits and MUST preserve 'forever' without overwriting it back to '1d'.
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatalf("begin tx: %v", err)
	}
	txQ := store.New(tx)
	if err := txQ.AcquireAdvisoryTransactionLock(ctx, "voice_audio_retention_policy:"+tenantID+":"+accountID); err != nil {
		_ = tx.Rollback(ctx)
		t.Fatalf("acquire lock: %v", err)
	}

	var importAction string
	var importErr error
	importDone := make(chan struct{})
	go func() {
		defer close(importDone)
		importAction, _, importErr = pkgSvc.importVoiceSettings(ctx, queries, accountID, tenantID, WorkspaceVoiceSettings{
			SpeechProvider:        "cloud",
			Language:              "ja",
			SilenceTimeoutSeconds: 20,
			TTSEngine:             "local",
			TTSSpeed:              1.25,
			TTSVolume:             85,
			TTSCoexistPolicy:      "yield_to_llm",
		}, "", WorkspaceMergeReplace)
	}()

	// Switch retention to 'forever' while holding the lock, then commit.
	if _, err := tx.Exec(ctx, `
		UPDATE voice_settings SET audio_retention_policy = 'forever'
		WHERE account_id = $1 AND tenant_id = $2
	`, accountID, tenantID); err != nil {
		_ = tx.Rollback(ctx)
		t.Fatalf("update retention to forever: %v", err)
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatalf("commit forever switch: %v", err)
	}

	<-importDone
	if importErr != nil || importAction != "replaced" {
		t.Fatalf("importVoiceSettings = (%q, %v), want ('replaced', nil)", importAction, importErr)
	}

	got, err := queries.GetVoiceSettings(ctx, store.GetVoiceSettingsParams{AccountID: accountID, TenantID: tenantID})
	if err != nil {
		t.Fatalf("GetVoiceSettings after import: %v", err)
	}
	if got.AudioRetentionPolicy != voice.AudioRetentionForever {
		t.Fatalf("P1-3 VIOLATION: importVoiceSettings reverted audio_retention_policy to %q, want %q", got.AudioRetentionPolicy, voice.AudioRetentionForever)
	}
	if got.Language != "ja" || string(got.CustomVocabulary) != `["LingerX"]` {
		t.Fatalf("expected imported language='ja' and preserved custom_vocabulary, got lang=%q vocab=%s", got.Language, string(got.CustomVocabulary))
	}

	// 2. Concurrent race stress: reset to '1d', then race voice.UpdateVoiceSettings('forever')
	// against multiple parallel importVoiceSettings(replace) calls -> final policy MUST be 'forever'!
	for range 10 {
		if _, err := pool.Exec(ctx, `
			UPDATE voice_settings SET audio_retention_policy = '1d'
			WHERE account_id = $1 AND tenant_id = $2
		`, accountID, tenantID); err != nil {
			t.Fatal(err)
		}
		forever := voice.AudioRetentionForever
		start := make(chan struct{})
		var wg sync.WaitGroup
		var voiceErr, impErr1, impErr2 error
		wg.Add(3)
		go func() {
			defer wg.Done()
			<-start
			_, voiceErr = voiceSvc.UpdateVoiceSettings(ctx, accountID, tenantID, voice.SettingsUpdate{
				AudioRetentionPolicy: &forever,
			})
		}()
		go func() {
			defer wg.Done()
			<-start
			_, _, impErr1 = pkgSvc.importVoiceSettings(ctx, queries, accountID, tenantID, WorkspaceVoiceSettings{
				SpeechProvider: "cloud", Language: "en", SilenceTimeoutSeconds: 15, TTSEngine: "local", TTSSpeed: 1.0, TTSVolume: 100, TTSCoexistPolicy: "yield_to_llm",
			}, "", WorkspaceMergeReplace)
		}()
		go func() {
			defer wg.Done()
			<-start
			_, _, impErr2 = pkgSvc.importVoiceSettings(ctx, queries, accountID, tenantID, WorkspaceVoiceSettings{
				SpeechProvider: "cloud", Language: "fr", SilenceTimeoutSeconds: 18, TTSEngine: "local", TTSSpeed: 1.1, TTSVolume: 90, TTSCoexistPolicy: "yield_to_llm",
			}, "", WorkspaceMergeReplace)
		}()
		close(start)
		wg.Wait()
		if voiceErr != nil || impErr1 != nil || impErr2 != nil {
			t.Fatalf("concurrent race error: voice=%v imp1=%v imp2=%v", voiceErr, impErr1, impErr2)
		}
		after, err := queries.GetVoiceSettings(ctx, store.GetVoiceSettingsParams{AccountID: accountID, TenantID: tenantID})
		if err != nil {
			t.Fatal(err)
		}
		if after.AudioRetentionPolicy != voice.AudioRetentionForever {
			t.Fatalf("P1-3 RACE VIOLATION: concurrent import reverted 'forever' back to %q", after.AudioRetentionPolicy)
		}
	}

	// 3. Fresh account with no existing voice_settings row defaults strictly to 'forever'.
	const freshAcc = "acc_r5_p1_3_fresh"
	if _, err := pool.Exec(ctx, `INSERT INTO accounts(id, email, password_hash) VALUES ($1, 'fresh@example.test', 'hash')`, freshAcc); err != nil {
		t.Fatal(err)
	}
	if action, _, err := pkgSvc.importVoiceSettings(ctx, queries, freshAcc, tenantID, WorkspaceVoiceSettings{
		SpeechProvider: "cloud", Language: "en", TTSEngine: "local", TTSCoexistPolicy: "yield_to_llm",
	}, "", WorkspaceMergeReplace); err != nil || action != "imported" {
		t.Fatalf("fresh importVoiceSettings = (%q, %v), want ('imported', nil)", action, err)
	}
	freshRow, err := queries.GetVoiceSettings(ctx, store.GetVoiceSettingsParams{AccountID: freshAcc, TenantID: tenantID})
	if err != nil || freshRow.AudioRetentionPolicy != voice.AudioRetentionForever {
		t.Fatalf("fresh row expected audio_retention_policy='forever', got %+v err=%v", freshRow, err)
	}
}

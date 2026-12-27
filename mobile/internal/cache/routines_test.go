package cache

import (
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"

	"github.com/oldwinter/linger/mobile/internal/api"
)

func TestRoutineIndexesAndIsolation(t *testing.T) {
	t.Parallel()
	for _, driver := range []string{"memory", "sqlite"} {
		t.Run(driver, func(t *testing.T) {
			ctx := t.Context()
			path := ":memory:"
			if driver == "sqlite" {
				path = filepath.Join(t.TempDir(), "host.sqlite")
			}
			store, err := Open(ctx, path)
			if err != nil {
				t.Fatal(err)
			}
			defer store.Close()
			store.SetEmbedder("test", func(string) []float32 { return []float32{1, 0} })
			pages := RoutinePages{
				"a": {{ID: "shared", RoomID: "a", Name: "older"}, {ID: "gone", RoomID: "a", Name: "revoked"}},
				"b": {{ID: "shared", RoomID: "a", Name: "retained", Revision: 2}},
			}
			syncPages := func() {
				t.Helper()
				if err := store.SyncRoutines(ctx, "tenant", pages, pages.Visible()); err != nil {
					t.Fatal(err)
				}
			}
			syncPages()
			if stats, err := store.Stats(ctx); err != nil || stats.Embeddings != 2 {
				t.Fatalf("initial embeddings: %d, %v", stats.Embeddings, err)
			}
			delete(pages, "a")
			syncPages()
			hits, err := store.VectorSearch(ctx, []float32{1, 0}, 10)
			if err != nil || len(hits) != 1 || hits[0].Title != "retained" {
				t.Fatalf("vector hits=%v err=%v", hits, err)
			}
			if hits, err := store.Search(ctx, "revoked", 10); err != nil || len(hits) != 0 {
				t.Fatalf("stale FTS hits=%v err=%v", hits, err)
			}
			if err := store.Clear(ctx); err != nil {
				t.Fatal(err)
			}
			if pages, err := store.RoutinePages(ctx, "tenant"); err != nil || len(pages) != 0 {
				t.Fatalf("retained source pages after clear: %v %v", pages, err)
			}
		})
	}
}

func TestRoutineMigrationAndRollback(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	path := filepath.Join(t.TempDir(), "host.sqlite")
	store, err := Open(ctx, path)
	if err != nil {
		t.Fatal(err)
	}
	if err := store.UpsertRooms(ctx, []api.RoomListItem{{ID: "room", TenantID: "tenant"}}); err != nil {
		t.Fatal(err)
	}
	if err := store.db.Transaction(ctx, []Statement{
		{SQL: "DELETE FROM schema_migrations WHERE version=4"},
		{SQL: "DROP TABLE routine_pages"},
		{SQL: `INSERT INTO routines VALUES ('old','room','legacy','',1,'{"id":"old","room_id":"room","name":"legacy"}','')`},
	}); err != nil {
		t.Fatal(err)
	}
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}
	store, err = Open(ctx, path)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	check := func() {
		t.Helper()
		pages, err := store.RoutinePages(ctx, "tenant")
		if err != nil || len(pages["room"]) != 1 || pages["room"][0].ID != "old" {
			t.Fatalf("missing migrated page: %v %v", pages, err)
		}
	}
	check()
	if err := store.db.Execute(ctx, `CREATE TRIGGER fail_delete BEFORE DELETE ON routines BEGIN SELECT RAISE(ABORT,'test'); END`); err != nil {
		t.Fatal(err)
	}
	if err := store.SyncRoutines(ctx, "tenant", RoutinePages{}, nil); err == nil {
		t.Fatal("expected transaction failure")
	}
	check()
}

// Older clients could update a routine's payload and search entries without
// updating its room_id column. Never move such a row into either tenant.
func TestRoutineMigrationRejectsConflictingSources(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	store, err := Open(ctx, filepath.Join(t.TempDir(), "v3.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	if err := store.UpsertRooms(ctx, []api.RoomListItem{{ID: "a", TenantID: "one"}, {ID: "b", TenantID: "two"}}); err != nil {
		t.Fatal(err)
	}
	store.SetEmbedder("fixture", func(string) []float32 { return []float32{1, 0} })
	pages := RoutinePages{
		"a": {{ID: "first", RoomID: "a", Name: "alpha"}},
		"b": {{ID: "second", RoomID: "b", Name: "bravo"}, {ID: "conflict", RoomID: "b", Name: "otherteam"}},
	}
	if err := store.SyncRoutines(ctx, "fixture", pages, pages.Visible()); err != nil {
		t.Fatal(err)
	}
	if err := store.db.Transaction(ctx, []Statement{
		{SQL: "DELETE FROM schema_migrations WHERE version=4"},
		{SQL: "DROP TABLE routine_pages"},
		{SQL: "UPDATE routines SET room_id='a' WHERE routine_id='conflict'"},
		{SQL: `CREATE TRIGGER reject_v4 BEFORE INSERT ON schema_migrations WHEN NEW.version=4
			BEGIN SELECT RAISE(ABORT,'reject migration'); END`},
	}); err != nil {
		t.Fatal(err)
	}
	check := func(n, conflicting int) {
		t.Helper()
		stats, err := store.Stats(ctx)
		if err != nil || stats.Routines != int64(n) || stats.Embeddings != int64(n) {
			t.Errorf("expected %d routine rows and embeddings, got %+v, %v", n, stats, err)
		}
		hits, err := store.Search(ctx, "otherteam", 10)
		if err != nil || len(hits) != conflicting {
			t.Errorf("conflicting index entries=%d err=%v", len(hits), err)
		}
	}
	if err := store.migrate(ctx); err == nil {
		t.Fatal("expected v4 migration rollback")
	}
	check(3, 1)
	if err := store.db.Execute(ctx, "DROP TRIGGER reject_v4"); err != nil {
		t.Fatal(err)
	}
	if err := store.migrate(ctx); err != nil {
		t.Fatal(err)
	}
	check(2, 0)
	for _, term := range []string{"alpha", "bravo"} {
		hits, err := store.Search(ctx, term, 10)
		if err != nil || len(hits) != 1 {
			t.Errorf("valid index missing for %q: %v %v", term, hits, err)
		}
	}
	for tenant, want := range map[string]string{"one": "first", "two": "second"} {
		saved, err := store.RoutinePages(ctx, tenant)
		rows := saved.Visible()
		if err != nil || len(rows) != 1 || rows[0].ID != want {
			t.Errorf("tenant=%s rows=%v err=%v", tenant, rows, err)
		}
	}
}

func TestSyncRoutinesSanitizesSensitiveCadenceBeforeSQLiteWrite(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	path := filepath.Join(t.TempDir(), "host.sqlite")
	store, err := Open(ctx, path)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()

	rawWebhookID := "wh_0123456789abcdef0123456789abcdef"
	rawIngestPath := "/hooks/v1/wh_9999888877776666"
	rawSecretToken := "whsec_supersecretvalue12345"
	suggWebhook := rawWebhookID
	origCadence := json.RawMessage(`{
		"kind":"event_listener",
		"timezone":"UTC",
		"event_rules":[
			{"source":"webhook","event":"call","webhook_id":"` + rawWebhookID + `","contains":"alert ` + rawSecretToken + ` ` + rawIngestPath + `","big_id":9007199254740993}
		]
	}`)
	origPrevCadence := json.RawMessage(`{"kind":"once_wait","timezone":"UTC","wait_event_source":"webhook","wait_event_key":"` + rawWebhookID + `"}`)

	rt := api.Routine{
		ID:                          "rt_secret_cache",
		RoomID:                      "room_1",
		Name:                        "Deploy webhook listener",
		Instruction:                 "Handle webhook",
		Enabled:                     true,
		Revision:                    2,
		Cadence:                     origCadence,
		EventUpgradePreviousCadence: origPrevCadence,
		EventUpgradeSuggestion: &api.RoutineEventUpgradeSuggestion{
			WaitEventSource: "webhook",
			WaitEventKey:    rawWebhookID,
			MatchedTarget:   rawIngestPath,
			RecommendedEventRule: api.RoutineEventUpgradeRuleDescriptor{
				Source:    "webhook",
				Event:     "call",
				WebhookID: &suggWebhook,
			},
		},
	}

	pages := RoutinePages{"room_1": {rt}}
	if err := store.SyncRoutines(ctx, "ten_1", pages, pages.Visible()); err != nil {
		t.Fatalf("SyncRoutines: %v", err)
	}

	// Caller's in-memory routine must NOT be mutated by deep-copy sanitization.
	if !strings.Contains(string(rt.Cadence), rawWebhookID) {
		t.Fatalf("expected caller Cadence preserved untouched, got %s", string(rt.Cadence))
	}

	// Verify BOTH SQLite tables (`routine_pages` and `routines`) contain ZERO raw wh_ IDs or secrets.
	for _, tableQuery := range []struct {
		name string
		sql  string
	}{
		{name: "routine_pages", sql: `SELECT payload_json FROM routine_pages`},
		{name: "routines", sql: `SELECT payload_json FROM routines`},
	} {
		rows, err := store.db.Query(ctx, tableQuery.sql)
		if err != nil {
			t.Fatalf("query %s: %v", tableQuery.name, err)
		}
		if len(rows.Values) == 0 {
			t.Fatalf("expected persisted rows in %s", tableQuery.name)
		}
		for _, row := range rows.Values {
			payload := row[0].(string)
			for _, forbidden := range []string{rawWebhookID, "wh_0123456789", rawIngestPath, rawSecretToken} {
				if strings.Contains(payload, forbidden) {
					t.Fatalf("table %s persisted forbidden secret %q in %s", tableQuery.name, forbidden, payload)
				}
			}
			if !strings.Contains(payload, `"big_id":9007199254740993`) {
				t.Fatalf("table %s lost 64-bit int precision in %s", tableQuery.name, payload)
			}
		}
	}
}

func TestF02FailClosedOpaqueWaitKeysAndAllTeamHubTokenFamilies(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	path := filepath.Join(t.TempDir(), "cache-f02.db")
	store, err := Open(ctx, path)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()

	// Synthetic per-family tokens mirroring apps/teamhub/internal/agentruntimestate/redact.go
	// and apps/teamhub/internal/webhook/filter.go.
	tokenFamilies := []struct {
		family string
		token  string
	}{
		{"slack_app_lower", "xapp-1-a0123456789-0123456789abcdef"},
		{"slack_app_mixed", "XApp-2-A0987654321-AbCdEf0123456789"},
		{"slack_xoxe", "xoxe-1-abcd1234567890"},
		{"slack_xoxc", "xoxc-9876543210-abcdef"},
		{"teamhub_agent", "th_agent_abcdef1234567890"},
		{"teamhub_pat_mixed", "Th_Pat_XyZ1234567890abc"},
		{"teamhub_sess", "th_sess_0123456789abcdef"},
		{"google_api_key", "AIzaSyDummySyntheticKey1234567890abc"},
		{"jwt_token", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.sig123456"},
		{"bearer_hyphen", "Bearer-opaque-synthetic-9988"},
		{"bearer_space", "Bearer syntheticBearerToken123456"},
		{"basic_cred", "Basic dXNlcjpwYXNz"},
		{"github_pat", "github_pat_synthetic123456"},
		{"openai_sk", "sk-proj-synthetic123456789"},
		{"stripe_rk", "rk_live_synthetic123456"},
		{"aws_temp", "ASIAIOSFODNN7EXAMPLE"},
		{"webhook_id", "wh_0123456789abcdef0123456789abcdef"},
		{"webhook_sec", "whsec_syntheticsecret12345"},
		{"ingest_path", "/hooks/v1/wh_1122334455667788"},
	}

	opaqueChannelKey := "opaque-private-channel-key-42"
	prevChannelKey := "xapp-1-a0123456789-0123456789abcdef"
	suggChannelKey := "th_pat_9876543210abcdef"

	var routines []api.Routine
	// 1. Channel wait with opaque key in current, Slack app-token in previous, TeamHub token in suggestion.
	channelWait := api.Routine{
		ID:                          "rt_channel_wait_opaque",
		RoomID:                      "room_1",
		Name:                        "Wait channel",
		Instruction:                 "Watch channel",
		Enabled:                     true,
		Revision:                    1,
		Cadence:                     json.RawMessage(`{"kind":"once_wait","timezone":"UTC","run_at":"2026-12-20T09:00:00Z","wait_event_source":"channel","wait_event_key":"` + opaqueChannelKey + `"}`),
		EventUpgradePreviousCadence: json.RawMessage(`{"kind":"once_wait","timezone":"UTC","run_at":"2026-12-20T09:00:00Z","wait_event_source":"channel","wait_event_key":"` + prevChannelKey + `"}`),
		EventUpgradeSuggestion: &api.RoutineEventUpgradeSuggestion{
			WaitEventSource: "channel",
			WaitEventKey:    suggChannelKey,
			MatchedTarget:   suggChannelKey,
			RecommendedEventRule: api.RoutineEventUpgradeRuleDescriptor{
				Source: "slack",
				Event:  "message",
				In:     []string{"ops", prevChannelKey},
			},
		},
	}
	routines = append(routines, channelWait)

	// 2. Canonical public GitHub PR wait remains readable, while opaque GitHub wait fails closed.
	githubPublic := api.Routine{
		ID:          "rt_github_public",
		RoomID:      "room_1",
		Name:        "Wait PR",
		Instruction: "Watch PR",
		Enabled:     true,
		Revision:    1,
		Cadence:     json.RawMessage(`{"kind":"once_wait","timezone":"UTC","run_at":"2026-12-20T09:00:00Z","wait_event_source":"github","wait_event_key":"oldwinter/linger#1245"}`),
	}
	routines = append(routines, githubPublic)

	// 3. One routine per token family across retained text fields + channel wait_event_key.
	for i, tc := range tokenFamilies {
		detail := "detail " + tc.token
		errText := "err " + tc.token
		precheck := "echo " + tc.token
		routines = append(routines, api.Routine{
			ID:              "rt_fam_" + tc.family,
			RoomID:          "room_1",
			Name:            "Routine " + tc.family,
			Instruction:     "Handle " + tc.token,
			Enabled:         true,
			Revision:        int64(i + 1),
			PrecheckCommand: &precheck,
			LastFireDetail:  &detail,
			LastFireError:   &errText,
			Cadence:         json.RawMessage(`{"kind":"once_wait","timezone":"UTC","run_at":"2026-12-20T09:00:00Z","wait_event_source":"channel","wait_event_key":"` + tc.token + `"}`),
			WebhookProvisioning: []api.RoutineWebhookProvisioningSummary{{
				Provider: "github",
				Target:   "org/repo",
				Status:   "manual_required",
				Hint:     "hint " + tc.token,
			}},
		})
	}

	pages := RoutinePages{"room_1": routines}
	if err := store.SyncRoutines(ctx, "ten_1", pages, pages.Visible()); err != nil {
		t.Fatalf("SyncRoutines: %v", err)
	}

	// Live owner objects in memory MUST stay completely untouched.
	if !strings.Contains(string(routines[0].Cadence), opaqueChannelKey) {
		t.Fatalf("caller channelWait Cadence mutated: %s", string(routines[0].Cadence))
	}
	if !strings.Contains(string(routines[0].EventUpgradePreviousCadence), prevChannelKey) {
		t.Fatalf("caller channelWait previous cadence mutated: %s", string(routines[0].EventUpgradePreviousCadence))
	}
	if routines[0].EventUpgradeSuggestion.WaitEventKey != suggChannelKey {
		t.Fatalf("caller suggestion WaitEventKey mutated: %q", routines[0].EventUpgradeSuggestion.WaitEventKey)
	}
	for i, tc := range tokenFamilies {
		rt := routines[i+2]
		if !strings.Contains(string(rt.Cadence), tc.token) || !strings.Contains(rt.Instruction, tc.token) {
			t.Fatalf("caller live owner object for %s mutated: cadence=%s instr=%q", tc.family, string(rt.Cadence), rt.Instruction)
		}
	}

	// Inspect BOTH SQLite tables (`routine_pages.payload_json` and `routines.payload_json`).
	for _, tableQuery := range []struct {
		name string
		sql  string
	}{
		{name: "routine_pages", sql: `SELECT payload_json FROM routine_pages`},
		{name: "routines", sql: `SELECT payload_json FROM routines`},
	} {
		rows, err := store.db.Query(ctx, tableQuery.sql)
		if err != nil {
			t.Fatalf("query %s: %v", tableQuery.name, err)
		}
		if len(rows.Values) == 0 {
			t.Fatalf("expected persisted rows in %s", tableQuery.name)
		}
		var allPayloads strings.Builder
		for _, row := range rows.Values {
			payload := row[0].(string)
			allPayloads.WriteString(payload)
			allPayloads.WriteByte('\n')
			for _, forbidden := range []string{opaqueChannelKey, prevChannelKey, suggChannelKey} {
				if strings.Contains(payload, forbidden) {
					t.Fatalf("table %s leaked opaque wait key %q in %s", tableQuery.name, forbidden, payload)
				}
			}
			for _, tc := range tokenFamilies {
				if strings.Contains(payload, tc.token) {
					t.Fatalf("table %s leaked token family %s (%q) in %s", tableQuery.name, tc.family, tc.token, payload)
				}
			}
		}
		if !strings.Contains(allPayloads.String(), "oldwinter/linger#1245") {
			t.Fatalf("table %s unexpectedly redacted canonical public GitHub PR wait key", tableQuery.name)
		}
	}
}

func TestR301SanitizesMirroredWaitKeyInAdvisorSuggestions(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	path := filepath.Join(t.TempDir(), "cache-r301.db")
	store, err := Open(ctx, path)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()

	webhookWaitKey := "hook:deploy-alerts"
	webhookSubject := webhookWaitKey
	channelWaitKey := "ops-private-chan"
	channelSubject := channelWaitKey
	githubPRKey := "oldwinter/linger#42"
	githubSubject := githubPRKey

	routines := []api.Routine{
		{
			// Exact TeamHub advisor shape (advisor.go:610-638, advisor_test.go:96-114).
			ID:          "rt_r301_webhook",
			RoomID:      "room_1",
			Name:        "Poll Deploy Alerts",
			Instruction: "Check Deploy Alerts webhook deliveries",
			Enabled:     true,
			Revision:    1,
			EventUpgradeSuggestion: &api.RoutineEventUpgradeSuggestion{
				ReasonCode:              "webhook_source_polling",
				SourceKind:              "webhook",
				SourceLabel:             "Webhook: Deploy Alerts",
				MatchedTarget:           "Deploy Alerts",
				WaitEventSource:         "webhook",
				WaitEventKey:            webhookWaitKey,
				WaitEventKinds:          []string{"webhook.received"},
				EstimatedDailyRunsSaved: 48,
				RecommendedEventRule: api.RoutineEventUpgradeRuleDescriptor{
					Source:  "webhook",
					Event:   "call",
					Subject: &webhookSubject,
					In:      []string{webhookWaitKey, "Deploy Alerts"},
				},
			},
		},
		{
			// Exact TeamHub channel advisor shape (advisor.go:738-753, 790-805) with ordinary opaque key.
			ID:          "rt_r301_channel",
			RoomID:      "room_1",
			Name:        "Poll Private Channel",
			Instruction: "Check channel messages",
			Enabled:     true,
			Revision:    2,
			EventUpgradeSuggestion: &api.RoutineEventUpgradeSuggestion{
				ReasonCode:              "connected_channel_poller",
				SourceKind:              "channel",
				SourceLabel:             "Ops-private-chan",
				MatchedTarget:           channelWaitKey,
				WaitEventSource:         "channel",
				WaitEventKey:            channelWaitKey,
				WaitEventKinds:          []string{"message"},
				EstimatedDailyRunsSaved: 72,
				RecommendedEventRule: api.RoutineEventUpgradeRuleDescriptor{
					Source:  "channel",
					Event:   "message",
					Subject: &channelSubject,
					In:      []string{channelWaitKey, "public-updates"},
				},
			},
		},
		{
			// Canonical public GitHub PR suggestion must remain readable.
			ID:          "rt_r301_github_pr",
			RoomID:      "room_1",
			Name:        "Watch PR 42",
			Instruction: "Watch PR",
			Enabled:     true,
			Revision:    3,
			EventUpgradeSuggestion: &api.RoutineEventUpgradeSuggestion{
				ReasonCode:      "github_pr_polling",
				SourceKind:      "github",
				SourceLabel:     "GitHub",
				MatchedTarget:   githubPRKey,
				WaitEventSource: "github",
				WaitEventKey:    githubPRKey,
				RecommendedEventRule: api.RoutineEventUpgradeRuleDescriptor{
					Source:  "github",
					Event:   "review_requested",
					Subject: &githubSubject,
				},
			},
		},
	}

	pages := RoutinePages{"room_1": routines}
	if err := store.SyncRoutines(ctx, "ten_1", pages, pages.Visible()); err != nil {
		t.Fatalf("SyncRoutines: %v", err)
	}

	// Caller-owned suggestion subjects and slices MUST remain completely unmutated in memory.
	if *routines[0].EventUpgradeSuggestion.RecommendedEventRule.Subject != webhookWaitKey {
		t.Fatalf("caller webhook suggestion subject mutated: %q", *routines[0].EventUpgradeSuggestion.RecommendedEventRule.Subject)
	}
	if routines[0].EventUpgradeSuggestion.RecommendedEventRule.In[0] != webhookWaitKey {
		t.Fatalf("caller webhook suggestion In mutated: %v", routines[0].EventUpgradeSuggestion.RecommendedEventRule.In)
	}
	if *routines[1].EventUpgradeSuggestion.RecommendedEventRule.Subject != channelWaitKey {
		t.Fatalf("caller channel suggestion subject mutated: %q", *routines[1].EventUpgradeSuggestion.RecommendedEventRule.Subject)
	}
	if routines[1].EventUpgradeSuggestion.MatchedTarget != channelWaitKey {
		t.Fatalf("caller channel suggestion MatchedTarget mutated: %q", routines[1].EventUpgradeSuggestion.MatchedTarget)
	}

	for _, tableQuery := range []struct {
		name string
		sql  string
	}{
		{name: "routine_pages", sql: `SELECT payload_json FROM routine_pages`},
		{name: "routines", sql: `SELECT payload_json FROM routines`},
	} {
		rows, err := store.db.Query(ctx, tableQuery.sql)
		if err != nil {
			t.Fatalf("query %s: %v", tableQuery.name, err)
		}
		if len(rows.Values) == 0 {
			t.Fatalf("expected persisted rows in %s", tableQuery.name)
		}
		var all strings.Builder
		for _, row := range rows.Values {
			payload := row[0].(string)
			all.WriteString(payload)
			all.WriteByte('\n')
			for _, forbidden := range []string{webhookWaitKey, channelWaitKey, "Ops-private-chan"} {
				if strings.Contains(strings.ToLower(payload), strings.ToLower(forbidden)) {
					t.Fatalf("table %s leaked mirrored opaque suggestion key %q in %s", tableQuery.name, forbidden, payload)
				}
			}
		}
		if !strings.Contains(all.String(), githubPRKey) {
			t.Fatalf("table %s unexpectedly redacted canonical GitHub PR suggestion subject", tableQuery.name)
		}
	}
}

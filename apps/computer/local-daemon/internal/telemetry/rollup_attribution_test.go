package telemetry

import (
	"path/filepath"
	"testing"
	"time"

	sdb "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/sqlitedb"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func TestRollupSeparatesEnginesSharingAModelName(t *testing.T) {
	t.Parallel()
	const model = "shared-model"
	now := time.Date(2026, 12, 26, 1, 0, 0, 0, time.UTC)
	for _, tc := range []struct {
		name, engine, client, want    string
		catalogAtWrite, catalogAtRead bool
	}{
		{"provider with local alias", "openai", "", "openai", true, true},
		{"client with local alias", "", "Codex", "codex", true, true},
		{"proxy and local", "proxy", "", "proxy", false, false},
		{"alias installed after proxy request", "", "", "proxy", false, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			hasCatalog := tc.catalogAtWrite
			collector := NewCollector(Options{
				Now:            func() time.Time { return now },
				PerfRollupPath: filepath.Join(t.TempDir(), "rollup.sqlite"),
				SnapshotLocalModels: func() *wire.LocalModelsSnapshot {
					if !hasCatalog {
						return nil
					}
					return &wire.LocalModelsSnapshot{Available: true, Models: []wire.LocalModel{
						{ID: "local-copy", Name: model, Engine: "omlx"},
					}}
				},
			})
			defer collector.Close()
			collector.Tracker().RecordModelResponseDetail(ModelResponseRecord{
				ID: "remote", ModelID: model, Engine: tc.engine, Client: tc.client,
				CompletedAt: now, PromptTokens: 17,
			})
			collector.Tracker().RecordModelResponseDetail(ModelResponseRecord{
				ID: "local", ModelID: model, Engine: "omlx",
				CompletedAt: now, PromptTokens: 23,
			})
			hasCatalog = tc.catalogAtRead
			summary, err := collector.PerfRollupSummary(7)
			if err != nil {
				t.Fatal(err)
			}
			tokens := map[string]int64{}
			for _, row := range summary.Models {
				tokens[row.Engine] = row.PromptTokens
			}
			if len(summary.Models) != 2 || tokens[tc.want] != 17 || tokens["omlx"] != 23 {
				t.Fatalf("expected 17 tokens on %s and 23 on omlx, got %v", tc.want, tokens)
			}
		})
	}
}

func TestRollupLegacyLocalDefaultFoldingWithoutSnapshot(t *testing.T) {
	t.Parallel()
	const model = "local-model"
	now := time.Date(2026, 12, 26, 1, 0, 0, 0, time.UTC)
	legacyDay := now.AddDate(0, 0, -1).Format("2006-01-02")

	for _, tc := range []struct {
		name         string
		storedEngine string
		wantFold     bool
	}{
		{name: "legacy other folds into omlx", storedEngine: "other", wantFold: true},
		{name: "legacy trimmed uppercase other folds into omlx", storedEngine: " OTHER ", wantFold: true},
		{name: "legacy empty folds into omlx", storedEngine: "", wantFold: true},
		{name: "legacy local folds into omlx", storedEngine: "local", wantFold: true},
		{name: "persisted proxy stays separate", storedEngine: "proxy", wantFold: false},
		{name: "generic cloud stays separate", storedEngine: "cloud", wantFold: false},
		{name: "malformed engine stays separate", storedEngine: "weird!!/bad", wantFold: false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			dbPath := filepath.Join(t.TempDir(), "rollup.sqlite")

			seedStore, err := OpenPerfRollupStore(dbPath, func() time.Time { return now })
			if err != nil {
				t.Fatalf("OpenPerfRollupStore: %v", err)
			}
			if err := seedStore.Close(); err != nil {
				t.Fatalf("seedStore.Close: %v", err)
			}

			rawDB, err := sdb.Open(dbPath)
			if err != nil {
				t.Fatalf("sdb.Open: %v", err)
			}
			if _, err := rawDB.Exec(`
INSERT INTO model_perf_daily (
	model_id, engine, day, request_count, prompt_tokens, updated_at_ms
) VALUES (?, ?, ?, 1, 100, ?)
`, model, tc.storedEngine, legacyDay, now.AddDate(0, 0, -1).UnixMilli()); err != nil {
				_ = rawDB.Close()
				t.Fatalf("insert legacy row: %v", err)
			}
			if err := rawDB.Close(); err != nil {
				t.Fatalf("rawDB.Close: %v", err)
			}

			collector := NewCollector(Options{
				Now:                 func() time.Time { return now },
				PerfRollupPath:      dbPath,
				SnapshotLocalModels: func() *wire.LocalModelsSnapshot { return nil },
			})
			defer collector.Close()

			collector.Tracker().RecordModelResponseDetail(ModelResponseRecord{
				ID:           "post-upgrade",
				ModelID:      model,
				Engine:       "omlx",
				CompletedAt:  now,
				PromptTokens: 50,
			})

			summary, err := collector.PerfRollupSummary(7)
			if err != nil {
				t.Fatalf("PerfRollupSummary: %v", err)
			}

			if tc.wantFold {
				if len(summary.Models) != 1 {
					t.Fatalf("expected 1 folded row, got %d: %+v", len(summary.Models), summary.Models)
				}
				got := summary.Models[0]
				if got.ModelID != model || got.Engine != "omlx" || got.RequestCount != 2 || got.PromptTokens != 150 {
					t.Fatalf("got %+v, want model=%s engine=omlx req=2 prompt_tokens=150", got, model)
				}
				return
			}

			tokens := map[string]int64{}
			reqs := map[string]int64{}
			for _, row := range summary.Models {
				if row.ModelID != model {
					t.Fatalf("unexpected model_id %q in %+v", row.ModelID, row)
				}
				tokens[row.Engine] = row.PromptTokens
				reqs[row.Engine] = row.RequestCount
			}
			if len(summary.Models) != 2 || tokens["proxy"] != 100 || tokens["omlx"] != 50 || reqs["proxy"] != 1 || reqs["omlx"] != 1 {
				t.Fatalf("expected separate rows (proxy:100/1 and omlx:50/1), got %+v", summary.Models)
			}
		})
	}
}

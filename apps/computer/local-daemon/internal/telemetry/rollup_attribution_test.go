package telemetry

import (
	"path/filepath"
	"testing"
	"time"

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

package benchmark

import (
	"context"
	"encoding/json"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// PostgresStore is the narrow sqlc query surface required by PostgresRepository.
type PostgresStore interface {
	InsertLocalBenchmarkSubmission(ctx context.Context, arg store.InsertLocalBenchmarkSubmissionParams) error
	ListLocalBenchmarkSubmissions(ctx context.Context) ([]store.LocalBenchmarkSubmission, error)
}

// PostgresRepository persists anonymized local benchmark submissions in PostgreSQL via sqlc.
type PostgresRepository struct {
	queries PostgresStore
}

// NewPostgresRepository constructs a Repository backed by TeamHub's PostgreSQL sqlc store.
func NewPostgresRepository(queries PostgresStore) *PostgresRepository {
	return &PostgresRepository{queries: queries}
}

// Save inserts one validated benchmark submission record into PostgreSQL.
func (r *PostgresRepository) Save(ctx context.Context, record SubmissionRecord) error {
	badges := record.Badges
	if badges == nil {
		badges = []Badge{}
	}
	badgesJSON, err := json.Marshal(badges)
	if err != nil {
		return fmt.Errorf("marshal benchmark badges: %w", err)
	}
	submittedAt := record.SubmittedAt
	if submittedAt.IsZero() {
		submittedAt = time.Now().UTC()
	}
	return r.queries.InsertLocalBenchmarkSubmission(ctx, store.InsertLocalBenchmarkSubmissionParams{
		ID:                          record.ID,
		SubmittedAt:                 pgtype.Timestamptz{Time: submittedAt.UTC(), Valid: true},
		MeasuredAt:                  record.MeasuredAt,
		HardwareFingerprint:         record.HardwareFingerprint,
		HardwareClass:               string(record.HardwareClass),
		Architecture:                record.Architecture,
		Platform:                    record.Platform,
		Arch:                        record.Arch,
		GpuModel:                    record.GPUModel,
		NormalizedGpu:               record.NormalizedGPU,
		MemoryTotalGb:               int64(record.MemoryTotalGB),
		VramTotalGb:                 int64(record.VRAMTotalGB),
		ModelID:                     record.ModelID,
		Quant:                       record.Quant,
		Engine:                      record.Engine,
		ContextWindow:               int64(record.ContextWindow),
		Slots:                       int64(record.Slots),
		KvQuant:                     record.KVQuant,
		PrefillTokS:                 record.PrefillTokS,
		DecodeTokS:                  record.DecodeTokS,
		TtftMs:                      record.TTFTMs,
		BandwidthEfficiencyPct:      floatPtrToPg(record.BandwidthEfficiencyPct),
		TokSPerWatt:                 floatPtrToPg(record.ToksPerWatt),
		AveragePowerW:               floatPtrToPg(record.AveragePowerW),
		StabilityScore:              record.StabilityScore,
		ThroughputRetentionPct:      record.ThroughputRetentionPct,
		ThermalThrottled:            record.ThermalThrottled,
		JsonSchemaCompliancePct:     record.JSONSchemaCompliancePct,
		ToolCallFidelityPct:         record.ToolCallFidelityPct,
		LongContextDegradationRatio: record.LongContextDegradationRatio,
		AgentCompositeScore:         record.AgentCompositeScore,
		BottleneckKind:              record.BottleneckKind,
		IntegrityDigest:             record.IntegrityDigest,
		Badges:                      badgesJSON,
	})
}

// List loads all stored benchmark submission records from PostgreSQL.
func (r *PostgresRepository) List(ctx context.Context) ([]SubmissionRecord, error) {
	rows, err := r.queries.ListLocalBenchmarkSubmissions(ctx)
	if err != nil {
		return nil, fmt.Errorf("list local benchmark submissions: %w", err)
	}
	records := make([]SubmissionRecord, 0, len(rows))
	for _, row := range rows {
		var badges []Badge
		if len(row.Badges) > 0 {
			if err := json.Unmarshal(row.Badges, &badges); err != nil {
				return nil, fmt.Errorf("unmarshal benchmark badges for %s: %w", row.ID, err)
			}
		}
		if badges == nil {
			badges = []Badge{}
		}
		records = append(records, SubmissionRecord{
			ID:                          row.ID,
			SubmittedAt:                 row.SubmittedAt.Time.UTC(),
			MeasuredAt:                  row.MeasuredAt,
			HardwareFingerprint:         row.HardwareFingerprint,
			HardwareClass:               HardwareClass(row.HardwareClass),
			Architecture:                row.Architecture,
			Platform:                    row.Platform,
			Arch:                        row.Arch,
			GPUModel:                    row.GpuModel,
			NormalizedGPU:               row.NormalizedGpu,
			MemoryTotalGB:               uint64(max(0, row.MemoryTotalGb)),
			VRAMTotalGB:                 uint64(max(0, row.VramTotalGb)),
			ModelID:                     row.ModelID,
			Quant:                       row.Quant,
			Engine:                      row.Engine,
			ContextWindow:               uint64(max(0, row.ContextWindow)),
			Slots:                       uint64(max(0, row.Slots)),
			KVQuant:                     row.KvQuant,
			PrefillTokS:                 row.PrefillTokS,
			DecodeTokS:                  row.DecodeTokS,
			TTFTMs:                      row.TtftMs,
			BandwidthEfficiencyPct:      pgToFloatPtr(row.BandwidthEfficiencyPct),
			ToksPerWatt:                 pgToFloatPtr(row.TokSPerWatt),
			AveragePowerW:               pgToFloatPtr(row.AveragePowerW),
			StabilityScore:              row.StabilityScore,
			ThroughputRetentionPct:      row.ThroughputRetentionPct,
			ThermalThrottled:            row.ThermalThrottled,
			JSONSchemaCompliancePct:     row.JsonSchemaCompliancePct,
			ToolCallFidelityPct:         row.ToolCallFidelityPct,
			LongContextDegradationRatio: row.LongContextDegradationRatio,
			AgentCompositeScore:         row.AgentCompositeScore,
			BottleneckKind:              row.BottleneckKind,
			IntegrityDigest:             row.IntegrityDigest,
			Badges:                      badges,
		})
	}
	return records, nil
}

func floatPtrToPg(value *float64) pgtype.Float8 {
	if value == nil {
		return pgtype.Float8{}
	}
	return pgtype.Float8{Float64: *value, Valid: true}
}

func pgToFloatPtr(value pgtype.Float8) *float64 {
	if !value.Valid {
		return nil
	}
	v := value.Float64
	return &v
}

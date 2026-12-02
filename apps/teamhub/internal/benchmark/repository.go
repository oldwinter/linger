package benchmark

import (
	"context"
	"sync"
)

// Repository abstracts persistence for anonymized local benchmark submissions.
// Implementations must be safe for concurrent use.
type Repository interface {
	// Save persists a validated benchmark submission record.
	Save(ctx context.Context, record SubmissionRecord) error
	// List returns all stored benchmark submission records.
	List(ctx context.Context) ([]SubmissionRecord, error)
}

// MemoryRepository is an in-memory Repository implementation suitable for
// Wave-1 standalone operation and fast unit tests.
type MemoryRepository struct {
	mu      sync.RWMutex
	records []SubmissionRecord
}

// NewMemoryRepository creates an empty, thread-safe MemoryRepository.
func NewMemoryRepository() *MemoryRepository {
	return &MemoryRepository{
		records: make([]SubmissionRecord, 0),
	}
}

// Save appends a copy of record into the in-memory store.
func (r *MemoryRepository) Save(_ context.Context, record SubmissionRecord) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.records = append(r.records, cloneRecord(record))
	return nil
}

// List returns copies of all stored submission records.
func (r *MemoryRepository) List(_ context.Context) ([]SubmissionRecord, error) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	out := make([]SubmissionRecord, len(r.records))
	for i, rec := range r.records {
		out[i] = cloneRecord(rec)
	}
	return out, nil
}

func cloneRecord(rec SubmissionRecord) SubmissionRecord {
	cp := rec
	cp.BandwidthEfficiencyPct = cloneFloatPtr(rec.BandwidthEfficiencyPct)
	cp.ToksPerWatt = cloneFloatPtr(rec.ToksPerWatt)
	cp.AveragePowerW = cloneFloatPtr(rec.AveragePowerW)
	if rec.Badges != nil {
		cp.Badges = append([]Badge(nil), rec.Badges...)
	}
	return cp
}

func cloneFloatPtr(v *float64) *float64 {
	if v == nil {
		return nil
	}
	c := *v
	return &c
}

package subscriptionpool

import (
	"slices"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"pgregory.net/rapid"
)

// Regression commits: 6620626db
func TestPropertyDedupeAndSortTelemetryInvariants(t *testing.T) {
	t.Parallel()

	statuses := []string{StatusReady, StatusRateLimited, StatusAuthExpired, StatusDisabled}
	baseTime := time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)

	rapid.Check(t, func(t *rapid.T) {
		poolSize := rapid.IntRange(1, 7).Draw(t, "poolSize")
		idPool := make([]string, poolSize)
		for i := range poolSize {
			idPool[i] = rapid.StringMatching(`sub_[a-z0-9]{1,8}`).Draw(t, "id")
		}

		n := rapid.IntRange(0, 24).Draw(t, "numRows")
		input := make([]ProfileRuntimeTelemetry, n)
		// Assign strictly distinct ObservedAt offsets per row when present so
		// status tie-breaking is completely order-independent across permutations.
		for i := range n {
			var rawID string
			if rapid.IntRange(0, 7).Draw(t, "blankID") == 0 {
				rawID = rapid.SampledFrom([]string{"", " ", "\t  \n"}).Draw(t, "wsID")
			} else {
				padL := rapid.SampledFrom([]string{"", " ", "\t"}).Draw(t, "padL")
				padR := rapid.SampledFrom([]string{"", " ", "\n"}).Draw(t, "padR")
				rawID = padL + rapid.SampledFrom(idPool).Draw(t, "pickID") + padR
			}

			var observedAt *time.Time
			if rapid.Bool().Draw(t, "hasObservedAt") {
				ts := baseTime.Add(time.Duration(i*100+rapid.IntRange(1, 99).Draw(t, "obsJitter")) * time.Second)
				observedAt = &ts
			}
			var usageAt *time.Time
			if rapid.Bool().Draw(t, "hasUsageAt") {
				ts := baseTime.Add(time.Duration(rapid.IntRange(0, 5000).Draw(t, "usageSec")) * time.Second)
				usageAt = &ts
			}
			var resetAt *time.Time
			if rapid.Bool().Draw(t, "hasResetAt") {
				ts := baseTime.Add(time.Duration(rapid.IntRange(0, 5000).Draw(t, "resetSec")) * time.Second)
				resetAt = &ts
			}

			input[i] = ProfileRuntimeTelemetry{
				ID:              rawID,
				Runtime:         rapid.SampledFrom([]string{"claude", "codex", "antigravity"}).Draw(t, "runtime"),
				Status:          rapid.SampledFrom(statuses).Draw(t, "status"),
				LastError:       rapid.StringN(0, 30, 30).Draw(t, "lastErr"),
				InputTokens:     rapid.Int64Range(-100, 10000).Draw(t, "inTok"),
				OutputTokens:    rapid.Int64Range(-100, 10000).Draw(t, "outTok"),
				CacheReadTokens: rapid.Int64Range(-100, 10000).Draw(t, "cacheTok"),
				Requests:        rapid.Int64Range(-50, 500).Draw(t, "reqs"),
				WindowResetAt:   resetAt,
				UsageUpdatedAt:  usageAt,
				ObservedAt:      observedAt,
			}
		}

		// Build a random permutation of input.
		permIndices := rapid.Permutation(slices.Collect(func(yield func(int) bool) {
			for i := range n {
				if !yield(i) {
					return
				}
			}
		})).Draw(t, "perm")
		permuted := make([]ProfileRuntimeTelemetry, n)
		for i, idx := range permIndices {
			permuted[i] = input[idx]
		}

		gotA := dedupeAndSortTelemetry(input)
		gotB := dedupeAndSortTelemetry(permuted)

		// Compute expected non-empty ID groups from input.
		groups := make(map[string][]ProfileRuntimeTelemetry)
		for _, row := range input {
			id := strings.TrimSpace(row.ID)
			if id == "" {
				continue
			}
			groups[id] = append(groups[id], row)
		}

		if len(gotA) != len(groups) || len(gotB) != len(groups) {
			t.Fatalf("len(gotA)=%d len(gotB)=%d, want %d", len(gotA), len(gotB), len(groups))
		}

		for i, item := range gotA {
			if item.ID == "" || strings.TrimSpace(item.ID) != item.ID {
				t.Fatalf("emitted untrimmed/empty ID: %q", item.ID)
			}
			if i > 0 && !(gotA[i-1].ID < item.ID) {
				t.Fatalf("output IDs not strictly ascending: %q >= %q", gotA[i-1].ID, item.ID)
			}
			if gotB[i].ID != item.ID {
				t.Fatalf("permuted output ID mismatch at %d: %q vs %q", i, gotB[i].ID, item.ID)
			}

			rows := groups[item.ID]
			if len(rows) >= 2 {
				var maxIn, maxOut, maxCache, maxReq int64
				var maxUsage *time.Time
				nonNilObsCount := 0
				var newestObs ProfileRuntimeTelemetry
				for _, r := range rows {
					maxIn = max(maxIn, max(int64(0), r.InputTokens))
					maxOut = max(maxOut, max(int64(0), r.OutputTokens))
					maxCache = max(maxCache, max(int64(0), r.CacheReadTokens))
					maxReq = max(maxReq, max(int64(0), r.Requests))
					if r.UsageUpdatedAt != nil && (maxUsage == nil || r.UsageUpdatedAt.UTC().After(*maxUsage)) {
						u := r.UsageUpdatedAt.UTC()
						maxUsage = &u
					}
					if r.ObservedAt != nil {
						if nonNilObsCount == 0 || r.ObservedAt.UTC().After(newestObs.ObservedAt.UTC()) {
							newestObs = r
						}
						nonNilObsCount++
					}
				}

				for _, cand := range []ProfileRuntimeTelemetry{item, gotB[i]} {
					if cand.InputTokens != maxIn || cand.OutputTokens != maxOut ||
						cand.CacheReadTokens != maxCache || cand.Requests != maxReq {
						t.Fatalf("counters regressed for %s: got=(%d,%d,%d,%d) want=(%d,%d,%d,%d)",
							item.ID, cand.InputTokens, cand.OutputTokens, cand.CacheReadTokens, cand.Requests,
							maxIn, maxOut, maxCache, maxReq)
					}
					if maxUsage == nil {
						if cand.UsageUpdatedAt != nil {
							t.Fatalf("expected nil UsageUpdatedAt for %s", item.ID)
						}
					} else if cand.UsageUpdatedAt == nil || !cand.UsageUpdatedAt.UTC().Equal(*maxUsage) {
						t.Fatalf("UsageUpdatedAt for %s = %v, want %v", item.ID, cand.UsageUpdatedAt, maxUsage)
					}
				}

				// When at least one duplicate has a non-nil ObservedAt (all non-nil are distinct),
				// the newest observation must determine Status identically across all permutations.
				if nonNilObsCount > 0 {
					if item.Status != newestObs.Status || gotB[i].Status != newestObs.Status {
						t.Fatalf("status mismatch for %s: A=%q B=%q newest=%q", item.ID, item.Status, gotB[i].Status, newestObs.Status)
					}
				}
			}
		}
	})
}

// Regression commits: 6620626db
func TestPropertyMergeDuplicateTelemetryMonotonicCountersAndErrorCap(t *testing.T) {
	t.Parallel()

	baseTime := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)

	rapid.Check(t, func(t *rapid.T) {
		tPrev := baseTime.Add(time.Duration(rapid.IntRange(0, 1000).Draw(t, "prevSec")) * time.Second)
		tNext := baseTime.Add(time.Duration(rapid.IntRange(0, 1000).Draw(t, "nextSec")) * time.Second)
		prev := ProfileRuntimeTelemetry{
			ID:              "sub_1",
			Runtime:         "claude",
			Status:          rapid.SampledFrom([]string{StatusReady, StatusRateLimited, StatusAuthExpired}).Draw(t, "prevStatus"),
			InputTokens:     rapid.Int64Range(-1000, 100000).Draw(t, "prevIn"),
			OutputTokens:    rapid.Int64Range(-1000, 100000).Draw(t, "prevOut"),
			CacheReadTokens: rapid.Int64Range(-1000, 100000).Draw(t, "prevCache"),
			Requests:        rapid.Int64Range(-100, 10000).Draw(t, "prevReq"),
		}
		if rapid.Bool().Draw(t, "prevHasObs") {
			prev.ObservedAt = &tPrev
		}
		next := ProfileRuntimeTelemetry{
			ID:              "sub_1",
			Runtime:         "claude",
			Status:          rapid.SampledFrom([]string{StatusReady, StatusRateLimited, StatusAuthExpired}).Draw(t, "nextStatus"),
			InputTokens:     rapid.Int64Range(-1000, 100000).Draw(t, "nextIn"),
			OutputTokens:    rapid.Int64Range(-1000, 100000).Draw(t, "nextOut"),
			CacheReadTokens: rapid.Int64Range(-1000, 100000).Draw(t, "nextCache"),
			Requests:        rapid.Int64Range(-100, 10000).Draw(t, "nextReq"),
		}
		if rapid.Bool().Draw(t, "nextHasObs") {
			next.ObservedAt = &tNext
		}

		merged := mergeDuplicateTelemetry(prev, next)
		if merged.InputTokens < 0 || merged.OutputTokens < 0 || merged.CacheReadTokens < 0 || merged.Requests < 0 {
			t.Fatalf("merged counters must be non-negative: %+v", merged)
		}
		if merged.InputTokens < prev.InputTokens || merged.InputTokens < next.InputTokens ||
			merged.OutputTokens < prev.OutputTokens || merged.OutputTokens < next.OutputTokens ||
			merged.CacheReadTokens < prev.CacheReadTokens || merged.CacheReadTokens < next.CacheReadTokens ||
			merged.Requests < prev.Requests || merged.Requests < next.Requests {
			t.Fatalf("merged counters regressed: prev=%+v next=%+v merged=%+v", prev, next, merged)
		}

		// Verify error truncation respects maxLastErrorRunes (PostgreSQL CHECK <= 500 runes)
		// both directly and through reconcileProfileTelemetryState.
		alphabet := []rune{'a', 'b', ' ', '\t', '\n', '\u4e2d', '\u6587', '\U0001f680'}
		errLen := rapid.IntRange(0, maxLastErrorRunes+250).Draw(t, "errLen")
		runes := make([]rune, errLen)
		for i := range errLen {
			runes[i] = rapid.SampledFrom(alphabet).Draw(t, "ch")
		}
		rawErr := string(runes)

		truncated := truncateLastError(rawErr)
		if !utf8.ValidString(truncated) {
			t.Fatalf("truncateLastError produced invalid UTF-8")
		}
		if utf8.RuneCountInString(truncated) > maxLastErrorRunes {
			t.Fatalf("truncateLastError rune count = %d > %d", utf8.RuneCountInString(truncated), maxLastErrorRunes)
		}
		trimmed := strings.TrimSpace(rawErr)
		if utf8.RuneCountInString(trimmed) <= maxLastErrorRunes {
			if truncated != trimmed {
				t.Fatalf("short error altered: got %q want %q", truncated, trimmed)
			}
		} else if truncated != string([]rune(trimmed)[:maxLastErrorRunes]) {
			t.Fatalf("long error did not match exact 500-rune prefix")
		}

		futureCooldown := baseTime.Add(time.Hour)
		existing := store.LocalComputerSubscriptionAccount{
			ID:        "sub_1",
			Runtime:   "claude",
			Enabled:   true,
			Status:    StatusReady,
			UpdatedAt: pgtype.Timestamptz{Time: baseTime.Add(-time.Hour), Valid: true},
		}
		reconciled := reconcileProfileTelemetryState(existing, ProfileRuntimeTelemetry{
			ID:            "sub_1",
			Runtime:       "claude",
			Status:        rapid.SampledFrom([]string{StatusRateLimited, StatusAuthExpired}).Draw(t, "errStatus"),
			CooldownUntil: &futureCooldown,
			LastError:     rawErr,
			ObservedAt:    &baseTime,
		}, &baseTime, baseTime)
		if utf8.RuneCountInString(reconciled.lastError) > maxLastErrorRunes {
			t.Fatalf("reconciled lastError exceeded %d runes: %d", maxLastErrorRunes, utf8.RuneCountInString(reconciled.lastError))
		}
	})
}

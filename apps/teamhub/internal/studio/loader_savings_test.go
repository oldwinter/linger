package studio

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"math"
	"testing"
)

func TestLoadLocalSavingsUSDGracefulFallbacks(t *testing.T) {
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))

	t.Run("returns positive savings", func(t *testing.T) {
		svc := New(nil, nil, logger).WithLocalSavingsFetcher(func(context.Context, string) (float64, error) {
			return 12.34, nil
		})
		if got := svc.loadLocalSavingsUSD(context.Background(), "acc_1", "ten_1"); got != 12.34 {
			t.Fatalf("got = %v, want 12.34", got)
		}
	})

	t.Run("falls back to zero on error", func(t *testing.T) {
		svc := New(nil, nil, logger).WithLocalSavingsFetcher(func(context.Context, string) (float64, error) {
			return 9.99, errors.New("connection refused")
		})
		if got := svc.loadLocalSavingsUSD(context.Background(), "acc_1", "ten_1"); got != 0 {
			t.Fatalf("got = %v, want 0", got)
		}
	})

	t.Run("sanitizes negative nan and inf", func(t *testing.T) {
		for _, bad := range []float64{-1, 0, math.NaN(), math.Inf(1)} {
			svc := New(nil, nil, logger).WithLocalSavingsFetcher(func(context.Context, string) (float64, error) {
				return bad, nil
			})
			if got := svc.loadLocalSavingsUSD(context.Background(), "acc_1", "ten_1"); got != 0 {
				t.Fatalf("for %v got = %v, want 0", bad, got)
			}
		}
	})
}

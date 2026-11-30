package document

import (
	"context"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/pgutil"
)

// documentTransactionAttempts bounds how often a Document transaction runs
// again after PostgreSQL aborts it for serialization or a deadlock.
const documentTransactionAttempts = 3

func isRetryableDocumentTransactionError(err error) bool {
	return pgutil.IsRetryableTransaction(err)
}

// retryDocumentTransaction runs fn up to attempts times when PostgreSQL aborts
// a transaction for serialization or a deadlock, backing off linearly until ctx
// is canceled.
func retryDocumentTransaction(ctx context.Context, attempts int, fn func() error) error {
	if attempts < 1 {
		attempts = 1
	}
	var err error
	for attempt := 1; attempt <= attempts; attempt++ {
		err = fn()
		if err == nil || !isRetryableDocumentTransactionError(err) || attempt >= attempts {
			return err
		}
		if waitErr := waitDocumentTransactionRetry(ctx, attempt); waitErr != nil {
			return waitErr
		}
	}
	return err
}

func waitDocumentTransactionRetry(ctx context.Context, attempt int) error {
	timer := time.NewTimer(time.Duration(attempt) * 5 * time.Millisecond)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}

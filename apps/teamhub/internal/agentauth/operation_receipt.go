// Business operation receipts are recorded independently of credentials'
// rotation and internal execution lifecycles.

package agentauth

import (
	"context"
	"net/http"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
)

const (
	maxReceiptOperationBytes = 128
	maxReceiptIDBytes        = 256
)

// ErrReceiptConflict reports an operation key reused for a different request.
var ErrReceiptConflict = idempotency.ErrConflict

// Receipt holds the committed resource identifier and response body of an
// idempotent Agent command.
type Receipt struct {
	ResourceID string
	Body       []byte
}

func validateReceiptKey(p *agentcredential.Principal, operation, id string, hash []byte) (idempotency.Key, error) {
	if p == nil || !validReceiptComponent(p.AgentActorID, maxReceiptIDBytes) || !validReceiptComponent(operation, maxReceiptOperationBytes) {
		return idempotency.Key{}, ErrInvalid
	}
	if id != "" {
		if !validReceiptComponent(id, maxReceiptIDBytes) || len(hash) == 0 {
			return idempotency.Key{}, ErrInvalid
		}
	}
	return idempotency.AgentKey(p.AgentActorID, operation, id), nil
}

// validReceiptComponent rejects empty, oversized, delimiter-bearing ('|'),
// whitespace-padded, or control-character components so advisory lock keys
// ("scope|operation|key") cannot collide across field boundaries.
func validReceiptComponent(value string, maxBytes int) bool {
	if !validAuthTokenField(value, maxBytes) {
		return false
	}
	return !strings.ContainsRune(value, '|')
}

// LookupReceipt locks the stable identity before reading, so callers can commit
// the mutation and its receipt atomically in this same transaction.
func LookupReceipt(ctx context.Context, tx pgx.Tx, p *agentcredential.Principal, operation, id string, hash []byte) (Receipt, bool, error) {
	if tx == nil {
		return Receipt{}, false, ErrInvalid
	}
	key, err := validateReceiptKey(p, operation, id, hash)
	if err != nil {
		return Receipt{}, false, err
	}
	if err := idempotency.Lock(ctx, tx, key); err != nil {
		return Receipt{}, false, err
	}
	record, found, err := idempotency.Lookup(ctx, tx, key, hash)
	if err != nil || !found {
		return Receipt{}, false, err
	}
	if record.Reserved {
		return Receipt{}, false, ErrReceiptConflict
	}
	return Receipt{ResourceID: record.ResourceID, Body: record.Body}, true, nil
}

// SaveReceipt records the receipt with the credential that issued it, for audit.
func SaveReceipt(ctx context.Context, tx pgx.Tx, p *agentcredential.Principal, operation, id string, hash []byte, r Receipt) error {
	if tx == nil {
		return ErrInvalid
	}
	key, err := validateReceiptKey(p, operation, id, hash)
	if err != nil {
		return err
	}
	return idempotency.Save(ctx, tx, key, hash, idempotency.Record{
		ResourceID: r.ResourceID, Status: http.StatusOK, Body: r.Body, CredentialID: p.CredentialID,
	})
}

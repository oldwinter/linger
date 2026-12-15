package store

import (
	"context"

	"github.com/jackc/pgx/v5"
)

type imChannelTxBeginner interface {
	Begin(ctx context.Context) (pgx.Tx, error)
}

// BeginIMChannelTx starts a PostgreSQL transaction when the underlying DBTX
// supports transactions (for example *pgxpool.Pool or *pgx.Conn).
func (q *Queries) BeginIMChannelTx(ctx context.Context) (pgx.Tx, bool, error) {
	b, ok := q.db.(imChannelTxBeginner)
	if !ok {
		return nil, false, nil
	}
	tx, err := b.Begin(ctx)
	if err != nil {
		return nil, true, err
	}
	return tx, true, nil
}

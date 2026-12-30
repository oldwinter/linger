package cache

import (
	"context"
	"sync"
	"time"
)

// Statement is one parameterized SQL statement executed inside a Transaction.
type Statement struct {
	SQL  string
	Args []any
}

// Rows holds query result rows in column order. Values are nil, int64, float64,
// string, or []byte (copied so they remain valid after the query completes).
type Rows struct {
	Values [][]any
}

// DB is the minimal relational/FTS5 storage contract used by Store.
type DB interface {
	Query(ctx context.Context, sql string, args ...any) (Rows, error)
	Execute(ctx context.Context, sql string, args ...any) error
	Transaction(ctx context.Context, stmts []Statement) error
	Close() error
}

// txSession runs parameterized queries and writes inside one atomic transaction.
type txSession interface {
	Query(ctx context.Context, sql string, args ...any) (Rows, error)
	Execute(ctx context.Context, sql string, args ...any) error
}

// txRunner is an optional internal capability implemented by drivers that
// support read-and-write transactions directly on the underlying database handle.
type txRunner interface {
	runTx(ctx context.Context, fn func(tx txSession) error) error
}

// Opener opens or creates a cache DB at path (or ":memory:").
type Opener func(ctx context.Context, path string, busyTimeout time.Duration) (DB, error)

var (
	defaultOpenerMu sync.RWMutex
	defaultOpenerFn Opener
)

// SetDefaultOpener overrides the process-wide Opener used by Open when no
// explicit Opener is supplied via OpenWith. Passing nil restores SQLite for
// file paths and a fresh, isolated test database for ":memory:".
func SetDefaultOpener(fn Opener) {
	defaultOpenerMu.Lock()
	defaultOpenerFn = fn
	defaultOpenerMu.Unlock()
}

func resolveOpener(explicit Opener) Opener {
	if explicit != nil {
		return explicit
	}
	defaultOpenerMu.RLock()
	fn := defaultOpenerFn
	defaultOpenerMu.RUnlock()
	if fn != nil {
		return fn
	}
	return builtinDefaultOpener
}

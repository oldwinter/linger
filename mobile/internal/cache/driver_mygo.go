//go:build !corebridge

package cache

import (
	"context"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
)

type mygoDB struct {
	db *sqlite.DB
}

func builtinDefaultOpener(ctx context.Context, path string, busyTimeout time.Duration) (DB, error) {
	db, err := sqlite.Open(ctx, path, sqlite.OpenOptions{BusyTimeout: busyTimeout})
	if err != nil {
		return nil, err
	}
	return mygoDB{db: db}, nil
}

func (m mygoDB) Query(ctx context.Context, sql string, args ...any) (Rows, error) {
	rows, err := m.db.Query(ctx, sql, args...)
	if err != nil {
		return Rows{}, err
	}
	return Rows{Values: rows.Values}, nil
}

func (m mygoDB) Execute(ctx context.Context, sql string, args ...any) error {
	_, err := m.db.Execute(ctx, sql, args...)
	return err
}

func (m mygoDB) Transaction(ctx context.Context, stmts []Statement) error {
	native := make([]sqlite.Statement, len(stmts))
	for i, st := range stmts {
		native[i] = sqlite.Statement{SQL: st.SQL, Args: st.Args}
	}
	_, err := m.db.Transaction(ctx, native)
	return err
}

func (m mygoDB) Close() error {
	return m.db.Close()
}

package cache

import (
	"context"
	"database/sql"
	"flag"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"time"
)

type sqliteDB struct{ *sql.DB }

// NewFastTestOpener returns a SQLite Opener for unit tests that seeds newly
// created database files from an in-memory copy of a once-migrated empty schema
// and sets PRAGMA synchronous = OFF to avoid per-test DDL parsing and disk
// fsync overhead while keeping real on-disk SQLite and FTS5 behavior. Outside
// `go test` binaries it falls back to builtinDefaultOpener.
func NewFastTestOpener() Opener {
	if flag.Lookup("test.v") == nil {
		return builtinDefaultOpener
	}
	var (
		tmplOnce  sync.Once
		tmplBytes []byte
		tmplErr   error
	)
	loadTemplate := func() ([]byte, error) {
		tmplOnce.Do(func() {
			dir, err := os.MkdirTemp("", "linger-cache-schema-*")
			if err != nil {
				tmplErr = err
				return
			}
			defer os.RemoveAll(dir)
			p := filepath.Join(dir, "template.db")
			st, err := OpenWith(context.Background(), p, builtinDefaultOpener)
			if err != nil {
				tmplErr = err
				return
			}
			if err := st.Close(); err != nil {
				tmplErr = err
				return
			}
			tmplBytes, tmplErr = os.ReadFile(p)
		})
		return tmplBytes, tmplErr
	}

	return func(ctx context.Context, path string, busyTimeout time.Duration) (DB, error) {
		if path == ":memory:" {
			return newMemoryDB(), nil
		}
		abs, err := filepath.Abs(path)
		if err != nil {
			return nil, err
		}
		if raw, err := loadTemplate(); err == nil && len(raw) > 0 {
			if f, createErr := os.OpenFile(abs, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600); createErr == nil {
				_, writeErr := f.Write(raw)
				closeErr := f.Close()
				if writeErr != nil || closeErr != nil {
					_ = os.Remove(abs)
				}
			}
		}
		db, err := builtinDefaultOpener(ctx, path, busyTimeout)
		if err != nil {
			return nil, err
		}
		_ = db.Execute(ctx, "PRAGMA synchronous = OFF")
		return db, nil
	}
}

func builtinDefaultOpener(ctx context.Context, path string, busyTimeout time.Duration) (DB, error) {
	if path == ":memory:" {
		return newMemoryDB(), nil
	}
	abs, err := filepath.Abs(path)
	if err != nil {
		return nil, err
	}
	driverName, dsn := sqliteDriverDSN(abs, busyTimeout)
	db, err := sql.Open(driverName, dsn)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	if err := configureSQLiteConn(ctx, db); err != nil {
		db.Close()
		return nil, err
	}
	return sqliteDB{db}, nil
}

func (db sqliteDB) Close() error {
	// Closing a pool alone leaves checked-out connections running. Acquire
	// the single slot first so no writer can outlive a host switch or Stop.
	if conn, err := db.Conn(context.Background()); err == nil {
		defer conn.Close()
	}
	return db.DB.Close()
}

func (db sqliteDB) Execute(ctx context.Context, query string, args ...any) error {
	_, err := db.ExecContext(ctx, query, args...)
	return err
}

func (db sqliteDB) Transaction(ctx context.Context, stmts []Statement) error {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	for _, stmt := range stmts {
		if _, err := tx.ExecContext(ctx, stmt.SQL, stmt.Args...); err != nil {
			return err
		}
	}
	return tx.Commit()
}

func (db sqliteDB) Query(ctx context.Context, query string, args ...any) (Rows, error) {
	rows, err := db.QueryContext(ctx, query, args...)
	if err != nil {
		return Rows{}, err
	}
	defer rows.Close()
	return scanSQLRows(rows)
}

type sqliteTx struct {
	tx *sql.Tx
}

func (t sqliteTx) Query(ctx context.Context, query string, args ...any) (Rows, error) {
	rows, err := t.tx.QueryContext(ctx, query, args...)
	if err != nil {
		return Rows{}, err
	}
	defer rows.Close()
	return scanSQLRows(rows)
}

func (t sqliteTx) Execute(ctx context.Context, query string, args ...any) error {
	_, err := t.tx.ExecContext(ctx, query, args...)
	return err
}

func (db sqliteDB) runTx(ctx context.Context, fn func(tx txSession) error) error {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err := fn(sqliteTx{tx: tx}); err != nil {
		return err
	}
	return tx.Commit()
}

func scanSQLRows(rows *sql.Rows) (Rows, error) {
	cols, err := rows.Columns()
	if err != nil {
		return Rows{}, err
	}
	var result Rows
	dest := make([]any, len(cols))
	for rows.Next() {
		row := make([]any, len(cols))
		for i := range row {
			dest[i] = &row[i]
		}
		if err := rows.Scan(dest...); err != nil {
			return Rows{}, err
		}
		for i, v := range row {
			if b, ok := v.([]byte); ok {
				row[i] = slices.Clone(b)
			}
		}
		result.Values = append(result.Values, row)
	}
	return result, rows.Err()
}

package cache

import (
	"context"
	"database/sql"
	"path/filepath"
	"slices"
	"time"
)

type sqliteDB struct{ *sql.DB }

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

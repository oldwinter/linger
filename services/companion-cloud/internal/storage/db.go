package storage

import (
	"context"
	"database/sql"
	"embed"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgconn"
	_ "github.com/jackc/pgx/v5/stdlib"
	_ "modernc.org/sqlite"
)

//go:embed migrations/*.sql
var migrationsFS embed.FS

// Driver identifies the underlying relational database dialect.
type Driver string

const (
	DriverSQLite   Driver = "sqlite"
	DriverPostgres Driver = "postgres"
)

// DB wraps sql.DB with dialect-aware query rebinding and transaction helpers.
type DB struct {
	sqlDB  *sql.DB
	driver Driver
}

// Tx wraps sql.Tx with dialect-aware query rebinding.
type Tx struct {
	tx     *sql.Tx
	driver Driver
}

// Open connects to either SQLite (sqlite://path, file:..., :memory:) or
// PostgreSQL (postgres://..., postgresql://...) and verifies connectivity.
func Open(ctx context.Context, databaseURL string) (*DB, error) {
	raw := strings.TrimSpace(databaseURL)
	if raw == "" {
		return nil, errors.New("database URL is required")
	}

	driver, dsn, err := parseDatabaseURL(raw)
	if err != nil {
		return nil, err
	}

	var driverName string
	switch driver {
	case DriverSQLite:
		driverName = "sqlite"
		if err := ensureSQLiteParentDir(dsn); err != nil {
			return nil, err
		}
	case DriverPostgres:
		driverName = "pgx"
	default:
		return nil, fmt.Errorf("unsupported database driver %q", driver)
	}

	sqlDB, err := sql.Open(driverName, dsn)
	if err != nil {
		return nil, fmt.Errorf("open %s database: %w", driver, err)
	}

	if driver == DriverSQLite {
		// Serialize SQLite connections inside the process so concurrent
		// transactions (e.g., CAS commits and code redemptions) never fail
		// with SQLITE_BUSY under load.
		sqlDB.SetMaxOpenConns(1)
		sqlDB.SetMaxIdleConns(1)
	} else {
		sqlDB.SetMaxOpenConns(25)
		sqlDB.SetMaxIdleConns(5)
		sqlDB.SetConnMaxLifetime(30 * time.Minute)
	}

	if err := sqlDB.PingContext(ctx); err != nil {
		_ = sqlDB.Close()
		return nil, fmt.Errorf("ping %s database: %w", driver, err)
	}

	db := &DB{sqlDB: sqlDB, driver: driver}
	if driver == DriverSQLite {
		pragmas := []string{
			"PRAGMA foreign_keys = ON;",
			"PRAGMA busy_timeout = 5000;",
		}
		if dsn != ":memory:" && !strings.Contains(dsn, "mode=memory") {
			pragmas = append([]string{"PRAGMA journal_mode = WAL;"}, pragmas...)
		}
		for _, p := range pragmas {
			if _, err := sqlDB.ExecContext(ctx, p); err != nil {
				_ = sqlDB.Close()
				return nil, fmt.Errorf("apply sqlite pragma %q: %w", p, err)
			}
		}
	}

	return db, nil
}

// Driver returns the active SQL dialect.
func (d *DB) Driver() Driver {
	return d.driver
}

// SQL returns the underlying *sql.DB handle.
func (d *DB) SQL() *sql.DB {
	return d.sqlDB
}

// Close closes the underlying database pool.
func (d *DB) Close() error {
	if d == nil || d.sqlDB == nil {
		return nil
	}
	return d.sqlDB.Close()
}

// Rebind rewrites `?` placeholders to `$1, $2, ...` for PostgreSQL while
// preserving SQLite `?` placeholders and ignoring `?` inside string literals.
func (d *DB) Rebind(query string) string {
	return RebindQuery(d.driver, query)
}

// RebindQuery converts `?` parameter placeholders to dialect-native syntax.
func RebindQuery(driver Driver, query string) string {
	if driver != DriverPostgres {
		return query
	}
	var b strings.Builder
	b.Grow(len(query) + 16)
	argIndex := 1
	inSingleQuote := false
	for i := 0; i < len(query); i++ {
		ch := query[i]
		if ch == '\'' {
			b.WriteByte(ch)
			if inSingleQuote && i+1 < len(query) && query[i+1] == '\'' {
				b.WriteByte(query[i+1])
				i++
				continue
			}
			inSingleQuote = !inSingleQuote
			continue
		}
		if ch == '?' && !inSingleQuote {
			b.WriteByte('$')
			b.WriteString(strconv.Itoa(argIndex))
			argIndex++
			continue
		}
		b.WriteByte(ch)
	}
	return b.String()
}

// Exec executes a rebound write query.
func (d *DB) Exec(ctx context.Context, query string, args ...any) (sql.Result, error) {
	return d.sqlDB.ExecContext(ctx, d.Rebind(query), args...)
}

// Query executes a rebound query returning rows.
func (d *DB) Query(ctx context.Context, query string, args ...any) (*sql.Rows, error) {
	return d.sqlDB.QueryContext(ctx, d.Rebind(query), args...)
}

// QueryRow executes a rebound query returning a single row.
func (d *DB) QueryRow(ctx context.Context, query string, args ...any) *sql.Row {
	return d.sqlDB.QueryRowContext(ctx, d.Rebind(query), args...)
}

// WithTx executes fn inside an atomic database transaction.
func (d *DB) WithTx(ctx context.Context, fn func(tx *Tx) error) error {
	sqlTx, err := d.sqlDB.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	tx := &Tx{tx: sqlTx, driver: d.driver}
	if err := fn(tx); err != nil {
		_ = sqlTx.Rollback()
		return err
	}
	return sqlTx.Commit()
}

// Driver returns the transaction's SQL dialect.
func (t *Tx) Driver() Driver {
	return t.driver
}

// Exec executes a rebound statement inside the transaction.
func (t *Tx) Exec(ctx context.Context, query string, args ...any) (sql.Result, error) {
	return t.tx.ExecContext(ctx, RebindQuery(t.driver, query), args...)
}

// Query executes a rebound query inside the transaction.
func (t *Tx) Query(ctx context.Context, query string, args ...any) (*sql.Rows, error) {
	return t.tx.QueryContext(ctx, RebindQuery(t.driver, query), args...)
}

// QueryRow executes a rebound single-row query inside the transaction.
func (t *Tx) QueryRow(ctx context.Context, query string, args ...any) *sql.Row {
	return t.tx.QueryRowContext(ctx, RebindQuery(t.driver, query), args...)
}

// ForUpdateSuffix returns " FOR UPDATE" on PostgreSQL and "" on SQLite.
func (t *Tx) ForUpdateSuffix() string {
	if t.driver == DriverPostgres {
		return " FOR UPDATE"
	}
	return ""
}

const migrationAdvisoryLockID int64 = 5241893047218531

// Migrate applies all embedded SQL migrations in lexicographical order.
func (d *DB) Migrate(ctx context.Context) error {
	const createTable = `CREATE TABLE IF NOT EXISTS schema_migrations (
		version TEXT PRIMARY KEY,
		applied_at TEXT NOT NULL
	);`
	if err := d.WithTx(ctx, func(tx *Tx) error {
		if tx.driver == DriverPostgres {
			if _, lockErr := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(?)`, migrationAdvisoryLockID); lockErr != nil {
				return fmt.Errorf("acquire migration lock: %w", lockErr)
			}
		}
		_, execErr := tx.Exec(ctx, createTable)
		return execErr
	}); err != nil {
		return fmt.Errorf("create schema_migrations table: %w", err)
	}

	entries, err := fs.ReadDir(migrationsFS, "migrations")
	if err != nil {
		return fmt.Errorf("read embedded migrations: %w", err)
	}
	names := make([]string, 0, len(entries))
	for _, entry := range entries {
		if !entry.IsDir() && strings.HasSuffix(entry.Name(), ".sql") {
			names = append(names, entry.Name())
		}
	}
	sort.Strings(names)

	for _, name := range names {
		var existing string
		err := d.QueryRow(ctx, `SELECT version FROM schema_migrations WHERE version = ?`, name).Scan(&existing)
		if err == nil {
			continue
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return fmt.Errorf("check migration %s: %w", name, err)
		}

		content, err := migrationsFS.ReadFile("migrations/" + name)
		if err != nil {
			return fmt.Errorf("read migration %s: %w", name, err)
		}
		statements := splitSQLStatements(string(content))
		if err := d.WithTx(ctx, func(tx *Tx) error {
			if tx.driver == DriverPostgres {
				// Serialize concurrent startup migrations across PostgreSQL
				// replicas before rechecking schema_migrations and running DDL.
				if _, lockErr := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(?)`, migrationAdvisoryLockID); lockErr != nil {
					return fmt.Errorf("acquire migration lock for %s: %w", name, lockErr)
				}
			}
			var applied string
			checkErr := tx.QueryRow(ctx, `SELECT version FROM schema_migrations WHERE version = ?`, name).Scan(&applied)
			if checkErr == nil {
				return nil
			}
			if !errors.Is(checkErr, sql.ErrNoRows) {
				return fmt.Errorf("recheck migration %s: %w", name, checkErr)
			}
			for _, stmt := range statements {
				if _, execErr := tx.Exec(ctx, stmt); execErr != nil {
					return fmt.Errorf("execute migration %s statement: %w", name, execErr)
				}
			}
			_, execErr := tx.Exec(ctx,
				`INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)`,
				name,
				time.Now().UTC().Format(time.RFC3339Nano),
			)
			return execErr
		}); err != nil {
			return fmt.Errorf("apply migration %s: %w", name, err)
		}
	}
	return nil
}

// IsUniqueViolation reports whether err represents a primary key or unique
// constraint failure in either SQLite or PostgreSQL.
func IsUniqueViolation(err error) bool {
	if err == nil {
		return false
	}
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) && pgErr.Code == "23505" {
		return true
	}
	msg := err.Error()
	return strings.Contains(msg, "UNIQUE constraint failed") ||
		strings.Contains(msg, "PRIMARY KEY constraint failed") ||
		strings.Contains(msg, "duplicate key value violates unique constraint")
}

func parseDatabaseURL(raw string) (Driver, string, error) {
	lower := strings.ToLower(raw)
	switch {
	case strings.HasPrefix(lower, "postgres://"), strings.HasPrefix(lower, "postgresql://"):
		return DriverPostgres, raw, nil
	case strings.HasPrefix(lower, "sqlite://"):
		path := raw[len("sqlite://"):]
		if path == "" {
			return "", "", errors.New("sqlite:// URL requires a file path or in-memory target")
		}
		return DriverSQLite, path, nil
	case raw == ":memory:", strings.HasPrefix(lower, "file:"):
		return DriverSQLite, raw, nil
	default:
		return DriverSQLite, raw, nil
	}
}

func ensureSQLiteParentDir(dsn string) error {
	if dsn == ":memory:" || strings.HasPrefix(dsn, "file:") {
		return nil
	}
	dir := filepath.Dir(dsn)
	if dir == "" || dir == "." {
		return nil
	}
	return os.MkdirAll(dir, 0o750)
}

func splitSQLStatements(script string) []string {
	parts := strings.Split(script, ";")
	out := make([]string, 0, len(parts))
	for _, part := range parts {
		trimmed := strings.TrimSpace(part)
		if trimmed != "" {
			out = append(out, trimmed)
		}
	}
	return out
}

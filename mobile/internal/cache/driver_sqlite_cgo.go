//go:build cgo && sqlite_fts5

package cache

import (
	"context"
	"database/sql"
	"fmt"
	"net/url"
	"path/filepath"
	"time"

	_ "github.com/mattn/go-sqlite3"
)

const sqliteDriverName = "sqlite3"

func sqliteDriverDSN(abs string, busyTimeout time.Duration) (string, string) {
	uri := url.URL{Scheme: "file", Path: filepath.ToSlash(abs)}
	uri.RawQuery = url.Values{
		"_busy_timeout": {fmt.Sprintf("%d", busyTimeout.Milliseconds())},
	}.Encode()
	return sqliteDriverName, uri.String()
}

func configureSQLiteConn(ctx context.Context, db *sql.DB) error {
	if err := db.PingContext(ctx); err != nil {
		return err
	}
	// Keep temporary B-trees in memory because Android apps have no writable /tmp.
	_, err := db.ExecContext(ctx, "PRAGMA temp_store = MEMORY")
	return err
}

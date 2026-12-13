//go:build !(cgo && sqlite_fts5)

package cache

import (
	"context"
	"database/sql"
	"fmt"
	"net/url"
	"path/filepath"
	"time"

	_ "modernc.org/sqlite"
)

const sqliteDriverName = "sqlite"

func sqliteDriverDSN(abs string, busyTimeout time.Duration) (string, string) {
	uri := url.URL{Scheme: "file", Path: filepath.ToSlash(abs)}
	uri.RawQuery = url.Values{
		"_pragma": {fmt.Sprintf("busy_timeout(%d)", busyTimeout.Milliseconds())},
	}.Encode()
	return sqliteDriverName, uri.String()
}

func configureSQLiteConn(ctx context.Context, db *sql.DB) error {
	return db.PingContext(ctx)
}

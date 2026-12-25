package app

import (
	"errors"
	"net/url"
	"os"
	"path/filepath"

	"github.com/jackc/pgx/v5/pgconn"
)

func databaseFailureCode(err error) string {
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) {
		switch pgErr.Code {
		case "53100":
			return "DATABASE_DISK_FULL"
		case "57P01", "57P02", "57P03", "08003", "08006":
			return "DATABASE_UNAVAILABLE"
		}
		return ""
	}
	var connectErr *pgconn.ConnectError
	if errors.As(err, &connectErr) {
		return "DATABASE_UNAVAILABLE"
	}
	return ""
}

// Native installations keep data/artifacts and native/processes under the
// same private instance root. A marker never overrides a successful ping.
func (a *App) postgresDiskFull() bool {
	root := a.cfg.ArtifactStorageRoot
	if !filepath.IsAbs(root) || filepath.Base(root) != "artifacts" || filepath.Base(filepath.Dir(root)) != "data" {
		return false
	}
	db, err := url.Parse(a.cfg.DatabaseURL)
	if err != nil || db.Hostname() != "127.0.0.1" {
		return false
	}
	marker := filepath.Join(filepath.Dir(filepath.Dir(root)), "native", "processes", "postgres.disk-full")
	info, err := os.Lstat(marker)
	return err == nil && info.Mode().IsRegular() && info.Size() == 0
}

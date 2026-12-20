package migrations_test

import (
	"math"
	"os"
	"sort"
	"strings"
	"testing"

	"github.com/pressly/goose/v3"
)

func TestRestorePhoneSessionRevocationReasonsMigration01032UpAndDown(t *testing.T) {
	t.Parallel()

	raw, err := os.ReadFile("01032_restore_phone_session_revocation_reasons.sql")
	if err != nil {
		t.Fatalf("read 01032_restore_phone_session_revocation_reasons.sql: %v", err)
	}
	content := string(raw)
	upPart, downPart, ok := strings.Cut(content, "-- +goose Down")
	if !ok {
		t.Fatal("01032 migration missing -- +goose Down section")
	}
	if !strings.Contains(upPart, "-- +goose Up") {
		t.Fatal("01032 migration missing -- +goose Up header")
	}

	for _, needle := range []string{
		"ALTER TABLE public.auth_sessions",
		"DROP CONSTRAINT IF EXISTS auth_sessions_revocation_reason_check",
		"ADD CONSTRAINT auth_sessions_revocation_reason_check",
		"'logout'::text",
		"'password_reset'::text",
		"'phone_removed'::text",
		"'phone_rotated'::text",
		"'admin_revoked'::text",
		"'offboarded'::text",
		"'seat_reclaimed'::text",
		"'sso_logout'::text",
	} {
		if !strings.Contains(upPart, needle) {
			t.Errorf("01032 up migration missing %q", needle)
		}
	}

	for _, needle := range []string{
		"UPDATE public.auth_sessions",
		"WHERE revoked_reason IN ('phone_removed', 'phone_rotated')",
		"DROP CONSTRAINT IF EXISTS auth_sessions_revocation_reason_check",
		"ADD CONSTRAINT auth_sessions_revocation_reason_check",
	} {
		if !strings.Contains(downPart, needle) {
			t.Errorf("01032 down migration missing %q", needle)
		}
	}
}

func TestLatestAuthSessionsRevocationReasonCheckPreservesAllReasons(t *testing.T) {
	t.Parallel()

	collected, err := goose.CollectMigrations(".", 0, math.MaxInt64)
	if err != nil {
		t.Fatalf("goose.CollectMigrations: %v", err)
	}
	sort.Slice(collected, func(i, j int) bool {
		return collected[i].Version < collected[j].Version
	})

	var latestVersion int64
	var latestConstraintStmt string
	for _, m := range collected {
		raw, err := os.ReadFile(m.Source)
		if err != nil {
			t.Fatalf("read migration %s: %v", m.Source, err)
		}
		upPart, _, _ := strings.Cut(string(raw), "-- +goose Down")
		idx := strings.LastIndex(upPart, "ADD CONSTRAINT auth_sessions_revocation_reason_check")
		if idx == -1 {
			continue
		}
		stmt := upPart[idx:]
		if end := strings.Index(stmt, ";"); end != -1 {
			stmt = stmt[:end+1]
		}
		latestVersion = m.Version
		latestConstraintStmt = stmt
	}

	if latestConstraintStmt == "" {
		t.Fatal("no migration defines auth_sessions_revocation_reason_check")
	}

	requiredReasons := []string{
		"logout",
		"password_reset",
		"phone_removed",
		"phone_rotated",
		"admin_revoked",
		"offboarded",
		"seat_reclaimed",
		"sso_logout",
	}
	for _, reason := range requiredReasons {
		if !strings.Contains(latestConstraintStmt, "'"+reason+"'") {
			t.Errorf(
				"latest auth_sessions_revocation_reason_check (migration %05d) dropped required revocation reason %q",
				latestVersion,
				reason,
			)
		}
	}
}

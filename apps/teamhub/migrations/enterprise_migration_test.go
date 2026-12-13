package migrations_test

import (
	"math"
	"os"
	"strings"
	"testing"

	"github.com/pressly/goose/v3"
)

func TestEnterpriseCoreMigration00990UpAndDown(t *testing.T) {
	t.Parallel()

	raw, err := os.ReadFile("00990_enterprise_core_identity_policy_audit.sql")
	if err != nil {
		t.Fatalf("read 00990_enterprise_core_identity_policy_audit.sql: %v", err)
	}
	content := string(raw)
	upPart, downPart, ok := strings.Cut(content, "-- +goose Down")
	if !ok {
		t.Fatal("00990 migration missing -- +goose Down section")
	}
	if !strings.Contains(upPart, "-- +goose Up") {
		t.Fatal("00990 migration missing -- +goose Up header")
	}

	for _, needle := range []string{
		"ALTER TABLE public.auth_sessions",
		"DROP CONSTRAINT auth_sessions_revocation_reason_check",
		"'logout'::text",
		"'password_reset'::text",
		"'admin_revoked'::text",
		"'offboarded'::text",
		"'seat_reclaimed'::text",
		"'sso_logout'::text",
		"CREATE TABLE public.enterprise_organizations",
		"CREATE TABLE public.enterprise_sso_providers",
		"CREATE TABLE public.enterprise_oidc_states",
		"CREATE TABLE public.enterprise_memberships",
		"CREATE TABLE public.enterprise_member_invitations",
		"CREATE TABLE public.enterprise_licenses",
		"CREATE TABLE public.enterprise_license_state",
		"CREATE TABLE public.enterprise_security_policies",
		"CREATE TABLE public.enterprise_audit_events",
		"RAISE EXCEPTION 'enterprise_audit_events is append-only'",
		"BEFORE UPDATE OR DELETE ON public.enterprise_audit_events",
	} {
		if !strings.Contains(upPart, needle) {
			t.Errorf("00990 up migration missing %q", needle)
		}
	}

	if strings.Count(upPart, "-- +goose StatementBegin") != strings.Count(upPart, "-- +goose StatementEnd") {
		t.Error("00990 up migration has unbalanced StatementBegin/StatementEnd markers")
	}

	for _, needle := range []string{
		"DROP TRIGGER IF EXISTS enterprise_audit_events_append_only",
		"DROP FUNCTION IF EXISTS public.prevent_enterprise_audit_event_mutation()",
		"DROP TABLE IF EXISTS public.enterprise_audit_events",
		"DROP TABLE IF EXISTS public.enterprise_security_policies",
		"DROP TABLE IF EXISTS public.enterprise_license_state",
		"DROP TABLE IF EXISTS public.enterprise_licenses",
		"DROP TABLE IF EXISTS public.enterprise_member_invitations",
		"DROP TABLE IF EXISTS public.enterprise_memberships",
		"DROP TABLE IF EXISTS public.enterprise_oidc_states",
		"DROP TABLE IF EXISTS public.enterprise_sso_providers",
		"DROP TABLE IF EXISTS public.enterprise_organizations",
		"ADD CONSTRAINT auth_sessions_revocation_reason_check",
	} {
		if !strings.Contains(downPart, needle) {
			t.Errorf("00990 down migration missing %q", needle)
		}
	}
}

func TestEnterpriseInferencePoolMigration00991UpAndDown(t *testing.T) {
	t.Parallel()

	raw, err := os.ReadFile("00991_enterprise_inference_pool.sql")
	if err != nil {
		t.Fatalf("read 00991_enterprise_inference_pool.sql: %v", err)
	}
	content := string(raw)
	upPart, downPart, ok := strings.Cut(content, "-- +goose Down")
	if !ok {
		t.Fatal("00991 migration missing -- +goose Down section")
	}
	if !strings.Contains(upPart, "-- +goose Up") {
		t.Fatal("00991 migration missing -- +goose Up header")
	}

	for _, needle := range []string{
		"CREATE TABLE public.enterprise_inference_nodes",
		"CREATE TABLE public.enterprise_inference_quotas",
		"CREATE TABLE public.enterprise_inference_tokens",
		"CREATE TABLE public.enterprise_inference_usage_daily",
		"enterprise_inference_tokens_revocation_check",
		"PRIMARY KEY (org_id, usage_date, account_id, node_id, model)",
	} {
		if !strings.Contains(upPart, needle) {
			t.Errorf("00991 up migration missing %q", needle)
		}
	}

	for _, needle := range []string{
		"DROP TABLE IF EXISTS public.enterprise_inference_usage_daily",
		"DROP TABLE IF EXISTS public.enterprise_inference_tokens",
		"DROP TABLE IF EXISTS public.enterprise_inference_quotas",
		"DROP TABLE IF EXISTS public.enterprise_inference_nodes",
	} {
		if !strings.Contains(downPart, needle) {
			t.Errorf("00991 down migration missing %q", needle)
		}
	}
}

func TestEnterpriseMigrationsDiscoveredAtReservedVersions(t *testing.T) {
	t.Parallel()

	collected, err := goose.CollectMigrations(".", 0, math.MaxInt64)
	if err != nil {
		t.Fatalf("goose.CollectMigrations: %v", err)
	}
	found := map[int64]bool{}
	for _, m := range collected {
		if m.Version == 990 || m.Version == 991 {
			found[m.Version] = true
		}
	}
	if !found[990] || !found[991] {
		t.Fatalf("expected versions 990 and 991 in Goose migration list, got %v", found)
	}
}

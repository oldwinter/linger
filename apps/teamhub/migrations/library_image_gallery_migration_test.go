package migrations_test

import (
	"os"
	"strings"
	"testing"
)

func TestLibraryImageGalleryMigrationUpAndDown(t *testing.T) {
	t.Parallel()

	raw, err := os.ReadFile("01044_library_image_gallery.sql")
	if err != nil {
		t.Fatalf("read 01044_library_image_gallery.sql: %v", err)
	}
	content := string(raw)
	upPart, downPart, ok := strings.Cut(content, "-- +goose Down")
	if !ok {
		t.Fatal("01044_library_image_gallery.sql missing -- +goose Down section")
	}
	if !strings.Contains(upPart, "-- +goose Up") {
		t.Fatal("01044_library_image_gallery.sql missing -- +goose Up header")
	}

	for _, needle := range []string{
		"ADD COLUMN IF NOT EXISTS image_width integer",
		"ADD COLUMN IF NOT EXISTS image_height integer",
		"document_versions_image_width_check",
		"document_versions_image_height_check",
		"CREATE TABLE IF NOT EXISTS public.gallery_hidden_items",
		"PRIMARY KEY (account_id, tenant_id, document_version_id)",
		"idx_gallery_hidden_items_tenant_account",
		"idx_messages_tenant_attachments_created",
	} {
		if !strings.Contains(upPart, needle) {
			t.Errorf("up migration missing %q", needle)
		}
	}

	for _, needle := range []string{
		"DROP INDEX IF EXISTS public.idx_messages_tenant_attachments_created",
		"DROP INDEX IF EXISTS public.idx_gallery_hidden_items_tenant_account",
		"DROP TABLE IF EXISTS public.gallery_hidden_items",
		"DROP COLUMN IF EXISTS image_height",
		"DROP COLUMN IF EXISTS image_width",
	} {
		if !strings.Contains(downPart, needle) {
			t.Errorf("down migration missing %q", needle)
		}
	}
}

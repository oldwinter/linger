//go:build corebridge

package i18n

import "testing"

func parseCatalogMessageForTest(val string) error {
	return validateICUMessage(val)
}

func assertCatalogHasMessage(t *testing.T, lang, key string) {
	t.Helper()
	if !hasCatalogMessage(lang, key) {
		t.Errorf("pureCatalogs missing (%q, %q)", lang, key)
	}
}

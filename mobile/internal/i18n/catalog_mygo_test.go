//go:build !corebridge

package i18n

import (
	"testing"

	mygoi18n "github.com/egoist/mygo/i18n"
)

func parseCatalogMessageForTest(val string) error {
	_, err := mygoi18n.ParseMessage(val)
	return err
}

func assertCatalogHasMessage(t *testing.T, lang, key string) {
	t.Helper()
	m, matched, ok := catalog.Message(lang, key)
	if !ok || m == nil || matched != lang {
		t.Errorf("catalog.Message(%q, %q) = (%v, %q, %v)", lang, key, m != nil, matched, ok)
	}
}

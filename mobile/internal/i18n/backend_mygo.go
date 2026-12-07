//go:build !corebridge

package i18n

import (
	"io/fs"
	"time"

	mygoi18n "github.com/egoist/mygo/i18n"
	_ "github.com/egoist/mygo/locales/zh-Hans"
)

var catalog *mygoi18n.Catalog

func initCatalogBackend() {
	sub, err := fs.Sub(localesFS, "locales")
	if err != nil {
		panic(err)
	}
	cat, err := mygoi18n.NewCatalog(sub, LocaleEN)
	if err != nil {
		panic(err)
	}
	mygoi18n.Register(cat)
	catalog = cat
}

// Catalog returns the registered MyGo ICU catalog.
func Catalog() *mygoi18n.Catalog {
	return catalog
}

// FormatDate formats a timestamp using CLDR rules in the active locale.
func FormatDate(t time.Time, opts mygoi18n.DateOptions) string {
	return mygoi18n.FormatDate(ActiveLocale(), t, opts)
}

func formatCatalog(locale, key string, args map[string]any) string {
	return catalog.Format(locale, key, args)
}

func formatDateSkeleton(locale string, t time.Time, skeleton string) string {
	return mygoi18n.FormatDate(locale, t, mygoi18n.DateOptions{Skeleton: skeleton})
}

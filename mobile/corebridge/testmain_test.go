package corebridge

import (
	"os"
	"testing"

	"github.com/oldwinter/linger/mobile/internal/cache"
)

func TestMain(m *testing.M) {
	cache.SetDefaultOpener(cache.NewFastTestOpener())
	os.Exit(m.Run())
}

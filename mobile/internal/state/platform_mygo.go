//go:build !corebridge

package state

import (
	"net/http"

	"github.com/egoist/mygo/ui"
	"github.com/egoist/mygo/ui/netimage"
	"github.com/oldwinter/linger/mobile/internal/components"
)

type platformFields struct {
	// UI routers (one independent navigation stack per tab, read/mutated on UI thread).
	Routers [5]*ui.Router
}

func newPlatformFields() platformFields {
	return platformFields{
		Routers: [5]*ui.Router{
			ui.NewRouter("/rooms"),
			ui.NewRouter("/live"),
			ui.NewRouter("/work"),
			ui.NewRouter("/library"),
			ui.NewRouter("/more"),
		},
	}
}

func (s *AppStore) replacePlatformRouter(tab int, path string) {
	if tab >= 0 && tab < len(s.Routers) && s.Routers[tab] != nil {
		s.Routers[tab].Replace(path)
	}
}

func (s *AppStore) queuePlatformRouterLocked(tab int, path string) {
	s.uiPending = append(s.uiPending, func() {
		s.replacePlatformRouter(tab, path)
	})
}

func defaultHTTPClientReady(client *http.Client) {
	netimage.SetClient(client)
}

func defaultHapticsChanged(enabled bool) {
	components.SetHapticsEnabled(enabled)
}

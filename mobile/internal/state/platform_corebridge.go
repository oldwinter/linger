//go:build corebridge

package state

import "net/http"

type platformFields struct{}

func newPlatformFields() platformFields { return platformFields{} }

func (s *AppStore) replacePlatformRouter(_ int, _ string) {}

func (s *AppStore) queuePlatformRouterLocked(_ int, _ string) {}

func defaultHTTPClientReady(_ *http.Client) {}

func defaultHapticsChanged(_ bool) {}

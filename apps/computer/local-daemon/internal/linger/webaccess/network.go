package webaccess

import (
	"context"
	"net/http"

	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

func requireOnline(ctx context.Context, source, host string) error {
	if airgap.Enabled() {
		airgap.RecordBlocked(nil, networkactivity.Scope{}, source, "url", host)
		return airgap.ErrBlocked
	}
	return ctx.Err()
}

// Cancel work in progress too, including waits for a browser slot. Subscribe
// before checking the flag so a transition cannot be lost.
func onlineContext(parent context.Context, source, host string) (context.Context, func(), error) {
	ctx, cancel := context.WithCancel(parent)
	unsubscribe := airgap.OnChange(func(enabled bool) {
		if enabled {
			cancel()
		}
	})
	release := func() { unsubscribe(); cancel() }
	if err := requireOnline(ctx, source, host); err != nil {
		release()
		return nil, nil, err
	}
	return ctx, release, nil
}

type onlineTransport struct {
	base   http.RoundTripper
	source string
}

func (t onlineTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	if err := requireOnline(r.Context(), t.source, r.URL.Hostname()); err != nil {
		return nil, err
	}
	return t.base.RoundTrip(r)
}

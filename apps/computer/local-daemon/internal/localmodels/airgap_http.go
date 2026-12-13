package localmodels

import (
	"context"
	"net"
	"net/http"
	"net/url"

	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

type dialContextFn func(ctx context.Context, network, address string) (net.Conn, error)

func wrapAirgapDial(orig dialContextFn, source, kind string) dialContextFn {
	return func(ctx context.Context, network, address string) (net.Conn, error) {
		if airgap.Enabled() {
			host, _, err := net.SplitHostPort(address)
			if err != nil {
				host = address
			}
			airgap.RecordBlocked(nil, networkactivity.Scope{}, source, kind, host)
			return nil, airgap.ErrBlocked
		}
		return orig(ctx, network, address)
	}
}

// guardLocalModelsPublicClient wraps an existing *http.Client and its concrete
// *http.Transport so Air-Gapped Mode fails closed with 0 bytes off-device and
// zero DNS resolution while preserving the concrete *http.Transport type.
func guardLocalModelsPublicClient(
	client *http.Client,
	transport *http.Transport,
	blockAllDials bool,
	source string,
	kind string,
) *http.Client {
	if transport != nil {
		if blockAllDials {
			if origProxy := transport.Proxy; origProxy != nil {
				transport.Proxy = func(req *http.Request) (*url.URL, error) {
					if airgap.Enabled() {
						return nil, nil
					}
					return origProxy(req)
				}
			}
			transport.DialContext = wrapAirgapDial(transport.DialContext, source, kind)
		}
		airgap.RegisterTransport(transport)
	}
	if client != nil && blockAllDials {
		origRedirect := client.CheckRedirect
		client.CheckRedirect = func(req *http.Request, via []*http.Request) error {
			if airgap.Enabled() {
				host := ""
				if req != nil && req.URL != nil {
					host = req.URL.Hostname()
				}
				airgap.RecordBlocked(nil, networkactivity.Scope{}, source, kind, host)
				return airgap.ErrBlocked
			}
			if origRedirect != nil {
				return origRedirect(req, via)
			}
			return nil
		}
	}
	return client
}

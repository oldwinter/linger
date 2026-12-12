package localmodels

import (
	"net/http"

	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

// Clone the Client to preserve existing redirect, timeout and proxy policy.
func doObserved(client *http.Client, req *http.Request, source, kind string) (*http.Response, error) {
	clone := *client
	clone.Transport = networkactivity.DeviceTransport(client.Transport, source, kind, false)
	return clone.Do(req)
}

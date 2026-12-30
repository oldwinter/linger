package api

import "net/http"

// AuthEpoch returns the current monotonic auth epoch used to fence stale
// Set-Cookie renewals from requests started before an auth expiration,
// revocation, or re-verification boundary.
func (c *Client) AuthEpoch() uint64 {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.authEpoch
}

// BumpAuthEpoch advances and returns the client's auth epoch so any in-flight
// HTTP response captured under an older epoch drops stale Set-Cookie renewals.
func (c *Client) BumpAuthEpoch() uint64 {
	c.mu.Lock()
	c.authEpoch++
	epoch := c.authEpoch
	c.mu.Unlock()
	return epoch
}

// SetTokenSilent updates the in-memory token without invoking OnTokenChanged
// callbacks (used when rolling back an unpersisted in-memory cookie after
// expiration before a subsequent re-verification).
func (c *Client) SetTokenSilent(token string) {
	c.mu.Lock()
	c.token = token
	c.mu.Unlock()
}

func (c *Client) captureSessionCookieForEpoch(resp *http.Response, reqAuthEpoch uint64) {
	for _, ck := range resp.Cookies() {
		if ck.Name == SessionCookieName && ck.Value != "" {
			c.mu.Lock()
			if c.authEpoch != reqAuthEpoch {
				c.mu.Unlock()
				return
			}
			c.token = ck.Value
			cbEpoch := c.onTokenChangedEpoch
			cb := c.onTokenChanged
			c.mu.Unlock()
			if cbEpoch != nil {
				cbEpoch(ck.Value, reqAuthEpoch)
			} else if cb != nil {
				cb(ck.Value)
			}
			return
		}
	}
}

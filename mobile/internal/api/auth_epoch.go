package api

import (
	"context"
	"io"
	"net/http"
	"strings"
)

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

// AdvanceAuthEpochTo ensures the client's auth epoch is at least minEpoch,
// returning the resulting epoch so reconnects preserve monotonic fencing.
func (c *Client) AdvanceAuthEpochTo(minEpoch uint64) uint64 {
	c.mu.Lock()
	if minEpoch > c.authEpoch {
		c.authEpoch = minEpoch
	}
	epoch := c.authEpoch
	c.mu.Unlock()
	return epoch
}

// BumpAuthEpochAndSetTokenSilent atomically advances authEpoch (to at least
// minEpoch when greater than authEpoch+1) and optionally updates the in-memory
// token without invoking callbacks under one single lock.
func (c *Client) BumpAuthEpochAndSetTokenSilent(minEpoch uint64, token string, replaceToken bool) uint64 {
	c.mu.Lock()
	c.authEpoch++
	if minEpoch > c.authEpoch {
		c.authEpoch = minEpoch
	}
	if replaceToken {
		c.token = token
	}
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

// snapshotTokenAndAuthEpoch captures token and authEpoch atomically under a
// single read lock so outbound requests never combine a pre-bump token with a
// post-bump authEpoch (or vice versa).
func (c *Client) snapshotTokenAndAuthEpoch() (string, uint64) {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.token, c.authEpoch
}

func (c *Client) buildRequestWithAuthEpoch(ctx context.Context, method, fullURL string, body io.Reader, extraHeaders map[string]string) (*http.Request, uint64, error) {
	req, err := http.NewRequestWithContext(ctx, method, fullURL, body)
	if err != nil {
		return nil, 0, err
	}
	// Explicitly omit Origin and Sec-Fetch-Site so Companion Gateway CSRF checks pass.
	req.Header.Set("User-Agent", UserAgent)
	req.Header.Set("Accept", "application/json")

	token, reqAuthEpoch := c.snapshotTokenAndAuthEpoch()
	mode := c.Mode()
	if token != "" {
		switch mode {
		case AuthModeCompanion:
			req.Header.Set("Authorization", "Bearer "+token)
		case AuthModeDirect:
			req.Header.Set("Cookie", SessionCookieName+"="+token)
		}
	}
	for k, v := range extraHeaders {
		if strings.EqualFold(k, "Origin") || strings.EqualFold(k, "Sec-Fetch-Site") {
			continue
		}
		req.Header.Set(k, v)
	}
	return req, reqAuthEpoch, nil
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

package corebridge

import (
	"errors"
	"fmt"
	"net/url"
	"strings"
)

func canonicalDocOriginTuple(u *url.URL) (string, string, bool) {
	if u == nil || u.Scheme == "" || u.Host == "" {
		return "", "", false
	}
	scheme := strings.ToLower(u.Scheme)
	host := strings.ToLower(u.Hostname())
	if host == "" {
		return "", "", false
	}
	port := u.Port()
	if port == "" {
		switch scheme {
		case "https":
			port = "443"
		case "http":
			port = "80"
		}
	}
	return scheme, host + ":" + port, true
}

// validateDocPreviewURL ensures a signed document preview URL uses an allowed
// scheme, contains no embedded userinfo, and matches the connected Linger host
// origin (failing closed when hostBaseURL is empty and blocking file://,
// javascript:, data:, linger://, and arbitrary external origins).
func validateDocPreviewURL(previewURL, hostBaseURL string, allowPlainHTTP bool) error {
	raw := strings.TrimSpace(previewURL)
	if raw == "" {
		return errors.New("corebridge: document preview URL is empty")
	}
	u, err := url.Parse(raw)
	if err != nil {
		return fmt.Errorf("corebridge: invalid document preview URL: %w", err)
	}
	if u.User != nil {
		return errors.New("corebridge: document preview URL must not contain userinfo")
	}
	scheme := strings.ToLower(u.Scheme)
	switch scheme {
	case "https":
	case "http":
		if !allowPlainHTTP {
			return errors.New("corebridge: document preview URL uses plain HTTP while TLS is required")
		}
	default:
		return fmt.Errorf("corebridge: document preview URL scheme %q is blocked", u.Scheme)
	}
	s1, h1, ok1 := canonicalDocOriginTuple(u)
	if !ok1 {
		return errors.New("corebridge: document preview URL is missing host")
	}
	trimmedBase := strings.TrimSpace(hostBaseURL)
	if trimmedBase == "" {
		return errors.New("corebridge: connected host base URL is required to validate document preview URL")
	}
	base, bErr := url.Parse(trimmedBase)
	if bErr != nil {
		return errors.New("corebridge: invalid connected host base URL")
	}
	if base.User != nil {
		return errors.New("corebridge: connected host base URL must not contain userinfo")
	}
	s2, h2, ok2 := canonicalDocOriginTuple(base)
	if !ok2 || s1 != s2 || h1 != h2 {
		return errors.New("corebridge: document preview URL does not match connected host origin")
	}
	return nil
}

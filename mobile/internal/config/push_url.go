package config

import (
	"errors"
	"fmt"
	"net/url"
	"strings"
)

// ErrInvalidPushServiceURL indicates a Push Service URL violates HTTPS or URL
// safety rules (control/whitespace characters, embedded credentials, query or
// fragment components, or non-HTTPS scheme).
var ErrInvalidPushServiceURL = errors.New("config: invalid push service URL")

// ValidatePushServiceURL validates and normalizes a persisted Push Service base
// URL. Empty input returns ("", nil) so callers keep the existing or default
// Push Service URL.
func ValidatePushServiceURL(rawURL string) (string, error) {
	for i := 0; i < len(rawURL); i++ {
		if rawURL[i] < 0x20 || rawURL[i] == 0x7f {
			return "", fmt.Errorf("%w: URL contains control characters", ErrInvalidPushServiceURL)
		}
	}
	base := strings.TrimRight(strings.Trim(rawURL, " "), "/")
	if base == "" {
		return "", nil
	}
	for i := 0; i < len(base); i++ {
		if base[i] <= 0x20 || base[i] == 0x7f {
			return "", fmt.Errorf("%w: URL contains whitespace or control characters", ErrInvalidPushServiceURL)
		}
	}
	u, err := url.Parse(base)
	if err != nil {
		return "", fmt.Errorf("%w: %v", ErrInvalidPushServiceURL, err)
	}
	if u.User != nil {
		return "", fmt.Errorf("%w: URL must not contain embedded credentials", ErrInvalidPushServiceURL)
	}
	if u.Host == "" || strings.TrimSpace(u.Hostname()) == "" {
		return "", fmt.Errorf("%w: URL must specify a host", ErrInvalidPushServiceURL)
	}
	if strings.ContainsAny(u.Host, "\\@") {
		return "", fmt.Errorf("%w: malformed host authority", ErrInvalidPushServiceURL)
	}
	if u.RawQuery != "" || u.Fragment != "" {
		return "", fmt.Errorf("%w: base URL must not contain query or fragment", ErrInvalidPushServiceURL)
	}
	if !strings.EqualFold(u.Scheme, "https") {
		return "", fmt.Errorf("%w: push service URL must use https://", ErrInvalidPushServiceURL)
	}
	return base, nil
}

package googleoauth

import (
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// Official Google OAuth 2.0 and REST API endpoints. Production clients are
// strictly locked to these HTTPS Google origins.
const (
	DefaultAuthEndpoint    = "https://accounts.google.com/o/oauth2/v2/auth"
	DefaultTokenEndpoint   = "https://oauth2.googleapis.com/token" //nolint:gosec // Official Google OAuth 2.0 public token endpoint URL, not a credential.
	DefaultRevokeEndpoint  = "https://oauth2.googleapis.com/revoke"
	DefaultGmailAPIBase    = "https://gmail.googleapis.com"
	DefaultCalendarAPIBase = "https://www.googleapis.com"
	DefaultDriveAPIBase    = "https://www.googleapis.com"

	defaultHTTPTimeout    = 30 * time.Second
	defaultMaxJSONBytes   = 5 * 1024 * 1024  // 5 MiB
	defaultMaxMediaBytes  = 10 * 1024 * 1024 // 10 MiB
	defaultRevokeTimeout  = 15 * time.Second
	defaultStateTTL       = 5 * time.Minute
	defaultRefreshSkew    = 60 * time.Second
	maxCredentialFileSize = 256 * 1024 // 256 KiB
)

var allowedOfficialHosts = map[string]bool{
	"accounts.google.com":   true,
	"oauth2.googleapis.com": true,
	"gmail.googleapis.com":  true,
	"www.googleapis.com":    true,
}

// Endpoints holds the Google OAuth and REST API base URLs used by Manager and
// the Gmail/Calendar/Drive adapters. Production callers should use
// DefaultEndpoints; arbitrary non-Google URLs are rejected to prevent SSRF.
type Endpoints struct {
	AuthURL      string
	TokenURL     string
	RevokeURL    string
	GmailBase    string
	CalendarBase string
	DriveBase    string

	allowLoopbackTest bool
}

// DefaultEndpoints returns the official HTTPS Google OAuth and API endpoints.
func DefaultEndpoints() Endpoints {
	return Endpoints{
		AuthURL:      DefaultAuthEndpoint,
		TokenURL:     DefaultTokenEndpoint,
		RevokeURL:    DefaultRevokeEndpoint,
		GmailBase:    DefaultGmailAPIBase,
		CalendarBase: DefaultCalendarAPIBase,
		DriveBase:    DefaultDriveAPIBase,
	}
}

// TestEndpoints builds an Endpoints configuration for automated tests backed by
// loopback httptest servers. Every non-empty URL must target a loopback host
// (127.0.0.1, ::1, or localhost); non-loopback targets are rejected.
func TestEndpoints(ep Endpoints) (Endpoints, error) {
	resolved := DefaultEndpoints()
	resolved.allowLoopbackTest = true
	if ep.AuthURL != "" {
		resolved.AuthURL = ep.AuthURL
	}
	if ep.TokenURL != "" {
		resolved.TokenURL = ep.TokenURL
	}
	if ep.RevokeURL != "" {
		resolved.RevokeURL = ep.RevokeURL
	}
	if ep.GmailBase != "" {
		resolved.GmailBase = ep.GmailBase
	}
	if ep.CalendarBase != "" {
		resolved.CalendarBase = ep.CalendarBase
	}
	if ep.DriveBase != "" {
		resolved.DriveBase = ep.DriveBase
	}
	for name, raw := range map[string]string{
		"auth":     resolved.AuthURL,
		"token":    resolved.TokenURL,
		"revoke":   resolved.RevokeURL,
		"gmail":    resolved.GmailBase,
		"calendar": resolved.CalendarBase,
		"drive":    resolved.DriveBase,
	} {
		if err := validateEndpointURL(raw, true); err != nil {
			return Endpoints{}, fmt.Errorf("%s endpoint: %w", name, err)
		}
		if name != "auth" {
			if err := validateEndpointNoQuery(raw); err != nil {
				return Endpoints{}, fmt.Errorf("%s endpoint: %w", name, err)
			}
		}
	}
	return resolved, nil
}

// ValidateOfficialGoogleURL verifies that raw targets one of Google's official
// HTTPS OAuth or API origins with no embedded credentials or non-default ports.
func ValidateOfficialGoogleURL(raw string) error {
	return validateEndpointURL(raw, false)
}

func (e Endpoints) validate() error {
	urls := map[string]string{
		"auth":     e.AuthURL,
		"token":    e.TokenURL,
		"revoke":   e.RevokeURL,
		"gmail":    e.GmailBase,
		"calendar": e.CalendarBase,
		"drive":    e.DriveBase,
	}
	for name, raw := range urls {
		if err := validateEndpointURL(raw, e.allowLoopbackTest); err != nil {
			return fmt.Errorf("%s endpoint: %w", name, err)
		}
		if name != "auth" {
			if err := validateEndpointNoQuery(raw); err != nil {
				return fmt.Errorf("%s endpoint: %w", name, err)
			}
		}
	}
	return nil
}

func validateEndpointURL(raw string, allowLoopback bool) error {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return fmt.Errorf("%w: endpoint URL is empty", ErrUnsafeEndpoint)
	}
	parsed, err := url.Parse(trimmed)
	if err != nil {
		return fmt.Errorf("%w: malformed URL: %w", ErrUnsafeEndpoint, err)
	}
	if parsed.User != nil {
		return fmt.Errorf("%w: userinfo is not allowed in endpoint URL", ErrUnsafeEndpoint)
	}
	if parsed.Fragment != "" {
		return fmt.Errorf("%w: fragment is not allowed in endpoint URL", ErrUnsafeEndpoint)
	}
	host := strings.ToLower(parsed.Hostname())
	if host == "" {
		return fmt.Errorf("%w: missing hostname", ErrUnsafeEndpoint)
	}
	if allowedOfficialHosts[host] {
		if parsed.Scheme != "https" {
			return fmt.Errorf("%w: official Google endpoint must use https", ErrUnsafeEndpoint)
		}
		if port := parsed.Port(); port != "" && port != "443" {
			return fmt.Errorf("%w: non-standard port %q is not allowed", ErrUnsafeEndpoint, port)
		}
		return nil
	}
	if allowLoopback && isLoopbackHost(host) {
		if parsed.Scheme != "http" && parsed.Scheme != "https" {
			return fmt.Errorf("%w: loopback test endpoint must use http or https", ErrUnsafeEndpoint)
		}
		return nil
	}
	return fmt.Errorf("%w: host %q is not an official Google API origin", ErrUnsafeEndpoint, host)
}

func isLoopbackHost(host string) bool {
	if host == "localhost" {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

func newSecureHTTPClient(timeout time.Duration, base *http.Client) *http.Client {
	if timeout <= 0 {
		timeout = defaultHTTPTimeout
	}
	var transport http.RoundTripper
	if base != nil {
		transport = base.Transport
	}
	return &http.Client{
		Transport: transport,
		Timeout:   timeout,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			// Refuse automatic redirects so bearer tokens and OAuth secrets can
			// never be forwarded to an unintended host.
			return errors.New("redirects are disabled for Google API requests")
		},
	}
}

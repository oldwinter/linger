package imchannel

import (
	"fmt"
	"net/http"
	"net/url"
	"strings"

	"github.com/simplexai-labs/linger/secguard-go/netaddr"
)

// ValidateLingerXSelfHostedURL applies the same URL policy used by Matrix and
// Mattermost. DNS/IP validation is repeated by the guarded HTTP transport at
// connect time, so a rebinding cannot bypass the policy after configuration.
func ValidateLingerXSelfHostedURL(raw string, allowPrivate, _ bool) error {
	if len(strings.TrimSpace(raw)) > selfHostedURLMaxLen {
		return fmt.Errorf("%w: URL is too long", ErrInvalid)
	}
	parsed, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || parsed.Host == "" || parsed.User != nil {
		return fmt.Errorf("%w: URL must not contain credentials", ErrInvalid)
	}
	if parsed.Scheme != "https" && !(allowPrivate && parsed.Scheme == "http") {
		return fmt.Errorf("%w: only https is allowed unless private-network access is explicitly enabled", ErrInvalid)
	}
	if err := netaddr.ValidateHostSyntax(parsed.Hostname()); err != nil {
		return fmt.Errorf("%w: %w", ErrInvalid, err)
	}
	host := netaddr.NormalizeHost(parsed.Hostname())
	if netaddr.IsMetadataHostname(host) || host == "169.254.169.254" || host == "169.254.170.2" || host == "fd00:ec2::254" {
		return fmt.Errorf("%w: cloud metadata endpoints are never allowed", ErrInvalid)
	}
	if !allowPrivate {
		if err := netaddr.ValidatePublicHostSyntax(host); err != nil {
			return fmt.Errorf("%w: private or local host is not allowed", ErrInvalid)
		}
	}
	return nil
}

// NewLingerXSelfHostedHTTPClient binds DNS validation to the actual dial. The
// transport resolves every address, dials only an address that passed policy,
// and never follows a redirect to an unvalidated target.
func NewLingerXSelfHostedHTTPClient(raw string, allowPrivate bool) (*http.Client, error) {
	if err := ValidateLingerXSelfHostedURL(raw, allowPrivate, false); err != nil {
		return nil, err
	}
	policy := netaddr.PolicyPublicOnly
	if allowPrivate {
		policy = netaddr.PolicyAllowPrivate
	}
	return netaddr.NewHTTPClient(netaddr.ClientOptions{Policy: policy}), nil
}

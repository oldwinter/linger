package sso

import "errors"

// Sentinel errors returned by the OIDC SSO authentication and verification engine.
var (
	// ErrInvalidConfig indicates an incomplete or invalid provider configuration.
	ErrInvalidConfig = errors.New("sso: invalid configuration")
	// ErrSSRFBlocked indicates an outbound request target was rejected by SSRF rules.
	ErrSSRFBlocked = errors.New("sso: outbound target blocked by SSRF policy")
	// ErrInvalidScheme indicates a URL scheme other than http or https was supplied.
	ErrInvalidScheme = errors.New("sso: unsupported URL scheme")
	// ErrIMDSBlocked indicates a target resolved to a cloud metadata endpoint.
	ErrIMDSBlocked = errors.New("sso: cloud metadata endpoint is forbidden")
	// ErrPrivateLANBlocked indicates a target resolved to a private or loopback IP when disallowed.
	ErrPrivateLANBlocked = errors.New("sso: private LAN target is disallowed")
	// ErrDiscoveryFailed indicates OIDC discovery metadata could not be fetched or parsed.
	ErrDiscoveryFailed = errors.New("sso: OIDC discovery failed")
	// ErrJWKSFetchFailed indicates a remote JWKS document could not be fetched or parsed.
	ErrJWKSFetchFailed = errors.New("sso: JWKS fetch failed")
	// ErrInvalidJWKS indicates a JWKS JSON payload is malformed or contains no valid keys.
	ErrInvalidJWKS = errors.New("sso: invalid JWKS payload")
	// ErrKeyNotFound indicates no matching verification key was found in the JWKS.
	ErrKeyNotFound = errors.New("sso: verification key not found")
	// ErrAmbiguousKey indicates multiple verification keys match a token lacking a kid header.
	ErrAmbiguousKey = errors.New("sso: ambiguous verification key for token without kid")
	// ErrMalformedJWT indicates the compact JWS string is syntactically invalid.
	ErrMalformedJWT = errors.New("sso: malformed JWT")
	// ErrAlgNone indicates the token header uses the forbidden "none" or empty algorithm.
	ErrAlgNone = errors.New("sso: JWT algorithm none is forbidden")
	// ErrSymmetricAlgForbidden indicates the token header attempts symmetric HMAC algorithm confusion.
	ErrSymmetricAlgForbidden = errors.New("sso: symmetric JWT algorithm is forbidden")
	// ErrUnsupportedAlg indicates the token header specifies an unsupported signing algorithm.
	ErrUnsupportedAlg = errors.New("sso: unsupported JWT algorithm")
	// ErrInvalidSignature indicates the cryptographic signature check failed.
	ErrInvalidSignature = errors.New("sso: invalid JWT signature")
	// ErrInvalidIssuer indicates the token issuer claim does not match the configured issuer.
	ErrInvalidIssuer = errors.New("sso: invalid token issuer")
	// ErrInvalidSubject indicates the token is missing a subject claim.
	ErrInvalidSubject = errors.New("sso: missing token subject")
	// ErrInvalidAudience indicates the token audience does not authorize the configured client.
	ErrInvalidAudience = errors.New("sso: invalid token audience")
	// ErrInvalidNonce indicates the token nonce claim does not match the expected nonce.
	ErrInvalidNonce = errors.New("sso: invalid token nonce")
	// ErrInvalidState indicates the OAuth2 callback state does not match the expected state.
	ErrInvalidState = errors.New("sso: invalid OAuth state")
	// ErrInvalidPKCE indicates the PKCE S256 verifier does not match the expected challenge.
	ErrInvalidPKCE = errors.New("sso: invalid PKCE verifier")
	// ErrTokenExpired indicates the token exp claim is missing or in the past.
	ErrTokenExpired = errors.New("sso: token expired")
	// ErrTokenNotYetValid indicates the token nbf claim is in the future.
	ErrTokenNotYetValid = errors.New("sso: token not yet valid")
	// ErrTokenIssuedInFuture indicates the token iat claim is in the future beyond clock skew.
	ErrTokenIssuedInFuture = errors.New("sso: token issued in the future")
	// ErrTokenTooOld indicates the token age exceeds the configured maximum.
	ErrTokenTooOld = errors.New("sso: token exceeds maximum allowed age")
	// ErrTokenExchangeFailed indicates the authorization code exchange failed at the IdP.
	ErrTokenExchangeFailed = errors.New("sso: authorization code exchange failed")
)

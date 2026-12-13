// Package sso implements an OpenID Connect (OIDC) authentication and ID token
// verification engine using only the Go standard library cryptographic and
// networking packages.
//
// It supports OIDC Discovery with manual endpoint overrides (for Keycloak,
// Okta, Microsoft Entra ID, Feishu, WeCom, and Authing), PKCE S256 with state
// and nonce verification, cached remote JWKS and air-gapped static JWKS JSON,
// strict asymmetric JWT verification (RS256, ES256, EdDSA), RBAC group-to-role
// mapping with a safe member fallback, and SSRF-hardened outbound HTTP requests
// that unconditionally block cloud instance metadata endpoints.
package sso

package computercli

import (
	"context"
	"errors"
	"fmt"
	"io"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/googleoauth"
)

const defaultGoogleConnectTimeout = 5 * time.Minute

type googleScopesReport struct {
	Version   int                     `json:"version"`
	AuthMode  string                  `json:"auth_mode"`
	Available []googleoauth.ScopeInfo `json:"available"`
	Granted   []string                `json:"granted"`
}

func (c *cli) googleStoreDirectory(configPath string) string {
	base := filepath.Dir(configPath)
	if base == "" || base == "." {
		base = c.deps.homeDirectory
	}
	return filepath.Join(base, "google-oauth")
}

func (c *cli) newGoogleOAuthManager(configPath string) (*googleoauth.Manager, error) {
	storeDir := c.googleStoreDirectory(configPath)
	if c.deps.googleOAuthManager != nil {
		return c.deps.googleOAuthManager(storeDir)
	}
	store := googleoauth.NewFileStore(storeDir)
	return googleoauth.NewManager(store)
}

func (c *cli) executeGoogle(ctx context.Context, parsed command) (int, error) {
	mgr, err := c.newGoogleOAuthManager(parsed.configPath)
	if err != nil {
		return 0, newError(categoryInternal, err.Error())
	}
	switch parsed.name {
	case "google-status":
		status, err := mgr.Status(ctx)
		if err != nil {
			return 0, newError(categoryInternal, err.Error())
		}
		if parsed.json {
			c.out(marshalReport(status))
		} else {
			c.out(formatGoogleStatus(status))
		}
		return 0, nil
	case "google-scopes":
		status, err := mgr.Status(ctx)
		if err != nil {
			return 0, newError(categoryInternal, err.Error())
		}
		report := googleScopesReport{
			Version:   1,
			AuthMode:  googleoauth.AuthModeDirectOAuth,
			Available: googleoauth.Catalog(),
			Granted:   status.Scopes,
		}
		if parsed.json {
			c.out(marshalReport(report))
		} else {
			c.out(formatGoogleScopes(report))
		}
		return 0, nil
	case "google-disconnect":
		result, err := mgr.Disconnect(ctx, !parsed.googleNoRevoke)
		if err != nil {
			return 0, newError(categoryInternal, err.Error())
		}
		if parsed.json {
			c.out(marshalReport(result))
		} else {
			c.out(formatGoogleDisconnect(result))
		}
		return 0, nil
	case "google-connect":
		return c.executeGoogleConnect(ctx, mgr, parsed)
	default:
		return 0, newError(categoryUsage, "Unknown google subcommand")
	}
}

func (c *cli) executeGoogleConnect(ctx context.Context, mgr *googleoauth.Manager, parsed command) (int, error) {
	var clientSecret string
	if parsed.googleClientSecretStdin {
		secret, err := c.readGoogleClientSecret()
		if err != nil {
			return 0, err
		}
		clientSecret = secret
	}
	if parsed.googleSaveOnly {
		if strings.TrimSpace(parsed.googleClientID) == "" {
			return 0, newError(categoryUsage, "google connect --save-only requires --client-id <id>")
		}
		status, err := mgr.SaveClientCredentials(ctx, parsed.googleClientID, clientSecret, parsed.googleScopes)
		if err != nil {
			return 0, mapGoogleCLIError(err)
		}
		if parsed.json {
			c.out(marshalReport(status))
		} else {
			c.out(formatGoogleStatus(status))
		}
		return 0, nil
	}

	timeout := defaultGoogleConnectTimeout
	if parsed.googleTimeoutSeconds > 0 {
		timeout = time.Duration(parsed.googleTimeoutSeconds) * time.Second
	}
	connectCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	session, err := mgr.StartLoopbackSession(connectCtx, googleoauth.ConnectOptions{
		ClientID:     parsed.googleClientID,
		ClientSecret: clientSecret,
		Scopes:       parsed.googleScopes,
		StateTTL:     timeout,
	})
	if err != nil {
		return 0, mapGoogleCLIError(err)
	}
	defer func() { _ = session.Close() }()

	if !parsed.json {
		c.out("Google Direct OAuth loopback listener ready.\n")
		c.out("Authorize URL: " + session.AuthorizeURL + "\n")
	}
	if !parsed.googleNoBrowser && c.deps.openGoogleBrowser != nil {
		if openErr := c.deps.openGoogleBrowser(session.AuthorizeURL); openErr != nil && !parsed.json {
			c.out("Could not open browser automatically; open the Authorize URL above in your browser.\n")
		}
	}

	status, err := session.Wait(connectCtx)
	if err != nil {
		return 0, mapGoogleCLIError(err)
	}
	if parsed.json {
		c.out(marshalReport(status))
	} else {
		c.out(formatGoogleStatus(status))
	}
	return 0, nil
}

func (c *cli) readGoogleClientSecret() (string, error) {
	if c.deps.stdin == nil {
		return "", newError(categoryUsage, "No standard input is available for --client-secret-stdin")
	}
	var restore func()
	if c.deps.rawTerminal != nil {
		if fn, ok, err := c.deps.rawTerminal(); err == nil && ok {
			restore = fn
			defer restore()
		}
	}
	raw, err := io.ReadAll(io.LimitReader(c.deps.stdin, 4096+1))
	if err != nil {
		return "", newError(categoryUsage, "Could not read Google OAuth client secret from stdin")
	}
	if len(raw) > 4096 {
		return "", newError(categoryUsage, "Google OAuth client secret exceeds maximum length")
	}
	secret := strings.TrimSpace(string(raw))
	if secret == "" {
		return "", newError(categoryUsage, "Google OAuth client secret from stdin is empty")
	}
	return secret, nil
}

func mapGoogleCLIError(err error) error {
	switch {
	case errors.Is(err, googleoauth.ErrInvalidInput),
		errors.Is(err, googleoauth.ErrInvalidScope),
		errors.Is(err, googleoauth.ErrUnsafeEndpoint):
		return newError(categoryUsage, err.Error())
	case errors.Is(err, context.DeadlineExceeded):
		return newError(categoryCredential, "Timed out waiting for Google OAuth loopback callback")
	case errors.Is(err, googleoauth.ErrInvalidState),
		errors.Is(err, googleoauth.ErrStateExpired),
		errors.Is(err, googleoauth.ErrTokenRevoked):
		return newError(categoryCredential, err.Error())
	default:
		return newError(categoryInternal, err.Error())
	}
}

func formatGoogleStatus(status googleoauth.StatusReport) string {
	var b strings.Builder
	fmt.Fprintf(&b, "Auth mode: %s\n", status.AuthMode)
	fmt.Fprintf(&b, "Configured: %t\n", status.Configured)
	fmt.Fprintf(&b, "Connected: %t\n", status.Connected)
	if status.ClientIDMasked != "" {
		fmt.Fprintf(&b, "Client ID: %s\n", status.ClientIDMasked)
	}
	if status.AccountEmail != "" {
		fmt.Fprintf(&b, "Account: %s\n", status.AccountEmail)
	}
	if len(status.Scopes) > 0 {
		fmt.Fprintf(&b, "Scopes: %s\n", strings.Join(status.Scopes, ", "))
	} else {
		b.WriteString("Scopes: none\n")
	}
	if status.TokenExpiresAt != nil {
		fmt.Fprintf(&b, "Token expires at: %s\n", status.TokenExpiresAt.UTC().Format(time.RFC3339))
	}
	fmt.Fprintf(&b, "Token healthy: %t\n", status.TokenHealthy)
	fmt.Fprintf(&b, "Storage backend: %s\n", status.StorageBackend)
	return b.String()
}

func formatGoogleScopes(report googleScopesReport) string {
	var b strings.Builder
	b.WriteString("Selectable least-privilege Google scopes:\n")
	for _, scope := range report.Available {
		mark := "[ ]"
		if slices.Contains(report.Granted, scope.Key) {
			mark = "[x]"
		}
		fmt.Fprintf(&b, "  %s %-18s (%s, %s) %s\n", mark, scope.Key, scope.Service, scope.Access, scope.Description)
	}
	return b.String()
}

func formatGoogleDisconnect(result googleoauth.DisconnectResult) string {
	var b strings.Builder
	b.WriteString("Direct Google OAuth credentials removed locally.\n")
	if result.RemoteRevoked {
		b.WriteString("Google OAuth token revoked remotely.\n")
	} else if result.RevokeWarning != "" {
		fmt.Fprintf(&b, "Remote revocation warning: %s\n", result.RevokeWarning)
	}
	return b.String()
}

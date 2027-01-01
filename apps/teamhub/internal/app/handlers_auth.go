package app

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/account"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/contracts-go/teamhubinternal"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

// login checks the client address's failure count, verifies the password with
// a hash permit and no database lock, and only then locks the Account row
// briefly to recheck the verified hash and create the Session.
func (a *App) login(c *gin.Context) {
	if !a.requireJSONContentType(c) {
		return
	}
	var request httpapi.LoginRequest
	if err := decodeJSON(c, &request); err != nil || request.Password == nil || len(*request.Password) == 0 {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "email and password are required")
		return
	}
	if len(*request.Password) > account.PasswordMaxBytes {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", fmt.Sprintf("password must be at most %d bytes", account.PasswordMaxBytes))
		return
	}
	identifier := strings.TrimSpace(request.Identifier)
	if identifier == "" || len(identifier) > 320 {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "email and password are required")
		return
	}
	address := c.GetString(clientAddressKey)
	if wait := a.loginFailures.retryAfter(address); wait > 0 {
		writeRetryAfter(c, wait)
		a.writeError(c, http.StatusTooManyRequests, "RATE_LIMITED", "too many failed sign-in attempts; try again later")
		return
	}
	ctx := c.Request.Context()
	accountRow, err := a.sessions.AccountByEmail(ctx, identifier)
	found := err == nil
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		a.internalError(c, "load account", err)
		return
	}
	release, err := a.passwordHashes.Acquire(ctx)
	if errors.Is(err, account.ErrHashBusy) {
		writeRetryAfter(c, time.Second)
		a.writeError(c, http.StatusTooManyRequests, "RATE_LIMITED", "too many password checks are in progress; try again")
		return
	}
	if err != nil {
		a.internalError(c, "acquire login hash permit", err)
		return
	}
	verified := false
	if found {
		verified, _ = a.verifyPassword(*request.Password, accountRow.PasswordHash)
	} else {
		// Run one Argon2id computation with default parameters for a nonexistent account, so login timing does not reveal whether the account exists.
		_, _ = account.HashPassword(*request.Password)
	}
	release()
	if !verified {
		a.loginFailures.fail(address)
		a.writeError(c, http.StatusUnauthorized, "INVALID_CREDENTIALS", "email or password is incorrect")
		return
	}
	if a.cfg.Enterprise.Mode && a.enterprise != nil {
		if err := a.enterprise.CheckPasswordLoginAllowed(ctx, accountRow.ID); err != nil {
			a.writeEnterpriseError(c, "check enterprise password login", err)
			return
		}
	}
	sessionTTL, maxLifetime, err := a.resolveSessionLifetimes(ctx, accountRow.ID, "")
	if err != nil {
		a.internalError(c, "resolve session lifetime", err)
		return
	}
	token := make([]byte, 32)
	if _, err := rand.Read(token); err != nil {
		a.internalError(c, "generate session token", err)
		return
	}
	expiresAt := time.Now().UTC().Add(sessionTTL)
	// The database stores only the token digest; the random raw token is returned to the client only in an HttpOnly Cookie.
	created, err := a.sessions.CreateWithMaxLifetime(ctx, accountRow.ID, accountRow.PasswordHash, tokenDigest(token), expiresAt, maxLifetime)
	if errors.Is(err, account.ErrStaleCredentials) {
		// A password changed since the unlocked read means the verified one is stale.
		a.loginFailures.fail(address)
		a.writeError(c, http.StatusUnauthorized, "INVALID_CREDENTIALS", "email or password is incorrect")
		return
	}
	if err != nil {
		a.internalError(c, "create session", err)
		return
	}
	a.loginFailures.succeed(address)
	session := store.GetActiveSessionRow{
		ID: created.ID, AccountID: accountRow.ID, CreatedAt: created.CreatedAt,
		ExpiresAt: created.ExpiresAt, Email: accountRow.Email, AccountCreatedAt: accountRow.CreatedAt,
	}
	a.writeAuthenticatedSession(c, http.StatusOK, session, token)
}

func writeRetryAfter(c *gin.Context, wait time.Duration) {
	c.Header("Retry-After", strconv.Itoa(max(1, int(math.Ceil(wait.Seconds())))))
}

func (a *App) writeAuthenticatedSession(c *gin.Context, status int, session store.GetActiveSessionRow, token []byte) {
	model, err := a.sessionModel(c.Request.Context(), session)
	if err != nil {
		a.internalError(c, "resolve session identity", err)
		return
	}
	expiresAt := session.ExpiresAt.Time
	a.setSessionCookie(c, token, expiresAt)
	c.JSON(status, model)
}

func (a *App) setSessionCookie(c *gin.Context, token []byte, expiresAt time.Time) {
	http.SetCookie(c.Writer, &http.Cookie{
		Name: a.cfg.CookieName, Value: hex.EncodeToString(token), Path: "/",
		Expires: expiresAt, MaxAge: max(1, int(time.Until(expiresAt).Seconds())), HttpOnly: true,
		Secure: a.cfg.CookieSecure, SameSite: http.SameSiteLaxMode,
	})
}

func (a *App) logout(c *gin.Context) {
	if value, err := c.Cookie(a.cfg.CookieName); err == nil {
		if token, decodeErr := hex.DecodeString(value); decodeErr == nil && len(token) == 32 {
			digest := tokenDigest(token)
			if err := a.sessions.Revoke(c.Request.Context(), digest); err != nil {
				a.internalError(c, "revoke session", err)
				return
			}
			a.notifySessionTokenRevoked(digest)
		}
	}
	http.SetCookie(c.Writer, &http.Cookie{
		Name: a.cfg.CookieName, Value: "", Path: "/", MaxAge: -1,
		Expires: time.Unix(1, 0), HttpOnly: true, Secure: a.cfg.CookieSecure, SameSite: http.SameSiteLaxMode,
	})
	c.Status(http.StatusNoContent)
}

// Only explicit foreground activity renews a Session; reads and stream heartbeats do not.
func (a *App) renewSession(c *gin.Context) {
	principal := currentPrincipal(c)
	ctx := c.Request.Context()
	sessionTTL, maxLifetime, err := a.resolveSessionLifetimes(ctx, principal.Session.AccountID, principal.Session.HumanTenantID)
	if err != nil {
		a.internalError(c, "resolve session lifetime", err)
		return
	}
	session, err := a.sessions.RenewWithMaxLifetime(ctx, principal.Token, sessionTTL, maxLifetime)
	if errors.Is(err, pgx.ErrNoRows) {
		a.writeError(c, http.StatusUnauthorized, "UNAUTHENTICATED", "authentication is invalid or expired")
		return
	}
	if err != nil {
		a.internalError(c, "renew session", err)
		return
	}
	value, _ := c.Cookie(a.cfg.CookieName)
	token, _ := hex.DecodeString(value)
	c.Header("Cache-Control", "no-store")
	a.writeAuthenticatedSession(c, http.StatusOK, session, token)
}

func (a *App) resolveSessionLifetimes(ctx context.Context, accountID, primaryTenantID string) (idleTTL, maxLifetime time.Duration, err error) {
	baseIdle := a.cfg.EffectiveSessionTTL()
	baseMax := a.cfg.EffectiveSessionMaxLifetime()
	if !a.cfg.Enterprise.Mode || a.enterprise == nil {
		return baseIdle, baseMax, nil
	}
	var tenantIDs []string
	if primaryTenantID != "" {
		tenantIDs = append(tenantIDs, primaryTenantID)
	}
	if a.sessions != nil && accountID != "" {
		actors, actorsErr := a.sessions.Actors(ctx, accountID)
		if actorsErr != nil {
			return 0, 0, fmt.Errorf("list actors for session lifetime: %w", actorsErr)
		}
		for _, actor := range actors {
			if actor.TenantID != "" {
				tenantIDs = append(tenantIDs, actor.TenantID)
			}
		}
	}
	return a.enterprise.EffectiveSessionLifetimes(ctx, accountID, tenantIDs, baseIdle, baseMax)
}

func (a *App) getSession(c *gin.Context) {
	model, err := a.sessionModel(c.Request.Context(), currentPrincipal(c).Session)
	if err != nil {
		a.internalError(c, "resolve session", err)
		return
	}
	c.JSON(http.StatusOK, model)
}

func (a *App) getCurrentIdentity(c *gin.Context) {
	p := currentPrincipal(c)
	model, err := a.identity(c.Request.Context(), p.Session)
	if err != nil {
		a.internalError(c, "resolve identity", err)
		return
	}
	if !a.cfg.Enterprise.Mode || a.enterprise == nil {
		c.JSON(http.StatusOK, model)
		return
	}
	statusView, err := a.enterprise.GetStatus(c.Request.Context(), p.Session.HumanTenantID, p.OrgRole)
	if err != nil {
		a.internalError(c, "resolve enterprise identity", err)
		return
	}
	lic := toAPILicenseDecision(statusView.License)
	c.JSON(http.StatusOK, currentIdentityEnterpriseResponse{
		CurrentIdentity: model,
		Enterprise: &enterpriseIdentitySummary{
			EnterpriseMode: true,
			StrictAirgap:   statusView.StrictAirgap,
			OrgID:          statusView.Organization.ID,
			OrgSlug:        statusView.Organization.Slug,
			OrgName:        statusView.Organization.DisplayName,
			OrgRole:        p.OrgRole,
			MemberStatus:   p.MemberStatus,
			LicenseState:   lic.State,
			Modules:        lic.EffectiveModules,
		},
	})
}

var errJSONContainsNUL = errors.New("JSON payload must not contain NUL bytes")

func decodeJSON(c *gin.Context, target any) error {
	return decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, 1<<20), target, "request body must contain one JSON object")
}

func decodeJSONWithNumbers(c *gin.Context, target any) error {
	return decodeStrictJSONWithNumbers(http.MaxBytesReader(c.Writer, c.Request.Body, 1<<20), target, "request body must contain one JSON object")
}

// hasDedicatedNULValidation reports request targets whose handlers perform
// recursive NUL/UTF-8 validation to emit a domain-specific 400 error code
// (such as INVALID_CARD for typed-card decision responses).
func hasDedicatedNULValidation(target any) bool {
	switch target.(type) {
	case *httpapi.DecisionRequest, *teamhubinternal.InternalIMChannelDecisionRequest:
		return true
	default:
		return false
	}
}

func decodeStrictJSON(reader io.Reader, target any, multipleValueMessage string) error {
	return decodeStrictJSONOptions(reader, target, multipleValueMessage, false)
}

func decodeStrictJSONWithNumbers(reader io.Reader, target any, multipleValueMessage string) error {
	return decodeStrictJSONOptions(reader, target, multipleValueMessage, true)
}

func decodeStrictJSONOptions(reader io.Reader, target any, multipleValueMessage string, useNumber bool) error {
	if reader == nil {
		return io.EOF
	}
	data, err := io.ReadAll(reader)
	if err != nil {
		return err
	}
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	if useNumber {
		decoder.UseNumber()
	}
	if err := decoder.Decode(target); err != nil {
		if key := agentExecutionClaimFromDecodeError(err); key != "" {
			return agentExecutionClaimError{Key: key}
		}
		return err
	}
	if err := decoder.Decode(&struct{}{}); !errors.Is(err, io.EOF) {
		return errors.New(multipleValueMessage)
	}
	if !hasDedicatedNULValidation(target) && jsonContainsNUL(data) {
		return errJSONContainsNUL
	}
	return nil
}

func (a *App) internalError(c *gin.Context, action string, err error) {
	requestID, _ := c.Get("request_id")
	// A client disconnect is expected only if the request itself was canceled
	// and every error cause is cancellation. Keep mixed failures visible.
	if c.Request != nil && isRequestCanceledError(c.Request.Context(), err) {
		a.logger.Info(action, "request_id", requestID, "outcome", "request_canceled")
		c.Set("request_canceled", true)
		c.Abort()
		return
	}
	if a.writeDatabaseFailure(c, action, err) {
		return
	}
	a.logger.Error(action, "request_id", requestID, "error", safeErrorLogValue(err))
	a.writeError(c, http.StatusInternalServerError, "INTERNAL_ERROR", "an unexpected error occurred")
}

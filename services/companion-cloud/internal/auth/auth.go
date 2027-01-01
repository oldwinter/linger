package auth

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"flag"
	"fmt"
	"net/http"
	"net/mail"
	"strconv"
	"strings"
	"time"

	"golang.org/x/crypto/scrypt"

	"github.com/oldwinter/lingerx-companion-cloud/internal/config"
	"github.com/oldwinter/lingerx-companion-cloud/internal/httpx"
	"github.com/oldwinter/lingerx-companion-cloud/internal/storage"
)

const (
	scryptN      = 16384
	scryptR      = 8
	scryptP      = 1
	scryptKeyLen = 32
	tokenPrefix  = "lgrt_"
)

var (
	ErrInvalidEmail       = errors.New("invalid email address")
	ErrWeakPassword       = errors.New("password must be at least 8 characters")
	ErrEmailTaken         = errors.New("email is already registered")
	ErrInvalidCredentials = errors.New("invalid email or password")
	ErrUnauthorized       = errors.New("unauthorized")
	ErrDeviceLimitReached = errors.New("active device limit reached for current plan")
	ErrDeviceNotFound     = errors.New("device not found")
)

type ctxKey struct{}

// Principal identifies an authenticated user and device session.
type Principal struct {
	UserID   string `json:"user_id"`
	Email    string `json:"email"`
	DeviceID string `json:"device_id"`
	Plan     string `json:"plan"`
}

// WithPrincipal attaches p to ctx.
func WithPrincipal(ctx context.Context, p Principal) context.Context {
	return context.WithValue(ctx, ctxKey{}, p)
}

// PrincipalFromContext retrieves the authenticated Principal if present.
func PrincipalFromContext(ctx context.Context) (Principal, bool) {
	p, ok := ctx.Value(ctxKey{}).(Principal)
	return p, ok
}

// RequirePrincipal extracts Principal from r or writes a 401 JSON error.
func RequirePrincipal(w http.ResponseWriter, r *http.Request) (Principal, bool) {
	p, ok := PrincipalFromContext(r.Context())
	if !ok {
		httpx.WriteError(w, http.StatusUnauthorized, "UNAUTHORIZED", "missing principal")
		return Principal{}, false
	}
	return p, true
}

// UserSummary describes an account without password material.
type UserSummary struct {
	ID        string `json:"id"`
	Email     string `json:"email"`
	Plan      string `json:"plan"`
	Status    string `json:"status"`
	CreatedAt string `json:"created_at"`
}

// DeviceSummary describes a registered device session.
type DeviceSummary struct {
	ID         string `json:"id"`
	Name       string `json:"name"`
	Platform   string `json:"platform"`
	CreatedAt  string `json:"created_at"`
	LastSeenAt string `json:"last_seen_at"`
	RevokedAt  string `json:"revoked_at,omitempty"`
}

// RegisterRequest is accepted by POST /v1/auth/register.
type RegisterRequest struct {
	Email      string `json:"email"`
	Password   string `json:"password"`
	DeviceName string `json:"device_name"`
	Platform   string `json:"platform"`
}

// LoginRequest is accepted by POST /v1/auth/login.
type LoginRequest struct {
	Email      string `json:"email"`
	Password   string `json:"password"`
	DeviceName string `json:"device_name"`
	Platform   string `json:"platform"`
}

// AuthResponse is returned by register and login endpoints.
type AuthResponse struct {
	User        UserSummary   `json:"user"`
	Device      DeviceSummary `json:"device"`
	AccessToken string        `json:"access_token"`
	TokenType   string        `json:"token_type"`
}

// Service implements account registration, device sessions, and revocation.
type Service struct {
	db      *storage.DB
	cfg     config.Config
	now     func() time.Time
	scryptN int
}

// NewService constructs an authentication Service.
func NewService(db *storage.DB, cfg config.Config) *Service {
	return &Service{
		db:      db,
		cfg:     cfg,
		now:     func() time.Time { return time.Now().UTC() },
		scryptN: scryptN,
	}
}

// SetClock overrides the wall clock for deterministic tests.
func (s *Service) SetClock(fn func() time.Time) {
	if fn != nil {
		s.now = fn
	}
}

// SetScryptCostForTest overrides the scrypt N work factor for tests that do not
// exercise password KDF cost. It is a no-op outside `go test` binaries so
// production callers always retain the default (16384).
func (s *Service) SetScryptCostForTest(n int) {
	if flag.Lookup("test.v") == nil {
		return
	}
	if n > 1 && n&(n-1) == 0 {
		s.scryptN = n
	}
}

// Register creates a new account and an initial device session.
func (s *Service) Register(ctx context.Context, req RegisterRequest) (*AuthResponse, error) {
	email, err := normalizeEmail(req.Email)
	if err != nil {
		return nil, err
	}
	if len(req.Password) < 8 {
		return nil, ErrWeakPassword
	}

	pwHash, err := hashPasswordWithCost(req.Password, s.scryptN)
	if err != nil {
		return nil, fmt.Errorf("hash password: %w", err)
	}

	userID, err := randomID("usr_")
	if err != nil {
		return nil, err
	}
	deviceID, err := randomID("dev_")
	if err != nil {
		return nil, err
	}
	rawToken, tokenHash, err := generateSessionToken()
	if err != nil {
		return nil, err
	}

	plan := config.PlanFree
	if s.cfg.Mode == config.ModeSelfHosted {
		plan = config.PlanSelfHosted
	}
	nowStr := s.now().UTC().Format(time.RFC3339Nano)
	deviceName := defaultString(strings.TrimSpace(req.DeviceName), "Primary Device")
	platform := defaultString(strings.TrimSpace(req.Platform), "unknown")

	err = s.db.WithTx(ctx, func(tx *storage.Tx) error {
		if _, err := tx.Exec(ctx,
			`INSERT INTO users (id, email, password_hash, plan, status, created_at, updated_at)
			 VALUES (?, ?, ?, ?, 'active', ?, ?)`,
			userID, email, pwHash, plan, nowStr, nowStr,
		); err != nil {
			if storage.IsUniqueViolation(err) {
				return ErrEmailTaken
			}
			return err
		}
		_, err := tx.Exec(ctx,
			`INSERT INTO devices (id, user_id, name, platform, token_hash, created_at, last_seen_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?)`,
			deviceID, userID, deviceName, platform, tokenHash, nowStr, nowStr,
		)
		return err
	})
	if err != nil {
		return nil, err
	}

	return &AuthResponse{
		User: UserSummary{
			ID:        userID,
			Email:     email,
			Plan:      plan,
			Status:    "active",
			CreatedAt: nowStr,
		},
		Device: DeviceSummary{
			ID:         deviceID,
			Name:       deviceName,
			Platform:   platform,
			CreatedAt:  nowStr,
			LastSeenAt: nowStr,
		},
		AccessToken: rawToken,
		TokenType:   "Bearer",
	}, nil
}

// Login validates credentials, enforces per-plan device limits, and opens a new device session.
func (s *Service) Login(ctx context.Context, req LoginRequest) (*AuthResponse, error) {
	email, err := normalizeEmail(req.Email)
	if err != nil {
		return nil, ErrInvalidCredentials
	}
	var (
		userID    string
		pwHash    string
		plan      string
		status    string
		createdAt string
	)
	err = s.db.QueryRow(ctx,
		`SELECT id, password_hash, plan, status, created_at FROM users WHERE email = ?`,
		email,
	).Scan(&userID, &pwHash, &plan, &status, &createdAt)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, ErrInvalidCredentials
		}
		return nil, err
	}
	if status != "active" || !verifyPassword(req.Password, pwHash) {
		return nil, ErrInvalidCredentials
	}

	effectivePlan, err := s.effectivePlanForUser(ctx, userID, plan)
	if err != nil {
		return nil, err
	}
	quota := s.cfg.QuotaFor(effectivePlan)
	deviceID, err := randomID("dev_")
	if err != nil {
		return nil, err
	}
	rawToken, tokenHash, err := generateSessionToken()
	if err != nil {
		return nil, err
	}
	nowStr := s.now().UTC().Format(time.RFC3339Nano)
	deviceName := defaultString(strings.TrimSpace(req.DeviceName), "Device")
	platform := defaultString(strings.TrimSpace(req.Platform), "unknown")

	err = s.db.WithTx(ctx, func(tx *storage.Tx) error {
		var lockedStatus string
		if err := tx.QueryRow(ctx,
			`SELECT status FROM users WHERE id = ?`+tx.ForUpdateSuffix(),
			userID,
		).Scan(&lockedStatus); err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				return ErrInvalidCredentials
			}
			return err
		}
		if lockedStatus != "active" {
			return ErrInvalidCredentials
		}
		if quota.MaxDevices >= 0 {
			var activeCount int
			if err := tx.QueryRow(ctx,
				`SELECT COUNT(*) FROM devices WHERE user_id = ? AND revoked_at IS NULL`,
				userID,
			).Scan(&activeCount); err != nil {
				return err
			}
			if activeCount >= quota.MaxDevices {
				return ErrDeviceLimitReached
			}
		}
		_, err := tx.Exec(ctx,
			`INSERT INTO devices (id, user_id, name, platform, token_hash, created_at, last_seen_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?)`,
			deviceID, userID, deviceName, platform, tokenHash, nowStr, nowStr,
		)
		return err
	})
	if err != nil {
		return nil, err
	}

	return &AuthResponse{
		User: UserSummary{
			ID:        userID,
			Email:     email,
			Plan:      effectivePlan,
			Status:    status,
			CreatedAt: createdAt,
		},
		Device: DeviceSummary{
			ID:         deviceID,
			Name:       deviceName,
			Platform:   platform,
			CreatedAt:  nowStr,
			LastSeenAt: nowStr,
		},
		AccessToken: rawToken,
		TokenType:   "Bearer",
	}, nil
}

// Authenticate validates a bearer token and resolves its active Principal.
func (s *Service) Authenticate(ctx context.Context, rawToken string) (Principal, error) {
	trimmed := strings.TrimSpace(rawToken)
	if trimmed == "" {
		return Principal{}, ErrUnauthorized
	}
	tokenHash := hashToken(trimmed)
	var (
		userID    string
		email     string
		deviceID  string
		plan      string
		status    string
		revokedAt sql.NullString
	)
	err := s.db.QueryRow(ctx,
		`SELECT d.id, u.id, u.email, u.plan, u.status, d.revoked_at
		 FROM devices d
		 JOIN users u ON u.id = d.user_id
		 WHERE d.token_hash = ?`,
		tokenHash,
	).Scan(&deviceID, &userID, &email, &plan, &status, &revokedAt)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return Principal{}, ErrUnauthorized
		}
		return Principal{}, err
	}
	if status != "active" || (revokedAt.Valid && revokedAt.String != "") {
		return Principal{}, ErrUnauthorized
	}
	effectivePlan, err := s.effectivePlanForUser(ctx, userID, plan)
	if err != nil {
		return Principal{}, err
	}
	nowStr := s.now().UTC().Format(time.RFC3339Nano)
	_, _ = s.db.Exec(ctx, `UPDATE devices SET last_seen_at = ? WHERE id = ?`, nowStr, deviceID)
	return Principal{
		UserID:   userID,
		Email:    email,
		DeviceID: deviceID,
		Plan:     effectivePlan,
	}, nil
}

// ListDevices returns all devices belonging to userID.
func (s *Service) ListDevices(ctx context.Context, userID string) ([]DeviceSummary, error) {
	rows, err := s.db.Query(ctx,
		`SELECT id, name, platform, created_at, last_seen_at, revoked_at
		 FROM devices
		 WHERE user_id = ?
		 ORDER BY created_at ASC`,
		userID,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []DeviceSummary{}
	for rows.Next() {
		var (
			d       DeviceSummary
			revoked sql.NullString
		)
		if err := rows.Scan(&d.ID, &d.Name, &d.Platform, &d.CreatedAt, &d.LastSeenAt, &revoked); err != nil {
			return nil, err
		}
		if revoked.Valid {
			d.RevokedAt = revoked.String
		}
		out = append(out, d)
	}
	return out, rows.Err()
}

// RevokeDevice invalidates a single device session owned by userID.
func (s *Service) RevokeDevice(ctx context.Context, userID, deviceID string) error {
	nowStr := s.now().UTC().Format(time.RFC3339Nano)
	res, err := s.db.Exec(ctx,
		`UPDATE devices SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL`,
		nowStr, deviceID, userID,
	)
	if err != nil {
		return err
	}
	affected, err := res.RowsAffected()
	if err != nil {
		return err
	}
	if affected == 0 {
		var exists int
		if err := s.db.QueryRow(ctx, `SELECT COUNT(*) FROM devices WHERE id = ? AND user_id = ?`, deviceID, userID).Scan(&exists); err != nil {
			return err
		}
		if exists == 0 {
			return ErrDeviceNotFound
		}
	}
	return nil
}

// RequireAuth wraps next with Bearer token authentication.
func (s *Service) RequireAuth(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		raw := ExtractBearerToken(r.Header.Get("Authorization"))
		if raw == "" {
			httpx.WriteError(w, http.StatusUnauthorized, "UNAUTHORIZED", "missing bearer token")
			return
		}
		principal, err := s.Authenticate(r.Context(), raw)
		if err != nil {
			if errors.Is(err, ErrUnauthorized) {
				httpx.WriteError(w, http.StatusUnauthorized, "UNAUTHORIZED", "invalid or revoked session token")
				return
			}
			httpx.WriteError(w, http.StatusInternalServerError, "INTERNAL_ERROR", "authentication failed")
			return
		}
		next(w, r.WithContext(WithPrincipal(r.Context(), principal)))
	}
}

// RegisterRoutes attaches auth endpoints to mux.
func (s *Service) RegisterRoutes(mux *http.ServeMux) {
	mux.HandleFunc("POST /v1/auth/register", s.handleRegister)
	mux.HandleFunc("POST /v1/auth/login", s.handleLogin)
	mux.HandleFunc("POST /v1/auth/logout", s.RequireAuth(s.handleLogout))
	mux.HandleFunc("GET /v1/auth/me", s.RequireAuth(s.handleMe))
	mux.HandleFunc("GET /v1/auth/devices", s.RequireAuth(s.handleListDevices))
	mux.HandleFunc("DELETE /v1/auth/devices/{device_id}", s.RequireAuth(s.handleRevokeDevice))
}

func (s *Service) handleRegister(w http.ResponseWriter, r *http.Request) {
	var req RegisterRequest
	if err := httpx.DecodeJSON(r, 64*1024, &req); err != nil {
		httpx.WriteError(w, http.StatusBadRequest, "INVALID_REQUEST", err.Error())
		return
	}
	resp, err := s.Register(r.Context(), req)
	if err != nil {
		switch {
		case errors.Is(err, ErrInvalidEmail):
			httpx.WriteError(w, http.StatusBadRequest, "INVALID_EMAIL", err.Error())
		case errors.Is(err, ErrWeakPassword):
			httpx.WriteError(w, http.StatusBadRequest, "WEAK_PASSWORD", err.Error())
		case errors.Is(err, ErrEmailTaken):
			httpx.WriteError(w, http.StatusConflict, "EMAIL_TAKEN", err.Error())
		default:
			httpx.WriteError(w, http.StatusInternalServerError, "INTERNAL_ERROR", "registration failed")
		}
		return
	}
	httpx.WriteJSON(w, http.StatusCreated, resp)
}

func (s *Service) handleLogin(w http.ResponseWriter, r *http.Request) {
	var req LoginRequest
	if err := httpx.DecodeJSON(r, 64*1024, &req); err != nil {
		httpx.WriteError(w, http.StatusBadRequest, "INVALID_REQUEST", err.Error())
		return
	}
	resp, err := s.Login(r.Context(), req)
	if err != nil {
		switch {
		case errors.Is(err, ErrInvalidCredentials):
			httpx.WriteError(w, http.StatusUnauthorized, "INVALID_CREDENTIALS", err.Error())
		case errors.Is(err, ErrDeviceLimitReached):
			httpx.WriteError(w, http.StatusPaymentRequired, "DEVICE_LIMIT_REACHED", err.Error())
		default:
			httpx.WriteError(w, http.StatusInternalServerError, "INTERNAL_ERROR", "login failed")
		}
		return
	}
	httpx.WriteJSON(w, http.StatusOK, resp)
}

func (s *Service) handleLogout(w http.ResponseWriter, r *http.Request) {
	p, ok := RequirePrincipal(w, r)
	if !ok {
		return
	}
	if err := s.RevokeDevice(r.Context(), p.UserID, p.DeviceID); err != nil {
		httpx.WriteError(w, http.StatusInternalServerError, "INTERNAL_ERROR", "logout failed")
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"revoked": true, "device_id": p.DeviceID})
}

func (s *Service) handleMe(w http.ResponseWriter, r *http.Request) {
	p, ok := RequirePrincipal(w, r)
	if !ok {
		return
	}
	quota := s.cfg.QuotaFor(p.Plan)
	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"user_id":   p.UserID,
		"email":     p.Email,
		"device_id": p.DeviceID,
		"plan":      p.Plan,
		"quotas":    quota,
	})
}

func (s *Service) handleListDevices(w http.ResponseWriter, r *http.Request) {
	p, ok := RequirePrincipal(w, r)
	if !ok {
		return
	}
	devices, err := s.ListDevices(r.Context(), p.UserID)
	if err != nil {
		httpx.WriteError(w, http.StatusInternalServerError, "INTERNAL_ERROR", "list devices failed")
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"devices": devices})
}

func (s *Service) handleRevokeDevice(w http.ResponseWriter, r *http.Request) {
	p, ok := RequirePrincipal(w, r)
	if !ok {
		return
	}
	deviceID := strings.TrimSpace(r.PathValue("device_id"))
	if deviceID == "" {
		httpx.WriteError(w, http.StatusBadRequest, "INVALID_DEVICE_ID", "device_id is required")
		return
	}
	if err := s.RevokeDevice(r.Context(), p.UserID, deviceID); err != nil {
		if errors.Is(err, ErrDeviceNotFound) {
			httpx.WriteError(w, http.StatusNotFound, "DEVICE_NOT_FOUND", err.Error())
			return
		}
		httpx.WriteError(w, http.StatusInternalServerError, "INTERNAL_ERROR", "revoke device failed")
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"revoked": true, "device_id": deviceID})
}

// ExtractBearerToken parses an HTTP Authorization header value.
func ExtractBearerToken(header string) string {
	trimmed := strings.TrimSpace(header)
	if len(trimmed) < 7 || !strings.EqualFold(trimmed[:7], "Bearer ") {
		return ""
	}
	return strings.TrimSpace(trimmed[7:])
}

func (s *Service) effectivePlan(storedPlan string) string {
	if s.cfg.Mode == config.ModeSelfHosted {
		return config.PlanSelfHosted
	}
	if config.IsValidPlan(storedPlan) {
		return storedPlan
	}
	return config.PlanFree
}

func (s *Service) effectivePlanForUser(ctx context.Context, userID, storedPlan string) (string, error) {
	if s.cfg.Mode == config.ModeSelfHosted {
		return config.PlanSelfHosted, nil
	}
	fallback := s.effectivePlan(storedPlan)
	rows, err := s.db.Query(ctx,
		`SELECT plan, status, current_period_end, grace_until, updated_at
		 FROM subscriptions
		 WHERE user_id = ?
		 ORDER BY updated_at DESC`,
		userID,
	)
	if err != nil {
		return "", err
	}
	defer rows.Close()

	now := s.now().UTC()
	maxGrace := config.EffectiveGracePeriod(s.cfg.GracePeriod)
	bestPlan := config.PlanFree
	rowCount := 0

	for rows.Next() {
		rowCount++
		var (
			subPlan      string
			subStatus    string
			periodEndStr sql.NullString
			graceStr     sql.NullString
			updatedAtStr sql.NullString
		)
		if scanErr := rows.Scan(&subPlan, &subStatus, &periodEndStr, &graceStr, &updatedAtStr); scanErr != nil {
			return "", scanErr
		}
		candidate := evaluateSubscriptionPlan(subPlan, subStatus, periodEndStr, graceStr, updatedAtStr, now, maxGrace)
		if planRank(candidate) > planRank(bestPlan) {
			bestPlan = candidate
		}
	}
	if err := rows.Err(); err != nil {
		return "", err
	}
	if rowCount == 0 {
		return fallback, nil
	}
	return bestPlan, nil
}

func planRank(plan string) int {
	switch plan {
	case config.PlanSelfHosted:
		return 3
	case config.PlanCompanionPro:
		return 2
	case config.PlanCompanionSync:
		return 1
	default:
		return 0
	}
}

func isBoundedPeriodEnd(periodEnd, now time.Time, updatedAt time.Time, hasUpdatedAt bool) bool {
	if periodEnd.After(now.Add(config.MaxSubscriptionPeriodHorizon)) {
		return false
	}
	if hasUpdatedAt && periodEnd.After(updatedAt.Add(config.MaxSubscriptionPeriodHorizon)) {
		return false
	}
	return true
}

func clampGraceWindow(rawGrace, now time.Time, periodEnd time.Time, hasPeriodEnd bool, updatedAt time.Time, hasUpdatedAt bool, maxGrace time.Duration) time.Time {
	capped := rawGrace
	if hasPeriodEnd {
		if periodEnd.After(now) {
			bound := periodEnd.Add(maxGrace)
			if capped.After(bound) {
				capped = bound
			}
			return capped
		}
		anchor := periodEnd
		if hasUpdatedAt && updatedAt.After(anchor) {
			anchor = updatedAt
		}
		bound := anchor.Add(maxGrace)
		if capped.After(bound) {
			capped = bound
		}
		if nowBound := now.Add(maxGrace); capped.After(nowBound) {
			capped = nowBound
		}
		return capped
	}
	if hasUpdatedAt {
		bound := updatedAt.Add(maxGrace)
		if capped.After(bound) {
			capped = bound
		}
	}
	if nowBound := now.Add(maxGrace); capped.After(nowBound) {
		capped = nowBound
	}
	return capped
}

func evaluateSubscriptionPlan(subPlan, subStatus string, periodEndStr, graceStr, updatedAtStr sql.NullString, now time.Time, maxGrace time.Duration) string {
	if !config.IsValidPlan(subPlan) || subPlan == config.PlanFree {
		return config.PlanFree
	}
	periodEnd, hasPeriodEnd := parseOptionalTime(periodEndStr)
	subGrace, hasGrace := parseOptionalTime(graceStr)
	updatedAt, hasUpdatedAt := parseOptionalTime(updatedAtStr)

	if hasPeriodEnd && !isBoundedPeriodEnd(periodEnd, now, updatedAt, hasUpdatedAt) {
		return config.PlanFree
	}

	switch subStatus {
	case "active", "trialing":
		if hasPeriodEnd {
			if periodEnd.After(now) {
				return subPlan
			}
			graceEnd := periodEnd.Add(maxGrace)
			if hasGrace {
				graceEnd = clampGraceWindow(subGrace, now, periodEnd, true, updatedAt, hasUpdatedAt, maxGrace)
			}
			if graceEnd.After(now) {
				return subPlan
			}
			return config.PlanFree
		}
		if hasGrace {
			graceEnd := clampGraceWindow(subGrace, now, time.Time{}, false, updatedAt, hasUpdatedAt, maxGrace)
			if graceEnd.After(now) {
				return subPlan
			}
			return config.PlanFree
		}
		// Never treat an active/trialing cloud subscription without a bounded
		// current_period_end or grace_until as permanently valid.
		return config.PlanFree
	case "past_due":
		if hasPeriodEnd && periodEnd.After(now) {
			return subPlan
		}
		if hasGrace {
			graceEnd := clampGraceWindow(subGrace, now, periodEnd, hasPeriodEnd, updatedAt, hasUpdatedAt, maxGrace)
			if graceEnd.After(now) {
				return subPlan
			}
		}
		return config.PlanFree
	case "canceled", "cancelled":
		if hasPeriodEnd && periodEnd.After(now) {
			return subPlan
		}
		if !hasPeriodEnd && hasGrace {
			graceEnd := clampGraceWindow(subGrace, now, time.Time{}, false, updatedAt, hasUpdatedAt, maxGrace)
			if graceEnd.After(now) {
				return subPlan
			}
		}
		return config.PlanFree
	default:
		// paused, disputed, refunded, expired, or unknown statuses fail closed.
		return config.PlanFree
	}
}

func parseOptionalTime(v sql.NullString) (time.Time, bool) {
	if !v.Valid || strings.TrimSpace(v.String) == "" {
		return time.Time{}, false
	}
	raw := strings.TrimSpace(v.String)
	for _, layout := range []string{time.RFC3339Nano, time.RFC3339} {
		if ts, err := time.Parse(layout, raw); err == nil {
			return ts.UTC(), true
		}
	}
	return time.Time{}, false
}

func normalizeEmail(raw string) (string, error) {
	trimmed := strings.ToLower(strings.TrimSpace(raw))
	if trimmed == "" || len(trimmed) > 254 {
		return "", ErrInvalidEmail
	}
	addr, err := mail.ParseAddress(trimmed)
	if err != nil || addr.Address != trimmed || !strings.Contains(trimmed, "@") {
		return "", ErrInvalidEmail
	}
	return trimmed, nil
}

func hashPassword(password string) (string, error) {
	return hashPasswordWithCost(password, scryptN)
}

func hashPasswordWithCost(password string, n int) (string, error) {
	if n <= 1 || n&(n-1) != 0 {
		n = scryptN
	}
	salt := make([]byte, 16)
	if _, err := rand.Read(salt); err != nil {
		return "", err
	}
	dk, err := scrypt.Key([]byte(password), salt, n, scryptR, scryptP, scryptKeyLen)
	if err != nil {
		return "", err
	}
	return fmt.Sprintf("scrypt$%d$%d$%d$%s$%s",
		n, scryptR, scryptP,
		base64.RawURLEncoding.EncodeToString(salt),
		base64.RawURLEncoding.EncodeToString(dk),
	), nil
}

func verifyPassword(password, encoded string) bool {
	parts := strings.Split(encoded, "$")
	if len(parts) != 6 || parts[0] != "scrypt" {
		return false
	}
	n, err1 := strconv.Atoi(parts[1])
	r, err2 := strconv.Atoi(parts[2])
	p, err3 := strconv.Atoi(parts[3])
	if err1 != nil || err2 != nil || err3 != nil || n <= 1 || r <= 0 || p <= 0 {
		return false
	}
	salt, err4 := base64.RawURLEncoding.DecodeString(parts[4])
	expected, err5 := base64.RawURLEncoding.DecodeString(parts[5])
	if err4 != nil || err5 != nil || len(salt) == 0 || len(expected) == 0 {
		return false
	}
	dk, err := scrypt.Key([]byte(password), salt, n, r, p, len(expected))
	if err != nil {
		return false
	}
	return subtle.ConstantTimeCompare(dk, expected) == 1
}

func generateSessionToken() (raw string, hash string, err error) {
	buf := make([]byte, 32)
	if _, err = rand.Read(buf); err != nil {
		return "", "", err
	}
	raw = tokenPrefix + base64.RawURLEncoding.EncodeToString(buf)
	return raw, hashToken(raw), nil
}

func hashToken(raw string) string {
	sum := sha256.Sum256([]byte(raw))
	return hex.EncodeToString(sum[:])
}

func randomID(prefix string) (string, error) {
	buf := make([]byte, 12)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return prefix + hex.EncodeToString(buf), nil
}

func defaultString(val, fallback string) string {
	if val != "" {
		return val
	}
	return fallback
}

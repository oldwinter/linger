package entitlement

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"time"

	"github.com/oldwinter/lingerx-companion-cloud/internal/auth"
	"github.com/oldwinter/lingerx-companion-cloud/internal/config"
	"github.com/oldwinter/lingerx-companion-cloud/internal/httpx"
	"github.com/oldwinter/lingerx-companion-cloud/internal/storage"
)

// IssuedToken is the payload returned by GET /v1/entitlements/current.
type IssuedToken struct {
	Token      string            `json:"token"`
	Claims     Claims            `json:"claims"`
	Status     string            `json:"status"`
	InGrace    bool              `json:"in_grace"`
	PublicKeys []PublicKeyRecord `json:"public_keys"`
}

// Service issues and verifies LGRENT1 offline entitlement tokens.
type Service struct {
	db   *storage.DB
	cfg  config.Config
	ring *KeyRing
	now  func() time.Time
}

// NewService constructs an entitlement Service backed by db and ring.
func NewService(db *storage.DB, cfg config.Config, ring *KeyRing) *Service {
	return &Service{
		db:   db,
		cfg:  cfg,
		ring: ring,
		now:  func() time.Time { return time.Now().UTC() },
	}
}

// SetClock overrides the wall clock for deterministic tests.
func (s *Service) SetClock(fn func() time.Time) {
	if fn != nil {
		s.now = fn
	}
}

// KeyRing returns the underlying signing/verification KeyRing.
func (s *Service) KeyRing() *KeyRing {
	return s.ring
}

// Verify verifies a raw LGRENT1 token against the service clock and KeyRing.
func (s *Service) Verify(token string) (*VerifyResult, error) {
	return s.ring.Verify(token, s.now())
}

// IssueForUser signs a fresh LGRENT1 token for userID reflecting active
// subscriptions, self-hosted overrides, and the 14-day offline grace window.
func (s *Service) IssueForUser(ctx context.Context, userID string) (*IssuedToken, error) {
	now := s.now().UTC()
	plan, exp, graceUntil, err := s.resolvePlanWindow(ctx, userID, now)
	if err != nil {
		return nil, err
	}
	quota := s.cfg.QuotaFor(plan)

	claims := Claims{
		V:        TokenVersion,
		Iss:      s.cfg.Issuer,
		Sub:      userID,
		Plan:     plan,
		Features: quota.Features,
		Quotas: Quotas{
			SyncStorageBytes:      quota.StorageQuotaBytes,
			MaxDevices:            quota.MaxDevices,
			MaxGardens:            quota.MaxGardens,
			SnapshotRetentionDays: quota.HistoryDays,
		},
		Iat:        now.Unix(),
		Exp:        exp.Unix(),
		GraceUntil: graceUntil.Unix(),
	}

	token, signedClaims, err := s.ring.Sign(claims)
	if err != nil {
		return nil, err
	}

	status := StatusActive
	inGrace := false
	if now.Unix() > signedClaims.Exp {
		status = StatusGrace
		inGrace = true
	}

	return &IssuedToken{
		Token:      token,
		Claims:     signedClaims,
		Status:     status,
		InGrace:    inGrace,
		PublicKeys: s.ring.PublicKeys(),
	}, nil
}

func (s *Service) resolvePlanWindow(ctx context.Context, userID string, now time.Time) (plan string, exp, graceUntil time.Time, err error) {
	maxGrace := config.EffectiveGracePeriod(s.cfg.GracePeriod)
	if s.cfg.Mode == config.ModeSelfHosted {
		exp = now.Add(365 * 24 * time.Hour)
		return config.PlanSelfHosted, exp, exp.Add(maxGrace), nil
	}

	var storedPlan string
	err = s.db.QueryRow(ctx, `SELECT plan FROM users WHERE id = ?`, userID).Scan(&storedPlan)
	if err != nil {
		return "", time.Time{}, time.Time{}, err
	}
	if !config.IsValidPlan(storedPlan) {
		storedPlan = config.PlanFree
	}

	rows, subErr := s.db.Query(ctx,
		`SELECT plan, status, current_period_end, grace_until, updated_at
		 FROM subscriptions
		 WHERE user_id = ?
		 ORDER BY updated_at DESC`,
		userID,
	)
	if subErr != nil {
		return "", time.Time{}, time.Time{}, subErr
	}
	defer rows.Close()

	defaultExp := now.Add(s.cfg.TokenTTL)
	bestPlan := config.PlanFree
	bestExp := defaultExp
	bestGrace := defaultExp.Add(maxGrace)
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
			return "", time.Time{}, time.Time{}, scanErr
		}
		candPlan, candExp, candGrace := evaluateEntitlementRow(subPlan, subStatus, periodEndStr, graceStr, updatedAtStr, now, defaultExp, maxGrace)
		if entitlementPlanRank(candPlan) > entitlementPlanRank(bestPlan) ||
			(candPlan != config.PlanFree && candPlan == bestPlan && candGrace.After(bestGrace)) {
			bestPlan = candPlan
			bestExp = candExp
			bestGrace = candGrace
		}
	}
	if err := rows.Err(); err != nil {
		return "", time.Time{}, time.Time{}, err
	}
	if rowCount == 0 {
		return storedPlan, defaultExp, defaultExp.Add(maxGrace), nil
	}
	return bestPlan, bestExp, bestGrace, nil
}

func entitlementPlanRank(plan string) int {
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

func isBoundedPeriodEnd(periodEnd, now, updatedAt time.Time, hasUpdatedAt bool) bool {
	if periodEnd.After(now.Add(config.MaxSubscriptionPeriodHorizon)) {
		return false
	}
	if hasUpdatedAt && periodEnd.After(updatedAt.Add(config.MaxSubscriptionPeriodHorizon)) {
		return false
	}
	return true
}

func clampGraceWindow(rawGrace, now, periodEnd time.Time, hasPeriodEnd bool, updatedAt time.Time, hasUpdatedAt bool, maxGrace time.Duration) time.Time {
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

func evaluateEntitlementRow(subPlan, subStatus string, periodEndStr, graceStr, updatedAtStr sql.NullString, now, defaultExp time.Time, maxGrace time.Duration) (string, time.Time, time.Time) {
	periodEnd, hasPeriodEnd := parseOptionalTime(periodEndStr)
	subGrace, hasGrace := parseOptionalTime(graceStr)
	updatedAt, hasUpdatedAt := parseOptionalTime(updatedAtStr)
	if !config.IsValidPlan(subPlan) || subPlan == config.PlanFree {
		return config.PlanFree, defaultExp, defaultExp.Add(maxGrace)
	}
	if hasPeriodEnd && !isBoundedPeriodEnd(periodEnd, now, updatedAt, hasUpdatedAt) {
		return config.PlanFree, defaultExp, defaultExp.Add(maxGrace)
	}

	switch subStatus {
	case "active", "trialing":
		if hasPeriodEnd {
			if periodEnd.After(now) {
				graceUntil := periodEnd.Add(maxGrace)
				if hasGrace {
					clamped := clampGraceWindow(subGrace, now, periodEnd, true, updatedAt, hasUpdatedAt, maxGrace)
					if clamped.After(graceUntil) {
						graceUntil = clamped
					}
				}
				return subPlan, periodEnd, graceUntil
			}
			// Period has elapsed even if the subscription row status is still
			// active/trialing (e.g. prepaid redeem codes): honor only the bounded
			// grace window and never mint a fresh active TTL past expiry.
			graceEnd := periodEnd.Add(maxGrace)
			if hasGrace {
				graceEnd = clampGraceWindow(subGrace, now, periodEnd, true, updatedAt, hasUpdatedAt, maxGrace)
			}
			if graceEnd.After(now) {
				expTime := periodEnd
				if expTime.Unix() >= now.Unix() {
					expTime = now.Add(-time.Second)
				}
				return subPlan, expTime, graceEnd
			}
			return config.PlanFree, defaultExp, defaultExp.Add(maxGrace)
		}
		if hasGrace {
			graceEnd := clampGraceWindow(subGrace, now, time.Time{}, false, updatedAt, hasUpdatedAt, maxGrace)
			if graceEnd.After(now) {
				return subPlan, now.Add(-time.Second), graceEnd
			}
			return config.PlanFree, defaultExp, defaultExp.Add(maxGrace)
		}
		// Never treat an active/trialing cloud subscription without a bounded
		// current_period_end or grace_until as permanently valid.
		return config.PlanFree, defaultExp, defaultExp.Add(maxGrace)
	case "past_due":
		if hasPeriodEnd && periodEnd.After(now) {
			graceEnd := periodEnd.Add(maxGrace)
			if hasGrace {
				graceEnd = clampGraceWindow(subGrace, now, periodEnd, true, updatedAt, hasUpdatedAt, maxGrace)
			}
			if graceEnd.Before(periodEnd) {
				graceEnd = periodEnd
			}
			return subPlan, periodEnd, graceEnd
		}
		if hasGrace {
			graceEnd := clampGraceWindow(subGrace, now, periodEnd, hasPeriodEnd, updatedAt, hasUpdatedAt, maxGrace)
			if graceEnd.After(now) {
				expTime := periodEnd
				if !hasPeriodEnd || expTime.IsZero() || expTime.Unix() >= now.Unix() {
					expTime = now.Add(-time.Second)
				}
				return subPlan, expTime, graceEnd
			}
		}
		return config.PlanFree, defaultExp, defaultExp.Add(maxGrace)
	case "canceled", "cancelled":
		if hasPeriodEnd && periodEnd.After(now) {
			return subPlan, periodEnd, periodEnd
		}
		if !hasPeriodEnd && hasGrace {
			graceEnd := clampGraceWindow(subGrace, now, time.Time{}, false, updatedAt, hasUpdatedAt, maxGrace)
			if graceEnd.After(now) {
				return subPlan, now.Add(-time.Second), graceEnd
			}
		}
		return config.PlanFree, defaultExp, defaultExp.Add(maxGrace)
	default:
		// paused, disputed, refunded, expired, or unknown statuses fail closed.
		return config.PlanFree, defaultExp, defaultExp.Add(maxGrace)
	}
}

// RegisterRoutes attaches entitlement endpoints to mux.
func (s *Service) RegisterRoutes(mux *http.ServeMux, authSvc *auth.Service) {
	mux.HandleFunc("GET /v1/entitlements/current", authSvc.RequireAuth(s.handleCurrent))
	mux.HandleFunc("POST /v1/entitlements/verify", s.handleVerify)
	mux.HandleFunc("GET /v1/entitlements/keys", s.handleKeys)
}

func (s *Service) handleCurrent(w http.ResponseWriter, r *http.Request) {
	p, ok := auth.RequirePrincipal(w, r)
	if !ok {
		return
	}
	issued, err := s.IssueForUser(r.Context(), p.UserID)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			httpx.WriteError(w, http.StatusNotFound, "USER_NOT_FOUND", "user not found")
			return
		}
		httpx.WriteError(w, http.StatusInternalServerError, "INTERNAL_ERROR", "failed to issue entitlement")
		return
	}
	httpx.WriteJSON(w, http.StatusOK, issued)
}

func (s *Service) handleVerify(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Token string `json:"token"`
	}
	if err := httpx.DecodeJSON(r, 32*1024, &req); err != nil {
		httpx.WriteError(w, http.StatusBadRequest, "INVALID_REQUEST", err.Error())
		return
	}
	res, err := s.Verify(req.Token)
	if err != nil {
		status := http.StatusUnauthorized
		code := "INVALID_TOKEN"
		switch {
		case errors.Is(err, ErrTokenExpired):
			code = "TOKEN_EXPIRED"
		case errors.Is(err, ErrUnknownKeyID):
			code = "UNKNOWN_KEY_ID"
		case errors.Is(err, ErrMalformedToken):
			status = http.StatusBadRequest
			code = "MALFORMED_TOKEN"
		}
		httpx.WriteJSON(w, status, map[string]any{
			"valid":  false,
			"code":   code,
			"error":  err.Error(),
			"status": StatusExpired,
		})
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"valid":    true,
		"status":   res.Status,
		"in_grace": res.InGrace,
		"claims":   res.Claims,
	})
}

func (s *Service) handleKeys(w http.ResponseWriter, _ *http.Request) {
	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"active_kid": s.ring.ActiveKid(),
		"keys":       s.ring.PublicKeys(),
	})
}

func parseOptionalTime(v sql.NullString) (time.Time, bool) {
	if !v.Valid || v.String == "" {
		return time.Time{}, false
	}
	t, err := time.Parse(time.RFC3339Nano, v.String)
	if err != nil {
		t, err = time.Parse(time.RFC3339, v.String)
		if err != nil {
			return time.Time{}, false
		}
	}
	return t.UTC(), true
}

package billing

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/oldwinter/lingerx-companion-cloud/internal/config"
	"github.com/oldwinter/lingerx-companion-cloud/internal/storage"
)

const codeAlphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"

// BatchCreateRequest configures bulk generation of redemption codes.
type BatchCreateRequest struct {
	Plan         string
	DurationDays int
	Count        int
	MaxUses      int
	Prefix       string
	ExpiresAt    *time.Time
	CreatedBy    string
}

// RedeemCodeProvider manages prepaid and promotional redemption codes stored
// strictly as SHA-256 hashes with atomic anti-double-spend checks.
type RedeemCodeProvider struct {
	db          *storage.DB
	gracePeriod time.Duration
	now         func() time.Time
}

// NewRedeemCodeProvider constructs a RedeemCodeProvider backed by db.
func NewRedeemCodeProvider(db *storage.DB, gracePeriod time.Duration) *RedeemCodeProvider {
	gracePeriod = config.EffectiveGracePeriod(gracePeriod)
	return &RedeemCodeProvider{
		db:          db,
		gracePeriod: gracePeriod,
		now:         func() time.Time { return time.Now().UTC() },
	}
}

// SetClock overrides the provider clock for tests.
func (p *RedeemCodeProvider) SetClock(fn func() time.Time) {
	if fn != nil {
		p.now = fn
	}
}

func (p *RedeemCodeProvider) Name() string { return "redeem_code" }

func (p *RedeemCodeProvider) CreateCheckoutSession(_ context.Context, _ CheckoutRequest) (*CheckoutSession, error) {
	return nil, ErrUnsupportedOperation
}

func (p *RedeemCodeProvider) ParseAndVerifyWebhook(_ context.Context, _ http.Header, _ []byte) (*WebhookEvent, error) {
	return nil, ErrUnsupportedOperation
}

func (p *RedeemCodeProvider) GetSubscriptionStatus(ctx context.Context, externalID string) (*SubscriptionStatus, error) {
	var (
		plan         string
		status       string
		periodEndStr sql.NullString
		graceStr     sql.NullString
	)
	err := p.db.QueryRow(ctx,
		`SELECT plan, status, current_period_end, grace_until
		 FROM subscriptions
		 WHERE provider = 'redeem_code' AND external_id = ?`,
		externalID,
	).Scan(&plan, &status, &periodEndStr, &graceStr)
	if err != nil {
		return nil, err
	}
	return &SubscriptionStatus{
		Provider:         p.Name(),
		ExternalID:       externalID,
		Plan:             plan,
		Status:           status,
		CurrentPeriodEnd: parseNullTime(periodEndStr),
		GraceUntil:       parseNullTime(graceStr),
	}, nil
}

// CreateBatch generates count high-entropy redemption codes, stores only their
// SHA-256 hashes in the database, and returns the plaintext codes once.
func (p *RedeemCodeProvider) CreateBatch(ctx context.Context, req BatchCreateRequest) ([]string, error) {
	if !config.IsValidPlan(req.Plan) || req.Plan == config.PlanFree {
		return nil, fmt.Errorf("%w: %q", ErrInvalidPlan, req.Plan)
	}
	if req.DurationDays <= 0 {
		return nil, errors.New("duration_days must be positive")
	}
	if req.Count <= 0 || req.Count > 10000 {
		return nil, errors.New("count must be between 1 and 10000")
	}
	maxUses := req.MaxUses
	if maxUses <= 0 {
		maxUses = 1
	}
	prefix := strings.ToUpper(strings.TrimSpace(req.Prefix))
	if prefix == "" {
		prefix = "LGRX"
	}
	createdBy := strings.TrimSpace(req.CreatedBy)
	if createdBy == "" {
		createdBy = "cli"
	}

	codes := make([]string, 0, req.Count)
	nowStr := formatSQLTimestamp(p.now())
	var expiresVal any
	if req.ExpiresAt != nil {
		expiresVal = formatSQLTimestamp(*req.ExpiresAt)
	}

	err := p.db.WithTx(ctx, func(tx *storage.Tx) error {
		for i := 0; i < req.Count; i++ {
			code, err := generateRedeemCode(prefix)
			if err != nil {
				return err
			}
			hash := hashRedeemCode(code)
			if _, err := tx.Exec(ctx,
				`INSERT INTO redeem_codes (code_hash, code_prefix, plan, duration_days, max_uses, use_count, expires_at, created_at, created_by)
				 VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)`,
				hash, prefix, req.Plan, req.DurationDays, maxUses, expiresVal, nowStr, createdBy,
			); err != nil {
				return err
			}
			codes = append(codes, code)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return codes, nil
}

// RedeemCode atomically validates and consumes a code for req.UserID, ensuring
// concurrent redemptions cannot double-spend a single-use code.
func (p *RedeemCodeProvider) RedeemCode(ctx context.Context, req RedeemRequest) (*RedeemResult, error) {
	userID := strings.TrimSpace(req.UserID)
	normalized := normalizeRedeemCode(req.Code)
	if userID == "" || normalized == "" {
		return nil, ErrRedeemCodeNotFound
	}
	codeHash := hashRedeemCode(normalized)
	now := p.now().UTC()
	nowStr := formatSQLTimestamp(now)

	var result *RedeemResult
	err := p.db.WithTx(ctx, func(tx *storage.Tx) error {
		// Lock users before redeem_codes and subscriptions to preserve the global
		// companion-cloud lock DAG (users -> redeem_codes -> subscriptions).
		if _, err := lockUsersOrderedTx(ctx, tx, []string{userID}); err != nil {
			return err
		}

		var (
			plan         string
			durationDays int
			maxUses      int
			useCount     int
			expiresStr   sql.NullString
		)
		err := tx.QueryRow(ctx,
			`SELECT plan, duration_days, max_uses, use_count, expires_at
			 FROM redeem_codes
			 WHERE code_hash = ?`+tx.ForUpdateSuffix(),
			codeHash,
		).Scan(&plan, &durationDays, &maxUses, &useCount, &expiresStr)
		if err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				return ErrRedeemCodeNotFound
			}
			return err
		}
		if exp := parseNullTime(expiresStr); exp != nil && now.After(*exp) {
			return ErrRedeemCodeExpired
		}
		if useCount >= maxUses {
			return ErrRedeemCodeExhausted
		}

		// Conditional atomic increment prevents double-spending even without row locks.
		res, err := tx.Exec(ctx,
			`UPDATE redeem_codes
			 SET use_count = use_count + 1
			 WHERE code_hash = ? AND use_count < max_uses`,
			codeHash,
		)
		if err != nil {
			return err
		}
		affected, err := res.RowsAffected()
		if err != nil {
			return err
		}
		if affected != 1 {
			return ErrRedeemCodeExhausted
		}

		redemptionID, err := randomHexID("rdm_")
		if err != nil {
			return err
		}
		if _, err := tx.Exec(ctx,
			`INSERT INTO redeem_redemptions (id, code_hash, user_id, redeemed_at)
			 VALUES (?, ?, ?, ?)`,
			redemptionID, codeHash, userID, nowStr,
		); err != nil {
			if storage.IsUniqueViolation(err) {
				return ErrAlreadyRedeemed
			}
			return err
		}

		// Extend an existing active subscription if the user already has remaining time
		// on the same tier; otherwise start from now.
		baseTime := now
		var existingPlan, existingStatus string
		var existingEndStr sql.NullString
		subErr := tx.QueryRow(ctx,
			`SELECT plan, status, current_period_end
			 FROM subscriptions
			 WHERE user_id = ? AND status = 'active'
			 ORDER BY updated_at DESC
			 LIMIT 1`,
			userID,
		).Scan(&existingPlan, &existingStatus, &existingEndStr)
		if subErr == nil && existingPlan == plan {
			if existingEnd := parseNullTime(existingEndStr); existingEnd != nil && existingEnd.After(now) {
				baseTime = *existingEnd
			}
		}

		periodEnd := baseTime.Add(time.Duration(durationDays) * 24 * time.Hour)
		graceUntil := periodEnd.Add(p.gracePeriod)
		subID, err := randomHexID("sub_")
		if err != nil {
			return err
		}
		externalID := "redeem_" + codeHash[:16] + "_" + userID
		if err := upsertSubscriptionTx(ctx, tx, subscriptionUpsert{
			ID:               subID,
			UserID:           userID,
			Provider:         "redeem_code",
			ExternalID:       externalID,
			Plan:             plan,
			Status:           "active",
			CurrentPeriodEnd: formatSQLTimestamp(periodEnd),
			GraceUntil:       formatSQLTimestamp(graceUntil),
			MetadataJSON:     "{}",
			Now:              nowStr,
		}); err != nil {
			return err
		}

		if _, err := tx.Exec(ctx,
			`UPDATE users SET plan = ?, updated_at = ? WHERE id = ?`,
			plan, nowStr, userID,
		); err != nil {
			return err
		}

		result = &RedeemResult{
			Provider:         p.Name(),
			Plan:             plan,
			Status:           "active",
			DurationDays:     durationDays,
			CurrentPeriodEnd: periodEnd,
			GraceUntil:       graceUntil,
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return result, nil
}

func generateRedeemCode(prefix string) (string, error) {
	buf := make([]byte, 12)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	chars := make([]byte, 12)
	for i, b := range buf {
		chars[i] = codeAlphabet[int(b)%len(codeAlphabet)]
	}
	return fmt.Sprintf("%s-%s-%s-%s", prefix, string(chars[0:4]), string(chars[4:8]), string(chars[8:12])), nil
}

func normalizeRedeemCode(raw string) string {
	return strings.ToUpper(strings.TrimSpace(raw))
}

func hashRedeemCode(code string) string {
	sum := sha256.Sum256([]byte(normalizeRedeemCode(code)))
	return hex.EncodeToString(sum[:])
}

func randomHexID(prefix string) (string, error) {
	buf := make([]byte, 12)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return prefix + hex.EncodeToString(buf), nil
}

func parseNullTime(v sql.NullString) *time.Time {
	if !v.Valid || v.String == "" {
		return nil
	}
	t, err := time.Parse(time.RFC3339Nano, v.String)
	if err != nil {
		t, err = time.Parse(time.RFC3339, v.String)
		if err != nil {
			return nil
		}
	}
	utc := t.UTC()
	return &utc
}

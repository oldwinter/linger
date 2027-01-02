package service

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/license"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/sso"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/secretbox"
)

var orgSlugRegexp = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{1,62}$`)

// Config configures the assembled enterprise Service.
type Config struct {
	Enterprise         config.EnterpriseConfig
	PublicWebURL       string
	SessionTTL         time.Duration
	SessionMaxLifetime time.Duration
}

// Options supplies optional hooks and collaborators for Service construction.
type Options struct {
	SecretBox         *secretbox.Box
	Revoker           SessionRevoker
	Logger            *slog.Logger
	Clock             func() time.Time
	OIDCClientBuilder OIDCClientBuilder
	CustomizePool     PoolConfigCustomizer
}

// Service coordinates all on-premises TeamHub Enterprise capabilities.
type Service struct {
	repo              Repository
	cfg               Config
	box               *secretbox.Box
	revoker           SessionRevoker
	logger            *slog.Logger
	now               func() time.Time
	oidcClientBuilder OIDCClientBuilder
	customizePool     PoolConfigCustomizer

	poolMu sync.Mutex
	pools  map[string]*orgInferenceRuntime
}

// New creates a new enterprise Service backed by repo.
func New(repo Repository, cfg Config, opts Options) *Service {
	logger := opts.Logger
	if logger == nil {
		logger = slog.New(slog.DiscardHandler)
	}
	nowFn := opts.Clock
	if nowFn == nil {
		nowFn = func() time.Time { return time.Now().UTC() }
	}
	if cfg.Enterprise.CommunitySeatCap < 1 {
		cfg.Enterprise.CommunitySeatCap = license.DefaultCommunitySeatCap
	}
	if cfg.Enterprise.ClockRollbackThreshold <= 0 {
		cfg.Enterprise.ClockRollbackThreshold = license.DefaultClockRollbackThreshold
	}
	if cfg.Enterprise.AuditRetentionDays < config.MinEnterpriseAuditRetentionDays {
		cfg.Enterprise.AuditRetentionDays = config.DefaultEnterpriseAuditRetentionDays
	}
	if cfg.SessionTTL <= 0 {
		cfg.SessionTTL = 7 * 24 * time.Hour
	}
	if cfg.SessionMaxLifetime <= 0 {
		cfg.SessionMaxLifetime = 30 * 24 * time.Hour
	}
	builder := opts.OIDCClientBuilder
	if builder == nil {
		builder = func(c sso.ProviderConfig) (*sso.Client, error) {
			return sso.NewClient(c)
		}
	}
	return &Service{
		repo:              repo,
		cfg:               cfg,
		box:               opts.SecretBox,
		revoker:           opts.Revoker,
		logger:            logger,
		now:               nowFn,
		oidcClientBuilder: builder,
		customizePool:     opts.CustomizePool,
		pools:             make(map[string]*orgInferenceRuntime),
	}
}

// Close stops all background inference pool health probe loops.
func (s *Service) Close() {
	if s == nil {
		return
	}
	s.poolMu.Lock()
	runtimes := make([]*orgInferenceRuntime, 0, len(s.pools))
	for _, rt := range s.pools {
		runtimes = append(runtimes, rt)
	}
	s.pools = make(map[string]*orgInferenceRuntime)
	s.poolMu.Unlock()

	for _, rt := range runtimes {
		if rt != nil && rt.pool != nil {
			rt.pool.Close()
		}
	}
}

// Repository returns the underlying Repository (primarily for test assertions).
func (s *Service) Repository() Repository {
	return s.repo
}

const (
	minEnterpriseSessionTTLHours = 1
	maxEnterpriseSessionTTLHours = 8760
)

type strictestSessionTTLRepo interface {
	GetStrictestMaxSessionTTLHours(ctx context.Context, accountID string, tenantIDs []string) (int, bool, error)
}

// sessionTTLHoursDuration converts a positive policy hour cap into a duration,
// clamping hours to maxEnterpriseSessionTTLHours (8760h) so int64 duration
// multiplication can never overflow.
func sessionTTLHoursDuration(hours int) time.Duration {
	if hours <= 0 {
		return 0
	}
	if hours > maxEnterpriseSessionTTLHours {
		hours = maxEnterpriseSessionTTLHours
	}
	return time.Duration(hours) * time.Hour
}

// ModeEnabled reports whether TEAMHUB_ENTERPRISE_MODE is active.
func (s *Service) ModeEnabled() bool {
	return s != nil && s.cfg.Enterprise.Mode
}

// Now returns the service's current UTC wall-clock timestamp.
func (s *Service) Now() time.Time {
	if s != nil && s.now != nil {
		return s.now().UTC()
	}
	return time.Now().UTC()
}

// EnsureOrganization ensures an enterprise_organizations row exists for tenantID.
func (s *Service) EnsureOrganization(ctx context.Context, tenantID string) (Organization, error) {
	if strings.TrimSpace(tenantID) == "" {
		return Organization{}, fmt.Errorf("%w: tenant_id is required", ErrInvalidInput)
	}
	return s.repo.EnsureOrganization(
		ctx,
		tenantID,
		s.cfg.Enterprise.OrgSlug,
		s.cfg.Enterprise.OrgName,
		s.cfg.Enterprise.DeploymentFingerprint,
	)
}

// ResolvePrincipalMembership resolves the caller's enterprise membership for
// tenantID and accountID, auto-bootstrapping the organization and initial owner
// on first authenticated enterprise request.
func (s *Service) ResolvePrincipalMembership(ctx context.Context, tenantID, accountID string) (PrincipalMembership, error) {
	org, err := s.EnsureOrganization(ctx, tenantID)
	if err != nil {
		return PrincipalMembership{}, err
	}
	member, err := s.repo.GetMembershipByOrgAndAccount(ctx, org.ID, accountID)
	if errors.Is(err, ErrNotFound) {
		// Bootstrap the first authenticated account in the space as owner if none exists.
		member, err = s.repo.EnsureOwnerMembership(ctx, org.ID, tenantID, accountID)
	}
	if err != nil {
		return PrincipalMembership{}, err
	}
	pm := PrincipalMembership{
		OrgID:        org.ID,
		TenantID:     tenantID,
		MemberID:     member.ID,
		AccountID:    member.AccountID,
		ActorID:      member.ActorID,
		Role:         member.Role,
		Department:   member.Department,
		Status:       member.Status,
		SeatOccupied: member.SeatOccupied,
	}
	switch member.Status {
	case MemberStatusOffboarded:
		return pm, ErrMemberOffboarded
	case MemberStatusSuspended:
		return pm, ErrMemberSuspended
	default:
		return pm, nil
	}
}

// CheckPasswordLoginAllowed verifies whether accountID may sign in with a
// password in enterprise mode, blocking offboarded/suspended members and
// enforcing org SSO-only policies (while allowing active owners break-glass
// login only when no provider sets enforce_sso_only and require_sso_login is off).
func (s *Service) CheckPasswordLoginAllowed(ctx context.Context, accountID string) error {
	if !s.ModeEnabled() {
		return nil
	}
	member, err := s.repo.GetMembershipByAccount(ctx, accountID)
	if errors.Is(err, ErrNotFound) {
		return nil
	}
	if err != nil {
		return err
	}
	switch member.Status {
	case MemberStatusOffboarded:
		return ErrMemberOffboarded
	case MemberStatusSuspended:
		return ErrMemberSuspended
	}
	pol, err := s.repo.GetSecurityPolicyByOrgID(ctx, member.OrgID)
	if err == nil && pol.RequireSSOLogin && member.Role != RoleOwner {
		return ErrSSOOnlyRequired
	}
	providers, err := s.repo.ListSSOProviders(ctx, member.OrgID)
	if err == nil {
		for _, p := range providers {
			if p.Enabled && p.EnforceSSOOnly && member.Role != RoleOwner {
				return ErrSSOOnlyRequired
			}
		}
	}
	return nil
}

// StrictestSessionMaxLifetime resolves the strictest (minimum) persisted
// max_session_ttl_hours cap across tenantIDs and all active enterprise
// memberships (and non-inactive actor tenants) of accountID when enterprise
// mode is active. Returns capped=false when enterprise mode is off or no
// enterprise policy applies; fails closed on any repository error.
func (s *Service) StrictestSessionMaxLifetime(
	ctx context.Context,
	accountID string,
	tenantIDs []string,
) (maxLifetime time.Duration, capped bool, err error) {
	if !s.ModeEnabled() || s.repo == nil {
		return 0, false, nil
	}
	trimmedAccount := strings.TrimSpace(accountID)
	seen := make(map[string]struct{}, len(tenantIDs)+1)
	candidates := make([]string, 0, len(tenantIDs)+1)
	addTenant := func(tid string) {
		tid = strings.TrimSpace(tid)
		if tid == "" {
			return
		}
		if _, exists := seen[tid]; exists {
			return
		}
		seen[tid] = struct{}{}
		candidates = append(candidates, tid)
	}
	for _, tid := range tenantIDs {
		addTenant(tid)
	}
	if fast, ok := s.repo.(strictestSessionTTLRepo); ok {
		hours, found, queryErr := fast.GetStrictestMaxSessionTTLHours(ctx, trimmedAccount, candidates)
		if queryErr != nil {
			return 0, false, fmt.Errorf("load strictest enterprise session ttl: %w", queryErr)
		}
		if !found || hours <= 0 {
			return 0, false, nil
		}
		return sessionTTLHoursDuration(hours), true, nil
	}
	if trimmedAccount != "" {
		memberships, listErr := s.repo.ListMembershipsByAccount(ctx, trimmedAccount)
		if listErr != nil {
			return 0, false, fmt.Errorf("list enterprise memberships for session ttl: %w", listErr)
		}
		inactiveTenants := make(map[string]struct{})
		for _, m := range memberships {
			if m.Status == MemberStatusActive {
				addTenant(m.TenantID)
			} else if tid := strings.TrimSpace(m.TenantID); tid != "" {
				inactiveTenants[tid] = struct{}{}
			}
		}
		if mem, ok := s.repo.(*MemoryRepository); ok {
			for _, tid := range mem.actorTenantsForAccount(trimmedAccount) {
				if _, inactive := inactiveTenants[tid]; !inactive {
					addTenant(tid)
				}
			}
		}
	}
	slices.Sort(candidates)
	for _, tid := range candidates {
		pol, polErr := s.repo.GetSecurityPolicyByTenantID(ctx, tid)
		if errors.Is(polErr, ErrNotFound) {
			continue
		}
		if polErr != nil {
			return 0, false, fmt.Errorf("load enterprise security policy for tenant %s: %w", tid, polErr)
		}
		policyMax := sessionTTLHoursDuration(pol.MaxSessionTTLHours)
		if policyMax <= 0 {
			continue
		}
		if !capped || policyMax < maxLifetime {
			maxLifetime = policyMax
			capped = true
		}
	}
	return maxLifetime, capped, nil
}

// EffectiveSessionLifetimes returns the session idle TTL and absolute maximum
// lifetime capped by the strictest (minimum) max_session_ttl_hours security
// policy across tenantIDs and all active enterprise memberships of accountID
// when enterprise mode is active.
func (s *Service) EffectiveSessionLifetimes(
	ctx context.Context,
	accountID string,
	tenantIDs []string,
	baseIdleTTL, baseMaxLifetime time.Duration,
) (idleTTL, maxLifetime time.Duration, err error) {
	idleTTL = baseIdleTTL
	maxLifetime = baseMaxLifetime
	if maxLifetime > 0 && idleTTL > maxLifetime {
		idleTTL = maxLifetime
	}
	policyMax, capped, err := s.StrictestSessionMaxLifetime(ctx, accountID, tenantIDs)
	if err != nil {
		return 0, 0, err
	}
	if capped && policyMax > 0 {
		if idleTTL <= 0 || policyMax < idleTTL {
			idleTTL = policyMax
		}
		if maxLifetime <= 0 || policyMax < maxLifetime {
			maxLifetime = policyMax
		}
	}
	if maxLifetime > 0 && idleTTL > maxLifetime {
		idleTTL = maxLifetime
	}
	return idleTTL, maxLifetime, nil
}

// GetStatus returns organization identity, caller role, seat usage, and live license decision.
func (s *Service) GetStatus(ctx context.Context, tenantID, callerRole string) (EnterpriseStatusView, error) {
	status, err := s.GetLicenseStatus(ctx, tenantID)
	if err != nil {
		return EnterpriseStatusView{}, err
	}
	return EnterpriseStatusView{
		EnterpriseMode: s.cfg.Enterprise.Mode,
		StrictAirgap:   s.cfg.Enterprise.StrictAirgap,
		Organization:   status.Organization,
		CallerRole:     callerRole,
		OccupiedSeats:  status.OccupiedSeats,
		License:        status.Decision,
	}, nil
}

// UpdateOrganizationInput holds mutable enterprise organization fields.
type UpdateOrganizationInput struct {
	Slug                  *string
	DisplayName           *string
	DeploymentFingerprint *string
}

// UpdateOrganization validates and persists changes to organization metadata.
func (s *Service) UpdateOrganization(ctx context.Context, tenantID string, in UpdateOrganizationInput, actor AuditActor) (Organization, error) {
	org, err := s.EnsureOrganization(ctx, tenantID)
	if err != nil {
		return Organization{}, err
	}
	decision, err := s.EvaluateLicense(ctx, org)
	if err != nil {
		return Organization{}, err
	}
	if err := decision.CheckAction(license.ActionAdminWrite); err != nil {
		return Organization{}, mapLicenseActionError(err)
	}

	if in.Slug != nil {
		slug := strings.TrimSpace(*in.Slug)
		if !orgSlugRegexp.MatchString(slug) {
			return Organization{}, fmt.Errorf("%w: slug must match ^[a-z0-9][a-z0-9_-]{1,62}$", ErrInvalidInput)
		}
		org.Slug = slug
	}
	if in.DisplayName != nil {
		name := strings.TrimSpace(*in.DisplayName)
		if name == "" || len([]rune(name)) > 120 {
			return Organization{}, fmt.Errorf("%w: display_name must be 1..120 characters", ErrInvalidInput)
		}
		org.DisplayName = name
	}
	if in.DeploymentFingerprint != nil {
		fp := strings.TrimSpace(*in.DeploymentFingerprint)
		if len(fp) > 128 {
			return Organization{}, fmt.Errorf("%w: deployment_fingerprint exceeds 128 characters", ErrInvalidInput)
		}
		org.DeploymentFingerprint = fp
	}

	updated, err := s.repo.UpdateOrganization(ctx, org)
	if err != nil {
		return Organization{}, err
	}
	s.RecordEventBestEffort(ctx, AppendAuditInput{
		OrgID:      org.ID,
		TenantID:   tenantID,
		Category:   "system",
		Action:     "organization.updated",
		Outcome:    "success",
		Severity:   "info",
		Actor:      actor,
		TargetType: "enterprise_organization",
		TargetID:   org.ID,
		Metadata: map[string]any{
			"slug": updated.Slug,
		},
	})
	return updated, nil
}

func (s *Service) encryptSecret(table, tenantID, entityID, field, plaintext string) (string, error) {
	if plaintext == "" {
		return "", nil
	}
	if s.box == nil {
		return "", ErrSecretBoxUnavailable
	}
	aad, err := secretbox.BuildAAD(table, tenantID, entityID, field)
	if err != nil {
		return "", err
	}
	sealed, err := s.box.SealWithAAD([]byte(plaintext), aad)
	if err != nil {
		return "", err
	}
	return base64.StdEncoding.EncodeToString(sealed), nil
}

func (s *Service) decryptSecret(table, tenantID, entityID, field, encoded string) (string, error) {
	if encoded == "" {
		return "", nil
	}
	if s.box == nil {
		return "", ErrSecretBoxUnavailable
	}
	raw, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil {
		return "", fmt.Errorf("decode sealed secret: %w", err)
	}
	aad, err := secretbox.BuildAAD(table, tenantID, entityID, field)
	if err != nil {
		return "", err
	}
	plain, _, err := s.box.OpenWithAADOrLegacy(raw, aad)
	if err != nil {
		return "", fmt.Errorf("open sealed secret: %w", err)
	}
	return string(plain), nil
}

func generateRandomToken(prefix string, randomBytes int) (rawToken string, digest []byte, err error) {
	buf := make([]byte, randomBytes)
	if _, err := rand.Read(buf); err != nil {
		return "", nil, err
	}
	rawToken = prefix + hex.EncodeToString(buf)
	sum := sha256.Sum256([]byte(rawToken))
	return rawToken, sum[:], nil
}

func sha256Bytes(value string) []byte {
	sum := sha256.Sum256([]byte(value))
	return sum[:]
}

func sha256Hex(value string) string {
	sum := sha256.Sum256([]byte(value))
	return hex.EncodeToString(sum[:])
}

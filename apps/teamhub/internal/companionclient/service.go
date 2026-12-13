package companionclient

import (
	"context"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/companioncrypto"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/secretbox"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

// Options configures a Companion Service instance.
type Options struct {
	DefaultEndpoint        string
	EnvAirGapped           bool
	EnvEntitlementPubKey   string
	DefaultDeviceName      string
	HTTPTransport          http.RoundTripper
	ActivityLedger         *networkactivity.Ledger
	ExternalAirGapChecker  AirGapChecker
	Clock                  func() time.Time
	Logger                 *slog.Logger
	Adapters               []SyncSourceAdapter
	ExtraEntitlementPubKey map[string][]byte
}

// Service owns TeamHub's local LingerX Companion workflows (config, E2EE vault
// recovery phrase, incremental sync, conflict resolution, Time Machine
// snapshots/rollback, Public Garden building/publishing, Companion Relay
// discovery, offline Ed25519 entitlement evaluation, and Air-Gapped blocking).
type Service struct {
	repo                  Repository
	box                   *secretbox.Box
	cloud                 *CloudClient
	activityLedger        *networkactivity.Ledger
	defaultEndpoint       string
	envAirGapped          bool
	envEntitlementPubKey  string
	defaultDeviceName     string
	externalAirGapChecker AirGapChecker
	now                   func() time.Time
	logger                *slog.Logger

	mu                   sync.RWMutex
	adapters             []SyncSourceAdapter
	extraEntitlementKeys map[string][]byte
}

// NewService constructs a Service backed by repo and local secretbox.
func NewService(repo Repository, box *secretbox.Box, opts Options) *Service {
	nowFn := opts.Clock
	if nowFn == nil {
		nowFn = time.Now
	}
	logger := opts.Logger
	if logger == nil {
		logger = slog.Default()
	}
	deviceName := strings.TrimSpace(opts.DefaultDeviceName)
	if deviceName == "" {
		deviceName = "Linger"
	}

	s := &Service{
		repo:                  repo,
		box:                   box,
		activityLedger:        opts.ActivityLedger,
		defaultEndpoint:       strings.TrimRight(strings.TrimSpace(opts.DefaultEndpoint), "/"),
		envAirGapped:          opts.EnvAirGapped,
		envEntitlementPubKey:  strings.TrimSpace(opts.EnvEntitlementPubKey),
		defaultDeviceName:     deviceName,
		externalAirGapChecker: opts.ExternalAirGapChecker,
		now:                   nowFn,
		logger:                logger,
		adapters:              append([]SyncSourceAdapter(nil), opts.Adapters...),
		extraEntitlementKeys:  opts.ExtraEntitlementPubKey,
	}
	s.cloud = NewCloudClient(opts.HTTPTransport, opts.ActivityLedger, func(ctx context.Context, _ networkactivity.Event) bool {
		return !s.IsAirGapped(ctx, "", "")
	})
	return s
}

// RegisterAdapter appends a SyncSourceAdapter (such as a future vaultmirror
// mount) to the sync engine.
func (s *Service) RegisterAdapter(adapter SyncSourceAdapter) {
	if adapter == nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.adapters = append(s.adapters, adapter)
}

// SetAirGapChecker installs or replaces the external Air-Gapped policy hook.
func (s *Service) SetAirGapChecker(checker AirGapChecker) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.externalAirGapChecker = checker
}

// IsAirGapped returns true when Air-Gapped mode is active via environment
// configuration, persisted companion_client_state.air_gapped, or an injected
// external AirGapChecker.
func (s *Service) IsAirGapped(ctx context.Context, tenantID, accountID string) bool {
	if s.envAirGapped {
		return true
	}
	s.mu.RLock()
	ext := s.externalAirGapChecker
	s.mu.RUnlock()
	if ext != nil && ext(ctx, tenantID, accountID) {
		return true
	}
	if s.repo == nil {
		return false
	}
	if tenantID != "" && accountID != "" {
		state, found, err := s.repo.GetClientState(ctx, tenantID, accountID)
		if err == nil && found && state.AirGapped {
			return true
		}
	}
	anyAirGapped, err := s.repo.HasAnyAirGapped(ctx)
	return err == nil && anyAirGapped
}

// Status returns the complete Companion status view for tenantID and accountID.
func (s *Service) Status(ctx context.Context, tenantID, accountID string) (StatusView, error) {
	state, err := s.loadOrInitState(ctx, tenantID, accountID)
	if err != nil {
		return StatusView{}, err
	}
	openConflicts, err := s.repo.CountOpenConflicts(ctx, tenantID, accountID)
	if err != nil {
		return StatusView{}, err
	}
	gardens, err := s.repo.ListGardenDeployments(ctx, tenantID, accountID)
	if err != nil {
		return StatusView{}, err
	}
	entitlement, entErr := s.evaluateStateEntitlement(state)
	if entErr != nil {
		entitlement = companioncrypto.EntitlementEvaluation{
			State:             companioncrypto.EntitlementStateFree,
			Plan:              companioncrypto.PlanFree,
			Features:          []string{},
			LocalFeaturesFree: true,
		}
	}
	airGapped := s.IsAirGapped(ctx, tenantID, accountID)
	return StatusView{
		Mode:                       state.Mode,
		EndpointURL:                state.EndpointURL,
		VaultID:                    state.VaultID,
		DeviceID:                   state.DeviceID,
		DeviceName:                 state.DeviceName,
		Configured:                 state.EndpointURL != "" && state.Mode != ModeLocalOnly,
		Authenticated:              len(state.AuthTokenSealed) > 0,
		VaultUnlocked:              len(state.MasterKeySealed) > 0,
		SyncEnabled:                state.SyncEnabled,
		RelayEnabled:               state.RelayEnabled && !airGapped,
		AirGapped:                  airGapped,
		AirGappedByEnv:             s.envAirGapped,
		CustomEntitlementPublicKey: state.CustomEntitlementPublicKey,
		LastHeadCommitID:           state.LastHeadCommitID,
		LastServerSeq:              state.LastServerSeq,
		LastSyncedAt:               state.LastSyncedAt,
		LastSyncError:              state.LastSyncError,
		OpenConflictCount:          openConflicts,
		Entitlement:                entitlement,
		Relay: RelayStatusView{
			Enabled:         state.RelayEnabled && !airGapped,
			AirGapped:       airGapped,
			RelayURL:        state.RelayURL,
			StaticPublicKey: state.RelayStaticPublicKey,
			SPKIPins:        nonNilStrings(state.RelaySPKIPins),
		},
		Gardens: gardens,
	}, nil
}

// UpdateConfig validates and persists Companion configuration changes.
func (s *Service) UpdateConfig(ctx context.Context, tenantID, accountID string, input UpdateConfigInput) (StatusView, error) {
	state, err := s.loadOrInitState(ctx, tenantID, accountID)
	if err != nil {
		return StatusView{}, err
	}
	if input.EndpointURL != nil {
		raw := strings.TrimSpace(*input.EndpointURL)
		if raw == "" {
			state.EndpointURL = ""
			state.Mode = ModeLocalOnly
			state.SyncEnabled = false
			state.RelayEnabled = false
		} else {
			normalized, nErr := normalizeEndpointURL(raw)
			if nErr != nil {
				return StatusView{}, nErr
			}
			state.EndpointURL = normalized
			if state.Mode == ModeLocalOnly {
				state.Mode = ModeSelfHosted
			}
		}
	}
	if input.Mode != nil {
		switch *input.Mode {
		case ModeLocalOnly:
			state.Mode = ModeLocalOnly
			state.SyncEnabled = false
			state.RelayEnabled = false
		case ModeSelfHosted, ModeOfficial:
			state.Mode = *input.Mode
		default:
			return StatusView{}, fmt.Errorf("%w: unsupported mode %q", ErrInvalidConfig, *input.Mode)
		}
	}
	if input.DeviceName != nil {
		name := strings.TrimSpace(*input.DeviceName)
		if name != "" {
			state.DeviceName = name
		}
	}
	if input.SyncEnabled != nil {
		state.SyncEnabled = *input.SyncEnabled
	}
	if input.RelayEnabled != nil {
		state.RelayEnabled = *input.RelayEnabled
	}
	if input.AirGapped != nil {
		state.AirGapped = *input.AirGapped
		if state.AirGapped {
			state.RelayEnabled = false
		}
	}
	if input.CustomEntitlementPublicKey != nil {
		trimmed := strings.TrimSpace(*input.CustomEntitlementPublicKey)
		if trimmed != "" {
			if state.Mode != ModeSelfHosted {
				return StatusView{}, fmt.Errorf("%w: custom_entitlement_public_key is only permitted in self_hosted mode", ErrInvalidConfig)
			}
			v := companioncrypto.NewEntitlementVerifier()
			if err := v.AddEncodedPublicKey(trimmed); err != nil {
				return StatusView{}, fmt.Errorf("%w: %w", ErrInvalidConfig, err)
			}
		}
		state.CustomEntitlementPublicKey = trimmed
	}

	if _, err := s.repo.UpsertClientState(ctx, state); err != nil {
		return StatusView{}, err
	}
	return s.Status(ctx, tenantID, accountID)
}

// Authenticate registers or logs into the configured Companion Cloud endpoint
// and seals the bearer session credential at rest using secretbox.SealWithAAD.
func (s *Service) Authenticate(ctx context.Context, tenantID, accountID string, input AuthInput) (StatusView, error) {
	if s.IsAirGapped(ctx, tenantID, accountID) {
		s.recordBlocked(ctx, tenantID, accountID, "sync", "auth", "")
		return StatusView{}, ErrAirGapped
	}
	action := strings.TrimSpace(input.Action)
	if action != "register" && action != "login" {
		return StatusView{}, fmt.Errorf("%w: action must be register or login", ErrInvalidConfig)
	}
	if strings.TrimSpace(input.Email) == "" || input.Password == "" {
		return StatusView{}, fmt.Errorf("%w: email and password are required", ErrInvalidConfig)
	}
	state, err := s.loadOrInitState(ctx, tenantID, accountID)
	if err != nil {
		return StatusView{}, err
	}
	if state.EndpointURL == "" || state.Mode == ModeLocalOnly {
		return StatusView{}, ErrNotConfigured
	}
	resp, err := s.cloud.Auth(ctx, state.EndpointURL, action, CloudAuthRequest{
		Email:      strings.TrimSpace(input.Email),
		Password:   input.Password,
		DeviceID:   state.DeviceID,
		DeviceName: state.DeviceName,
	})
	if err != nil {
		return StatusView{}, err
	}
	if strings.TrimSpace(resp.Token) == "" {
		return StatusView{}, fmt.Errorf("%w: empty session credential returned", ErrCloudUpstream)
	}
	sealed, err := sealStateSecret(s.box, tenantID, accountID, "auth_token", []byte(resp.Token))
	if err != nil {
		return StatusView{}, err
	}
	state.AuthTokenSealed = sealed
	if _, err := s.repo.UpsertClientState(ctx, state); err != nil {
		return StatusView{}, err
	}
	return s.Status(ctx, tenantID, accountID)
}

// SetupRecoveryPhrase generates a brand-new 24-word BIP-39 recovery phrase and
// vault key envelope ("generate"), or unlocks an existing vault from a user-
// supplied 24-word phrase ("unlock"), verifying K_sync_verify when a remote
// header exists and sealing K_master locally with secretbox.SealWithAAD.
func (s *Service) SetupRecoveryPhrase(ctx context.Context, tenantID, accountID string, input RecoveryPhraseInput) (RecoveryPhraseResult, error) {
	state, err := s.loadOrInitState(ctx, tenantID, accountID)
	if err != nil {
		return RecoveryPhraseResult{}, err
	}
	if state.VaultID == "" {
		state.VaultID = idgen.New("cmpv")
	}

	switch strings.TrimSpace(input.Action) {
	case "generate":
		mnemonic, err := companioncrypto.GenerateMnemonic24()
		if err != nil {
			return RecoveryPhraseResult{}, err
		}
		salt, err := companioncrypto.NewSalt()
		if err != nil {
			return RecoveryPhraseResult{}, err
		}
		masterKey, err := companioncrypto.NewMasterKey()
		if err != nil {
			return RecoveryPhraseResult{}, err
		}
		defer clear(masterKey)

		wrappingKey, err := companioncrypto.DeriveWrappingKey(mnemonic, salt)
		if err != nil {
			return RecoveryPhraseResult{}, err
		}
		defer clear(wrappingKey)

		wrappedMaster, err := companioncrypto.WrapMasterKey(masterKey, wrappingKey, vaultHeaderAAD(state.VaultID))
		if err != nil {
			return RecoveryPhraseResult{}, err
		}
		keys, err := companioncrypto.DeriveKeySet(masterKey)
		if err != nil {
			return RecoveryPhraseResult{}, err
		}
		defer keys.Zeroize()
		verifyTag := companioncrypto.VerifyTag(keys.SyncVerify, state.VaultID)

		// If Companion Cloud is configured, authenticated, and not Air-Gapped,
		// publish the encrypted vault header so other devices can unlock.
		if state.EndpointURL != "" && state.Mode != ModeLocalOnly && !s.IsAirGapped(ctx, tenantID, accountID) {
			if bearer, bErr := s.openBearerToken(state); bErr == nil {
				if putErr := s.cloud.PutVaultHeader(ctx, state.EndpointURL, bearer, state.VaultID, CloudVaultHeader{
					VaultID:          state.VaultID,
					Salt:             base64.RawURLEncoding.EncodeToString(salt),
					WrappedMasterKey: base64.RawURLEncoding.EncodeToString(wrappedMaster),
					VerifyTag:        verifyTag,
				}); putErr != nil {
					return RecoveryPhraseResult{}, putErr
				}
			}
		}

		sealedMaster, err := sealStateSecret(s.box, tenantID, accountID, "master_key", masterKey)
		if err != nil {
			return RecoveryPhraseResult{}, err
		}
		state.MasterKeySealed = sealedMaster
		state.RecoverySalt = salt
		if _, err := s.repo.UpsertClientState(ctx, state); err != nil {
			return RecoveryPhraseResult{}, err
		}
		return RecoveryPhraseResult{
			VaultID:   state.VaultID,
			Unlocked:  true,
			Mnemonic:  mnemonic,
			VerifyTag: verifyTag,
		}, nil

	case "unlock":
		if err := companioncrypto.ValidateMnemonic24(input.Mnemonic); err != nil {
			return RecoveryPhraseResult{}, fmt.Errorf("%w: %w", ErrInvalidConfig, err)
		}
		if explicitVaultID := strings.TrimSpace(input.VaultID); explicitVaultID != "" {
			state.VaultID = explicitVaultID
		}
		var (
			masterKey []byte
			salt      []byte
			verifyTag string
		)
		// Prefer remote vault header when configured & online so a second device
		// unwraps the exact shared K_master.
		if state.EndpointURL != "" && state.Mode != ModeLocalOnly && !s.IsAirGapped(ctx, tenantID, accountID) {
			if bearer, bErr := s.openBearerToken(state); bErr == nil {
				header, found, hErr := s.cloud.GetVaultHeader(ctx, state.EndpointURL, bearer, state.VaultID)
				if hErr != nil {
					return RecoveryPhraseResult{}, hErr
				}
				if found {
					salt, err = base64.RawURLEncoding.DecodeString(header.Salt)
					if err != nil {
						return RecoveryPhraseResult{}, fmt.Errorf("decode vault header salt: %w", err)
					}
					wrapped, err := base64.RawURLEncoding.DecodeString(header.WrappedMasterKey)
					if err != nil {
						return RecoveryPhraseResult{}, fmt.Errorf("decode wrapped master key: %w", err)
					}
					wk, err := companioncrypto.DeriveWrappingKey(input.Mnemonic, salt)
					if err != nil {
						return RecoveryPhraseResult{}, err
					}
					defer clear(wk)
					masterKey, err = companioncrypto.UnwrapMasterKey(wrapped, wk, vaultHeaderAAD(state.VaultID))
					if err != nil {
						return RecoveryPhraseResult{}, ErrVerifyTagMismatch
					}
					defer clear(masterKey)
					keys, err := companioncrypto.DeriveKeySet(masterKey)
					if err != nil {
						return RecoveryPhraseResult{}, err
					}
					defer keys.Zeroize()
					verifyTag = companioncrypto.VerifyTag(keys.SyncVerify, state.VaultID)
					if header.VerifyTag != "" && subtle.ConstantTimeCompare([]byte(verifyTag), []byte(header.VerifyTag)) != 1 {
						return RecoveryPhraseResult{}, ErrVerifyTagMismatch
					}
				}
			}
		}

		// Offline or first-device local unlock fallback using stored salt (or new salt).
		if len(masterKey) == 0 {
			salt = state.RecoverySalt
			if len(salt) < companioncrypto.MinSaltBytes {
				salt, err = companioncrypto.NewSalt()
				if err != nil {
					return RecoveryPhraseResult{}, err
				}
			}
			masterKey, err = companioncrypto.DeriveWrappingKey(input.Mnemonic, salt)
			if err != nil {
				return RecoveryPhraseResult{}, err
			}
			defer clear(masterKey)
			keys, err := companioncrypto.DeriveKeySet(masterKey)
			if err != nil {
				return RecoveryPhraseResult{}, err
			}
			defer keys.Zeroize()
			verifyTag = companioncrypto.VerifyTag(keys.SyncVerify, state.VaultID)
		}

		sealedMaster, err := sealStateSecret(s.box, tenantID, accountID, "master_key", masterKey)
		if err != nil {
			return RecoveryPhraseResult{}, err
		}
		state.MasterKeySealed = sealedMaster
		state.RecoverySalt = salt
		if _, err := s.repo.UpsertClientState(ctx, state); err != nil {
			return RecoveryPhraseResult{}, err
		}
		return RecoveryPhraseResult{
			VaultID:   state.VaultID,
			Unlocked:  true,
			VerifyTag: verifyTag,
		}, nil

	default:
		return RecoveryPhraseResult{}, fmt.Errorf("%w: action must be generate or unlock", ErrInvalidConfig)
	}
}

// PublishGarden builds a fail-closed, secret-scanned, zero-CDN strict-CSP
// static Public Garden bundle. When input.LocalOnly is true, it succeeds 100%
// offline and free; otherwise it publishes to Companion Cloud and records the
// deployment.
func (s *Service) PublishGarden(ctx context.Context, tenantID, accountID string, input GardenPublishInput) (GardenPublishResult, error) {
	bundle, err := BuildStaticGarden(input)
	if err != nil {
		return GardenPublishResult{}, err
	}
	now := s.now().UTC()
	if input.LocalOnly {
		return GardenPublishResult{
			Slug:         bundle.Slug,
			Title:        bundle.Title,
			LocalOnly:    true,
			PublicURL:    "",
			PageCount:    bundle.PageCount,
			BundleSHA256: bundle.BundleSHA256,
			CSPPolicy:    bundle.CSPPolicy,
			PublishedAt:  now,
			Files:        bundle.Files,
		}, nil
	}

	if s.IsAirGapped(ctx, tenantID, accountID) {
		s.recordBlocked(ctx, tenantID, accountID, "garden", "publish", "")
		return GardenPublishResult{}, ErrAirGapped
	}
	state, err := s.loadOrInitState(ctx, tenantID, accountID)
	if err != nil {
		return GardenPublishResult{}, err
	}
	if state.EndpointURL == "" || state.Mode == ModeLocalOnly {
		return GardenPublishResult{}, ErrNotConfigured
	}
	eval, err := s.evaluateStateEntitlement(state)
	if err != nil {
		return GardenPublishResult{}, err
	}
	if !eval.HasFeature(companioncrypto.FeaturePublicGardenHost) {
		return GardenPublishResult{}, ErrEntitlementRequired
	}
	bearerToken, err := s.openBearerToken(state)
	if err != nil {
		return GardenPublishResult{}, err
	}

	cloudRec, err := s.cloud.PublishGarden(ctx, state.EndpointURL, bearerToken, bundle)
	if err != nil {
		return GardenPublishResult{}, err
	}
	publicURL := cloudRec.PublicURL
	if publicURL == "" {
		publicURL = state.EndpointURL + "/g/" + bundle.Slug + "/"
	}
	dep, err := s.repo.UpsertGardenDeployment(ctx, GardenDeploymentRecord{
		Slug:         bundle.Slug,
		TenantID:     tenantID,
		AccountID:    accountID,
		Title:        bundle.Title,
		PublicURL:    publicURL,
		PageCount:    bundle.PageCount,
		BundleSHA256: bundle.BundleSHA256,
		Status:       "published",
	})
	if err != nil {
		return GardenPublishResult{}, err
	}
	return GardenPublishResult{
		Slug:         dep.Slug,
		Title:        dep.Title,
		LocalOnly:    false,
		PublicURL:    dep.PublicURL,
		PageCount:    dep.PageCount,
		BundleSHA256: dep.BundleSHA256,
		CSPPolicy:    bundle.CSPPolicy,
		PublishedAt:  dep.PublishedAt,
		Files:        bundle.Files,
	}, nil
}

// ListGardens returns all recorded Public Garden deployments for the caller.
func (s *Service) ListGardens(ctx context.Context, tenantID, accountID string) ([]GardenDeploymentRecord, error) {
	return s.repo.ListGardenDeployments(ctx, tenantID, accountID)
}

// UnpublishGarden deletes a hosted Public Garden on Companion Cloud and marks
// its local deployment record unpublished.
func (s *Service) UnpublishGarden(ctx context.Context, tenantID, accountID, slug string) error {
	slug = strings.ToLower(strings.TrimSpace(slug))
	if !gardenSlugPattern.MatchString(slug) {
		return fmt.Errorf("%w: invalid garden slug", ErrInvalidConfig)
	}
	if s.IsAirGapped(ctx, tenantID, accountID) {
		s.recordBlocked(ctx, tenantID, accountID, "garden", "unpublish", "")
		return ErrAirGapped
	}
	state, err := s.loadOrInitState(ctx, tenantID, accountID)
	if err != nil {
		return err
	}
	if state.EndpointURL == "" || state.Mode == ModeLocalOnly {
		return ErrNotConfigured
	}
	bearerToken, err := s.openBearerToken(state)
	if err != nil {
		return err
	}
	if err := s.cloud.UnpublishGarden(ctx, state.EndpointURL, bearerToken, slug); err != nil && !errors.Is(err, errCloudNotFound) {
		return err
	}
	_, err = s.repo.MarkGardenUnpublished(ctx, tenantID, accountID, slug)
	if errors.Is(err, ErrGardenNotFound) {
		return nil
	}
	return err
}

// BindGardenCustomDomain binds or verifies a custom domain on a hosted Garden.
func (s *Service) BindGardenCustomDomain(ctx context.Context, tenantID, accountID, slug, domain string, verify bool) (CustomDomainResult, error) {
	slug = strings.ToLower(strings.TrimSpace(slug))
	domain = strings.ToLower(strings.TrimSpace(domain))
	if !gardenSlugPattern.MatchString(slug) || domain == "" || strings.ContainsAny(domain, " /\\:@?") {
		return CustomDomainResult{}, fmt.Errorf("%w: invalid garden slug or domain", ErrInvalidConfig)
	}
	if s.IsAirGapped(ctx, tenantID, accountID) {
		s.recordBlocked(ctx, tenantID, accountID, "garden", "custom_domain", "")
		return CustomDomainResult{}, ErrAirGapped
	}
	state, err := s.loadOrInitState(ctx, tenantID, accountID)
	if err != nil {
		return CustomDomainResult{}, err
	}
	if state.EndpointURL == "" || state.Mode == ModeLocalOnly {
		return CustomDomainResult{}, ErrNotConfigured
	}
	eval, err := s.evaluateStateEntitlement(state)
	if err != nil {
		return CustomDomainResult{}, err
	}
	if !eval.HasFeature(companioncrypto.FeatureCustomDomain) {
		return CustomDomainResult{}, ErrEntitlementRequired
	}
	bearerToken, err := s.openBearerToken(state)
	if err != nil {
		return CustomDomainResult{}, err
	}

	var resp CloudCustomDomainResponse
	if verify {
		resp, err = s.cloud.VerifyGardenCustomDomain(ctx, state.EndpointURL, bearerToken, slug, domain)
	} else {
		resp, err = s.cloud.SetGardenCustomDomain(ctx, state.EndpointURL, bearerToken, slug, domain)
	}
	if err != nil {
		return CustomDomainResult{}, err
	}
	status := resp.Status
	if status == "" {
		status = "pending"
	}
	if _, updErr := s.repo.UpdateGardenCustomDomain(ctx, tenantID, accountID, slug, domain, status, resp.VerificationToken); updErr != nil && !errors.Is(updErr, ErrGardenNotFound) {
		return CustomDomainResult{}, updErr
	}
	return CustomDomainResult{
		Slug:              slug,
		Domain:            domain,
		Status:            status,
		TXTRecordHost:     resp.TXTRecordHost,
		VerificationToken: resp.VerificationToken,
		CNAMETarget:       resp.CNAMETarget,
	}, nil
}

// RelayStatus returns Companion Relay state and optionally refreshes
// GET /v1/relay/info from Companion Cloud to update StaticPublicKey & SPKIPins.
func (s *Service) RelayStatus(ctx context.Context, tenantID, accountID string, refresh bool) (RelayStatusView, error) {
	state, err := s.loadOrInitState(ctx, tenantID, accountID)
	if err != nil {
		return RelayStatusView{}, err
	}
	airGapped := s.IsAirGapped(ctx, tenantID, accountID)
	if refresh {
		if airGapped {
			s.recordBlocked(ctx, tenantID, accountID, "relay", "info", "")
			return RelayStatusView{}, ErrAirGapped
		}
		if state.EndpointURL == "" || state.Mode == ModeLocalOnly {
			return RelayStatusView{}, ErrNotConfigured
		}
		bearerToken, err := s.openBearerToken(state)
		if err != nil {
			return RelayStatusView{}, err
		}
		info, err := s.cloud.RelayInfo(ctx, state.EndpointURL, bearerToken)
		if err != nil {
			return RelayStatusView{}, err
		}
		state.RelayURL = strings.TrimRight(strings.TrimSpace(info.RelayURL), "/")
		state.RelayStaticPublicKey = strings.TrimSpace(info.StaticPublicKey)
		state.RelaySPKIPins = nonNilStrings(info.SPKIPins)
		if _, err := s.repo.UpsertClientState(ctx, state); err != nil {
			return RelayStatusView{}, err
		}
	}
	return RelayStatusView{
		Enabled:         state.RelayEnabled && !airGapped,
		AirGapped:       airGapped,
		RelayURL:        state.RelayURL,
		StaticPublicKey: state.RelayStaticPublicKey,
		SPKIPins:        nonNilStrings(state.RelaySPKIPins),
	}, nil
}

// RevokeRelayHost revokes a registered Host ID on Companion Cloud so active
// relayed connections disconnect immediately and re-registration is refused.
func (s *Service) RevokeRelayHost(ctx context.Context, tenantID, accountID, hostID string) error {
	hostID = strings.TrimSpace(hostID)
	if hostID == "" {
		return fmt.Errorf("%w: host_id is required", ErrInvalidConfig)
	}
	if s.IsAirGapped(ctx, tenantID, accountID) {
		s.recordBlocked(ctx, tenantID, accountID, "relay", "revoke", "")
		return ErrAirGapped
	}
	state, err := s.loadOrInitState(ctx, tenantID, accountID)
	if err != nil {
		return err
	}
	if state.EndpointURL == "" || state.Mode == ModeLocalOnly {
		return ErrNotConfigured
	}
	bearerToken, err := s.openBearerToken(state)
	if err != nil {
		return err
	}
	return s.cloud.RevokeRelayHost(ctx, state.EndpointURL, bearerToken, hostID)
}

// ActiveRelayNodes returns enabled Companion Relay nodes (with StaticPublicKey
// and SPKIPins) to inject into Mobile Gateway, or nil when Air-Gapped.
func (s *Service) ActiveRelayNodes(ctx context.Context) ([]RelayNodeSpec, error) {
	if s == nil || s.repo == nil {
		return nil, nil
	}
	if s.IsAirGapped(ctx, "", "") {
		return nil, nil
	}
	return s.repo.ListEnabledRelays(ctx)
}

// Entitlement evaluates the caller's LGRENT1 token completely offline (or
// refreshes it from GET /v1/entitlements/current when refresh is true).
func (s *Service) Entitlement(ctx context.Context, tenantID, accountID string, refresh bool) (companioncrypto.EntitlementEvaluation, error) {
	state, err := s.loadOrInitState(ctx, tenantID, accountID)
	if err != nil {
		return companioncrypto.EntitlementEvaluation{}, err
	}
	if refresh {
		if s.IsAirGapped(ctx, tenantID, accountID) {
			s.recordBlocked(ctx, tenantID, accountID, "sync", "entitlement", "")
			return companioncrypto.EntitlementEvaluation{}, ErrAirGapped
		}
		if state.EndpointURL == "" || state.Mode == ModeLocalOnly {
			return companioncrypto.EntitlementEvaluation{}, ErrNotConfigured
		}
		bearerToken, err := s.openBearerToken(state)
		if err != nil {
			return companioncrypto.EntitlementEvaluation{}, err
		}
		resp, err := s.cloud.CurrentEntitlement(ctx, state.EndpointURL, bearerToken)
		if err != nil {
			return companioncrypto.EntitlementEvaluation{}, err
		}
		if strings.TrimSpace(resp.Token) != "" {
			if _, vErr := s.buildVerifier(state).Verify(resp.Token); vErr != nil {
				return companioncrypto.EntitlementEvaluation{}, vErr
			}
			sealed, sErr := sealStateSecret(s.box, tenantID, accountID, "entitlement_token", []byte(resp.Token))
			if sErr != nil {
				return companioncrypto.EntitlementEvaluation{}, sErr
			}
			state.EntitlementTokenSealed = sealed
			if _, uErr := s.repo.UpsertClientState(ctx, state); uErr != nil {
				return companioncrypto.EntitlementEvaluation{}, uErr
			}
		}
	}
	return s.evaluateStateEntitlement(state)
}

// RedeemEntitlement redeems a voucher code via POST /v1/billing/redeem (or
// activates an offline LGRENT1 token directly when rawToken is provided),
// verifies its Ed25519 signature, seals it locally, and returns the evaluated
// entitlement state.
func (s *Service) RedeemEntitlement(ctx context.Context, tenantID, accountID, code, rawToken string) (companioncrypto.EntitlementEvaluation, error) {
	state, err := s.loadOrInitState(ctx, tenantID, accountID)
	if err != nil {
		return companioncrypto.EntitlementEvaluation{}, err
	}
	token := strings.TrimSpace(rawToken)
	if token == "" {
		code = strings.TrimSpace(code)
		if code == "" {
			return companioncrypto.EntitlementEvaluation{}, fmt.Errorf("%w: code or token is required", ErrInvalidConfig)
		}
		if s.IsAirGapped(ctx, tenantID, accountID) {
			s.recordBlocked(ctx, tenantID, accountID, "sync", "redeem", "")
			return companioncrypto.EntitlementEvaluation{}, ErrAirGapped
		}
		if state.EndpointURL == "" || state.Mode == ModeLocalOnly {
			return companioncrypto.EntitlementEvaluation{}, ErrNotConfigured
		}
		bearerToken, err := s.openBearerToken(state)
		if err != nil {
			return companioncrypto.EntitlementEvaluation{}, err
		}
		resp, err := s.cloud.RedeemCode(ctx, state.EndpointURL, bearerToken, code)
		if err != nil {
			return companioncrypto.EntitlementEvaluation{}, err
		}
		token = strings.TrimSpace(resp.Token)
		if token == "" {
			// Companion Cloud servers that return plan metadata without an inline
			// token still mint the updated LGRENT1 credential at /v1/entitlements/current.
			current, curErr := s.cloud.CurrentEntitlement(ctx, state.EndpointURL, bearerToken)
			if curErr != nil {
				return companioncrypto.EntitlementEvaluation{}, curErr
			}
			token = strings.TrimSpace(current.Token)
		}
		if token == "" {
			return companioncrypto.EntitlementEvaluation{}, fmt.Errorf("%w: redeem returned empty entitlement token", ErrCloudUpstream)
		}
	}

	eval, err := s.buildVerifier(state).Evaluate(token, state.Mode == ModeSelfHosted, s.now().UTC())
	if err != nil {
		return companioncrypto.EntitlementEvaluation{}, err
	}
	sealed, err := sealStateSecret(s.box, tenantID, accountID, "entitlement_token", []byte(token))
	if err != nil {
		return companioncrypto.EntitlementEvaluation{}, err
	}
	state.EntitlementTokenSealed = sealed
	if _, err := s.repo.UpsertClientState(ctx, state); err != nil {
		return companioncrypto.EntitlementEvaluation{}, err
	}
	return eval, nil
}

func (s *Service) loadOrInitState(ctx context.Context, tenantID, accountID string) (ClientState, error) {
	state, found, err := s.repo.GetClientState(ctx, tenantID, accountID)
	if err != nil {
		return ClientState{}, err
	}
	if found {
		if state.DeviceID == "" {
			state.DeviceID = idgen.New("cmpd")
		}
		if state.DeviceName == "" {
			state.DeviceName = s.defaultDeviceName
		}
		if state.VaultID == "" {
			state.VaultID = idgen.New("cmpv")
		}
		return state, nil
	}
	mode := ModeLocalOnly
	if s.defaultEndpoint != "" {
		mode = ModeSelfHosted
	}
	return ClientState{
		TenantID:      tenantID,
		AccountID:     accountID,
		EndpointURL:   s.defaultEndpoint,
		Mode:          mode,
		VaultID:       idgen.New("cmpv"),
		DeviceID:      idgen.New("cmpd"),
		DeviceName:    s.defaultDeviceName,
		AirGapped:     s.envAirGapped,
		RelaySPKIPins: []string{},
		VectorClock:   map[string]int64{},
	}, nil
}

func (s *Service) buildVerifier(state ClientState) *companioncrypto.EntitlementVerifier {
	v := companioncrypto.NewEntitlementVerifier()
	for kid, pub := range s.extraEntitlementKeys {
		_ = v.AddPublicKey(kid, pub)
	}
	if s.envEntitlementPubKey != "" {
		_ = v.AddEncodedPublicKey(s.envEntitlementPubKey)
	}
	// Custom per-user entitlement verification keys are strictly scoped to
	// self_hosted deployments; official and local_only modes never trust
	// user-injected signing keys.
	if state.Mode == ModeSelfHosted && state.CustomEntitlementPublicKey != "" {
		_ = v.AddEncodedPublicKey(state.CustomEntitlementPublicKey)
	}
	return v
}

func (s *Service) evaluateStateEntitlement(state ClientState) (companioncrypto.EntitlementEvaluation, error) {
	token := ""
	if len(state.EntitlementTokenSealed) > 0 {
		raw, err := openStateSecret(s.box, state.TenantID, state.AccountID, "entitlement_token", state.EntitlementTokenSealed)
		if err != nil {
			return companioncrypto.EntitlementEvaluation{}, err
		}
		token = string(raw)
	}
	return s.buildVerifier(state).Evaluate(token, state.Mode == ModeSelfHosted, s.now().UTC())
}

func (s *Service) openBearerToken(state ClientState) (string, error) {
	if len(state.AuthTokenSealed) == 0 {
		return "", ErrNotAuthenticated
	}
	raw, err := openStateSecret(s.box, state.TenantID, state.AccountID, "auth_token", state.AuthTokenSealed)
	if err != nil {
		return "", err
	}
	if len(raw) == 0 {
		return "", ErrNotAuthenticated
	}
	return string(raw), nil
}

func (s *Service) openKeySet(state ClientState) (*companioncrypto.KeySet, error) {
	if len(state.MasterKeySealed) == 0 {
		return nil, ErrVaultLocked
	}
	masterKey, err := openStateSecret(s.box, state.TenantID, state.AccountID, "master_key", state.MasterKeySealed)
	if err != nil {
		return nil, err
	}
	defer clear(masterKey)
	return companioncrypto.DeriveKeySet(masterKey)
}

func (s *Service) collectRawAll(ctx context.Context, tenantID, accountID string) ([]SyncFile, error) {
	s.mu.RLock()
	adapters := append([]SyncSourceAdapter(nil), s.adapters...)
	s.mu.RUnlock()

	var all []SyncFile
	for _, adapter := range adapters {
		files, err := adapter.Collect(ctx, tenantID, accountID)
		if err != nil {
			return nil, err
		}
		all = append(all, files...)
	}
	return all, nil
}

func (s *Service) collectAndScanAll(ctx context.Context, tenantID, accountID string) ([]SyncFile, error) {
	raw, err := s.collectRawAll(ctx, tenantID, accountID)
	if err != nil {
		return nil, err
	}
	kept, _, err := FilterAndScanSyncFiles(raw)
	if err != nil {
		return nil, err
	}
	return kept, nil
}

func (s *Service) applyToAdapters(ctx context.Context, tenantID, accountID string, files []SyncFile) error {
	s.mu.RLock()
	adapters := append([]SyncSourceAdapter(nil), s.adapters...)
	s.mu.RUnlock()

	for _, adapter := range adapters {
		if err := adapter.Apply(ctx, tenantID, accountID, files); err != nil {
			return err
		}
	}
	return nil
}

func (s *Service) persistSyncError(ctx context.Context, state *ClientState, syncErr error) {
	if syncErr == nil || state == nil {
		return
	}
	msg := syncErr.Error()
	if len(msg) > 512 {
		msg = msg[:512]
	}
	state.LastSyncError = msg
	_, _ = s.repo.UpsertClientState(ctx, *state)
}

func (s *Service) recordBlocked(_ context.Context, _, accountID, source, kind, host string) {
	if s.activityLedger == nil {
		return
	}
	s.activityLedger.RecordBlocked(networkactivity.Scope{Owner: accountID}, source, kind, host)
}

func normalizeEndpointURL(raw string) (string, error) {
	normalized, err := config.NormalizeCompanionEndpoint(raw)
	if err != nil || normalized == "" {
		return "", fmt.Errorf("%w: endpoint_url must be an absolute http or https URL without credentials, query, or fragment", ErrInvalidConfig)
	}
	return normalized, nil
}

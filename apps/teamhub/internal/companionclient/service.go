package companionclient

import (
	"context"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/companioncrypto"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/mobilerelay"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/secretbox"
	"github.com/simplexai-labs/linger/secguard-go/netaddr"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

const defaultAutoSyncInterval = 60 * time.Second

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
	AutoSyncInterval       time.Duration
	// AllowPrivateEndpointsForTest relaxes endpoint validation and dialing from
	// netaddr.PolicyPublicOnly to netaddr.PolicyAllowPrivate for local test
	// harnesses (such as httptest.NewServer on 127.0.0.1). Production callers
	// must leave this false.
	AllowPrivateEndpointsForTest bool
	// DeriveWrappingKeyForTest overrides Argon2id wrapping-key derivation in
	// unit tests that do not test KDF work factor. Production callers must leave
	// this nil so companioncrypto.DeriveWrappingKey (t=3, m=64MiB, p=4) is used.
	DeriveWrappingKeyForTest func(mnemonic string, salt []byte) ([]byte, error)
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
	autoSyncInterval      time.Duration
	autoSyncWake          chan struct{}
	allowPrivateEndpoints bool
	deriveWrappingKey     func(mnemonic string, salt []byte) ([]byte, error)

	mu                   sync.RWMutex
	adapters             []SyncSourceAdapter
	extraEntitlementKeys map[string][]byte

	syncLocksMu     sync.Mutex
	syncLocks       map[string]*sync.Mutex
	autoSyncDigests map[string]autoSyncDigest
}

type autoSyncDigest struct {
	vaultID  string
	commitID string
	digest   string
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

	autoSyncInterval := opts.AutoSyncInterval
	if autoSyncInterval <= 0 {
		autoSyncInterval = defaultAutoSyncInterval
	}

	deriveWrappingKey := companioncrypto.DeriveWrappingKey
	if opts.DeriveWrappingKeyForTest != nil && flag.Lookup("test.v") != nil {
		deriveWrappingKey = opts.DeriveWrappingKeyForTest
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
		autoSyncInterval:      autoSyncInterval,
		autoSyncWake:          make(chan struct{}, 1),
		allowPrivateEndpoints: opts.AllowPrivateEndpointsForTest,
		deriveWrappingKey:     deriveWrappingKey,
		adapters:              append([]SyncSourceAdapter(nil), opts.Adapters...),
		extraEntitlementKeys:  opts.ExtraEntitlementPubKey,
		syncLocks:             map[string]*sync.Mutex{},
		autoSyncDigests:       map[string]autoSyncDigest{},
	}
	dialPolicy := netaddr.PolicyPublicOnly
	if opts.AllowPrivateEndpointsForTest {
		dialPolicy = netaddr.PolicyAllowPrivate
	}
	s.cloud = NewCloudClientWithPolicy(opts.HTTPTransport, opts.ActivityLedger, func(ctx context.Context, _ networkactivity.Event) bool {
		return !s.IsAirGapped(ctx, "", "")
	}, dialPolicy)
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
// configuration, an injected AirGapChecker, or the caller's own persisted
// companion_client_state.air_gapped row scoped strictly to (tenantID, accountID).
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
	if s.repo == nil || tenantID == "" || accountID == "" {
		return false
	}
	state, found, err := s.repo.GetClientState(ctx, tenantID, accountID)
	return err == nil && found && state.AirGapped
}

// PeerRelayLink returns the authenticated user's Companion Cloud endpoint,
// WebSocket relay URL, unsealed bearer token (if authenticated), and effective
// Air-Gapped status for the Trusted Person A2A network.
func (s *Service) PeerRelayLink(ctx context.Context, tenantID, accountID string) (endpointURL, relayURL, bearerToken string, airGapped bool) {
	if s == nil {
		return "", "", "", false
	}
	airGapped = s.IsAirGapped(ctx, tenantID, accountID)
	if airGapped || s.repo == nil {
		return "", "", "", airGapped
	}
	state, found, err := s.repo.GetClientState(ctx, tenantID, accountID)
	if err != nil || !found {
		return strings.TrimRight(strings.TrimSpace(s.defaultEndpoint), "/"), "", "", false
	}
	endpointURL = strings.TrimRight(strings.TrimSpace(state.EndpointURL), "/")
	if endpointURL == "" {
		endpointURL = strings.TrimRight(strings.TrimSpace(s.defaultEndpoint), "/")
	}
	relayURL = strings.TrimSpace(state.RelayURL)
	if tok, err := s.openBearerToken(state); err == nil {
		bearerToken = tok
	}
	return endpointURL, relayURL, bearerToken, false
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
	lock := s.syncLockFor(tenantID, accountID)
	lock.Lock()
	defer lock.Unlock()
	if input.DeviceName != nil && (!utf8.ValidString(*input.DeviceName) || strings.ContainsRune(*input.DeviceName, 0)) {
		return StatusView{}, fmt.Errorf("%w: device_name contains invalid characters", ErrInvalidConfig)
	}
	state, err := s.loadOrInitState(ctx, tenantID, accountID)
	if err != nil {
		return StatusView{}, err
	}
	previousEndpoint := state.EndpointURL
	if input.EndpointURL != nil {
		raw := strings.TrimSpace(*input.EndpointURL)
		if raw == "" {
			state.EndpointURL = ""
			state.Mode = ModeLocalOnly
			state.SyncEnabled = false
			state.RelayEnabled = false
		} else {
			normalized, nErr := s.normalizeEndpointURL(raw)
			if nErr != nil {
				return StatusView{}, nErr
			}
			state.EndpointURL = normalized
			if state.Mode == ModeLocalOnly {
				state.Mode = ModeSelfHosted
			}
		}
	}
	if previousEndpoint != state.EndpointURL {
		// The session and discovered Relay identity belong to the old service.
		state.AuthTokenSealed = nil
		state.RelayURL = ""
		state.RelayStaticPublicKey = ""
		state.RelaySPKIPins = []string{}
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
		if !utf8.ValidString(*input.DeviceName) || strings.ContainsRune(*input.DeviceName, 0) {
			return StatusView{}, fmt.Errorf("%w: device_name contains invalid characters", ErrInvalidConfig)
		}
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
	if state.SyncEnabled && !state.AirGapped && state.Mode != ModeLocalOnly && state.EndpointURL != "" && len(state.AuthTokenSealed) > 0 && len(state.MasterKeySealed) > 0 {
		s.TriggerAutoSync()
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
	priorVault := state.VaultID
	if !s.IsAirGapped(ctx, tenantID, accountID) {
		if vaults, listErr := s.cloud.ListVaults(ctx, state.EndpointURL, resp.Token); listErr == nil {
			switch {
			case len(vaults) > 0 && len(state.MasterKeySealed) == 0 && len(state.RecoveryWrappedMasterKey) == 0 && state.LastHeadCommitID == "":
				// Adopt the authenticated account's primary cloud vault so a
				// second device immediately sees the existing vault ID before unlock.
				state.VaultID = vaults[0].VaultID
			case len(vaults) == 0 && hasLocalRecoveryEnvelope(state):
				// Backfill a vault header generated earlier offline/local-only once
				// the user signs into an empty Companion Cloud account.
				if putErr := s.publishLocalVaultHeader(ctx, state, resp.Token); putErr != nil {
					s.logger.Warn("companion backfill local vault header failed", "vault_id", state.VaultID, "error", putErr)
				}
			}
		}
	}
	// A sign-in that finishes after an endpoint switch must not overwrite
	// the new configuration or attach an old session to that service.
	lock := s.syncLockFor(tenantID, accountID)
	lock.Lock()
	defer lock.Unlock()
	current, found, err := s.repo.GetClientState(ctx, tenantID, accountID)
	if err != nil {
		return StatusView{}, err
	}
	if s.IsAirGapped(ctx, tenantID, accountID) || (found && current.AirGapped) {
		return StatusView{}, ErrAirGapped
	}
	if found {
		if current.EndpointURL != state.EndpointURL || current.Mode != state.Mode {
			return StatusView{}, ErrNotConfigured
		}
		if state.VaultID != priorVault && current.VaultID == priorVault {
			current.VaultID = state.VaultID
		}
		state = current
	}
	state.AuthTokenSealed = sealed
	if _, err := s.repo.UpsertClientState(ctx, state); err != nil {
		return StatusView{}, err
	}
	if state.SyncEnabled && !state.AirGapped && len(state.MasterKeySealed) > 0 {
		s.TriggerAutoSync()
	}
	return s.Status(ctx, tenantID, accountID)
}

// SetupRecoveryPhrase generates a brand-new 24-word BIP-39 recovery phrase and
// vault key envelope ("generate"), or unlocks an existing vault from a user-
// supplied 24-word phrase ("unlock"), verifying K_sync_verify against the remote
// or locally persisted wrapped-master-key envelope and sealing K_master locally
// with secretbox.SealWithAAD.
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

		wrappingKey, err := s.deriveWrappingKey(mnemonic, salt)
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
		state.RecoverySalt = slices.Clone(salt)
		state.RecoveryWrappedMasterKey = slices.Clone(wrappedMaster)
		state.RecoveryVerifyTag = verifyTag
		if _, err := s.repo.UpsertClientState(ctx, state); err != nil {
			return RecoveryPhraseResult{}, err
		}
		if state.SyncEnabled && !state.AirGapped && state.Mode != ModeLocalOnly && state.EndpointURL != "" && len(state.AuthTokenSealed) > 0 {
			s.TriggerAutoSync()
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
		explicitVaultID := strings.TrimSpace(input.VaultID)
		prevVaultID := state.VaultID

		var (
			targetVaultID string
			masterKey     []byte
			salt          []byte
			wrapped       []byte
			verifyTag     string
		)
		defer func() { clear(masterKey) }()

		canUseCloud := state.EndpointURL != "" && state.Mode != ModeLocalOnly && !s.IsAirGapped(ctx, tenantID, accountID)
		var bearer string
		if canUseCloud {
			if tok, bErr := s.openBearerToken(state); bErr == nil {
				bearer = tok
			}
		}

		// Online unlock: prefer remote vault header(s). When no explicit vault_id
		// is supplied, discover the account's existing cloud vault(s) via
		// GET /v1/sync/vaults so a second device joins the exact shared vault.
		// If the cloud endpoint is unreachable and this device already holds a
		// persisted local recovery envelope for the target vault, fall back to
		// offline local envelope unwrapping instead of failing unlock.
		canFallbackLocal := hasLocalRecoveryEnvelope(state) && (explicitVaultID == "" || explicitVaultID == state.VaultID)
		cloudUnreachable := false
		if bearer != "" {
			candidates := make([]string, 0, 4)
			seen := map[string]struct{}{}
			addCandidate := func(id string) {
				id = strings.TrimSpace(id)
				if id == "" {
					return
				}
				if _, ok := seen[id]; ok {
					return
				}
				seen[id] = struct{}{}
				candidates = append(candidates, id)
			}
			if explicitVaultID != "" {
				addCandidate(explicitVaultID)
			} else {
				vaults, listErr := s.cloud.ListVaults(ctx, state.EndpointURL, bearer)
				if listErr != nil {
					if errors.Is(listErr, ErrCloudUpstream) && canFallbackLocal {
						cloudUnreachable = true
					} else {
						return RecoveryPhraseResult{}, listErr
					}
				} else {
					for _, v := range vaults {
						addCandidate(v.VaultID)
					}
					addCandidate(state.VaultID)
				}
			}

			foundRemoteHeader := false
			if !cloudUnreachable {
				for _, candidateID := range candidates {
					header, found, hErr := s.cloud.GetVaultHeader(ctx, state.EndpointURL, bearer, candidateID)
					if hErr != nil {
						if errors.Is(hErr, ErrCloudUpstream) && !foundRemoteHeader && canFallbackLocal {
							cloudUnreachable = true
							break
						}
						return RecoveryPhraseResult{}, hErr
					}
					if !found {
						continue
					}
					foundRemoteHeader = true
					hSalt, decErr := base64.RawURLEncoding.DecodeString(header.Salt)
					if decErr != nil {
						return RecoveryPhraseResult{}, fmt.Errorf("decode vault header salt: %w", decErr)
					}
					hWrapped, decErr := base64.RawURLEncoding.DecodeString(header.WrappedMasterKey)
					if decErr != nil {
						return RecoveryPhraseResult{}, fmt.Errorf("decode wrapped master key: %w", decErr)
					}
					mk, tag, unwrapErr := s.unwrapVaultMasterKey(input.Mnemonic, candidateID, hSalt, hWrapped, header.VerifyTag)
					if unwrapErr != nil {
						if explicitVaultID != "" {
							return RecoveryPhraseResult{}, unwrapErr
						}
						continue
					}
					targetVaultID = candidateID
					masterKey = mk
					salt = hSalt
					wrapped = hWrapped
					verifyTag = tag
					break
				}
			}
			if len(masterKey) == 0 && foundRemoteHeader {
				return RecoveryPhraseResult{}, ErrVerifyTagMismatch
			}
		}

		// Local envelope unlock (offline, ModeLocalOnly, Air-Gapped, unreachable
		// cloud fallback, or a vault generated locally before signing into an
		// empty Companion Cloud account). NEVER derive wrappingKey as masterKey;
		// always unwrap the persisted wrappedMaster ciphertext and verify VerifyTag.
		if len(masterKey) == 0 {
			if explicitVaultID != "" && state.VaultID != "" && explicitVaultID != state.VaultID {
				return RecoveryPhraseResult{}, ErrVaultNotFound
			}
			if !hasLocalRecoveryEnvelope(state) {
				return RecoveryPhraseResult{}, ErrVaultNotFound
			}
			mk, tag, unwrapErr := s.unwrapVaultMasterKey(
				input.Mnemonic,
				state.VaultID,
				state.RecoverySalt,
				state.RecoveryWrappedMasterKey,
				state.RecoveryVerifyTag,
			)
			if unwrapErr != nil {
				return RecoveryPhraseResult{}, unwrapErr
			}
			targetVaultID = state.VaultID
			masterKey = mk
			salt = slices.Clone(state.RecoverySalt)
			wrapped = slices.Clone(state.RecoveryWrappedMasterKey)
			verifyTag = tag

			// If we unlocked a locally-generated envelope while online and the
			// cloud was reachable with no vault yet, upload the header so other
			// devices can join.
			if bearer != "" && !cloudUnreachable {
				if putErr := s.cloud.PutVaultHeader(ctx, state.EndpointURL, bearer, targetVaultID, CloudVaultHeader{
					VaultID:          targetVaultID,
					Salt:             base64.RawURLEncoding.EncodeToString(salt),
					WrappedMasterKey: base64.RawURLEncoding.EncodeToString(wrapped),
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
		if targetVaultID != "" && targetVaultID != prevVaultID {
			state.VaultID = targetVaultID
			state.LastHeadCommitID = ""
			state.LastServerSeq = 0
			state.VectorClock = map[string]int64{}
			state.LastSyncError = ""
		}
		state.MasterKeySealed = sealedMaster
		state.RecoverySalt = slices.Clone(salt)
		state.RecoveryWrappedMasterKey = slices.Clone(wrapped)
		state.RecoveryVerifyTag = verifyTag
		if _, err := s.repo.UpsertClientState(ctx, state); err != nil {
			return RecoveryPhraseResult{}, err
		}
		if !cloudUnreachable && state.SyncEnabled && !state.AirGapped && state.Mode != ModeLocalOnly && state.EndpointURL != "" && len(state.AuthTokenSealed) > 0 {
			s.TriggerAutoSync()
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

func hasLocalRecoveryEnvelope(state ClientState) bool {
	return state.VaultID != "" &&
		len(state.RecoverySalt) >= companioncrypto.MinSaltBytes &&
		len(state.RecoveryWrappedMasterKey) > 0 &&
		state.RecoveryVerifyTag != ""
}

func (s *Service) publishLocalVaultHeader(ctx context.Context, state ClientState, bearer string) error {
	return s.cloud.PutVaultHeader(ctx, state.EndpointURL, bearer, state.VaultID, CloudVaultHeader{
		VaultID:          state.VaultID,
		Salt:             base64.RawURLEncoding.EncodeToString(state.RecoverySalt),
		WrappedMasterKey: base64.RawURLEncoding.EncodeToString(state.RecoveryWrappedMasterKey),
		VerifyTag:        state.RecoveryVerifyTag,
	})
}

func (s *Service) unwrapVaultMasterKey(mnemonic, vaultID string, salt, wrapped []byte, expectedVerifyTag string) ([]byte, string, error) {
	if len(salt) < companioncrypto.MinSaltBytes || len(wrapped) == 0 || strings.TrimSpace(expectedVerifyTag) == "" {
		return nil, "", ErrVerifyTagMismatch
	}
	wk, err := s.deriveWrappingKey(mnemonic, salt)
	if err != nil {
		return nil, "", err
	}
	defer clear(wk)

	masterKey, err := companioncrypto.UnwrapMasterKey(wrapped, wk, vaultHeaderAAD(vaultID))
	if err != nil {
		return nil, "", ErrVerifyTagMismatch
	}
	keys, err := companioncrypto.DeriveKeySet(masterKey)
	if err != nil {
		clear(masterKey)
		return nil, "", err
	}
	defer keys.Zeroize()

	verifyTag := companioncrypto.VerifyTag(keys.SyncVerify, vaultID)
	if subtle.ConstantTimeCompare([]byte(verifyTag), []byte(expectedVerifyTag)) != 1 {
		clear(masterKey)
		return nil, "", ErrVerifyTagMismatch
	}
	return masterKey, verifyTag, nil
}

// TriggerAutoSync signals the background auto-sync worker to run a pass soon.
func (s *Service) TriggerAutoSync() {
	if s == nil || s.autoSyncWake == nil {
		return
	}
	select {
	case s.autoSyncWake <- struct{}{}:
	default:
	}
}

// StartAutoSync runs the periodic background sync scheduler for all accounts
// with sync_enabled = true until ctx is cancelled.
func (s *Service) StartAutoSync(ctx context.Context, interval time.Duration) {
	if s == nil || s.repo == nil {
		return
	}
	if interval <= 0 {
		interval = s.autoSyncInterval
	}
	if interval <= 0 {
		interval = defaultAutoSyncInterval
	}
	ticker := time.NewTicker(interval)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			s.RunAutoSyncOnce(ctx)
		case <-s.autoSyncWake:
			s.RunAutoSyncOnce(ctx)
		}
	}
}

// RunAutoSyncOnce executes one background sync pass across all eligible
// accounts (sync_enabled=true, not air-gapped, configured, authenticated, and
// unlocked), returning the number of accounts synced cleanly.
func (s *Service) RunAutoSyncOnce(ctx context.Context) int {
	if s == nil || s.repo == nil || ctx.Err() != nil {
		return 0
	}
	if s.IsAirGapped(ctx, "", "") {
		return 0
	}
	targets, err := s.repo.ListAutoSyncTargets(ctx)
	if err != nil {
		s.logger.Warn("companion auto-sync list targets failed", "error", err)
		return 0
	}
	synced := 0
	for _, target := range targets {
		if ctx.Err() != nil {
			break
		}
		lock := s.syncLockFor(target.TenantID, target.AccountID)
		if !lock.TryLock() {
			continue
		}
		_, didSync, syncErr := s.autoSyncWithLockHeld(ctx, target.TenantID, target.AccountID)
		lock.Unlock()
		if syncErr != nil {
			s.logger.Debug("companion auto-sync pass skipped or failed",
				"tenant_id", target.TenantID,
				"account_id", target.AccountID,
				"error", syncErr,
			)
			continue
		}
		if didSync {
			synced++
		}
	}
	return synced
}

func (s *Service) recordAutoSyncDigest(tenantID, accountID, vaultID, commitID, digest string) {
	if s == nil || vaultID == "" || commitID == "" || digest == "" {
		return
	}
	key := stateKey(tenantID, accountID)
	s.syncLocksMu.Lock()
	defer s.syncLocksMu.Unlock()
	if s.autoSyncDigests == nil {
		s.autoSyncDigests = map[string]autoSyncDigest{}
	}
	s.autoSyncDigests[key] = autoSyncDigest{
		vaultID:  vaultID,
		commitID: commitID,
		digest:   digest,
	}
}

func (s *Service) matchesAutoSyncDigest(tenantID, accountID, vaultID, commitID, digest string) bool {
	if s == nil || vaultID == "" || commitID == "" || digest == "" {
		return false
	}
	key := stateKey(tenantID, accountID)
	s.syncLocksMu.Lock()
	defer s.syncLocksMu.Unlock()
	cached, ok := s.autoSyncDigests[key]
	return ok && cached.vaultID == vaultID && cached.commitID == commitID && cached.digest == digest
}

func (s *Service) syncLockFor(tenantID, accountID string) *sync.Mutex {
	key := stateKey(tenantID, accountID)
	s.syncLocksMu.Lock()
	defer s.syncLocksMu.Unlock()
	if s.syncLocks == nil {
		s.syncLocks = map[string]*sync.Mutex{}
	}
	mu, ok := s.syncLocks[key]
	if !ok {
		mu = &sync.Mutex{}
		s.syncLocks[key] = mu
	}
	return mu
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
		if !s.trustedRelayEndpoint(state.EndpointURL) {
			return RelayStatusView{}, ErrInvalidConfig
		}
		// Discovery is public. No account credential is needed for this request.
		info, err := s.cloud.RelayInfo(ctx, state.EndpointURL, "")
		if err != nil {
			return RelayStatusView{}, err
		}
		normalizedRelayURL, relayErr := ValidatePublicRelayURL(info.RelayURL)
		if relayErr != nil {
			return RelayStatusView{}, fmt.Errorf("%w: companion cloud returned invalid relay_url: %w", ErrInvalidConfig, relayErr)
		}
		if !validRelayIdentity(info.StaticPublicKey) {
			return RelayStatusView{}, fmt.Errorf("%w: invalid companion relay identity", ErrInvalidConfig)
		}
		// A slow discovery response must not restore an old endpoint, bearer,
		// master switch or flight mode after the user changes configuration.
		lock := s.syncLockFor(tenantID, accountID)
		lock.Lock()
		defer lock.Unlock()
		current, err := s.loadOrInitState(ctx, tenantID, accountID)
		if err != nil {
			return RelayStatusView{}, err
		}
		if current.EndpointURL != state.EndpointURL || current.Mode != state.Mode {
			return RelayStatusView{}, ErrNotConfigured
		}
		if current.AirGapped || s.IsAirGapped(ctx, tenantID, accountID) {
			return RelayStatusView{}, ErrAirGapped
		}
		state = current
		state.RelayURL = normalizedRelayURL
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

// ActiveRelayNodes returns enabled Companion Relay nodes (with StaticPublicKey,
// SPKIPins, and decrypted AuthToken) to inject into Mobile Gateway, or nil when Air-Gapped.
func (s *Service) ActiveRelayNodes(ctx context.Context) ([]RelayNodeSpec, error) {
	if s == nil || s.repo == nil {
		return nil, nil
	}
	if s.IsAirGapped(ctx, "", "") {
		return nil, nil
	}
	nodes, err := s.repo.ListEnabledRelays(ctx)
	if err != nil {
		return nil, err
	}
	filtered := make([]RelayNodeSpec, 0, len(nodes))
	for i := range nodes {
		normalizedURL, urlErr := ValidatePublicRelayURL(nodes[i].URL)
		if urlErr != nil {
			s.logger.Warn("companion relay node skipped due to untrusted relay_url",
				"tenant_id", nodes[i].TenantID,
				"error", urlErr,
			)
			continue
		}
		st, found, readErr := s.repo.GetClientState(ctx, nodes[i].TenantID, nodes[i].AccountID)
		if readErr != nil {
			return nil, readErr
		}
		if !found || !st.RelayEnabled || st.Mode == ModeLocalOnly || st.AirGapped || s.IsAirGapped(ctx, st.TenantID, st.AccountID) || !s.trustedRelayEndpoint(st.EndpointURL) ||
			st.RelayURL != nodes[i].URL || !validRelayIdentity(st.RelayStaticPublicKey) {
			continue
		}
		nodes[i].URL = normalizedURL
		nodes[i].StaticPublicKey = st.RelayStaticPublicKey
		nodes[i].SPKIPins = nonNilStrings(st.RelaySPKIPins)
		// Only the issuing HTTPS origin may receive the account bearer. A
		// separately advertised WSS service authenticates the host by proof.
		nodes[i].AuthToken = ""
		if len(st.AuthTokenSealed) > 0 && sameRelayOrigin(st.EndpointURL, normalizedURL) {
			tok, err := s.openBearerToken(st)
			if err != nil {
				s.logger.Warn("companion relay session unavailable", "tenant_id", st.TenantID)
				continue
			}
			nodes[i].AuthToken = tok
		}
		filtered = append(filtered, nodes[i])
	}
	return filtered, nil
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

func (s *Service) normalizeEndpointURL(raw string) (string, error) {
	if s != nil && s.allowPrivateEndpoints {
		normalized, err := config.NormalizeCompanionEndpointWithPolicy(raw, netaddr.PolicyAllowPrivate)
		if err != nil || normalized == "" {
			return "", fmt.Errorf("%w: %w", ErrInvalidConfig, err)
		}
		return normalized, nil
	}
	return normalizeEndpointURL(raw)
}

func normalizeEndpointURL(raw string) (string, error) {
	normalized, err := config.NormalizeCompanionEndpoint(raw)
	if err != nil || normalized == "" {
		return "", fmt.Errorf("%w: endpoint_url must be a public absolute http or https URL without credentials, query, or fragment", ErrInvalidConfig)
	}
	return normalized, nil
}

func sameRelayOrigin(endpoint, relay string) bool {
	u, err := url.Parse(endpoint)
	if err != nil || u.Scheme != "https" {
		return false
	}
	u.Scheme = "wss"
	origin, err := mobilerelay.NormalizeURL(u.String())
	return err == nil && origin == relay
}

func validRelayIdentity(raw string) bool {
	key, err := base64.RawURLEncoding.Strict().DecodeString(strings.TrimSpace(raw))
	return err == nil && len(key) == 32
}

func (s *Service) trustedRelayEndpoint(raw string) bool {
	normalized, err := s.normalizeEndpointURL(raw)
	if err != nil {
		return false
	}
	origin, err := url.Parse(normalized)
	return err == nil && !mobilerelay.RetiredHost(origin.Hostname()) && (origin.Scheme == "https" || s.allowPrivateEndpoints)
}

// ValidatePublicRelayURL enforces that a service-advertised Companion Relay
// URL is a public, TLS-protected wss:// endpoint without credentials, query,
// fragment, or private/loopback/metadata host targets (#1557).
func ValidatePublicRelayURL(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || !utf8.ValidString(trimmed) || strings.ContainsRune(trimmed, 0) {
		return "", errors.New("relay_url must be a non-empty valid UTF-8 wss:// URL")
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Host == "" || strings.ToLower(parsed.Scheme) != "wss" ||
		parsed.User != nil || parsed.RawQuery != "" || parsed.Fragment != "" || parsed.ForceQuery || strings.Trim(parsed.Path, "/") != "" || mobilerelay.RetiredHost(parsed.Hostname()) {
		return "", errors.New("relay_url must be an absolute wss:// URL without credentials, query, or fragment")
	}
	if err := netaddr.ValidatePublicHostSyntax(parsed.Hostname()); err != nil {
		return "", fmt.Errorf("relay_url must target a public host: %w", err)
	}
	return mobilerelay.NormalizeURL(trimmed)
}

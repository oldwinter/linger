package imchannel

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

const activeProviderBotUniqueIndex = "idx_im_channel_bindings_active_provider_bot"

func checkAirgapBlocked(desc ProviderDescriptor, kind string, configs ...map[string]any) error {
	if !airgap.Enabled() {
		return nil
	}
	host := strings.TrimSpace(desc.AirgapTargetHost)
	if desc.ID == "feishu" && len(configs) > 0 {
		if region, ok := configs[0]["region"].(string); ok && strings.TrimSpace(region) == "lark" {
			host = "open.larksuite.com"
		}
	}
	if host == "" {
		host = desc.ID
	}
	airgap.RecordBlocked(nil, networkactivity.Scope{}, "channel", kind, host)
	return ErrAirgapBlocked
}

func isActiveBotUniqueViolation(err error) bool {
	var pgErr *pgconn.PgError
	if !errors.As(err, &pgErr) {
		return false
	}
	return pgErr.Code == "23505" && pgErr.ConstraintName == activeProviderBotUniqueIndex
}

const (
	ownerPairingCodeLength  = 6
	ownerPairingCodeTTL     = 10 * time.Minute
	ownerPairingMaxAttempts = 5
	// Unambiguous Crockford-like alphabet (32 symbols = 30 bits of entropy for 6 chars).
	ownerPairingAlphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
)

var (
	// ErrAirgapBlocked reports that an external IM operation was blocked by Air-Gapped Mode.
	ErrAirgapBlocked = errors.New("im channel blocked by air-gapped mode")
	// ErrChannelTestFailed reports that provider credential verification failed.
	ErrChannelTestFailed = errors.New("im channel connectivity test failed")
)

// ChannelTestFailureError carries a safe, credential-free provider test error code and message.
type ChannelTestFailureError struct {
	Code    string
	Message string
}

// Error implements error without exposing any credentials.
func (e *ChannelTestFailureError) Error() string {
	if e.Message != "" {
		return e.Message
	}
	return ErrChannelTestFailed.Error()
}

// Unwrap lets errors.Is match ErrChannelTestFailed.
func (e *ChannelTestFailureError) Unwrap() error {
	return ErrChannelTestFailed
}

// NodeTestResult mirrors a connectivity test result returned by Node Services.
type NodeTestResult struct {
	OK           bool
	BotID        string
	BotUsername  string
	DisplayLabel string
	ErrorCode    string
	Message      string
}

// PairingChallengeResult carries a newly saved/rotated binding and its one-time owner pairing code.
type PairingChallengeResult struct {
	Binding          Binding
	PairingCode      string
	PairingExpiresAt time.Time
}

// ClaimInput carries an owner pairing-code claim submitted by an inbound private DM.
type ClaimInput struct {
	SenderExternalID  string
	Code              string
	RemoteDisplayName string
	AdapterStatePatch map[string]any
}

// ClaimResult reports the outcome of a pairing-code claim attempt.
type ClaimResult struct {
	Claimed      bool
	RemoteUserID string
	Reason       string
}

// GenerateOwnerPairingCode generates a cryptographically random 6-character
// high-entropy pairing code using rejection sampling over an unambiguous alphabet.
func GenerateOwnerPairingCode() (string, error) {
	const alphabetLen = len(ownerPairingAlphabet)
	// alphabetLen is 32, which evenly divides 256 (32 * 8 = 256), so zero modulo bias.
	var buf [ownerPairingCodeLength]byte
	if _, err := rand.Read(buf[:]); err != nil {
		return "", fmt.Errorf("generate pairing code: %w", err)
	}
	out := make([]byte, ownerPairingCodeLength)
	for i, b := range buf {
		out[i] = ownerPairingAlphabet[int(b)%alphabetLen]
	}
	return string(out), nil
}

// NormalizeOwnerPairingCode trims whitespace and separators and uppercases a pairing code.
func NormalizeOwnerPairingCode(raw string) string {
	var b strings.Builder
	for _, r := range strings.ToUpper(strings.TrimSpace(raw)) {
		if r == ' ' || r == '-' || r == '_' || r == '\t' || r == '\n' || r == '\r' {
			continue
		}
		b.WriteRune(r)
	}
	return b.String()
}

// HashOwnerPairingCode computes a binding-salted SHA-256 hex digest of a normalized pairing code.
func HashOwnerPairingCode(bindingID, code string) string {
	normalized := NormalizeOwnerPairingCode(code)
	sum := sha256.Sum256([]byte(bindingID + "\x00" + normalized))
	return hex.EncodeToString(sum[:])
}

// TestProvider verifies credentials against the external IM provider via Node Services
// without persisting any binding state.
func (s *Service) TestProvider(ctx context.Context, provider string, credentials, cfg map[string]any) (NodeTestResult, error) {
	desc, ok := LookupProvider(provider)
	if !ok {
		return NodeTestResult{}, ErrUnsupported
	}
	if desc.AuthMode != AuthModeCredentialsPairingCode {
		return NodeTestResult{}, ErrUnsupported
	}
	if !s.Available() {
		return NodeTestResult{}, ErrUnavailable
	}
	normCreds, credErr := desc.NormalizeCredentials(credentials)
	if credErr != nil {
		errCode := strings.TrimSpace(desc.InvalidCredentialsErrorCode)
		if errCode == "" {
			errCode = "INVALID_CREDENTIALS"
		}
		errMsg := strings.TrimSpace(desc.InvalidCredentialsMessage)
		if errMsg == "" {
			errMsg = fmt.Sprintf("Invalid %s credentials format.", desc.DisplayName)
		}
		return NodeTestResult{
			OK:        false,
			ErrorCode: errCode,
			Message:   errMsg,
		}, nil
	}
	normCfg := map[string]any{}
	if desc.NormalizeConfig != nil {
		var cfgErr error
		normCfg, cfgErr = desc.NormalizeConfig(cfg)
		if cfgErr != nil {
			return NodeTestResult{}, cfgErr
		}
	}
	if provider == "matrix" || provider == "mattermost" {
		urlKey := "homeserver_url"
		if provider == "mattermost" {
			urlKey = "server_url"
		}
		value, _ := normCreds[urlKey].(string)
		allowPrivate, _ := normCfg["allow_private_network"].(bool)
		if _, err := NewLingerXSelfHostedHTTPClient(value, allowPrivate); err != nil {
			return NodeTestResult{OK: false, ErrorCode: "INVALID_SELF_HOSTED_URL", Message: "The self-hosted server URL is not allowed by the SSRF policy."}, nil //nolint:nilerr // the structured result is the API response
		}
	}
	if err := checkAirgapBlocked(desc, "auth", normCfg); err != nil {
		return NodeTestResult{}, err
	}
	result, err := s.node.TestChannel(ctx, provider, normCreds, normCfg)
	if errors.Is(err, ErrAirgapBlocked) {
		return NodeTestResult{}, ErrAirgapBlocked
	}
	if err != nil {
		return NodeTestResult{}, fmt.Errorf("%w: %w", ErrNodeServicesError, err)
	}
	return result, nil
}

// ConfigureProvider verifies credentials, seals them with secretbox, rotates the binding ID,
// issues a 6-character high-entropy owner pairing code, and reconciles Node Services.
func (s *Service) ConfigureProvider(
	ctx context.Context,
	tenantID, accountID, humanActorID, provider string,
	credentials, cfg map[string]any,
) (PairingChallengeResult, error) {
	desc, ok := LookupProvider(provider)
	if !ok || desc.AuthMode != AuthModeCredentialsPairingCode {
		return PairingChallengeResult{}, ErrUnsupported
	}
	if !s.Available() {
		return PairingChallengeResult{}, ErrUnavailable
	}
	// Editing a DingTalk binding may intentionally leave the secret blank. Reuse
	// the sealed value and optional card template from the existing binding while
	// still requiring both fields for a first-time configuration.
	if provider == "dingtalk" {
		if existing, existingErr := s.getBindingForActor(ctx, tenantID, humanActorID, provider); existingErr == nil {
			if rawSecret, ok := credentials["client_secret"].(string); !ok || strings.TrimSpace(rawSecret) == "" {
				if plaintext, openErr := s.box.Open(existing.SealedCredentials); openErr == nil {
					var existingCredentials map[string]any
					if json.Unmarshal(plaintext, &existingCredentials) == nil {
						if credentials == nil {
							credentials = map[string]any{}
						}
						if _, present := credentials["client_id"]; !present || strings.TrimSpace(fmt.Sprint(credentials["client_id"])) == "" {
							credentials["client_id"] = existingCredentials["client_id"]
						}
						credentials["client_secret"] = existingCredentials["client_secret"]
					}
				}
			}
			if cfg == nil {
				cfg = map[string]any{}
			}
			var existingConfig map[string]any
			if json.Unmarshal(existing.ConfigJson, &existingConfig) == nil {
				if _, present := cfg["card_template_id"]; !present || strings.TrimSpace(fmt.Sprint(cfg["card_template_id"])) == "" {
					if value, ok := existingConfig["card_template_id"]; ok {
						cfg["card_template_id"] = value
					}
				}
			}
		}
	}
	if provider == "matrix" || provider == "mattermost" {
		var preserveErr error
		credentials, cfg, preserveErr = s.preserveSelfHostedEdit(ctx, tenantID, humanActorID, provider, credentials, cfg)
		if preserveErr != nil {
			return PairingChallengeResult{}, preserveErr
		}
	}
	normCreds, err := desc.NormalizeCredentials(credentials)
	if err != nil {
		return PairingChallengeResult{}, err
	}
	normCfg := map[string]any{}
	if desc.NormalizeConfig != nil {
		normCfg, err = desc.NormalizeConfig(cfg)
		if err != nil {
			return PairingChallengeResult{}, err
		}
	}
	if provider == "matrix" || provider == "mattermost" {
		urlKey := "homeserver_url"
		if provider == "mattermost" {
			urlKey = "server_url"
		}
		value, _ := normCreds[urlKey].(string)
		allowPrivate, _ := normCfg["allow_private_network"].(bool)
		if _, err := NewLingerXSelfHostedHTTPClient(value, allowPrivate); err != nil {
			return PairingChallengeResult{}, err
		}
		if _, ok := normCfg[urlKey]; !ok {
			normCfg[urlKey] = value
		}
	}

	if err := checkAirgapBlocked(desc, "auth", normCfg); err != nil {
		return PairingChallengeResult{}, err
	}

	// Verify credentials before persisting so invalid tokens never overwrite a working setup.
	testRes, err := s.node.TestChannel(ctx, provider, normCreds, normCfg)
	if errors.Is(err, ErrAirgapBlocked) {
		return PairingChallengeResult{}, ErrAirgapBlocked
	}
	if err != nil {
		return PairingChallengeResult{}, fmt.Errorf("%w: %w", ErrNodeServicesError, err)
	}
	if !testRes.OK {
		code := strings.TrimSpace(testRes.ErrorCode)
		if code == "" {
			code = "CHANNEL_TEST_FAILED"
		}
		return PairingChallengeResult{}, &ChannelTestFailureError{
			Code:    code,
			Message: strings.TrimSpace(testRes.Message),
		}
	}

	if hasInvalidIMString(testRes.BotID) {
		return PairingChallengeResult{}, fmt.Errorf("%w: provider bot_id must be valid UTF-8 without NUL bytes", ErrInvalid)
	}
	if hasInvalidIMString(testRes.BotUsername) {
		return PairingChallengeResult{}, fmt.Errorf("%w: provider bot_username must be valid UTF-8 without NUL bytes", ErrInvalid)
	}
	if testRes.BotID != "" {
		normCfg["bot_id"] = testRes.BotID
		if conflictErr := s.ensureBotNotActiveElsewhere(ctx, provider, testRes.BotID, tenantID, humanActorID); conflictErr != nil {
			return PairingChallengeResult{}, conflictErr
		}
	}
	if testRes.BotUsername != "" {
		normCfg["bot_username"] = testRes.BotUsername
	}
	rawDisplayLabel, _ := normCfg["display_label"].(string)
	if label := resolveConfiguredDisplayLabel(rawDisplayLabel, testRes.DisplayLabel, testRes.BotUsername, desc.DisplayName); label != "" {
		normCfg["display_label"] = label
	} else {
		delete(normCfg, "display_label")
	}
	// Never allow caller-supplied remote_user_id to bypass owner pairing-code claiming.
	delete(normCfg, "remote_user_id")
	delete(normCfg, "remote_display_name")

	rawCreds, err := json.Marshal(normCreds)
	if err != nil {
		return PairingChallengeResult{}, err
	}
	sealed, err := s.box.Seal(rawCreds)
	if err != nil {
		return PairingChallengeResult{}, err
	}
	rawCfg, err := json.Marshal(normCfg)
	if err != nil {
		return PairingChallengeResult{}, err
	}

	roomID, latestSeq, err := s.resolveOutboundWatermark(ctx, tenantID, accountID, provider, stringField(normCfg, "display_label"))
	if err != nil {
		return PairingChallengeResult{}, err
	}

	if _, drainErr := s.drainPendingRevokes(ctx, tenantID, humanActorID, provider, ""); drainErr != nil {
		return PairingChallengeResult{}, drainErr
	}

	newBindingID := idgen.New("imc")
	code, err := GenerateOwnerPairingCode()
	if err != nil {
		return PairingChallengeResult{}, err
	}
	expiresAt := s.now().UTC().Add(ownerPairingCodeTTL)
	codeHash := HashOwnerPairingCode(newBindingID, code)

	var row store.ImChannelBinding
	scope := actorScope(tenantID, humanActorID, provider)
	err = s.withActorProviderTx(ctx, scope, func(q Store) error {
		var txErr error
		row, txErr = q.UpsertConfiguredIMChannelBinding(ctx, store.UpsertConfiguredIMChannelBindingParams{
			ID:                newBindingID,
			TenantID:          tenantID,
			AccountID:         accountID,
			HumanActorID:      humanActorID,
			Provider:          provider,
			SealedCredentials: sealed,
			ConfigJson:        rawCfg,
			OutboundRoomID:    nullableText(roomID),
			OutboundRoomSeq:   latestSeq,
			PairingCodeHash:   codeHash,
			PairingExpiresAt:  pgtype.Timestamptz{Time: expiresAt, Valid: true},
		})
		return txErr
	})
	if err != nil {
		if isActiveBotUniqueViolation(err) {
			return PairingChallengeResult{}, ErrBotAlreadyBound
		}
		return PairingChallengeResult{}, err
	}
	if roomID != "" {
		s.watchRoom(roomID)
	} else {
		s.invalidateWatchedRooms()
	}
	_, revokeErr := s.drainPendingRevokes(ctx, tenantID, humanActorID, provider, row.ID)
	s.reconcileBestEffort()
	res := PairingChallengeResult{
		Binding:          s.bindingFromRow(row),
		PairingCode:      code,
		PairingExpiresAt: expiresAt,
	}
	if revokeErr != nil {
		return res, revokeErr
	}
	return res, nil
}

func resolveConfiguredDisplayLabel(customLabel, nodeDisplayLabel, botUsername, providerDisplayName string) string {
	if label := normalizeUTF8DisplayText(customLabel, imChannelDisplayLabelMaxBytes); label != "" {
		return label
	}
	if label := normalizeUTF8DisplayText(nodeDisplayLabel, imChannelDisplayLabelMaxBytes); label != "" {
		return label
	}
	if cleanUser := normalizeUTF8DisplayText(botUsername, imChannelDisplayLabelMaxBytes); cleanUser != "" {
		if label := normalizeUTF8DisplayText("@"+cleanUser, imChannelDisplayLabelMaxBytes); label != "" {
			return label
		}
	}
	return normalizeUTF8DisplayText(providerDisplayName, imChannelDisplayLabelMaxBytes)
}

// preserveSelfHostedEdit keeps the encrypted token and non-secret endpoint
// when the settings form submits an empty token during an edit.
func (s *Service) preserveSelfHostedEdit(ctx context.Context, tenantID, humanActorID, provider string, credentials, cfg map[string]any) (map[string]any, map[string]any, error) {
	outCreds := make(map[string]any, len(credentials)+2)
	for key, value := range credentials {
		outCreds[key] = value
	}
	outCfg := make(map[string]any, len(cfg)+2)
	for key, value := range cfg {
		outCfg[key] = value
	}
	token, _ := outCreds["access_token"].(string)
	if strings.TrimSpace(token) != "" {
		return outCreds, outCfg, nil
	}
	existing, err := s.getBindingForActor(ctx, tenantID, humanActorID, provider)
	if errors.Is(err, ErrNotFound) {
		return outCreds, outCfg, nil
	}
	if err != nil {
		return nil, nil, err
	}
	plaintext, err := s.box.Open(existing.SealedCredentials)
	if err != nil {
		return nil, nil, fmt.Errorf("open existing channel credentials: %w", err)
	}
	var previous map[string]any
	if err := json.Unmarshal(plaintext, &previous); err != nil {
		return nil, nil, fmt.Errorf("decode existing channel credentials: %w", err)
	}
	if previousToken, ok := previous["access_token"].(string); ok && strings.TrimSpace(previousToken) != "" {
		outCreds["access_token"] = previousToken
	}
	urlKey := "homeserver_url"
	if provider == "mattermost" {
		urlKey = "server_url"
	}
	if currentURL, _ := outCreds[urlKey].(string); strings.TrimSpace(currentURL) == "" {
		if previousURL, ok := previous[urlKey].(string); ok && strings.TrimSpace(previousURL) != "" {
			outCreds[urlKey] = previousURL
		}
	}
	if _, present := outCfg["allow_private_network"]; !present && len(existing.ConfigJson) > 0 {
		var previousConfig map[string]any
		if err := json.Unmarshal(existing.ConfigJson, &previousConfig); err == nil {
			if value, ok := previousConfig["allow_private_network"].(bool); ok {
				outCfg["allow_private_network"] = value
			}
		}
	}
	return outCreds, outCfg, nil
}

// RefreshPairingCode rotates the binding ID, clears any previously claimed owner,
// resets failed attempts and lockout state, and issues a fresh 6-character pairing code.
func (s *Service) RefreshPairingCode(
	ctx context.Context,
	tenantID, accountID, humanActorID, provider string,
) (PairingChallengeResult, error) {
	desc, ok := LookupProvider(provider)
	if !ok || desc.AuthMode != AuthModeCredentialsPairingCode {
		return PairingChallengeResult{}, ErrUnsupported
	}
	if !s.Available() {
		return PairingChallengeResult{}, ErrUnavailable
	}
	existing, err := s.getBindingForActor(ctx, tenantID, humanActorID, provider)
	if err != nil {
		return PairingChallengeResult{}, err
	}
	if err := s.ensureBindingBotNotActiveElsewhere(ctx, existing); err != nil {
		return PairingChallengeResult{}, err
	}

	roomID, latestSeq, err := s.resolveOutboundWatermark(ctx, tenantID, accountID, provider, s.bindingFromRow(existing).DisplayLabel)
	if err != nil {
		return PairingChallengeResult{}, err
	}

	newBindingID := idgen.New("imc")
	code, err := GenerateOwnerPairingCode()
	if err != nil {
		return PairingChallengeResult{}, err
	}
	expiresAt := s.now().UTC().Add(ownerPairingCodeTTL)
	codeHash := HashOwnerPairingCode(newBindingID, code)

	var row store.ImChannelBinding
	scope := actorScope(tenantID, humanActorID, provider)
	err = s.withActorProviderTx(ctx, scope, func(q Store) error {
		var txErr error
		row, txErr = q.IssueIMChannelPairingChallenge(ctx, store.IssueIMChannelPairingChallengeParams{
			NewID:            newBindingID,
			OutboundRoomID:   nullableText(roomID),
			OutboundRoomSeq:  latestSeq,
			PairingCodeHash:  codeHash,
			PairingExpiresAt: pgtype.Timestamptz{Time: expiresAt, Valid: true},
			TenantID:         tenantID,
			HumanActorID:     humanActorID,
			Provider:         provider,
		})
		return txErr
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return PairingChallengeResult{}, ErrNotFound
	}
	if err != nil {
		if isActiveBotUniqueViolation(err) {
			return PairingChallengeResult{}, ErrBotAlreadyBound
		}
		return PairingChallengeResult{}, err
	}
	if roomID != "" {
		s.watchRoom(roomID)
	} else {
		s.invalidateWatchedRooms()
	}
	_, revokeErr := s.drainPendingRevokes(ctx, tenantID, humanActorID, provider, row.ID)
	s.reconcileBestEffort()
	res := PairingChallengeResult{
		Binding:          s.bindingFromRow(row),
		PairingCode:      code,
		PairingExpiresAt: expiresAt,
	}
	if revokeErr != nil {
		return res, revokeErr
	}
	return res, nil
}

// ClaimPairingCode verifies an inbound owner pairing code against the binding's active
// challenge, enforcing TTL, 5-attempt lockout, constant-time hash matching, and atomic
// write-once remote_user_id locking.
func (s *Service) ClaimPairingCode(ctx context.Context, bindingID string, input ClaimInput) (ClaimResult, error) {
	if strings.TrimSpace(bindingID) == "" || hasInvalidIMString(bindingID) ||
		hasInvalidIMString(input.SenderExternalID) || hasInvalidIMString(input.Code) {
		return ClaimResult{}, ErrInvalid
	}
	sender := strings.TrimSpace(input.SenderExternalID)
	normalizedCode := NormalizeOwnerPairingCode(input.Code)
	if sender == "" || utf8.RuneCountInString(sender) > imChannelSenderExternalIDMaxRunes ||
		normalizedCode == "" || utf8.RuneCountInString(normalizedCode) > 32 {
		return ClaimResult{}, ErrInvalid
	}
	if hasInvalidIMJSONValue(input.AdapterStatePatch, 0) {
		return ClaimResult{}, ErrInvalid
	}
	var patchBytes []byte
	if sanitized := sanitizeAdapterStatePatch(input.AdapterStatePatch, true); len(sanitized) > 0 {
		encoded, marshalErr := json.Marshal(sanitized)
		if marshalErr != nil {
			return ClaimResult{}, ErrInvalid
		}
		patchBytes = encoded
	}

	binding, err := s.loadEnabledBinding(ctx, bindingID)
	if err != nil {
		return ClaimResult{}, err
	}
	if !ProviderRequiresPairingCode(binding.Provider) {
		return ClaimResult{}, ErrInvalid
	}
	if existing := expectedRemoteUserID(binding); existing != "" {
		return ClaimResult{Claimed: false, Reason: "already_paired"}, nil
	}
	if !binding.PairingCodeHash.Valid || strings.TrimSpace(binding.PairingCodeHash.String) == "" {
		return ClaimResult{Claimed: false, Reason: "no_challenge"}, nil
	}
	if binding.PairingLockedAt.Valid || binding.PairingFailedAttempts >= ownerPairingMaxAttempts {
		return ClaimResult{Claimed: false, Reason: "locked"}, nil
	}
	now := s.now().UTC()
	if !binding.PairingExpiresAt.Valid || !now.Before(binding.PairingExpiresAt.Time.UTC()) {
		return ClaimResult{Claimed: false, Reason: "expired"}, nil
	}

	candidateHash := HashOwnerPairingCode(binding.ID, normalizedCode)
	expectedHash := strings.TrimSpace(binding.PairingCodeHash.String)
	if subtle.ConstantTimeCompare([]byte(candidateHash), []byte(expectedHash)) != 1 {
		attemptRow, attemptErr := s.store.RecordIMChannelPairingFailedAttempt(ctx, store.RecordIMChannelPairingFailedAttemptParams{
			MaxAttempts: ownerPairingMaxAttempts,
			NowTs:       pgtype.Timestamptz{Time: now, Valid: true},
			ID:          binding.ID,
		})
		if errors.Is(attemptErr, pgx.ErrNoRows) {
			return s.classifyUnclaimedPairingState(ctx, binding.ID, now)
		}
		if attemptErr != nil {
			return ClaimResult{}, attemptErr
		}
		if attemptRow.PairingLockedAt.Valid || attemptRow.PairingFailedAttempts >= ownerPairingMaxAttempts {
			return ClaimResult{Claimed: false, Reason: "locked"}, nil
		}
		return ClaimResult{Claimed: false, Reason: "invalid_code"}, nil
	}

	displayName := normalizeUTF8DisplayText(input.RemoteDisplayName, imChannelRemoteDisplayNameMaxBytes)

	_, err = s.store.ClaimIMChannelPairingChallenge(ctx, store.ClaimIMChannelPairingChallengeParams{
		RemoteUserID:      sender,
		RemoteDisplayName: nullableText(displayName),
		AdapterStatePatch: patchBytes,
		ID:                binding.ID,
		ExpectedCodeHash:  candidateHash,
		NowTs:             pgtype.Timestamptz{Time: now, Valid: true},
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return s.classifyUnclaimedPairingState(ctx, binding.ID, now)
	}
	if err != nil {
		return ClaimResult{}, err
	}
	return ClaimResult{
		Claimed:      true,
		RemoteUserID: sender,
		Reason:       "claimed",
	}, nil
}

func (s *Service) classifyUnclaimedPairingState(ctx context.Context, bindingID string, now time.Time) (ClaimResult, error) {
	current, err := s.store.GetIMChannelBindingByID(ctx, bindingID)
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && !current.Enabled) {
		return ClaimResult{}, ErrNotFound
	}
	if err != nil {
		return ClaimResult{}, err
	}
	if expectedRemoteUserID(current) != "" {
		return ClaimResult{Claimed: false, Reason: "already_paired"}, nil
	}
	if current.PairingLockedAt.Valid || current.PairingFailedAttempts >= ownerPairingMaxAttempts {
		return ClaimResult{Claimed: false, Reason: "locked"}, nil
	}
	if !current.PairingCodeHash.Valid || strings.TrimSpace(current.PairingCodeHash.String) == "" {
		return ClaimResult{Claimed: false, Reason: "no_challenge"}, nil
	}
	if !current.PairingExpiresAt.Valid || !now.Before(current.PairingExpiresAt.Time.UTC()) {
		return ClaimResult{Claimed: false, Reason: "expired"}, nil
	}
	return ClaimResult{Claimed: false, Reason: "invalid_code"}, nil
}

const maxIMJSONValidationDepth = 64

// hasInvalidIMJSONValue recursively rejects NUL bytes, invalid UTF-8 strings,
// malformed raw JSON, or excessive nesting inside values destined for JSONB.
func hasInvalidIMJSONValue(value any, depth int) bool {
	if depth > maxIMJSONValidationDepth {
		return true
	}
	if value == nil {
		return false
	}
	switch v := value.(type) {
	case string:
		return hasInvalidIMString(v)
	case json.Number:
		return hasInvalidIMString(string(v))
	case json.RawMessage:
		if !utf8.Valid(v) || bytes.IndexByte(v, 0) >= 0 || hasLoneJSONSurrogate(v) {
			return true
		}
		var decoded any
		if err := json.Unmarshal(v, &decoded); err != nil {
			return true
		}
		return hasInvalidIMJSONValue(decoded, depth+1)
	case map[string]any:
		for k, elem := range v {
			if hasInvalidIMString(k) || hasInvalidIMJSONValue(elem, depth+1) {
				return true
			}
		}
		return false
	case map[string]string:
		for k, elem := range v {
			if hasInvalidIMString(k) || hasInvalidIMString(elem) {
				return true
			}
		}
		return false
	case []any:
		for _, elem := range v {
			if hasInvalidIMJSONValue(elem, depth+1) {
				return true
			}
		}
		return false
	case []string:
		for _, elem := range v {
			if hasInvalidIMString(elem) {
				return true
			}
		}
		return false
	case []byte, bool, int, int8, int16, int32, int64, uint, uint8, uint16, uint32, uint64, float32, float64:
		return false
	default:
		return hasInvalidIMReflectValue(reflect.ValueOf(value), depth)
	}
}

func hasInvalidIMReflectValue(rv reflect.Value, depth int) bool {
	if !rv.IsValid() {
		return false
	}
	if depth > maxIMJSONValidationDepth {
		return true
	}
	switch rv.Kind() {
	case reflect.String:
		return hasInvalidIMString(rv.String())
	case reflect.Pointer, reflect.Interface:
		if rv.IsNil() {
			return false
		}
		return hasInvalidIMJSONValue(rv.Elem().Interface(), depth+1)
	case reflect.Map:
		iter := rv.MapRange()
		for iter.Next() {
			if hasInvalidIMJSONValue(iter.Key().Interface(), depth+1) ||
				hasInvalidIMJSONValue(iter.Value().Interface(), depth+1) {
				return true
			}
		}
		return false
	case reflect.Slice, reflect.Array:
		if rv.Kind() == reflect.Slice && rv.Type().Elem().Kind() == reflect.Uint8 {
			return false
		}
		for i := range rv.Len() {
			if hasInvalidIMJSONValue(rv.Index(i).Interface(), depth+1) {
				return true
			}
		}
		return false
	case reflect.Struct:
		rt := rv.Type()
		for i := range rv.NumField() {
			if !rt.Field(i).IsExported() {
				continue
			}
			if hasInvalidIMJSONValue(rv.Field(i).Interface(), depth+1) {
				return true
			}
		}
		return false
	default:
		return false
	}
}

func hasLoneJSONSurrogate(data []byte) bool {
	if !bytes.Contains(data, []byte(`\u`)) {
		return false
	}
	inString := false
	for i := 0; i < len(data); {
		b := data[i]
		if !inString {
			if b == '"' {
				inString = true
			}
			i++
			continue
		}
		if b == '"' {
			inString = false
			i++
			continue
		}
		if b != '\\' {
			i++
			continue
		}
		if i+1 >= len(data) {
			return false
		}
		if data[i+1] != 'u' {
			i += 2
			continue
		}
		code, ok := parseJSONHex4(data, i+2)
		if !ok {
			i += 2
			continue
		}
		switch {
		case code >= 0xDC00 && code <= 0xDFFF:
			return true
		case code >= 0xD800 && code <= 0xDBFF:
			if i+12 <= len(data) && data[i+6] == '\\' && data[i+7] == 'u' {
				if low, lowOK := parseJSONHex4(data, i+8); lowOK && low >= 0xDC00 && low <= 0xDFFF {
					i += 12
					continue
				}
			}
			return true
		default:
			i += 6
		}
	}
	return false
}

func parseJSONHex4(data []byte, offset int) (uint16, bool) {
	if offset+4 > len(data) {
		return 0, false
	}
	var out uint16
	for j := range 4 {
		c := data[offset+j]
		var nibble uint16
		switch {
		case c >= '0' && c <= '9':
			nibble = uint16(c - '0')
		case c >= 'a' && c <= 'f':
			nibble = uint16(c-'a') + 10
		case c >= 'A' && c <= 'F':
			nibble = uint16(c-'A') + 10
		default:
			return 0, false
		}
		out = (out << 4) | nibble
	}
	return out, true
}

func pairingObservability(
	row store.ImChannelBinding,
	now time.Time,
	hasRemoteUser bool,
) (active bool, expiresAt *time.Time, locked bool, attemptsRemaining *int) {
	if hasRemoteUser || !row.PairingCodeHash.Valid || strings.TrimSpace(row.PairingCodeHash.String) == "" {
		return false, nil, false, nil
	}
	locked = row.PairingLockedAt.Valid || row.PairingFailedAttempts >= ownerPairingMaxAttempts
	if row.PairingExpiresAt.Valid {
		t := row.PairingExpiresAt.Time.UTC()
		expiresAt = &t
		active = !locked && now.UTC().Before(t)
	}
	remaining := int(ownerPairingMaxAttempts - row.PairingFailedAttempts)
	if remaining < 0 {
		remaining = 0
	}
	attemptsRemaining = &remaining
	return active, expiresAt, locked, attemptsRemaining
}

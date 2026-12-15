package companionclient

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/companioncrypto"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/netaddr"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

const (
	defaultCloudHTTPTimeout = 30 * time.Second
	maxCloudResponseBytes   = 32 << 20
)

// CloudClient speaks the canonical Wave 1-A Companion Cloud HTTP wire protocol
// through networkactivity.GuardedServerTransport with Air-Gapped hard-blocking.
type CloudClient struct {
	syncClient   *http.Client
	gardenClient *http.Client
	relayClient  *http.Client
}

// NewCloudClient builds a CloudClient whose outbound HTTP transports enforce
// netaddr.PolicyPublicOnly SSRF protection, disable 3xx redirect following,
// and wrap base with Air-Gapped + networkactivity.GuardedServerTransport.
func NewCloudClient(base http.RoundTripper, ledger *networkactivity.Ledger, allow func(context.Context, networkactivity.Event) bool) *CloudClient {
	return NewCloudClientWithPolicy(base, ledger, allow, netaddr.PolicyPublicOnly)
}

// NewCloudClientWithPolicy builds a CloudClient using the supplied netaddr
// dial policy while unconditionally blocking 3xx redirects. Production callers
// should use NewCloudClient (netaddr.PolicyPublicOnly).
func NewCloudClientWithPolicy(
	base http.RoundTripper,
	ledger *networkactivity.Ledger,
	allow func(context.Context, networkactivity.Event) bool,
	policy netaddr.DialPolicy,
) *CloudClient {
	transport := base
	if transport == nil {
		transport = netaddr.NewHTTPClient(netaddr.ClientOptions{
			Policy:  policy,
			Timeout: defaultCloudHTTPTimeout,
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return http.ErrUseLastResponse
			},
		}).Transport
	}
	makeClient := func(source, kind string) *http.Client {
		guarded := airgap.WrapTransport(transport, ledger, source, kind)
		return &http.Client{
			Timeout:   defaultCloudHTTPTimeout,
			Transport: networkactivity.GuardedServerTransport(guarded, ledger, source, kind, allow),
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return http.ErrUseLastResponse
			},
		}
	}
	return &CloudClient{
		syncClient:   makeClient(networkactivity.SourceSync, "companion"),
		gardenClient: makeClient(networkactivity.SourceGarden, "publish"),
		relayClient:  makeClient(networkactivity.SourceRelay, "control"),
	}
}

// CloudAuthRequest is the request payload for POST /v1/auth/register and /v1/auth/login.
type CloudAuthRequest struct {
	Email      string `json:"email"`
	Password   string `json:"password"`
	DeviceID   string `json:"device_id"`
	DeviceName string `json:"device_name"`
	Platform   string `json:"platform,omitempty"`
}

// CloudAuthUser captures the nested user object returned by Companion Cloud auth endpoints.
type CloudAuthUser struct {
	ID    string `json:"id"`
	Email string `json:"email,omitempty"`
	Plan  string `json:"plan,omitempty"`
}

// CloudAuthDevice captures the nested device object returned by Companion Cloud auth endpoints.
type CloudAuthDevice struct {
	ID       string `json:"id"`
	Name     string `json:"name,omitempty"`
	Platform string `json:"platform,omitempty"`
}

// CloudAuthResponse is the response payload for POST /v1/auth/register and /v1/auth/login.
type CloudAuthResponse struct {
	Token       string           `json:"token"`
	AccessToken string           `json:"access_token,omitempty"`
	TokenType   string           `json:"token_type,omitempty"`
	UserID      string           `json:"user_id"`
	DeviceID    string           `json:"device_id,omitempty"`
	User        *CloudAuthUser   `json:"user,omitempty"`
	Device      *CloudAuthDevice `json:"device,omitempty"`
	ExpiresAt   string           `json:"expires_at,omitempty"`
}

// CloudEntitlementResponse is returned by GET /v1/entitlements/current and POST /v1/billing/redeem.
type CloudEntitlementResponse struct {
	Token  string `json:"token"`
	Plan   string `json:"plan,omitempty"`
	Status string `json:"status,omitempty"`
}

// CloudVaultKDFParams carries zero-knowledge Argon2id parameters stored in Companion Cloud vault headers.
type CloudVaultKDFParams struct {
	Algorithm string `json:"alg"`
	Salt      string `json:"salt"`
	Time      uint32 `json:"t,omitempty"`
	MemoryKiB uint32 `json:"m_kib,omitempty"`
	Threads   uint8  `json:"p,omitempty"`
}

// CloudVaultSummary describes one initialized vault returned by GET /v1/sync/vaults.
type CloudVaultSummary struct {
	VaultID       string `json:"vault_id"`
	HeaderVersion int    `json:"header_version,omitempty"`
	HeadServerSeq int64  `json:"head_server_seq,omitempty"`
	HeadCommitID  string `json:"head_commit_id,omitempty"`
	CreatedAt     string `json:"created_at,omitempty"`
	UpdatedAt     string `json:"updated_at,omitempty"`
}

// CloudVaultHeader is stored at GET/PUT /v1/sync/vaults/{vault_id}/header.
type CloudVaultHeader struct {
	VaultID              string               `json:"vault_id,omitempty"`
	HeaderVersion        int                  `json:"header_version,omitempty"`
	KDFParams            *CloudVaultKDFParams `json:"kdf_params,omitempty"`
	WrappedVMKPassphrase string               `json:"wrapped_vmk_passphrase,omitempty"`
	WrappedVMKRecovery   string               `json:"wrapped_vmk_recovery,omitempty"`
	KeyCheck             string               `json:"key_check,omitempty"`
	HeadServerSeq        int64                `json:"head_server_seq,omitempty"`
	HeadCommitID         string               `json:"head_commit_id,omitempty"`
	Salt                 string               `json:"salt,omitempty"`
	WrappedMasterKey     string               `json:"wrapped_master_key,omitempty"`
	VerifyTag            string               `json:"verify_tag,omitempty"`
	UpdatedAt            string               `json:"updated_at,omitempty"`
}

// CloudSnapshotMeta carries zero-knowledge summary counts alongside an encrypted commit.
type CloudSnapshotMeta struct {
	FileCount  int       `json:"file_count"`
	TotalBytes int64     `json:"total_bytes"`
	DeviceID   string    `json:"device_id"`
	Kind       string    `json:"kind"`
	CreatedAt  time.Time `json:"created_at"`
}

// CloudCommitRequest is sent to POST /v1/sync/vaults/{vault_id}/commits.
type CloudCommitRequest struct {
	ExpectedParentCommitID string            `json:"expected_parent_commit_id"`
	CommitID               string            `json:"commit_id"`
	DeviceID               string            `json:"device_id"`
	CiphertextCommit       string            `json:"ciphertext_commit"`
	BlobRefs               []string          `json:"blob_refs,omitempty"`
	SnapshotMeta           CloudSnapshotMeta `json:"snapshot_meta"`
}

// CloudCommitRecord represents one committed encrypted manifest returned by the server.
type CloudCommitRecord struct {
	SnapshotID         string            `json:"snapshot_id,omitempty"`
	CommitID           string            `json:"commit_id"`
	ParentCommitID     string            `json:"parent_commit_id,omitempty"`
	ServerSeq          int64             `json:"server_seq"`
	DeviceID           string            `json:"device_id"`
	CiphertextCommit   string            `json:"ciphertext_commit"`
	ManifestCiphertext string            `json:"manifest_ciphertext,omitempty"`
	SnapshotMeta       CloudSnapshotMeta `json:"snapshot_meta"`
	CreatedAt          time.Time         `json:"created_at"`
}

// CloudCommitResponse is returned on HTTP 201 from POST /v1/sync/vaults/{vault_id}/commits.
type CloudCommitResponse struct {
	ServerSeq int64  `json:"server_seq"`
	CommitID  string `json:"commit_id"`
}

// CloudCommitConflictResponse is returned on HTTP 409 COMMIT_CONFLICT.
type CloudCommitConflictResponse struct {
	Code          string              `json:"code"`
	HeadCommitID  string              `json:"head_commit_id"`
	HeadServerSeq int64               `json:"head_server_seq"`
	Commits       []CloudCommitRecord `json:"commits"`
}

// CommitConflictError wraps a 409 COMMIT_CONFLICT response from Companion Cloud.
type CommitConflictError struct {
	Conflict CloudCommitConflictResponse
}

// Error implements error.
func (e *CommitConflictError) Error() string {
	return fmt.Sprintf("commit conflict at head %s (seq %d)", e.Conflict.HeadCommitID, e.Conflict.HeadServerSeq)
}

// Unwrap matches ErrCommitConflict.
func (e *CommitConflictError) Unwrap() error { return ErrCommitConflict }

// CloudRelayInfo is returned by GET /v1/relay/info.
type CloudRelayInfo struct {
	RelayURL        string   `json:"relay_url"`
	StaticPublicKey string   `json:"static_public_key"`
	SPKIPins        []string `json:"spki_pins"`
}

// CloudGardenFile is one uploaded file in PUT /v1/gardens/{slug}/publish.
type CloudGardenFile struct {
	Path          string `json:"path"`
	ContentType   string `json:"content_type"`
	ContentBase64 string `json:"content_base64"`
	SHA256        string `json:"sha256"`
}

// CloudGardenPublishRequest is sent to PUT /v1/gardens/{slug}/publish.
type CloudGardenPublishRequest struct {
	Title        string            `json:"title"`
	Description  string            `json:"description,omitempty"`
	PageCount    int               `json:"page_count"`
	BundleSHA256 string            `json:"bundle_sha256"`
	CSPPolicy    string            `json:"csp_policy"`
	Files        []CloudGardenFile `json:"files"`
}

// CloudGardenRecord is returned by GET /v1/gardens and PUT /v1/gardens/{slug}/publish.
type CloudGardenRecord struct {
	Slug               string `json:"slug"`
	Title              string `json:"title"`
	PublicURL          string `json:"public_url"`
	CustomDomain       string `json:"custom_domain,omitempty"`
	CustomDomainStatus string `json:"custom_domain_status,omitempty"`
	PageCount          int    `json:"page_count"`
	BundleSHA256       string `json:"bundle_sha256"`
	PublishedAt        string `json:"published_at,omitempty"`
}

// CloudCustomDomainResponse is returned by POST /v1/gardens/{slug}/custom-domain and /verify.
type CloudCustomDomainResponse struct {
	Domain            string `json:"domain"`
	CustomDomain      string `json:"custom_domain,omitempty"`
	Status            string `json:"status"`
	VerificationToken string `json:"verification_token,omitempty"`
	TXTRecordHost     string `json:"txt_record_host,omitempty"`
	TXTRecordValue    string `json:"txt_record_value,omitempty"`
	DomainVerified    *bool  `json:"domain_verified,omitempty"`
	DomainVerifiedAt  string `json:"domain_verified_at,omitempty"`
	CNAMETarget       string `json:"cname_target,omitempty"`
}

// Auth registers or logs into Companion Cloud.
func (c *CloudClient) Auth(ctx context.Context, endpoint, action string, req CloudAuthRequest) (CloudAuthResponse, error) {
	pathSuffix := "/v1/auth/login"
	if action == "register" {
		pathSuffix = "/v1/auth/register"
	}
	var out CloudAuthResponse
	if err := c.doJSON(ctx, c.syncClient, http.MethodPost, endpoint+pathSuffix, "", req, &out); err != nil {
		return CloudAuthResponse{}, err
	}
	if strings.TrimSpace(out.Token) == "" && strings.TrimSpace(out.AccessToken) != "" {
		out.Token = strings.TrimSpace(out.AccessToken)
	}
	if strings.TrimSpace(out.UserID) == "" && out.User != nil {
		out.UserID = strings.TrimSpace(out.User.ID)
	}
	if strings.TrimSpace(out.DeviceID) == "" && out.Device != nil {
		out.DeviceID = strings.TrimSpace(out.Device.ID)
	}
	return out, nil
}

// CurrentEntitlement fetches GET /v1/entitlements/current.
func (c *CloudClient) CurrentEntitlement(ctx context.Context, endpoint, bearerToken string) (CloudEntitlementResponse, error) {
	var out CloudEntitlementResponse
	if err := c.doJSON(ctx, c.syncClient, http.MethodGet, endpoint+"/v1/entitlements/current", bearerToken, nil, &out); err != nil {
		return CloudEntitlementResponse{}, err
	}
	return out, nil
}

// RedeemCode calls POST /v1/billing/redeem.
func (c *CloudClient) RedeemCode(ctx context.Context, endpoint, bearerToken, code string) (CloudEntitlementResponse, error) {
	var out CloudEntitlementResponse
	if err := c.doJSON(ctx, c.syncClient, http.MethodPost, endpoint+"/v1/billing/redeem", bearerToken, map[string]string{"code": code}, &out); err != nil {
		return CloudEntitlementResponse{}, err
	}
	return out, nil
}

// ListVaults fetches GET /v1/sync/vaults so a joining device can discover
// existing E2EE vaults owned by the authenticated Companion Cloud account.
func (c *CloudClient) ListVaults(ctx context.Context, endpoint, bearerToken string) ([]CloudVaultSummary, error) {
	var resp struct {
		Vaults []CloudVaultSummary `json:"vaults"`
	}
	err := c.doJSON(ctx, c.syncClient, http.MethodGet, endpoint+"/v1/sync/vaults", bearerToken, nil, &resp)
	if errors.Is(err, errCloudNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return resp.Vaults, nil
}

// GetVaultHeader fetches GET /v1/sync/vaults/{vault_id}/header.
func (c *CloudClient) GetVaultHeader(ctx context.Context, endpoint, bearerToken, vaultID string) (CloudVaultHeader, bool, error) {
	var out CloudVaultHeader
	target := endpoint + "/v1/sync/vaults/" + url.PathEscape(vaultID) + "/header"
	err := c.doJSON(ctx, c.syncClient, http.MethodGet, target, bearerToken, nil, &out)
	if errors.Is(err, errCloudNotFound) {
		return CloudVaultHeader{}, false, nil
	}
	if err != nil {
		return CloudVaultHeader{}, false, err
	}
	if out.Salt == "" && out.KDFParams != nil {
		out.Salt = out.KDFParams.Salt
	}
	if out.WrappedMasterKey == "" {
		if out.WrappedVMKRecovery != "" {
			out.WrappedMasterKey = out.WrappedVMKRecovery
		} else if out.WrappedVMKPassphrase != "" {
			out.WrappedMasterKey = out.WrappedVMKPassphrase
		}
	}
	if out.VerifyTag == "" && out.KeyCheck != "" {
		out.VerifyTag = out.KeyCheck
	}
	return out, true, nil
}

// PutVaultHeader uploads PUT /v1/sync/vaults/{vault_id}/header.
func (c *CloudClient) PutVaultHeader(ctx context.Context, endpoint, bearerToken, vaultID string, header CloudVaultHeader) error {
	if header.HeaderVersion <= 0 {
		header.HeaderVersion = 1
	}
	if header.KDFParams == nil && header.Salt != "" {
		header.KDFParams = &CloudVaultKDFParams{
			Algorithm: "argon2id",
			Salt:      header.Salt,
			Time:      companioncrypto.Argon2Time,
			MemoryKiB: companioncrypto.Argon2MemoryKiB,
			Threads:   companioncrypto.Argon2Threads,
		}
	}
	if header.WrappedVMKRecovery == "" && header.WrappedMasterKey != "" {
		header.WrappedVMKRecovery = header.WrappedMasterKey
	}
	if header.WrappedVMKPassphrase == "" && header.WrappedMasterKey != "" {
		header.WrappedVMKPassphrase = header.WrappedMasterKey
	}
	if header.KeyCheck == "" && header.VerifyTag != "" {
		header.KeyCheck = header.VerifyTag
	}
	target := endpoint + "/v1/sync/vaults/" + url.PathEscape(vaultID) + "/header"
	return c.doJSON(ctx, c.syncClient, http.MethodPut, target, bearerToken, header, nil)
}

// MissingBlobs calls POST /v1/sync/vaults/{vault_id}/blobs/missing.
func (c *CloudClient) MissingBlobs(ctx context.Context, endpoint, bearerToken, vaultID string, blobIDs []string) ([]string, error) {
	if len(blobIDs) == 0 {
		return []string{}, nil
	}
	var resp struct {
		Missing []string `json:"missing"`
	}
	target := endpoint + "/v1/sync/vaults/" + url.PathEscape(vaultID) + "/blobs/missing"
	if err := c.doJSON(ctx, c.syncClient, http.MethodPost, target, bearerToken, map[string][]string{"blob_ids": blobIDs}, &resp); err != nil {
		return nil, err
	}
	return nonNilStrings(resp.Missing), nil
}

// PutBlob uploads encrypted blob bytes via PUT /v1/sync/vaults/{vault_id}/blobs/{blob_id}.
func (c *CloudClient) PutBlob(ctx context.Context, endpoint, bearerToken, vaultID, blobID string, ciphertext []byte) error {
	target := endpoint + "/v1/sync/vaults/" + url.PathEscape(vaultID) + "/blobs/" + url.PathEscape(blobID)
	req, err := http.NewRequestWithContext(ctx, http.MethodPut, target, bytes.NewReader(ciphertext))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/octet-stream")
	if bearerToken != "" {
		req.Header.Set("Authorization", "Bearer "+bearerToken)
	}
	resp, err := c.syncClient.Do(req)
	if err != nil {
		return mapTransportError(err)
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("%w: PUT blob returned %d", ErrCloudUpstream, resp.StatusCode)
	}
	return nil
}

// GetBlob downloads encrypted blob bytes via GET /v1/sync/vaults/{vault_id}/blobs/{blob_id}.
func (c *CloudClient) GetBlob(ctx context.Context, endpoint, bearerToken, vaultID, blobID string) ([]byte, error) {
	target := endpoint + "/v1/sync/vaults/" + url.PathEscape(vaultID) + "/blobs/" + url.PathEscape(blobID)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, target, nil)
	if err != nil {
		return nil, err
	}
	if bearerToken != "" {
		req.Header.Set("Authorization", "Bearer "+bearerToken)
	}
	resp, err := c.syncClient.Do(req)
	if err != nil {
		return nil, mapTransportError(err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxCloudResponseBytes))
	if err != nil {
		return nil, err
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("%w: GET blob returned %d", ErrCloudUpstream, resp.StatusCode)
	}
	return body, nil
}

// PostCommit performs a CAS commit via POST /v1/sync/vaults/{vault_id}/commits.
func (c *CloudClient) PostCommit(ctx context.Context, endpoint, bearerToken, vaultID string, payload CloudCommitRequest) (CloudCommitResponse, error) {
	target := endpoint + "/v1/sync/vaults/" + url.PathEscape(vaultID) + "/commits"
	encoded, err := json.Marshal(payload)
	if err != nil {
		return CloudCommitResponse{}, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, target, bytes.NewReader(encoded))
	if err != nil {
		return CloudCommitResponse{}, err
	}
	req.Header.Set("Content-Type", "application/json")
	if bearerToken != "" {
		req.Header.Set("Authorization", "Bearer "+bearerToken)
	}
	resp, err := c.syncClient.Do(req)
	if err != nil {
		return CloudCommitResponse{}, mapTransportError(err)
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxCloudResponseBytes))
	if err != nil {
		return CloudCommitResponse{}, err
	}
	if resp.StatusCode == http.StatusConflict {
		var conflict CloudCommitConflictResponse
		if unmarshalErr := json.Unmarshal(raw, &conflict); unmarshalErr != nil {
			return CloudCommitResponse{}, fmt.Errorf("%w: decode 409 conflict: %w", ErrCommitConflict, unmarshalErr)
		}
		return CloudCommitResponse{}, &CommitConflictError{Conflict: conflict}
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return CloudCommitResponse{}, fmt.Errorf("%w: POST commit returned %d", ErrCloudUpstream, resp.StatusCode)
	}
	var out CloudCommitResponse
	if err := json.Unmarshal(raw, &out); err != nil {
		return CloudCommitResponse{}, err
	}
	return out, nil
}

// ListCommits fetches GET /v1/sync/vaults/{vault_id}/commits?after_seq=<n>.
func (c *CloudClient) ListCommits(ctx context.Context, endpoint, bearerToken, vaultID string, afterSeq int64) ([]CloudCommitRecord, error) {
	target := endpoint + "/v1/sync/vaults/" + url.PathEscape(vaultID) + "/commits?after_seq=" + strconv.FormatInt(afterSeq, 10)
	var resp struct {
		Commits []CloudCommitRecord `json:"commits"`
	}
	if err := c.doJSON(ctx, c.syncClient, http.MethodGet, target, bearerToken, nil, &resp); err != nil {
		return nil, err
	}
	return resp.Commits, nil
}

// ListSnapshots fetches GET /v1/sync/vaults/{vault_id}/snapshots.
func (c *CloudClient) ListSnapshots(ctx context.Context, endpoint, bearerToken, vaultID string) ([]CloudCommitRecord, error) {
	target := endpoint + "/v1/sync/vaults/" + url.PathEscape(vaultID) + "/snapshots"
	var resp struct {
		Snapshots []CloudCommitRecord `json:"snapshots"`
	}
	if err := c.doJSON(ctx, c.syncClient, http.MethodGet, target, bearerToken, nil, &resp); err != nil {
		return nil, err
	}
	for i := range resp.Snapshots {
		rec := &resp.Snapshots[i]
		if rec.SnapshotMeta.Kind == "" && rec.SnapshotMeta.FileCount == 0 && strings.TrimSpace(rec.ManifestCiphertext) != "" {
			var meta CloudSnapshotMeta
			if json.Unmarshal([]byte(rec.ManifestCiphertext), &meta) == nil {
				rec.SnapshotMeta = meta
			}
		}
		if rec.DeviceID == "" && rec.SnapshotMeta.DeviceID != "" {
			rec.DeviceID = rec.SnapshotMeta.DeviceID
		}
	}
	return resp.Snapshots, nil
}

// RelayInfo fetches GET /v1/relay/info.
func (c *CloudClient) RelayInfo(ctx context.Context, endpoint, bearerToken string) (CloudRelayInfo, error) {
	var out CloudRelayInfo
	if err := c.doJSON(ctx, c.relayClient, http.MethodGet, endpoint+"/v1/relay/info", bearerToken, nil, &out); err != nil {
		return CloudRelayInfo{}, err
	}
	return out, nil
}

// RevokeRelayHost calls POST /v1/relay/hosts/{host_id}/revoke.
func (c *CloudClient) RevokeRelayHost(ctx context.Context, endpoint, bearerToken, hostID string) error {
	target := endpoint + "/v1/relay/hosts/" + url.PathEscape(hostID) + "/revoke"
	return c.doJSON(ctx, c.relayClient, http.MethodPost, target, bearerToken, map[string]string{}, nil)
}

// ListGardens fetches GET /v1/gardens.
func (c *CloudClient) ListGardens(ctx context.Context, endpoint, bearerToken string) ([]CloudGardenRecord, error) {
	var resp struct {
		Gardens []CloudGardenRecord `json:"gardens"`
	}
	if err := c.doJSON(ctx, c.gardenClient, http.MethodGet, endpoint+"/v1/gardens", bearerToken, nil, &resp); err != nil {
		return nil, err
	}
	return resp.Gardens, nil
}

// PublishGarden uploads a static bundle via PUT /v1/gardens/{slug}/publish.
func (c *CloudClient) PublishGarden(ctx context.Context, endpoint, bearerToken string, bundle GardenStaticBundle) (CloudGardenRecord, error) {
	files := make([]CloudGardenFile, 0, len(bundle.Files))
	for _, f := range bundle.Files {
		files = append(files, CloudGardenFile{
			Path:          f.Path,
			ContentType:   f.ContentType,
			ContentBase64: base64.StdEncoding.EncodeToString(f.Content),
			SHA256:        f.SHA256,
		})
	}
	payload := CloudGardenPublishRequest{
		Title:        bundle.Title,
		Description:  bundle.Description,
		PageCount:    bundle.PageCount,
		BundleSHA256: bundle.BundleSHA256,
		CSPPolicy:    bundle.CSPPolicy,
		Files:        files,
	}
	var envelope struct {
		CloudGardenRecord
		Garden *struct {
			Slug           string `json:"slug"`
			PublicURL      string `json:"public_url"`
			CustomDomain   string `json:"custom_domain"`
			DomainVerified bool   `json:"domain_verified"`
			UpdatedAt      string `json:"updated_at"`
		} `json:"garden,omitempty"`
	}
	target := endpoint + "/v1/gardens/" + url.PathEscape(bundle.Slug) + "/publish"
	if err := c.doJSON(ctx, c.gardenClient, http.MethodPut, target, bearerToken, payload, &envelope); err != nil {
		return CloudGardenRecord{}, err
	}
	out := envelope.CloudGardenRecord
	if envelope.Garden != nil {
		if out.Slug == "" {
			out.Slug = envelope.Garden.Slug
		}
		if out.PublicURL == "" {
			out.PublicURL = envelope.Garden.PublicURL
		}
		if out.CustomDomain == "" {
			out.CustomDomain = envelope.Garden.CustomDomain
		}
		if out.CustomDomainStatus == "" && envelope.Garden.CustomDomain != "" {
			if envelope.Garden.DomainVerified {
				out.CustomDomainStatus = "verified"
			} else {
				out.CustomDomainStatus = "pending"
			}
		}
		if out.PublishedAt == "" {
			out.PublishedAt = envelope.Garden.UpdatedAt
		}
	}
	return out, nil
}

// UnpublishGarden deletes a hosted garden via DELETE /v1/gardens/{slug}.
func (c *CloudClient) UnpublishGarden(ctx context.Context, endpoint, bearerToken, slug string) error {
	target := endpoint + "/v1/gardens/" + url.PathEscape(slug)
	return c.doJSON(ctx, c.gardenClient, http.MethodDelete, target, bearerToken, nil, nil)
}

// SetGardenCustomDomain calls POST /v1/gardens/{slug}/custom-domain.
func (c *CloudClient) SetGardenCustomDomain(ctx context.Context, endpoint, bearerToken, slug, domain string) (CloudCustomDomainResponse, error) {
	var out CloudCustomDomainResponse
	target := endpoint + "/v1/gardens/" + url.PathEscape(slug) + "/custom-domain"
	if err := c.doJSON(ctx, c.gardenClient, http.MethodPost, target, bearerToken, map[string]string{"domain": domain}, &out); err != nil {
		return CloudCustomDomainResponse{}, err
	}
	return normalizeCustomDomainResponse(out), nil
}

// VerifyGardenCustomDomain calls POST /v1/gardens/{slug}/custom-domain/verify.
func (c *CloudClient) VerifyGardenCustomDomain(ctx context.Context, endpoint, bearerToken, slug, domain string) (CloudCustomDomainResponse, error) {
	var out CloudCustomDomainResponse
	target := endpoint + "/v1/gardens/" + url.PathEscape(slug) + "/custom-domain/verify"
	if err := c.doJSON(ctx, c.gardenClient, http.MethodPost, target, bearerToken, map[string]string{"domain": domain}, &out); err != nil {
		return CloudCustomDomainResponse{}, err
	}
	return normalizeCustomDomainResponse(out), nil
}

func normalizeCustomDomainResponse(out CloudCustomDomainResponse) CloudCustomDomainResponse {
	if out.Domain == "" && out.CustomDomain != "" {
		out.Domain = out.CustomDomain
	}
	if out.VerificationToken == "" && out.TXTRecordValue != "" {
		out.VerificationToken = out.TXTRecordValue
	}
	if out.Status == "" && out.DomainVerified != nil {
		if *out.DomainVerified {
			out.Status = "verified"
		} else {
			out.Status = "pending"
		}
	}
	return out
}

var errCloudNotFound = errors.New("companion cloud resource not found")

func (c *CloudClient) doJSON(ctx context.Context, client *http.Client, method, targetURL, bearerToken string, reqBody any, respOut any) error {
	var bodyReader io.Reader
	if reqBody != nil {
		encoded, err := json.Marshal(reqBody)
		if err != nil {
			return err
		}
		bodyReader = bytes.NewReader(encoded)
	}
	req, err := http.NewRequestWithContext(ctx, method, targetURL, bodyReader)
	if err != nil {
		return err
	}
	if reqBody != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if bearerToken != "" {
		req.Header.Set("Authorization", "Bearer "+bearerToken)
	}
	resp, err := client.Do(req)
	if err != nil {
		return mapTransportError(err)
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxCloudResponseBytes))
	if err != nil {
		return err
	}
	if resp.StatusCode == http.StatusNotFound {
		return errCloudNotFound
	}
	if resp.StatusCode == http.StatusUnauthorized {
		return ErrNotAuthenticated
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("%w: %s %s returned %d", ErrCloudUpstream, method, sanitizeURLPath(targetURL), resp.StatusCode)
	}
	if respOut != nil && len(bytes.TrimSpace(raw)) > 0 {
		if err := json.Unmarshal(raw, respOut); err != nil {
			return err
		}
	}
	return nil
}

func mapTransportError(err error) error {
	if errors.Is(err, networkactivity.ErrBlocked) ||
		errors.Is(err, networkactivity.ErrDenied) ||
		errors.Is(err, networkactivity.ErrBlockedByAirgap) ||
		errors.Is(err, airgap.ErrBlocked) {
		return fmt.Errorf("%w: %w", ErrAirGapped, err)
	}
	return fmt.Errorf("%w: %w", ErrCloudUpstream, err)
}

func sanitizeURLPath(rawURL string) string {
	u, err := url.Parse(rawURL)
	if err != nil {
		return "endpoint"
	}
	return strings.TrimSpace(u.Path)
}

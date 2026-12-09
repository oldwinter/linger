package app

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"path"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/wikisync"
	api "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const (
	wikiSyncExportAction   = "wiki_sync_export"
	wikiSyncPullAction     = "wiki_sync_pull"
	wikiGardenExportAction = "wiki_garden_export"

	maxWikiSyncPullBodyBytes  = 16 << 20
	maxWikiSyncEditBytes      = 512 * 1024
	maxWikiSyncPageReadBytes  = 4 << 20
	maxWikiSyncTotalReadBytes = 32 << 20
	maxWikiSyncExportKeys     = 500
	maxWikiSyncPullEdits      = 200
	maxWikiGardenFindings     = 200
)

var errGardenPrivateCollectionBlocked = errors.New("private wiki collection cannot be published to public garden")

type wikiSyncStore interface {
	GetPersonalWiki(ctx context.Context, accountID, tenantID string) (document.PersonalWiki, error)
	GetCurrentWikiDocumentRevision(ctx context.Context, actorID string) (document.WikiDocumentRevision, error)
	OpenWikiDocumentVersion(ctx context.Context, actorID, wikiRevisionID, documentID, documentVersionID string) (io.ReadCloser, error)
	SponsorAccountForActor(ctx context.Context, tenantID, actorID string) (string, error)
}

type wikiSyncPublishApprovalReader interface {
	ListPublishApprovedPageKeys(ctx context.Context, tenantID, ownerActorID string) (map[string]bool, error)
}

// WikiCorrectionInput describes one non-conflicting local Git/Obsidian Vault
// edit reconciled back into the owner's Personal Wiki.
type WikiCorrectionInput struct {
	TenantID          string
	AccountID         string
	OwnerActorID      string
	PageKey           string
	DocumentID        string
	BaseVersionID     string
	BaseSHA256        string
	LocalSHA256       string
	Title             string
	Summary           string
	CanonicalMarkdown string
}

// WikiCorrectionSink persists a validated, non-conflicting human Vault edit.
// By default it writes a bound Personal Wiki source document via
// UploadToContext(..., Kind: "wiki"). A dedicated human-curation service
// (Track P0-2) can implement this interface later without changing API or CLI
// contracts.
type WikiCorrectionSink interface {
	RecordCorrection(ctx context.Context, input WikiCorrectionInput) (documentID string, err error)
}

type defaultWikiSyncStore struct {
	documents     *document.Service
	agentPackages agentPackageService
	queries       *store.Queries
}

func (s defaultWikiSyncStore) ListPublishApprovedPageKeys(ctx context.Context, tenantID, ownerActorID string) (map[string]bool, error) {
	if s.queries == nil {
		return map[string]bool{}, nil
	}
	rows, err := s.queries.ListWikiPublishApprovedPages(ctx, store.ListWikiPublishApprovedPagesParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
	})
	if err != nil {
		return nil, err
	}
	out := make(map[string]bool, len(rows))
	for _, row := range rows {
		if row.PublishApproved {
			out[wikisync.NormalizeGardenPageLookupKey(row.PageKey)] = true
		}
	}
	return out, nil
}

func (s defaultWikiSyncStore) GetPersonalWiki(ctx context.Context, accountID, tenantID string) (document.PersonalWiki, error) {
	if s.documents == nil {
		return document.PersonalWiki{}, document.ErrRuntimeUnavailable
	}
	return s.documents.GetPersonalWiki(ctx, accountID, tenantID)
}

func (s defaultWikiSyncStore) GetCurrentWikiDocumentRevision(ctx context.Context, actorID string) (document.WikiDocumentRevision, error) {
	if s.documents == nil {
		return document.WikiDocumentRevision{}, document.ErrRuntimeUnavailable
	}
	return s.documents.GetCurrentWikiDocumentRevision(ctx, actorID)
}

func (s defaultWikiSyncStore) OpenWikiDocumentVersion(
	ctx context.Context,
	actorID, wikiRevisionID, documentID, documentVersionID string,
) (io.ReadCloser, error) {
	if s.documents == nil {
		return nil, document.ErrRuntimeUnavailable
	}
	return s.documents.OpenWikiDocumentVersion(ctx, actorID, wikiRevisionID, documentID, documentVersionID)
}

func (s defaultWikiSyncStore) SponsorAccountForActor(ctx context.Context, tenantID, actorID string) (string, error) {
	if s.agentPackages == nil {
		return "", document.ErrRuntimeUnavailable
	}
	return s.agentPackages.SponsorAccountForActor(ctx, tenantID, actorID)
}

type wikiSourceCorrectionSink struct {
	documents *document.Service
	logger    *slog.Logger
}

func (s wikiSourceCorrectionSink) RecordCorrection(ctx context.Context, input WikiCorrectionInput) (string, error) {
	if s.documents == nil {
		return "", document.ErrRuntimeUnavailable
	}
	slug := wikisync.GardenSlug(input.PageKey, input.Title)
	shortHash := input.LocalSHA256
	if len(shortHash) > 8 {
		shortHash = shortHash[:8]
	}
	filename := fmt.Sprintf("vault-correction-%s-%s.md", slug, shortHash)
	if len(filename) > 200 {
		filename = filename[:188] + "-" + shortHash + ".md"
	}
	idempotencyDigest := sha256.Sum256([]byte(strings.Join([]string{
		input.TenantID,
		input.OwnerActorID,
		input.PageKey,
		input.BaseVersionID,
		input.LocalSHA256,
	}, "\x00")))
	idempotencyKey := "wiki-sync-" + hex.EncodeToString(idempotencyDigest[:16])

	envelope := renderWikiCorrectionEnvelope(input, time.Now().UTC().Format(time.RFC3339))
	res, err := s.documents.UploadToContext(ctx, document.UploadDocumentContextInput{
		Kind:     "wiki",
		TenantID: input.TenantID,
		UploadDocumentInput: document.UploadDocumentInput{
			AccountID:            input.AccountID,
			TenantID:             input.TenantID,
			IdempotencyKey:       idempotencyKey,
			Filename:             filename,
			RepresentationFormat: "markdown",
			MediaType:            "text/markdown",
			Content:              strings.NewReader(envelope),
		},
	})
	if err != nil {
		return "", err
	}
	// Mirror the pull edit into P0-2's persisted human curation annotations so
	// subsequent LLM Wiki refreshes treat it as a top-priority correction while
	// keeping the full-fidelity bound source document for complete Markdown text.
	if !res.Replayed {
		annotationBody := formatVaultCorrectionAnnotation(input, res.Document.ID)
		if _, annErr := s.documents.CreateWikiPageAnnotation(
			ctx,
			input.AccountID,
			input.TenantID,
			document.CreateWikiPageAnnotationInput{
				PageKey:       input.PageKey,
				Kind:          document.WikiAnnotationCorrection,
				TargetSection: "vault-sync",
				Content:       annotationBody,
			},
		); annErr != nil && s.logger != nil {
			s.logger.Warn("wiki_sync.curation_annotation_skipped",
				"page_key", input.PageKey,
				"document_id", res.Document.ID,
				"error", annErr)
		}
	}
	return res.Document.ID, nil
}

func formatVaultCorrectionAnnotation(input WikiCorrectionInput, correctionDocumentID string) string {
	var b strings.Builder
	fmt.Fprintf(&b, "Local vault edit for %s (source document %s).", input.PageKey, correctionDocumentID)
	if summary := strings.TrimSpace(input.Summary); summary != "" {
		fmt.Fprintf(&b, " Summary: %s", summary)
	} else {
		snippet := strings.TrimSpace(strings.ReplaceAll(input.CanonicalMarkdown, "\r\n", "\n"))
		if snippet != "" {
			fmt.Fprintf(&b, " Updated excerpt:\n%s", snippet)
		}
	}
	return truncateRunes(b.String(), document.MaxWikiAnnotationContentRunes)
}

func renderWikiCorrectionEnvelope(input WikiCorrectionInput, recordedAt string) string {
	title := strings.TrimSpace(input.Title)
	if title == "" {
		title = deriveWikiPageTitle(input.PageKey, input.CanonicalMarkdown)
	}
	var b strings.Builder
	b.WriteString("---\n")
	b.WriteString("source: \"local-vault-sync\"\n")
	fmt.Fprintf(&b, "target_page_key: %q\n", input.PageKey)
	if input.DocumentID != "" {
		fmt.Fprintf(&b, "target_document_id: %q\n", input.DocumentID)
	}
	if input.BaseVersionID != "" {
		fmt.Fprintf(&b, "base_version_id: %q\n", input.BaseVersionID)
	}
	if input.BaseSHA256 != "" {
		fmt.Fprintf(&b, "base_sha256: %q\n", input.BaseSHA256)
	}
	fmt.Fprintf(&b, "local_sha256: %q\n", input.LocalSHA256)
	if summary := strings.TrimSpace(input.Summary); summary != "" {
		fmt.Fprintf(&b, "summary: %q\n", summary)
	}
	fmt.Fprintf(&b, "recorded_at: %q\n", recordedAt)
	b.WriteString("---\n\n")
	fmt.Fprintf(&b, "# Vault Correction: %s\n\n", title)
	fmt.Fprintf(&b, "- Target page: `%s`\n", input.PageKey)
	if summary := strings.TrimSpace(input.Summary); summary != "" {
		fmt.Fprintf(&b, "- Summary: %s\n", summary)
	}
	b.WriteString("\n## Updated Markdown\n\n")
	body := strings.TrimLeft(strings.ReplaceAll(input.CanonicalMarkdown, "\r\n", "\n"), "\n")
	b.WriteString(body)
	if !strings.HasSuffix(body, "\n") {
		b.WriteString("\n")
	}
	return b.String()
}

func (a *App) wikiSyncStore() wikiSyncStore {
	if a.wikiSyncStoreOverride != nil {
		return a.wikiSyncStoreOverride
	}
	return defaultWikiSyncStore{documents: a.documents, agentPackages: a.agentPackages, queries: a.queries}
}

func (a *App) wikiCorrectionSink() WikiCorrectionSink {
	if a.wikiCorrectionSinkOverride != nil {
		return a.wikiCorrectionSinkOverride
	}
	return wikiSourceCorrectionSink{documents: a.documents, logger: a.logger}
}

func (a *App) authorizeAgentWikiSync(c *gin.Context, action string) (agentauth.Authorization, string, bool) {
	token, ok := a.agentCommandBearer(c)
	if !ok {
		return agentauth.Authorization{}, "", false
	}
	auth, err := a.agentAuth.Authorize(c.Request.Context(), token, action)
	if a.writeAgentAuthError(c, "authorize "+action, err) {
		return agentauth.Authorization{}, "", false
	}
	if auth.ExternalAttribution.ExternalNonOwner {
		a.writeAgentAPIError(c, http.StatusForbidden, api.AgentApiErrorCodeOperationForbidden, "Wiki sync and export are forbidden in an external non-Owner context")
		return agentauth.Authorization{}, "", false
	}
	if a.rejectExternalNonOwnerAgentContext(c, auth, action) {
		return agentauth.Authorization{}, "", false
	}
	ownerActorID := strings.TrimSpace(auth.UserArtifactOwnerActorID)
	if ownerActorID == "" {
		a.writeAgentAPIError(c, http.StatusForbidden, api.AgentApiErrorCodeOperationForbidden, "This Agent has no bound Human owner for Personal Wiki access")
		return agentauth.Authorization{}, "", false
	}
	return auth, ownerActorID, true
}

func (a *App) exportAgentWikiPages(c *gin.Context) {
	_, ownerActorID, ok := a.authorizeAgentWikiSync(c, wikiSyncExportAction)
	if !ok {
		return
	}
	var req api.WikiSyncExportRequest
	if !a.decodeAgentRequest(c, &req) {
		return
	}
	collectionFilter := ""
	if req.Collection != nil {
		collectionFilter = strings.ToLower(strings.Trim(strings.TrimSpace(*req.Collection), "/"))
	}
	var wantedKeys map[string]struct{}
	if req.PageKeys != nil {
		if len(*req.PageKeys) > maxWikiSyncExportKeys {
			a.writeAgentAPIError(c, http.StatusBadRequest, api.AgentApiErrorCodeInvalidRequest, "page_keys exceeds the 500-item limit")
			return
		}
		if len(*req.PageKeys) > 0 {
			wantedKeys = make(map[string]struct{}, len(*req.PageKeys))
			for _, rawKey := range *req.PageKeys {
				cleaned, err := wikisync.ValidateVaultPageKey(rawKey)
				if err != nil {
					a.writeAgentAPIError(c, http.StatusBadRequest, api.AgentApiErrorCodeInvalidRequest, fmt.Sprintf("Invalid Wiki page key: %q", rawKey))
					return
				}
				wantedKeys[cleaned] = struct{}{}
			}
		}
	}

	store := a.wikiSyncStore()
	rev, err := store.GetCurrentWikiDocumentRevision(c.Request.Context(), ownerActorID)
	if a.writeAgentWikiSyncError(c, "load Personal Wiki revision", err) {
		return
	}

	pages := make([]api.WikiSyncExportPage, 0, len(rev.Pages))
	var totalBytes int64
	updatedAt := rev.PublishedAt.UTC()
	if updatedAt.IsZero() {
		updatedAt = time.Now().UTC()
	}

	for _, page := range rev.Pages {
		collection := wikisync.CollectionFromPageKey(page.PageKey)
		if collectionFilter != "" && !strings.EqualFold(collection, collectionFilter) {
			continue
		}
		if wantedKeys != nil {
			if _, match := wantedKeys[page.PageKey]; !match {
				continue
			}
		}
		content, readErr := readWikiPageMarkdown(c.Request.Context(), store, ownerActorID, rev.ID, page, &totalBytes)
		if a.writeAgentWikiSyncError(c, "read Wiki page "+page.PageKey, readErr) {
			return
		}
		digest := page.SHA256
		if !isHexSHA256(digest) {
			sum := sha256.Sum256([]byte(content))
			digest = hex.EncodeToString(sum[:])
		}
		sizeBytes := page.SizeBytes
		if sizeBytes <= 0 && len(content) > 0 {
			sizeBytes = int64(len(content))
		}
		pages = append(pages, api.WikiSyncExportPage{
			DocumentId: page.DocumentID,
			PageKey:    page.PageKey,
			Title:      deriveWikiPageTitle(page.PageKey, content),
			Collection: collection,
			VersionId:  page.DocumentVersionID,
			Sha256:     digest,
			SizeBytes:  sizeBytes,
			UpdatedAt:  updatedAt,
			Markdown:   content,
		})
	}

	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusOK, api.WikiSyncExportResponse{
		WikiRevisionId: rev.ID,
		PublishedAt:    updatedAt,
		Pages:          pages,
	})
}

func (a *App) pullAgentWikiCorrections(c *gin.Context) {
	auth, ownerActorID, ok := a.authorizeAgentWikiSync(c, wikiSyncPullAction)
	if !ok {
		return
	}
	var req api.WikiSyncPullRequest
	body := http.MaxBytesReader(c.Writer, c.Request.Body, maxWikiSyncPullBodyBytes)
	if err := decodeStrictJSON(body, &req, "request body must contain one JSON object"); err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			a.writeAgentAPIError(c, http.StatusRequestEntityTooLarge, api.AgentApiErrorCodePayloadTooLarge, "Wiki pull request exceeds maximum size")
			return
		}
		if a.writeAgentExecutionClaimError(c, err) {
			return
		}
		a.writeAgentAPIError(c, http.StatusBadRequest, api.AgentApiErrorCodeInvalidRequest, "Wiki pull request is invalid")
		return
	}
	if len(req.Edits) == 0 || len(req.Edits) > maxWikiSyncPullEdits {
		a.writeAgentAPIError(c, http.StatusBadRequest, api.AgentApiErrorCodeInvalidRequest, "edits must contain between 1 and 200 items")
		return
	}

	dryRun := req.DryRun != nil && *req.DryRun
	store := a.wikiSyncStore()
	rev, err := store.GetCurrentWikiDocumentRevision(c.Request.Context(), ownerActorID)
	if err != nil && !errors.Is(err, document.ErrNotFound) {
		a.writeAgentWikiSyncError(c, "load Personal Wiki revision", err)
		return
	}
	pagesByKey := make(map[string]document.WikiDocumentPage, len(rev.Pages))
	for _, p := range rev.Pages {
		pagesByKey[p.PageKey] = p
	}

	accountID := ""
	if !dryRun {
		sponsorActorID := strings.TrimSpace(auth.SponsorActorID)
		if sponsorActorID == "" {
			sponsorActorID = ownerActorID
		}
		accountID, err = store.SponsorAccountForActor(c.Request.Context(), auth.TenantID, sponsorActorID)
		if a.writeAgentWikiSyncError(c, "resolve sponsor account", err) {
			return
		}
	}

	sink := a.wikiCorrectionSink()
	results := make([]api.WikiSyncPullResultItem, 0, len(req.Edits))
	for _, edit := range req.Edits {
		item := reconcileSingleWikiEdit(c.Request.Context(), auth.TenantID, accountID, ownerActorID, dryRun, edit, pagesByKey, sink)
		results = append(results, item)
	}

	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusOK, api.WikiSyncPullResponse{
		DryRun:  dryRun,
		Results: results,
	})
}

func reconcileSingleWikiEdit(
	ctx context.Context,
	tenantID, accountID, ownerActorID string,
	dryRun bool,
	edit api.WikiSyncPullEdit,
	pagesByKey map[string]document.WikiDocumentPage,
	sink WikiCorrectionSink,
) api.WikiSyncPullResultItem {
	pageKey, err := wikisync.ValidateVaultPageKey(edit.PageKey)
	if err != nil {
		return api.WikiSyncPullResultItem{
			PageKey: fallbackPageKeyLabel(edit.PageKey),
			Status:  api.WikiSyncPullOutcomeStatusRejected,
			Message: "Invalid Wiki page key (must be a lowercase relative .md path without traversal).",
		}
	}
	if len(edit.Markdown) > maxWikiSyncEditBytes || !utf8.ValidString(edit.Markdown) || strings.ContainsRune(edit.Markdown, '\x00') {
		return api.WikiSyncPullResultItem{
			PageKey: pageKey,
			Status:  api.WikiSyncPullOutcomeStatusRejected,
			Message: "Markdown payload must be valid UTF-8 without null bytes and at most 512 KiB.",
		}
	}
	if !isHexSHA256(edit.LocalSha256) {
		return api.WikiSyncPullResultItem{
			PageKey: pageKey,
			Status:  api.WikiSyncPullOutcomeStatusRejected,
			Message: "local_sha256 must be a 64-character lowercase hex SHA-256 digest.",
		}
	}

	normalized := strings.ReplaceAll(edit.Markdown, "\r\n", "\n")
	if _, stripped, hadFM := wikisync.ParseVaultMarkdown(normalized); hadFM {
		normalized = stripped
	}
	canonical := wikisync.ObsidianLinksToMarkdown(normalized, pageKey)
	canonicalSum := sha256.Sum256([]byte(canonical))
	canonicalSHA := hex.EncodeToString(canonicalSum[:])

	baseVersionID := ""
	if edit.BaseVersionId != nil {
		baseVersionID = strings.TrimSpace(*edit.BaseVersionId)
	}
	baseSHA := ""
	if edit.BaseSha256 != nil {
		baseSHA = strings.TrimSpace(*edit.BaseSha256)
	}
	docID := ""
	if edit.DocumentId != nil {
		docID = strings.TrimSpace(*edit.DocumentId)
	}

	if remote, exists := pagesByKey[pageKey]; exists {
		remoteVersion := remote.DocumentVersionID
		remoteSHA := remote.SHA256
		if canonicalSHA == remoteSHA || edit.LocalSha256 == remoteSHA {
			return api.WikiSyncPullResultItem{
				PageKey:         pageKey,
				Status:          api.WikiSyncPullOutcomeStatusUnchanged,
				Message:         "Local Markdown matches the current published Wiki page.",
				RemoteVersionId: strPtrIfNonEmpty(remoteVersion),
				RemoteSha256:    shaPtrIfValid(remoteSHA),
			}
		}
		if baseVersionID == "" && baseSHA == "" {
			return api.WikiSyncPullResultItem{
				PageKey:         pageKey,
				Status:          api.WikiSyncPullOutcomeStatusConflict,
				Message:         "Remote page exists but edit has no base_version_id or base_sha256; pull latest export first to avoid overwriting.",
				RemoteVersionId: strPtrIfNonEmpty(remoteVersion),
				RemoteSha256:    shaPtrIfValid(remoteSHA),
			}
		}
		if baseSHA != "" && remoteSHA != "" && baseSHA != remoteSHA {
			return api.WikiSyncPullResultItem{
				PageKey:         pageKey,
				Status:          api.WikiSyncPullOutcomeStatusConflict,
				Message:         "Remote Wiki page content changed since last sync; merge locally before pulling.",
				RemoteVersionId: strPtrIfNonEmpty(remoteVersion),
				RemoteSha256:    shaPtrIfValid(remoteSHA),
			}
		}
		if baseVersionID != "" && remoteVersion != "" && baseVersionID != remoteVersion && (baseSHA == "" || baseSHA != remoteSHA) {
			return api.WikiSyncPullResultItem{
				PageKey:         pageKey,
				Status:          api.WikiSyncPullOutcomeStatusConflict,
				Message:         "Remote Wiki page version advanced since last sync; merge locally before pulling.",
				RemoteVersionId: strPtrIfNonEmpty(remoteVersion),
				RemoteSha256:    shaPtrIfValid(remoteSHA),
			}
		}
		if docID == "" {
			docID = remote.DocumentID
		}
		if dryRun {
			return api.WikiSyncPullResultItem{
				PageKey:         pageKey,
				Status:          api.WikiSyncPullOutcomeStatusDryRun,
				Message:         "Validated edit with no remote conflict; ready to record correction source.",
				RemoteVersionId: strPtrIfNonEmpty(remoteVersion),
				RemoteSha256:    shaPtrIfValid(remoteSHA),
			}
		}
		title := ""
		if edit.Title != nil {
			title = strings.TrimSpace(*edit.Title)
		}
		summary := ""
		if edit.Summary != nil {
			summary = strings.TrimSpace(*edit.Summary)
		}
		correctionDocID, writeErr := sink.RecordCorrection(ctx, WikiCorrectionInput{
			TenantID:          tenantID,
			AccountID:         accountID,
			OwnerActorID:      ownerActorID,
			PageKey:           pageKey,
			DocumentID:        docID,
			BaseVersionID:     baseVersionID,
			BaseSHA256:        baseSHA,
			LocalSHA256:       canonicalSHA,
			Title:             title,
			Summary:           summary,
			CanonicalMarkdown: canonical,
		})
		if writeErr != nil {
			return api.WikiSyncPullResultItem{
				PageKey:         pageKey,
				Status:          api.WikiSyncPullOutcomeStatusRejected,
				Message:         "Failed to record correction source document for Personal Wiki.",
				RemoteVersionId: strPtrIfNonEmpty(remoteVersion),
				RemoteSha256:    shaPtrIfValid(remoteSHA),
			}
		}
		return api.WikiSyncPullResultItem{
			PageKey:              pageKey,
			Status:               api.WikiSyncPullOutcomeStatusApplied,
			Message:              "Recorded local edit as a bound Personal Wiki correction source document.",
			CorrectionDocumentId: strPtrIfNonEmpty(correctionDocID),
			RemoteVersionId:      strPtrIfNonEmpty(remoteVersion),
			RemoteSha256:         shaPtrIfValid(remoteSHA),
		}
	}

	// Page does not currently exist in the published Wiki revision.
	if baseVersionID != "" || baseSHA != "" {
		return api.WikiSyncPullResultItem{
			PageKey: pageKey,
			Status:  api.WikiSyncPullOutcomeStatusConflict,
			Message: "Remote Wiki page was retired or deleted since last sync; resolve locally before pulling.",
		}
	}
	if dryRun {
		return api.WikiSyncPullResultItem{
			PageKey: pageKey,
			Status:  api.WikiSyncPullOutcomeStatusDryRun,
			Message: "Validated new local note; ready to record as a Personal Wiki source document.",
		}
	}
	title := ""
	if edit.Title != nil {
		title = strings.TrimSpace(*edit.Title)
	}
	summary := ""
	if edit.Summary != nil {
		summary = strings.TrimSpace(*edit.Summary)
	}
	correctionDocID, writeErr := sink.RecordCorrection(ctx, WikiCorrectionInput{
		TenantID:          tenantID,
		AccountID:         accountID,
		OwnerActorID:      ownerActorID,
		PageKey:           pageKey,
		DocumentID:        docID,
		LocalSHA256:       canonicalSHA,
		Title:             title,
		Summary:           summary,
		CanonicalMarkdown: canonical,
	})
	if writeErr != nil {
		return api.WikiSyncPullResultItem{
			PageKey: pageKey,
			Status:  api.WikiSyncPullOutcomeStatusRejected,
			Message: "Failed to record new local note as a Personal Wiki source document.",
		}
	}
	return api.WikiSyncPullResultItem{
		PageKey:              pageKey,
		Status:               api.WikiSyncPullOutcomeStatusApplied,
		Message:              "Recorded new local note as a bound Personal Wiki source document.",
		CorrectionDocumentId: strPtrIfNonEmpty(correctionDocID),
	}
}

type gardenExportParams struct {
	DocumentID         string
	PageKey            string
	Collection         string
	LinkFormat         wikisync.GardenLinkFormat
	IncludeFrontmatter bool
	AnonymizeContacts  bool
	OnlyPublished      bool
}

type gardenExportOutcome struct {
	WikiRevisionID string
	Blocked        bool
	Findings       []wikisync.SecretFinding
	Pages          []gardenExportPageData
}

type gardenExportPageData struct {
	DocumentID         string
	PageKey            string
	Slug               string
	Title              string
	Collection         string
	UpdatedAt          time.Time
	OriginalMarkdown   string
	SanitizedMarkdown  string
	Redactions         []wikisync.GardenRedaction
	PublishApproved    bool
	FrontmatterPublish bool
	Allowlisted        bool
}

func (a *App) exportAgentWikiGarden(c *gin.Context) {
	auth, ownerActorID, ok := a.authorizeAgentWikiSync(c, wikiGardenExportAction)
	if !ok {
		return
	}
	var req api.WikiGardenExportRequest
	if !a.decodeAgentRequest(c, &req) {
		return
	}
	// Agent CLI Knowledge Garden export is strictly fail-closed allowlist-only:
	// an Agent may never disable only_published to export unapproved pages.
	if req.OnlyPublished != nil && !*req.OnlyPublished {
		a.writeAgentAPIError(c, http.StatusBadRequest, api.AgentApiErrorCodeInvalidRequest, "only_published cannot be disabled for Agent Knowledge Garden export")
		return
	}
	onlyPublished := true
	params, err := parseGardenExportParams(req.DocumentId, req.PageKey, req.Collection, (*string)(req.LinkFormat), req.IncludeFrontmatter, req.AnonymizeContacts, &onlyPublished)
	if err != nil {
		a.writeAgentAPIError(c, http.StatusBadRequest, api.AgentApiErrorCodeInvalidRequest, err.Error())
		return
	}
	outcome, err := runWikiGardenExport(c.Request.Context(), a.wikiSyncStore(), auth.TenantID, ownerActorID, params)
	if a.writeAgentWikiSyncError(c, "export Wiki for Knowledge Garden", err) {
		return
	}
	c.Header("Cache-Control", "private, no-store")
	if outcome.Blocked {
		findings := make([]api.AgentPackageSecretFinding, 0, len(outcome.Findings))
		for _, f := range outcome.Findings {
			findings = append(findings, api.AgentPackageSecretFinding{
				File:           f.File,
				Line:           f.Line,
				Column:         f.Column,
				Rule:           f.Rule,
				Severity:       api.AgentPackageSecretFindingSeverity(f.Severity),
				MaskedLocation: f.MaskedLocation,
			})
		}
		c.JSON(http.StatusUnprocessableEntity, api.WikiGardenBlockedResponse{
			Blocked:  true,
			Code:     "SECRET_SCAN_BLOCKED",
			Message:  fmt.Sprintf("Export blocked: detected %d potential secret finding(s). Remove credentials before publishing to a Public Garden.", len(findings)),
			Findings: findings,
		})
		return
	}
	pages := make([]api.WikiGardenExportPage, 0, len(outcome.Pages))
	for _, p := range outcome.Pages {
		redactions := make([]api.WikiGardenRedaction, 0, len(p.Redactions))
		for _, r := range p.Redactions {
			redactions = append(redactions, api.WikiGardenRedaction{
				Kind:        r.Kind,
				Count:       r.Count,
				Description: r.Description,
			})
		}
		publishApproved := p.PublishApproved
		fmPublish := p.FrontmatterPublish
		allowlisted := p.Allowlisted
		pages = append(pages, api.WikiGardenExportPage{
			DocumentId:         p.DocumentID,
			PageKey:            p.PageKey,
			Slug:               p.Slug,
			Title:              p.Title,
			Collection:         p.Collection,
			UpdatedAt:          p.UpdatedAt,
			OriginalMarkdown:   p.OriginalMarkdown,
			SanitizedMarkdown:  p.SanitizedMarkdown,
			Redactions:         redactions,
			PublishApproved:    &publishApproved,
			FrontmatterPublish: &fmPublish,
			Allowlisted:        &allowlisted,
		})
	}
	c.JSON(http.StatusOK, api.WikiGardenExportResponse{
		Blocked: false,
		Pages:   pages,
	})
}

func (a *App) exportPersonalWikiGarden(c *gin.Context) {
	store := a.wikiSyncStore()
	tenantID := c.Param("tenantId")
	wiki, err := store.GetPersonalWiki(c.Request.Context(), currentPrincipal(c).Session.AccountID, tenantID)
	if a.writePersonalWikiError(c, "authorize Personal Wiki Knowledge Garden export", err) {
		return
	}
	var req httpapi.WikiGardenExportRequest
	if c.Request.Body != nil && c.Request.ContentLength != 0 {
		if decodeErr := decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, 16384), &req,
			"request body must contain one JSON object"); decodeErr != nil && !errors.Is(decodeErr, io.EOF) {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Knowledge Garden export request is invalid")
			return
		}
	}
	params, err := parseGardenExportParams(req.DocumentId, req.PageKey, req.Collection, (*string)(req.LinkFormat), req.IncludeFrontmatter, req.AnonymizeContacts, req.OnlyPublished)
	if err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", err.Error())
		return
	}
	// Batch exports without an explicit single document_id or page_key ALWAYS
	// enforce the strict fail-closed publish allowlist.
	if params.DocumentID == "" && params.PageKey == "" {
		params.OnlyPublished = true
	}
	outcome, err := runWikiGardenExport(c.Request.Context(), store, tenantID, wiki.OwnerActorID, params)
	if a.writePublicWikiSyncError(c, "export Personal Wiki for Knowledge Garden", err) {
		return
	}
	c.Header("Cache-Control", "private, no-store")
	if outcome.Blocked {
		findings := make([]httpapi.AgentPackageSecretFinding, 0, len(outcome.Findings))
		for _, f := range outcome.Findings {
			findings = append(findings, httpapi.AgentPackageSecretFinding{
				File:           f.File,
				Line:           f.Line,
				Column:         f.Column,
				Rule:           f.Rule,
				Severity:       httpapi.AgentPackageSecretFindingSeverity(f.Severity),
				MaskedLocation: f.MaskedLocation,
			})
		}
		c.JSON(http.StatusUnprocessableEntity, httpapi.WikiGardenBlockedResponse{
			Blocked:  true,
			Code:     "SECRET_SCAN_BLOCKED",
			Message:  fmt.Sprintf("Export blocked: detected %d potential secret finding(s). Remove credentials before publishing to a Public Garden.", len(findings)),
			Findings: findings,
		})
		return
	}
	pages := make([]httpapi.WikiGardenExportPage, 0, len(outcome.Pages))
	for _, p := range outcome.Pages {
		redactions := make([]httpapi.WikiGardenRedaction, 0, len(p.Redactions))
		for _, r := range p.Redactions {
			redactions = append(redactions, httpapi.WikiGardenRedaction{
				Kind:        r.Kind,
				Count:       r.Count,
				Description: r.Description,
			})
		}
		publishApproved := p.PublishApproved
		fmPublish := p.FrontmatterPublish
		allowlisted := p.Allowlisted
		pages = append(pages, httpapi.WikiGardenExportPage{
			DocumentId:         p.DocumentID,
			PageKey:            p.PageKey,
			Slug:               p.Slug,
			Title:              p.Title,
			Collection:         p.Collection,
			UpdatedAt:          p.UpdatedAt,
			OriginalMarkdown:   p.OriginalMarkdown,
			SanitizedMarkdown:  p.SanitizedMarkdown,
			Redactions:         redactions,
			PublishApproved:    &publishApproved,
			FrontmatterPublish: &fmPublish,
			Allowlisted:        &allowlisted,
		})
	}
	c.JSON(http.StatusOK, httpapi.WikiGardenExportResponse{
		Blocked: false,
		Pages:   pages,
	})
}

func parseGardenExportParams(
	documentID, pageKey, collection, linkFormat *string,
	includeFrontmatter, anonymizeContacts, onlyPublished *bool,
) (gardenExportParams, error) {
	defaults := wikisync.DefaultGardenExportOptions()
	params := gardenExportParams{
		LinkFormat:         defaults.LinkFormat,
		IncludeFrontmatter: defaults.IncludeFrontmatter,
		AnonymizeContacts:  defaults.AnonymizeContacts,
		OnlyPublished:      true,
	}
	if documentID != nil {
		params.DocumentID = strings.TrimSpace(*documentID)
	}
	if pageKey != nil && strings.TrimSpace(*pageKey) != "" {
		cleaned, err := wikisync.ValidateVaultPageKey(*pageKey)
		if err != nil {
			return gardenExportParams{}, fmt.Errorf("invalid page_key %q", *pageKey)
		}
		params.PageKey = cleaned
	}
	if collection != nil {
		params.Collection = strings.ToLower(strings.Trim(strings.TrimSpace(*collection), "/"))
	}
	if linkFormat != nil && strings.TrimSpace(*linkFormat) != "" {
		switch wikisync.GardenLinkFormat(strings.TrimSpace(*linkFormat)) {
		case wikisync.GardenLinkFormatMarkdown:
			params.LinkFormat = wikisync.GardenLinkFormatMarkdown
		case wikisync.GardenLinkFormatObsidian:
			params.LinkFormat = wikisync.GardenLinkFormatObsidian
		default:
			return gardenExportParams{}, fmt.Errorf("link_format must be \"markdown\" or \"obsidian\"")
		}
	}
	if includeFrontmatter != nil {
		params.IncludeFrontmatter = *includeFrontmatter
	}
	if anonymizeContacts != nil {
		params.AnonymizeContacts = *anonymizeContacts
	}
	if onlyPublished != nil {
		params.OnlyPublished = *onlyPublished
	}
	return params, nil
}

type loadedWikiGardenCandidate struct {
	page               document.WikiDocumentPage
	collection         string
	title              string
	rawMarkdown        string
	eligible           bool
	publishApproved    bool
	frontmatterPublish bool
	allowlisted        bool
}

func loadWikiGardenCandidates(
	ctx context.Context,
	store wikiSyncStore,
	tenantID, ownerActorID string,
) (document.WikiDocumentRevision, time.Time, []loadedWikiGardenCandidate, error) {
	rev, err := store.GetCurrentWikiDocumentRevision(ctx, ownerActorID)
	if err != nil {
		return document.WikiDocumentRevision{}, time.Time{}, nil, err
	}
	updatedAt := rev.PublishedAt.UTC()
	if updatedAt.IsZero() {
		updatedAt = time.Now().UTC()
	}

	approvedKeys := map[string]bool{}
	if reader, ok := store.(wikiSyncPublishApprovalReader); ok && tenantID != "" {
		loaded, loadErr := reader.ListPublishApprovedPageKeys(ctx, tenantID, ownerActorID)
		if loadErr != nil {
			return document.WikiDocumentRevision{}, time.Time{}, nil, loadErr
		}
		approvedKeys = loaded
	}

	candidates := make([]loadedWikiGardenCandidate, 0, len(rev.Pages))
	var totalBytes int64
	for _, page := range rev.Pages {
		collection := wikisync.CollectionFromPageKey(page.PageKey)
		isPrivate := wikisync.IsPermanentlyPrivateGardenPage(page.PageKey, collection)
		if isPrivate {
			candidates = append(candidates, loadedWikiGardenCandidate{
				page:       page,
				collection: collection,
				title:      deriveWikiPageTitle(page.PageKey, ""),
				eligible:   false,
			})
			continue
		}
		rawMarkdown, readErr := readWikiPageMarkdown(ctx, store, ownerActorID, rev.ID, page, &totalBytes)
		if readErr != nil {
			return document.WikiDocumentRevision{}, time.Time{}, nil, readErr
		}
		normKey := wikisync.NormalizeGardenPageLookupKey(page.PageKey)
		dbApproved := approvedKeys[normKey] || approvedKeys[strings.ToLower(page.PageKey)]
		fmPublish := wikisync.HasStrictFrontmatterPublishTrue(rawMarkdown)
		allowlisted := wikisync.IsGardenPagePublishable(page.PageKey, collection, rawMarkdown, dbApproved)
		candidates = append(candidates, loadedWikiGardenCandidate{
			page:               page,
			collection:         collection,
			title:              deriveWikiPageTitle(page.PageKey, rawMarkdown),
			rawMarkdown:        rawMarkdown,
			eligible:           true,
			publishApproved:    dbApproved,
			frontmatterPublish: fmPublish,
			allowlisted:        allowlisted,
		})
	}
	return rev, updatedAt, candidates, nil
}

func runWikiGardenExport(
	ctx context.Context,
	store wikiSyncStore,
	tenantID, ownerActorID string,
	params gardenExportParams,
) (gardenExportOutcome, error) {
	if params.Collection != "" && wikisync.IsPermanentlyPrivateGardenPage("", params.Collection) {
		return gardenExportOutcome{}, errGardenPrivateCollectionBlocked
	}
	if params.PageKey != "" && wikisync.IsPermanentlyPrivateGardenPage(params.PageKey, wikisync.CollectionFromPageKey(params.PageKey)) {
		return gardenExportOutcome{}, errGardenPrivateCollectionBlocked
	}

	rev, updatedAt, candidates, err := loadWikiGardenCandidates(ctx, store, tenantID, ownerActorID)
	if err != nil {
		return gardenExportOutcome{}, err
	}
	updatedAtText := updatedAt.Format(time.RFC3339)

	// Allocate deterministic unique slugs across all allowlisted pages first so
	// link rewriting and pruning strictly know which targets are published.
	approvedSlugInputs := make([]wikisync.GardenSlugCandidate, 0, len(candidates))
	for _, cand := range candidates {
		if cand.allowlisted {
			approvedSlugInputs = append(approvedSlugInputs, wikisync.GardenSlugCandidate{
				PageKey:    cand.page.PageKey,
				Title:      cand.title,
				Collection: cand.collection,
			})
		}
	}
	approvedSlugsByKey := wikisync.AllocateGardenSlugs(approvedSlugInputs)
	allowedPageSlugs := wikisync.BuildAllowedPageSlugMap(approvedSlugsByKey)

	explicitTarget := params.DocumentID != "" || params.PageKey != ""
	var matched []loadedWikiGardenCandidate
	for _, cand := range candidates {
		if params.DocumentID != "" && cand.page.DocumentID != params.DocumentID {
			continue
		}
		if params.PageKey != "" && cand.page.PageKey != params.PageKey {
			continue
		}
		if params.Collection != "" && !strings.EqualFold(cand.collection, params.Collection) {
			continue
		}
		if !cand.eligible {
			if explicitTarget {
				return gardenExportOutcome{}, errGardenPrivateCollectionBlocked
			}
			continue
		}
		if params.OnlyPublished && !cand.allowlisted {
			continue
		}
		matched = append(matched, cand)
	}
	if len(matched) == 0 && explicitTarget {
		// Check whether the requested page exists in the revision (just not allowlisted yet)
		// versus genuinely not found so the caller gets accurate feedback without leaking private data.
		foundInRevision := false
		for _, cand := range candidates {
			if (params.DocumentID != "" && cand.page.DocumentID == params.DocumentID) ||
				(params.PageKey != "" && cand.page.PageKey == params.PageKey) {
				foundInRevision = true
				break
			}
		}
		if !foundInRevision {
			return gardenExportOutcome{}, document.ErrNotFound
		}
	}

	var allFindings []wikisync.SecretFinding
	pages := make([]gardenExportPageData, 0, len(matched))
	for _, cand := range matched {
		slug := approvedSlugsByKey[cand.page.PageKey]
		if slug == "" {
			slug = wikisync.GardenSlug(cand.page.PageKey, cand.title)
		}
		opts := wikisync.GardenExportOptions{
			LinkFormat:          params.LinkFormat,
			IncludeFrontmatter:  params.IncludeFrontmatter,
			AnonymizeContacts:   params.AnonymizeContacts,
			EnforceAllowedLinks: true,
			AllowedPageSlugs:    allowedPageSlugs,
			SlugOverride:        slug,
		}
		res := wikisync.SanitizeForGarden(wikisync.GardenExportInput{
			DocumentID: cand.page.DocumentID,
			PageKey:    cand.page.PageKey,
			Title:      cand.title,
			Collection: cand.collection,
			UpdatedAt:  updatedAtText,
			Markdown:   cand.rawMarkdown,
			Options:    opts,
		})
		if res.Blocked {
			for _, f := range res.Findings {
				if len(allFindings) >= maxWikiGardenFindings {
					break
				}
				allFindings = append(allFindings, f)
			}
			continue
		}
		if len(allFindings) == 0 {
			safeTitle := res.Title
			if safeTitle == "" {
				safeTitle = res.Slug
			}
			pages = append(pages, gardenExportPageData{
				DocumentID:         cand.page.DocumentID,
				PageKey:            cand.page.PageKey,
				Slug:               res.Slug,
				Title:              safeTitle,
				Collection:         cand.collection,
				UpdatedAt:          updatedAt,
				OriginalMarkdown:   cand.rawMarkdown,
				SanitizedMarkdown:  res.SanitizedMarkdown,
				Redactions:         res.Redactions,
				PublishApproved:    cand.publishApproved,
				FrontmatterPublish: cand.frontmatterPublish,
				Allowlisted:        cand.allowlisted,
			})
		}
	}

	if len(allFindings) == 0 && len(pages) > 0 {
		publicInputs := make([]wikisync.GardenPublicPageInput, 0, len(pages))
		for _, p := range pages {
			publicInputs = append(publicInputs, wikisync.GardenPublicPageInput{
				Slug:              p.Slug,
				Title:             p.Title,
				Collection:        p.Collection,
				SanitizedMarkdown: p.SanitizedMarkdown,
			})
		}
		graph := wikisync.BuildGardenPublicGraph(publicInputs)
		index := wikisync.BuildGardenSearchIndex(publicInputs)
		for _, f := range wikisync.ScanGardenMetadataForSecrets("", "", graph, index) {
			if len(allFindings) >= maxWikiGardenFindings {
				break
			}
			allFindings = append(allFindings, f)
		}
	}

	if len(allFindings) > 0 {
		// Fail closed: emit zero sanitized pages when any page or derived metadata contains a secret finding.
		return gardenExportOutcome{
			WikiRevisionID: rev.ID,
			Blocked:        true,
			Findings:       allFindings,
		}, nil
	}
	return gardenExportOutcome{
		WikiRevisionID: rev.ID,
		Blocked:        false,
		Pages:          pages,
	}, nil
}

func readWikiPageMarkdown(
	ctx context.Context,
	store wikiSyncStore,
	ownerActorID, wikiRevisionID string,
	page document.WikiDocumentPage,
	totalBytes *int64,
) (string, error) {
	reader, err := store.OpenWikiDocumentVersion(ctx, ownerActorID, wikiRevisionID, page.DocumentID, page.DocumentVersionID)
	if err != nil {
		return "", err
	}
	defer func() { _ = reader.Close() }()
	data, err := io.ReadAll(io.LimitReader(reader, maxWikiSyncPageReadBytes+1))
	if err != nil {
		return "", errors.Join(document.ErrObjectStoreUnavailable, err)
	}
	if len(data) > maxWikiSyncPageReadBytes {
		return "", document.ErrInvalidInput
	}
	*totalBytes += int64(len(data))
	if *totalBytes > maxWikiSyncTotalReadBytes {
		return "", document.ErrInvalidInput
	}
	return string(data), nil
}

func (a *App) writeAgentWikiSyncError(c *gin.Context, action string, err error) bool {
	if err == nil {
		return false
	}
	switch {
	case errors.Is(err, errGardenPrivateCollectionBlocked):
		a.writeAgentAPIError(c, http.StatusBadRequest, api.AgentApiErrorCodeInvalidRequest, "Pages in private collections (contacts, clients, sessions, timeline, daily, private) cannot be published to a Public Garden")
	case errors.Is(err, document.ErrInvalidInput):
		a.writeAgentAPIError(c, http.StatusBadRequest, api.AgentApiErrorCodeInvalidRequest, "Wiki request is invalid or exceeds payload limits")
	case errors.Is(err, document.ErrNotFound):
		a.writeAgentAPIError(c, http.StatusNotFound, api.AgentApiErrorCodeNotFound, "Published Personal Wiki page or revision was not found")
	case errors.Is(err, document.ErrObjectStoreUnavailable), errors.Is(err, document.ErrRuntimeUnavailable):
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, api.AgentApiErrorCodeDependencyUnavailable, "Personal Wiki storage is temporarily unavailable")
	default:
		if a.logger != nil {
			a.logger.Error("agent_api.wiki_sync_failed", "action", action, "request_id", c.GetString("request_id"), "error", err)
		}
		a.writeAgentAPIError(c, http.StatusInternalServerError, api.AgentApiErrorCodeInternalError, "Personal Wiki operation failed")
	}
	return true
}

func (a *App) writePublicWikiSyncError(c *gin.Context, action string, err error) bool {
	if err == nil {
		return false
	}
	switch {
	case errors.Is(err, errGardenPrivateCollectionBlocked):
		a.writeError(c, http.StatusBadRequest, "PRIVATE_COLLECTION_BLOCKED", "Pages in private collections (contacts, clients, sessions, timeline, daily, private) cannot be published to a Public Garden")
	case errors.Is(err, document.ErrInvalidInput):
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Personal Wiki Knowledge Garden export request is invalid or exceeds size limits")
	case errors.Is(err, document.ErrNotFound):
		a.writeError(c, http.StatusNotFound, "NOT_FOUND", "Published Personal Wiki page was not found")
	case errors.Is(err, document.ErrObjectStoreUnavailable), errors.Is(err, document.ErrRuntimeUnavailable):
		a.writeError(c, http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "Personal Wiki storage is temporarily unavailable")
	default:
		a.internalError(c, action, err)
	}
	return true
}

func deriveWikiPageTitle(pageKey, markdown string) string {
	body := strings.ReplaceAll(markdown, "\r\n", "\n")
	if meta, stripped, hadFM := wikisync.ParseVaultMarkdown(body); hadFM {
		if t := strings.TrimSpace(meta.Title); t != "" {
			return truncateRunes(t, 255)
		}
		body = stripped
	}
	for _, line := range strings.Split(body, "\n") {
		trimmed := strings.TrimSpace(line)
		if strings.HasPrefix(trimmed, "# ") {
			heading := strings.TrimSpace(strings.TrimPrefix(trimmed, "# "))
			if heading != "" {
				return truncateRunes(heading, 255)
			}
		}
	}
	base := strings.TrimSuffix(path.Base(pageKey), path.Ext(pageKey))
	base = strings.ReplaceAll(strings.ReplaceAll(base, "-", " "), "_", " ")
	base = strings.TrimSpace(base)
	if base == "" {
		return "Untitled"
	}
	first, size := utf8.DecodeRuneInString(base)
	return truncateRunes(strings.ToUpper(string(first))+base[size:], 255)
}

func truncateRunes(value string, limit int) string {
	if utf8.RuneCountInString(value) <= limit {
		return value
	}
	runes := []rune(value)
	return string(runes[:limit])
}

func isHexSHA256(value string) bool {
	if len(value) != 64 {
		return false
	}
	for i := range len(value) {
		ch := value[i]
		if (ch < '0' || ch > '9') && (ch < 'a' || ch > 'f') {
			return false
		}
	}
	return true
}

func strPtrIfNonEmpty(value string) *string {
	if value == "" {
		return nil
	}
	v := value
	return &v
}

func shaPtrIfValid(value string) *string {
	if !isHexSHA256(value) {
		return nil
	}
	v := value
	return &v
}

func fallbackPageKeyLabel(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "invalid-page-key"
	}
	return truncateRunes(trimmed, 255)
}

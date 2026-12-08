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

type wikiSyncStore interface {
	GetPersonalWiki(ctx context.Context, accountID, tenantID string) (document.PersonalWiki, error)
	GetCurrentWikiDocumentRevision(ctx context.Context, actorID string) (document.WikiDocumentRevision, error)
	OpenWikiDocumentVersion(ctx context.Context, actorID, wikiRevisionID, documentID, documentVersionID string) (io.ReadCloser, error)
	SponsorAccountForActor(ctx context.Context, tenantID, actorID string) (string, error)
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
	return defaultWikiSyncStore{documents: a.documents, agentPackages: a.agentPackages}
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
}

type gardenExportOutcome struct {
	Blocked  bool
	Findings []wikisync.SecretFinding
	Pages    []gardenExportPageData
}

type gardenExportPageData struct {
	DocumentID        string
	PageKey           string
	Slug              string
	Title             string
	Collection        string
	UpdatedAt         time.Time
	OriginalMarkdown  string
	SanitizedMarkdown string
	Redactions        []wikisync.GardenRedaction
}

func (a *App) exportAgentWikiGarden(c *gin.Context) {
	_, ownerActorID, ok := a.authorizeAgentWikiSync(c, wikiGardenExportAction)
	if !ok {
		return
	}
	var req api.WikiGardenExportRequest
	if !a.decodeAgentRequest(c, &req) {
		return
	}
	params, err := parseGardenExportParams(req.DocumentId, req.PageKey, req.Collection, (*string)(req.LinkFormat), req.IncludeFrontmatter, req.AnonymizeContacts)
	if err != nil {
		a.writeAgentAPIError(c, http.StatusBadRequest, api.AgentApiErrorCodeInvalidRequest, err.Error())
		return
	}
	outcome, err := runWikiGardenExport(c.Request.Context(), a.wikiSyncStore(), ownerActorID, params)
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
			Message:  fmt.Sprintf("Export blocked: detected %d potential secret finding(s). Remove credentials before publishing to a public Knowledge Garden.", len(findings)),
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
		pages = append(pages, api.WikiGardenExportPage{
			DocumentId:        p.DocumentID,
			PageKey:           p.PageKey,
			Slug:              p.Slug,
			Title:             p.Title,
			Collection:        p.Collection,
			UpdatedAt:         p.UpdatedAt,
			OriginalMarkdown:  p.OriginalMarkdown,
			SanitizedMarkdown: p.SanitizedMarkdown,
			Redactions:        redactions,
		})
	}
	c.JSON(http.StatusOK, api.WikiGardenExportResponse{
		Blocked: false,
		Pages:   pages,
	})
}

func (a *App) exportPersonalWikiGarden(c *gin.Context) {
	store := a.wikiSyncStore()
	wiki, err := store.GetPersonalWiki(c.Request.Context(), currentPrincipal(c).Session.AccountID, c.Param("tenantId"))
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
	params, err := parseGardenExportParams(req.DocumentId, req.PageKey, req.Collection, (*string)(req.LinkFormat), req.IncludeFrontmatter, req.AnonymizeContacts)
	if err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", err.Error())
		return
	}
	outcome, err := runWikiGardenExport(c.Request.Context(), store, wiki.OwnerActorID, params)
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
			Message:  fmt.Sprintf("Export blocked: detected %d potential secret finding(s). Remove credentials before publishing to a public Knowledge Garden.", len(findings)),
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
		pages = append(pages, httpapi.WikiGardenExportPage{
			DocumentId:        p.DocumentID,
			PageKey:           p.PageKey,
			Slug:              p.Slug,
			Title:             p.Title,
			Collection:        p.Collection,
			UpdatedAt:         p.UpdatedAt,
			OriginalMarkdown:  p.OriginalMarkdown,
			SanitizedMarkdown: p.SanitizedMarkdown,
			Redactions:        redactions,
		})
	}
	c.JSON(http.StatusOK, httpapi.WikiGardenExportResponse{
		Blocked: false,
		Pages:   pages,
	})
}

func parseGardenExportParams(
	documentID, pageKey, collection, linkFormat *string,
	includeFrontmatter, anonymizeContacts *bool,
) (gardenExportParams, error) {
	defaults := wikisync.DefaultGardenExportOptions()
	params := gardenExportParams{
		LinkFormat:         defaults.LinkFormat,
		IncludeFrontmatter: defaults.IncludeFrontmatter,
		AnonymizeContacts:  defaults.AnonymizeContacts,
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
	return params, nil
}

func runWikiGardenExport(
	ctx context.Context,
	store wikiSyncStore,
	ownerActorID string,
	params gardenExportParams,
) (gardenExportOutcome, error) {
	rev, err := store.GetCurrentWikiDocumentRevision(ctx, ownerActorID)
	if err != nil {
		return gardenExportOutcome{}, err
	}
	updatedAt := rev.PublishedAt.UTC()
	if updatedAt.IsZero() {
		updatedAt = time.Now().UTC()
	}
	updatedAtText := updatedAt.Format(time.RFC3339)

	unfiltered := params.DocumentID == "" && params.PageKey == "" && params.Collection == ""
	var matched []document.WikiDocumentPage
	for _, page := range rev.Pages {
		if params.DocumentID != "" && page.DocumentID != params.DocumentID {
			continue
		}
		if params.PageKey != "" && page.PageKey != params.PageKey {
			continue
		}
		collection := wikisync.CollectionFromPageKey(page.PageKey)
		if params.Collection != "" && !strings.EqualFold(collection, params.Collection) {
			continue
		}
		if unfiltered && isPrivateGardenPage(page.PageKey, collection) {
			continue
		}
		matched = append(matched, page)
	}
	if len(matched) == 0 && (params.DocumentID != "" || params.PageKey != "") {
		return gardenExportOutcome{}, document.ErrNotFound
	}

	var allFindings []wikisync.SecretFinding
	pages := make([]gardenExportPageData, 0, len(matched))
	var totalBytes int64
	opts := wikisync.GardenExportOptions{
		LinkFormat:         params.LinkFormat,
		IncludeFrontmatter: params.IncludeFrontmatter,
		AnonymizeContacts:  params.AnonymizeContacts,
	}

	for _, page := range matched {
		rawMarkdown, readErr := readWikiPageMarkdown(ctx, store, ownerActorID, rev.ID, page, &totalBytes)
		if readErr != nil {
			return gardenExportOutcome{}, readErr
		}
		collection := wikisync.CollectionFromPageKey(page.PageKey)
		title := deriveWikiPageTitle(page.PageKey, rawMarkdown)
		res := wikisync.SanitizeForGarden(wikisync.GardenExportInput{
			DocumentID: page.DocumentID,
			PageKey:    page.PageKey,
			Title:      title,
			Collection: collection,
			UpdatedAt:  updatedAtText,
			Markdown:   rawMarkdown,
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
				DocumentID:        page.DocumentID,
				PageKey:           page.PageKey,
				Slug:              res.Slug,
				Title:             safeTitle,
				Collection:        collection,
				UpdatedAt:         updatedAt,
				OriginalMarkdown:  rawMarkdown,
				SanitizedMarkdown: res.SanitizedMarkdown,
				Redactions:        res.Redactions,
			})
		}
	}

	if len(allFindings) > 0 {
		// Fail closed: emit zero sanitized pages when any page contains a secret finding.
		return gardenExportOutcome{
			Blocked:  true,
			Findings: allFindings,
		}, nil
	}
	return gardenExportOutcome{
		Blocked: false,
		Pages:   pages,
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

func isPrivateGardenPage(pageKey, collection string) bool {
	if pageKey == "index.md" || strings.HasSuffix(pageKey, "/index.md") {
		return true
	}
	switch strings.ToLower(strings.TrimSpace(collection)) {
	case "contacts", "clients", "sessions", "timeline", "daily", "private":
		return true
	default:
		return false
	}
}

func fallbackPageKeyLabel(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "invalid-page-key"
	}
	return truncateRunes(trimmed, 255)
}

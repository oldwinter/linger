package app

import (
	"errors"
	"net/http"

	"github.com/gin-gonic/gin"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

// getPersonalWikiDevSourcePolicy returns the persisted or default developer
// source whitelist policy for the signed-in Human's Personal Wiki.
func (a *App) getPersonalWikiDevSourcePolicy(c *gin.Context) {
	policy, err := a.documents.GetWikiDevSourcePolicy(
		c.Request.Context(),
		currentPrincipal(c).Session.AccountID,
		c.Param("tenantId"),
	)
	if a.writePersonalWikiError(c, "get Personal Wiki dev source policy", err) {
		return
	}
	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusOK, wikiDevSourcePolicyModel(policy))
}

// putPersonalWikiDevSourcePolicy saves the signed-in Human's developer source
// whitelist policy for Personal Wiki ingestion.
func (a *App) putPersonalWikiDevSourcePolicy(c *gin.Context) {
	var request httpapi.UpdateWikiDevSourcePolicyRequest
	if err := decodeStrictJSON(
		http.MaxBytesReader(c.Writer, c.Request.Body, document.MaxWikiDevSourcePolicyBodyBytes),
		&request,
		"request body must contain one JSON object",
	); err != nil {
		var maxBytesErr *http.MaxBytesError
		if errors.As(err, &maxBytesErr) {
			a.writeError(c, http.StatusRequestEntityTooLarge, "PAYLOAD_TOO_LARGE", "Wiki dev source policy exceeds maximum allowed size")
			return
		}
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Wiki dev source policy request is invalid")
		return
	}
	if request.MaxContentBytes < document.MinWikiDevSourceContentBytes ||
		request.MaxContentBytes > document.MaxWikiDevSourceContentBytes ||
		request.MinProseBytes < 0 ||
		request.MinProseBytes > document.MaxWikiDevSourceMinProseBytes {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Wiki dev source policy bounds are out of range")
		return
	}
	enabled := make([]document.WikiDevSourceKind, len(request.EnabledKinds))
	for i, kind := range request.EnabledKinds {
		enabled[i] = document.WikiDevSourceKind(kind)
	}
	policy, err := a.documents.PutWikiDevSourcePolicy(
		c.Request.Context(),
		currentPrincipal(c).Session.AccountID,
		c.Param("tenantId"),
		document.UpdateWikiDevSourcePolicyInput{
			EnabledKinds:            enabled,
			AllowedGitHubRepos:      request.AllowedGithubRepos,
			AllowedWebDomains:       request.AllowedWebDomains,
			BlockedExtensions:       request.BlockedExtensions,
			MaxContentBytes:         int32(request.MaxContentBytes),
			MinProseBytes:           int32(request.MinProseBytes),
			RequireFinalizedReports: request.RequireFinalizedReports,
		},
	)
	if a.writePersonalWikiError(c, "put Personal Wiki dev source policy", err) {
		return
	}
	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusOK, wikiDevSourcePolicyModel(policy))
}

// ingestPersonalWikiDevSource evaluates a developer/creator source against the
// owner's whitelist policy and ingests admitted Markdown into the Wiki.
func (a *App) ingestPersonalWikiDevSource(c *gin.Context) {
	var request httpapi.IngestWikiDevSourceRequest
	if err := decodeStrictJSON(
		http.MaxBytesReader(c.Writer, c.Request.Body, document.MaxWikiDevSourceBodyBytes+64<<10),
		&request,
		"request body must contain one JSON object",
	); err != nil {
		var maxBytesErr *http.MaxBytesError
		if errors.As(err, &maxBytesErr) {
			a.writeError(c, http.StatusRequestEntityTooLarge, "PAYLOAD_TOO_LARGE", "Wiki dev source payload exceeds maximum allowed size")
			return
		}
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Wiki dev source ingestion request is invalid")
		return
	}
	input := document.IngestWikiDevSourceInput{
		Kind:      document.WikiDevSourceKind(request.Kind),
		Title:     request.Title,
		Content:   request.Content,
		Finalized: request.Finalized,
	}
	if request.SourceId != nil {
		input.SourceID = *request.SourceId
	}
	if request.Filename != nil {
		input.Filename = *request.Filename
	}
	if request.SourceUrl != nil {
		input.SourceURL = *request.SourceUrl
	}
	if request.Author != nil {
		input.Author = *request.Author
	}
	if request.ProjectSlug != nil {
		input.ProjectSlug = *request.ProjectSlug
	}
	if request.GithubRepo != nil {
		input.GitHubRepo = *request.GithubRepo
	}
	if request.GithubNumber != nil {
		input.GitHubNumber = *request.GithubNumber
	}
	if request.GithubState != nil {
		input.GitHubState = *request.GithubState
	}
	if request.Labels != nil {
		input.Labels = *request.Labels
	}
	result, err := a.documents.IngestWikiDevSource(
		c.Request.Context(),
		currentPrincipal(c).Session.AccountID,
		c.Param("tenantId"),
		input,
	)
	if errors.Is(err, document.ErrObjectStoreUnavailable) {
		a.writeError(c, http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "Wiki source storage is temporarily unavailable")
		return
	}
	if a.writePersonalWikiError(c, "ingest Personal Wiki dev source", err) {
		return
	}
	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusOK, wikiDevSourceIngestResponseModel(result))
}

func wikiDevSourcePolicyModel(policy document.WikiDevSourcePolicy) httpapi.WikiDevSourcePolicy {
	kinds := make([]httpapi.WikiDevSourceKind, 0, len(policy.EnabledKinds))
	for _, kind := range policy.EnabledKinds {
		kinds = append(kinds, httpapi.WikiDevSourceKind(kind))
	}
	return httpapi.WikiDevSourcePolicy{
		TenantId:                policy.TenantID,
		OwnerActorId:            policy.OwnerActorID,
		EnabledKinds:            kinds,
		AllowedGithubRepos:      policy.AllowedGitHubRepos,
		AllowedWebDomains:       policy.AllowedWebDomains,
		BlockedExtensions:       policy.BlockedExtensions,
		MaxContentBytes:         int(policy.MaxContentBytes),
		MinProseBytes:           int(policy.MinProseBytes),
		RequireFinalizedReports: policy.RequireFinalizedReports,
		UpdatedAt:               policy.UpdatedAt,
	}
}

func wikiDevSourceIngestResponseModel(result document.IngestWikiDevSourceResult) httpapi.IngestWikiDevSourceResponse {
	model := httpapi.IngestWikiDevSourceResponse{
		Outcome:   httpapi.WikiDevSourceIngestOutcome(result.Outcome),
		SourceKey: result.SourceKey,
	}
	if result.RejectionReason != "" {
		reason := httpapi.WikiDevSourceRejectionReason(result.RejectionReason)
		model.RejectionReason = &reason
	}
	if result.DocumentID != "" {
		id := result.DocumentID
		model.DocumentId = &id
	}
	if result.VersionID != "" {
		id := result.VersionID
		model.VersionId = &id
	}
	if result.WikiID != "" {
		id := result.WikiID
		model.WikiId = &id
	}
	return model
}

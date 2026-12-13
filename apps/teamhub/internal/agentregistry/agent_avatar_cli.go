package agentregistry

import (
	"context"
	"net/http"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	api "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
)

// ListSponsorAgentAvatars returns every active Agent owned by the calling
// Agent's Sponsor (both Another Me and General Agents) with its resolved avatar
// key, primary color, custom image status, and the curated mascot catalog.
func (s *Service) ListSponsorAgentAvatars(
	ctx context.Context,
	authorizer agentauth.Authorizer,
	token string,
) (api.AgentListAgentAvatarsResponse, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return api.AgentListAgentAvatarsResponse{}, err
	}
	defer tx.Rollback(ctx)
	auth, err := authorizer.AuthorizeInTx(ctx, tx, token, "list_agent_avatars")
	if err != nil {
		return api.AgentListAgentAvatarsResponse{}, err
	}
	rows, err := store.New(tx).ListSponsorAgentAvatars(ctx, store.ListSponsorAgentAvatarsParams{
		TenantID:       auth.TenantID,
		SponsorActorID: auth.SponsorActorID,
	})
	if err != nil {
		return api.AgentListAgentAvatarsResponse{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return api.AgentListAgentAvatarsResponse{}, err
	}
	agents := make([]api.AgentAvatarSummary, 0, len(rows))
	for _, row := range rows {
		agents = append(agents, ResolveAgentAvatarSummary(
			auth.TenantID,
			row.ActorID,
			row.Name,
			row.AgentType,
			row.AvatarKey,
			row.AvatarUpdatedAt,
		))
	}
	return api.AgentListAgentAvatarsResponse{
		Agents:           agents,
		AvailableFigures: CanonicalAvatarFigureOptions(),
	}, nil
}

// UpdateSponsorAgentAvatar replaces the avatar figure, uploaded custom image,
// or primary brand color of the calling Agent or any active Agent owned by the
// same Sponsor (Another Me or General). Updates apply immediately without
// interrupting running tasks and notify Web, Desktop, and Mobile clients.
func (s *Service) UpdateSponsorAgentAvatar(
	ctx context.Context,
	authorizer agentauth.Authorizer,
	token string,
	request api.AgentUpdateAgentAvatarRequest,
) (AgentChange, error) {
	if !AgentInvocationPattern.MatchString(request.InvocationId) {
		return AgentChange{}, ErrAgentAvatarInvalid
	}
	isReset := request.Reset != nil && *request.Reset
	if !isReset && request.AvatarKey == nil && request.Figure == nil && request.Color == nil && request.AvatarImage == nil {
		return AgentChange{}, ErrAgentAvatarInvalid
	}

	// Validate and optimize any uploaded image outside the DB transaction so
	// CPU-bound image decoding/resizing never holds row locks.
	var normalizedImage *string
	var dominantHex string
	if !isReset && request.AvatarImage != nil {
		imgData, domHex, err := NormalizeUploadedAgentAvatarImage(*request.AvatarImage)
		if err != nil {
			return AgentChange{}, err
		}
		normalizedImage = &imgData
		dominantHex = domHex
	}

	var explicitColor string
	if !isReset && request.Color != nil {
		hex, ok := NormalizeAvatarColor(*request.Color)
		if !ok {
			return AgentChange{}, ErrAgentAvatarInvalid
		}
		explicitColor = hex
	}

	var explicitFigure string
	var figureDefaultColor string
	if !isReset && request.Figure != nil {
		fig := strings.TrimSpace(*request.Figure)
		defHex, ok := DefaultColorForAgentFigure(fig)
		if !ok {
			return AgentChange{}, ErrAgentAvatarInvalid
		}
		explicitFigure = fig
		figureDefaultColor = defHex
	}

	if !isReset && request.AvatarKey != nil {
		if _, _, _, ok := ParseCanonicalAgentAvatarKey(*request.AvatarKey); !ok {
			return AgentChange{}, ErrAgentAvatarInvalid
		}
	}

	caller, err := authorizer.Authorize(ctx, token, "update_agent_avatar")
	if err != nil {
		return AgentChange{}, err
	}
	targetID := caller.AgentActorID
	if request.ActorId != nil && strings.TrimSpace(*request.ActorId) != "" {
		targetID = strings.TrimSpace(*request.ActorId)
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return AgentChange{}, err
	}
	defer tx.Rollback(ctx)
	queries := store.New(tx)
	if err := lockAgentProfileTarget(ctx, queries, caller.TenantID, targetID); err != nil {
		return AgentChange{}, err
	}
	auth, err := authorizer.AuthorizeInTx(ctx, tx, token, "update_agent_avatar")
	if err == nil && (auth.TenantID != caller.TenantID || auth.AgentActorID != caller.AgentActorID) {
		err = agentauth.ErrCredentialInvalid
	}
	if err != nil {
		return AgentChange{}, err
	}
	accountID, err := sponsorAccountID(ctx, queries, auth)
	if err != nil {
		return AgentChange{}, err
	}
	target, err := lockSponsorAnyAgent(ctx, queries, auth.TenantID, auth.SponsorActorID, targetID)
	if err != nil {
		return AgentChange{}, err
	}

	operation := "updateAgentAvatar:" + auth.TenantID + ":" + auth.AgentActorID
	key := idempotency.AccountKey(accountID, operation, request.InvocationId)
	requestHash := idempotency.HashRequest(struct {
		ActorID     string
		Reset       bool
		AvatarKey   *string
		Figure      *string
		Color       *string
		AutoColor   bool
		AvatarImage *string
	}{
		ActorID:     targetID,
		Reset:       isReset,
		AvatarKey:   request.AvatarKey,
		Figure:      request.Figure,
		Color:       request.Color,
		AutoColor:   request.AutoColor != nil && *request.AutoColor,
		AvatarImage: normalizedImage,
	})
	if err := idempotency.Lock(ctx, tx, key); err != nil {
		return AgentChange{}, err
	}
	record, found, err := idempotency.Lookup(ctx, tx, key, requestHash)
	if err != nil {
		return AgentChange{}, err
	}
	if found {
		return AgentChange{Auth: auth, Status: record.Status, Body: record.Body}, nil
	}

	currentVersions, err := AgentAvatarImageVersions(ctx, queries, auth.TenantID, []string{targetID})
	if err != nil {
		return AgentChange{}, err
	}
	var currentUpdatedAt pgtype.Timestamptz
	if _, hasImg := currentVersions[targetID]; hasImg {
		currentUpdatedAt = pgtype.Timestamptz{Valid: true}
	}
	currentSummary := ResolveAgentAvatarSummary(
		auth.TenantID,
		targetID,
		target.name,
		target.registration.AgentType,
		target.registration.AvatarKey,
		currentUpdatedAt,
	)

	if isReset {
		if err := queries.ResetAgentRegistrationAvatar(ctx, store.ResetAgentRegistrationAvatarParams{
			ActorID:  targetID,
			TenantID: auth.TenantID,
		}); err != nil {
			return AgentChange{}, err
		}
	} else {
		nextKey, nextImageAction, err := computeNextAgentAvatarMutation(
			currentSummary,
			request,
			explicitFigure,
			figureDefaultColor,
			explicitColor,
			dominantHex,
			normalizedImage,
		)
		if err != nil {
			return AgentChange{}, err
		}
		if err := queries.UpdateAgentRegistrationAvatarKey(ctx, store.UpdateAgentRegistrationAvatarKeyParams{
			AvatarKey: nextKey,
			ActorID:   targetID,
			TenantID:  auth.TenantID,
		}); err != nil {
			return AgentChange{}, err
		}
		switch {
		case nextImageAction.clear:
			if err := queries.DeleteAgentAvatarImage(ctx, store.DeleteAgentAvatarImageParams{
				ActorID:  targetID,
				TenantID: auth.TenantID,
			}); err != nil {
				return AgentChange{}, err
			}
		case nextImageAction.upsert != "":
			if err := queries.UpsertAgentAvatarImage(ctx, store.UpsertAgentAvatarImageParams{
				ActorID:     targetID,
				TenantID:    auth.TenantID,
				AvatarImage: nextImageAction.upsert,
			}); err != nil {
				return AgentChange{}, err
			}
		}
	}

	updatedRow, err := queries.GetAgentRegistrationByActor(ctx, store.GetAgentRegistrationByActorParams{
		ActorID:  targetID,
		TenantID: auth.TenantID,
	})
	if err != nil {
		return AgentChange{}, err
	}
	updatedVersions, err := queries.ListAgentAvatarImageVersions(ctx, store.ListAgentAvatarImageVersionsParams{
		TenantID: auth.TenantID,
		ActorIds: []string{targetID},
	})
	if err != nil {
		return AgentChange{}, err
	}
	var updatedAt pgtype.Timestamptz
	for _, row := range updatedVersions {
		if row.ActorID == targetID {
			updatedAt = row.UpdatedAt
			break
		}
	}

	summary := ResolveAgentAvatarSummary(
		auth.TenantID,
		targetID,
		target.name,
		updatedRow.AgentType,
		updatedRow.AvatarKey,
		updatedAt,
	)

	if err := createTenantDirectoryDeliveries(ctx, queries, auth.TenantID); err != nil {
		return AgentChange{}, err
	}
	body := mustJSON(api.AgentUpdateAgentAvatarResponse{
		Status: api.AgentAvatarUpdateApplied,
		Agent:  summary,
	})
	if err := idempotency.Save(ctx, tx, key, requestHash, idempotency.Record{
		ResourceID: targetID,
		Status:     http.StatusOK,
		Body:       body,
	}); err != nil {
		return AgentChange{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return AgentChange{}, err
	}
	return AgentChange{Auth: auth, Status: http.StatusOK, Body: body}, nil
}

type avatarImageMutation struct {
	clear  bool
	upsert string
}

func computeNextAgentAvatarMutation(
	current api.AgentAvatarSummary,
	request api.AgentUpdateAgentAvatarRequest,
	explicitFigure string,
	figureDefaultColor string,
	explicitColor string,
	dominantHex string,
	normalizedImage *string,
) (string, avatarImageMutation, error) {
	currentHex := strings.TrimPrefix(current.Color, "#")
	autoColor := request.AutoColor != nil && *request.AutoColor

	// Case 1: Uploading a new custom image.
	if normalizedImage != nil && *normalizedImage != "" {
		chosenHex := currentHex
		if request.AvatarKey != nil {
			if _, _, keyHex, ok := ParseCanonicalAgentAvatarKey(*request.AvatarKey); ok {
				chosenHex = keyHex
			}
		}
		if explicitColor != "" {
			chosenHex = explicitColor
		} else if autoColor && dominantHex != "" {
			chosenHex = dominantHex
		}
		return "image:" + chosenHex, avatarImageMutation{upsert: *normalizedImage}, nil
	}

	// Case 2: Clearing the custom uploaded image (empty string).
	clearingImage := normalizedImage != nil && *normalizedImage == ""

	// Case 3: Selecting a curated figure.
	if explicitFigure != "" {
		chosenHex := figureDefaultColor
		if explicitColor != "" {
			chosenHex = explicitColor
		}
		return "figure:" + explicitFigure + ":" + chosenHex, avatarImageMutation{clear: current.HasAvatarImage || clearingImage}, nil
	}

	// Case 4: Setting an explicit avatar_key.
	if request.AvatarKey != nil {
		kind, fig, keyHex, ok := ParseCanonicalAgentAvatarKey(*request.AvatarKey)
		if !ok {
			return "", avatarImageMutation{}, ErrAgentAvatarInvalid
		}
		chosenHex := keyHex
		if explicitColor != "" {
			chosenHex = explicitColor
		}
		if kind == api.AgentAvatarKindImage {
			if clearingImage {
				return "figure:" + current.Figure + ":" + chosenHex, avatarImageMutation{clear: true}, nil
			}
			if !current.HasAvatarImage {
				return "", avatarImageMutation{}, ErrAgentAvatarInvalid
			}
			return "image:" + chosenHex, avatarImageMutation{}, nil
		}
		return "figure:" + fig + ":" + chosenHex, avatarImageMutation{clear: current.HasAvatarImage || clearingImage}, nil
	}

	// Case 5: Clearing image without specifying figure or avatar_key -> fall back to agent's mascot on chosen/current color.
	if clearingImage {
		chosenHex := currentHex
		if explicitColor != "" {
			chosenHex = explicitColor
		}
		return "figure:" + current.Figure + ":" + chosenHex, avatarImageMutation{clear: true}, nil
	}

	// Case 6: Recoloring only (preserving custom image if currently active, else keeping current figure).
	if explicitColor != "" {
		if current.Kind == api.AgentAvatarKindImage && current.HasAvatarImage {
			return "image:" + explicitColor, avatarImageMutation{}, nil
		}
		return "figure:" + current.Figure + ":" + explicitColor, avatarImageMutation{}, nil
	}

	return "", avatarImageMutation{}, ErrAgentAvatarInvalid
}

// lockSponsorAnyAgent locks any active Agent (Another Me or General) owned by
// the caller's Sponsor so visual-only updates like avatar replacement work for
// every Agent the Sponsor owns.
func lockSponsorAnyAgent(
	ctx context.Context,
	queries *store.Queries,
	tenantID, sponsorActorID, actorID string,
) (sponsorAgent, error) {
	row, err := queries.GetAgentRegistrationForUpdate(ctx, store.GetAgentRegistrationForUpdateParams{
		ActorID:  actorID,
		TenantID: tenantID,
	})
	if err != nil {
		return sponsorAgent{}, err
	}
	if row.Status == "revoked" {
		return sponsorAgent{}, pgx.ErrNoRows
	}
	if row.Status != "active" || (row.AgentType != "general" && row.AgentType != "anotherme") || row.CreatedByActorID != sponsorActorID {
		return sponsorAgent{}, collaboration.ErrAgentSponsorRequired
	}
	actor, err := queries.GetActor(ctx, store.GetActorParams{ID: actorID, TenantID: tenantID})
	if err != nil {
		return sponsorAgent{}, err
	}
	return sponsorAgent{registration: row, name: actor.DisplayName}, nil
}

package app

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentsendmessage"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/juryverdict"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const (
	agentJuryMaxTopicRunes   = 500
	agentJuryMaxContextRunes = 16000
	agentJuryMaxRounds       = 3
	agentJuryMaxResponseSize = 4 << 20
)

func isMagiPresetID(id string) bool {
	switch id {
	case "magi_melchior", "magi_balthasar", "magi_casper":
		return true
	default:
		return false
	}
}

type agentJuryMessageSender func(
	ctx context.Context,
	contextToken string,
	input agentsendmessage.Input,
) (agentsendmessage.Result, error)

var sendAgentJuryVerdictMessage = func(a *App) agentJuryMessageSender {
	if a.agentSendMessages == nil {
		return nil
	}
	return a.agentSendMessages.Send
}

func (a *App) getAgentLocalArenaGuard(c *gin.Context) {
	auth, ok := a.authorizeCliFacadeAction(c, "jury_guard")
	if !ok {
		return
	}
	if _, err := a.resolveAgentOwnedComputer(c.Request.Context(), auth, true); err != nil {
		a.writeCliComputerResolveError(c, err)
		return
	}

	statusCode, bodyBytes, err := a.callNodeServicesLocalArena(
		c.Request.Context(),
		http.MethodGet,
		"/internal/v1/local-arena/guard",
		nil,
		localAiControlTimeout,
	)
	if err != nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Local Arena memory guard is temporarily unavailable")
		return
	}
	if statusCode < 200 || statusCode >= 300 {
		a.writeAgentLocalArenaUpstreamError(c, statusCode, bodyBytes)
		return
	}

	var guard teamhubagentapi.JuryMemoryGuardStatus
	if err := json.Unmarshal(bodyBytes, &guard); err != nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Local Arena memory guard returned an unreadable response")
		return
	}
	c.Header("Cache-Control", "no-store")
	c.Header("X-Content-Type-Options", "nosniff")
	c.JSON(http.StatusOK, guard)
}

func (a *App) runAgentLocalArenaDebate(c *gin.Context) {
	auth, ok := a.authorizeCliFacadeAction(c, "jury_run")
	if !ok {
		return
	}
	if _, err := a.resolveAgentOwnedComputer(c.Request.Context(), auth, true); err != nil {
		a.writeCliComputerResolveError(c, err)
		return
	}

	var req teamhubagentapi.AgentLocalArenaDebateRequest
	body := http.MaxBytesReader(c.Writer, c.Request.Body, juryverdict.MaxRequestBytes)
	if err := decodeStrictJSON(body, &req, "request body must contain one JSON object"); err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			a.writeAgentAPIError(c, http.StatusRequestEntityTooLarge, teamhubagentapi.AgentApiErrorCodePayloadTooLarge, "Debate request exceeds maximum allowed size")
			return
		}
		if key := agentExecutionClaimFromDecodeError(err); key != "" {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Agent commands cannot supply execution authority: "+key)
			return
		}
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Local Arena debate request is invalid")
		return
	}

	upstreamPayload, errMsg := buildAgentLocalArenaDebatePayload(req)
	if errMsg != "" {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, errMsg)
		return
	}

	statusCode, bodyBytes, err := a.callNodeServicesLocalArena(
		c.Request.Context(),
		http.MethodPost,
		"/internal/v1/local-arena/debates",
		upstreamPayload,
		localAiProxyTimeout,
	)
	if err != nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Local Arena debate runtime is temporarily unavailable")
		return
	}
	if statusCode < 200 || statusCode >= 300 {
		a.writeAgentLocalArenaUpstreamError(c, statusCode, bodyBytes)
		return
	}

	includeTranscript := req.IncludeTranscript != nil && *req.IncludeTranscript
	resp, err := decodeAgentLocalArenaDebateResponse(bodyBytes, includeTranscript)
	if err != nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Local Arena debate returned an unreadable response")
		return
	}

	c.Header("Cache-Control", "no-store")
	c.Header("X-Content-Type-Options", "nosniff")
	c.JSON(http.StatusOK, resp)
}

func (a *App) postAgentRoomJuryVerdict(c *gin.Context) {
	auth, ok := a.authorizeCliFacadeAction(c, "jury_post_verdict")
	if !ok {
		return
	}
	token, ok := strictAgentBearer(c)
	if !ok {
		a.writeAgentAPIError(c, http.StatusUnauthorized, teamhubagentapi.AgentApiErrorCodeAgentCredentialInvalid, "Agent credential is invalid or expired")
		return
	}

	var req teamhubagentapi.AgentPostRoomJuryVerdictRequest
	body := http.MaxBytesReader(c.Writer, c.Request.Body, juryverdict.MaxRequestBytes)
	if err := decodeStrictJSON(body, &req, "request body must contain one JSON object"); err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			a.writeAgentAPIError(c, http.StatusRequestEntityTooLarge, teamhubagentapi.AgentApiErrorCodePayloadTooLarge, "Jury verdict payload exceeds maximum allowed size")
			return
		}
		if key := agentExecutionClaimFromDecodeError(err); key != "" {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Agent commands cannot supply execution authority: "+key)
			return
		}
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Jury verdict request body is invalid")
		return
	}

	opKey := strings.TrimSpace(c.GetHeader("X-TeamHub-Operation-Id"))
	if opKey == "" {
		opKey = strings.TrimSpace(c.GetHeader("Idempotency-Key"))
	}
	if opKey == "" && req.OperationId != nil {
		opKey = strings.TrimSpace(*req.OperationId)
	}
	if opKey == "" || !agentRunIDPattern.MatchString(opKey) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "A valid X-TeamHub-Operation-Id, Idempotency-Key, or operation_id is required")
		return
	}

	targetRoomID := strings.TrimSpace(auth.RoomID)
	if req.RoomId != nil && strings.TrimSpace(*req.RoomId) != "" {
		targetRoomID = strings.TrimSpace(*req.RoomId)
	}
	if targetRoomID == "" {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "A target Room Context or room_id is required")
		return
	}
	if !agentauth.AllowsRoomTarget(auth, targetRoomID) {
		a.writeAgentAPIError(c, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden, "Agent is not authorized to post jury verdicts to this Room")
		return
	}

	format := teamhubagentapi.RoomJuryVerdictFormat("html_card")
	if req.Format != nil {
		switch string(*req.Format) {
		case "html_card", "text_summary":
			format = *req.Format
		default:
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "format must be html_card or text_summary")
			return
		}
	}

	pubCard, err := convertAgentVerdictCardToPublic(req.VerdictCard)
	if err != nil {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Jury verdict card payload is invalid")
		return
	}
	validatedCard, err := juryverdict.Validate(pubCard)
	if err != nil {
		if errors.Is(err, juryverdict.ErrSensitiveVerdict) {
			a.writeAgentAPIError(c, http.StatusUnprocessableEntity, teamhubagentapi.AgentApiErrorCodeSensitiveVerdictBlocked, "Verdict payload contains potential secrets and was blocked")
			return
		}
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, err.Error())
		return
	}

	plainSummary := juryverdict.RenderPlainSummary(validatedCard)
	segments := []agentsendmessage.PreparedSegment{
		{Type: "text", Content: plainSummary},
	}
	if string(format) == "html_card" {
		renderedHTML, renderErr := juryverdict.RenderCollapsedHTMLCard(validatedCard)
		if renderErr != nil {
			a.writeAgentAPIError(c, http.StatusInternalServerError, teamhubagentapi.AgentApiErrorCodeInternalError, "Failed to render jury verdict card")
			return
		}
		segments = append(segments, agentsendmessage.PreparedSegment{
			Type:    "fragment",
			Title:   agentJuryFragmentTitle(validatedCard),
			Content: renderedHTML,
		})
	}

	sender := sendAgentJuryVerdictMessage(a)
	if sender == nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Agent message delivery service is unavailable")
		return
	}

	targetInboxID := "room:" + targetRoomID
	digest := sha256.Sum256([]byte("agent_jury_verdict:" + targetRoomID + "\x00" + opKey))
	invocationID := "agent-invocation-sha256:" + hex.EncodeToString(digest[:])
	sendResult, err := sender(c.Request.Context(), token, agentsendmessage.Input{
		SourceInboxIDs: []string{},
		InvocationID:   invocationID,
		InboxID:        targetInboxID,
		Atomic: &agentsendmessage.AtomicInput{
			Segments: segments,
			Uploads:  []agentsendmessage.PreparedUpload{},
		},
	})
	if err != nil {
		a.writeAgentJurySendError(c, err)
		return
	}

	validatedAgentCard, err := convertPublicVerdictCardToAgent(validatedCard)
	if err != nil {
		a.writeAgentAPIError(c, http.StatusInternalServerError, teamhubagentapi.AgentApiErrorCodeInternalError, "Failed to encode validated jury verdict card")
		return
	}

	status := http.StatusCreated
	if sendResult.Replay {
		status = http.StatusOK
		c.Header("Idempotent-Replay", "true")
	}
	inboxID := sendResult.InboxID
	if inboxID == "" {
		inboxID = targetInboxID
	}
	c.Header("Cache-Control", "no-store")
	c.Header("X-Content-Type-Options", "nosniff")
	c.JSON(status, teamhubagentapi.AgentPostRoomJuryVerdictResponse{
		Accepted:         sendResult.Accepted,
		RoomId:           targetRoomID,
		InboxId:          inboxID,
		MessageId:        sendResult.MessageID,
		Format:           format,
		VerdictCard:      validatedAgentCard,
		DuplicateRequest: sendResult.Replay,
	})
}

func (a *App) writeAgentJurySendError(c *gin.Context, err error) {
	switch {
	case errors.Is(err, agentsendmessage.ErrInvalid), errors.Is(err, agentauth.ErrInvalid):
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Jury verdict message request is invalid")
	case errors.Is(err, agentauth.ErrCredentialInvalid):
		a.writeAgentAPIError(c, http.StatusUnauthorized, teamhubagentapi.AgentApiErrorCodeAgentCredentialInvalid, "Agent credential is invalid or expired")
	case errors.Is(err, agentsendmessage.ErrForbidden), errors.Is(err, agentauth.ErrForbidden):
		a.writeAgentAPIError(c, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden, agentForbiddenMessage(err, "Posting jury verdict cards is not allowed for this Room or Agent"))
	case errors.Is(err, agentsendmessage.ErrInboxUnavailable):
		a.writeAgentAPIError(c, http.StatusNotFound, teamhubagentapi.AgentApiErrorCodeNotFound, "Target Room was not found or is unavailable")
	case errors.Is(err, agentsendmessage.ErrIdempotencyConflict):
		a.writeAgentAPIError(c, http.StatusConflict, teamhubagentapi.AgentApiErrorCodeIdempotencyConflict, "Operation ID was already used with a different jury verdict")
	case a.writeDuplicateMessageError(c, err):
		return
	case errors.Is(err, agentsendmessage.ErrUnavailable):
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Agent message delivery service is temporarily unavailable")
	default:
		if a.logger != nil {
			a.logger.Error("post Agent jury verdict", "request_id", c.GetString("request_id"), "error_type", fmt.Sprintf("%T", err))
		}
		a.writeAgentAPIError(c, http.StatusInternalServerError, teamhubagentapi.AgentApiErrorCodeInternalError, "Could not commit jury verdict card to Room")
	}
}

func (a *App) callNodeServicesLocalArena(
	ctx context.Context,
	method string,
	upstreamPath string,
	payload any,
	timeout time.Duration,
) (int, []byte, error) {
	baseURL := strings.TrimRight(strings.TrimSpace(a.cfg.NodeServicesURL), "/")
	token := strings.TrimSpace(a.cfg.NodeServicesInternalToken)
	if baseURL == "" || token == "" {
		return 0, nil, errors.New("node services not configured")
	}
	var bodyReader io.Reader
	if payload != nil {
		encoded, err := json.Marshal(payload)
		if err != nil {
			return 0, nil, err
		}
		bodyReader = bytes.NewReader(encoded)
	}
	reqCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, method, baseURL+upstreamPath, bodyReader)
	if err != nil {
		return 0, nil, err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Accept", "application/json")
	if payload != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	client := newLocalAiHTTPClient(timeout)
	resp, err := client.Do(req)
	if err != nil {
		return 0, nil, err
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, agentJuryMaxResponseSize+1))
	if err != nil {
		return 0, nil, err
	}
	if len(raw) > agentJuryMaxResponseSize {
		return 0, nil, errors.New("node services response exceeds maximum allowed size")
	}
	return resp.StatusCode, raw, nil
}

func (a *App) writeAgentLocalArenaUpstreamError(c *gin.Context, statusCode int, bodyBytes []byte) {
	var upstream struct {
		Error struct {
			Code string `json:"code"`
		} `json:"error"`
	}
	_ = json.Unmarshal(bodyBytes, &upstream)
	code := strings.ToLower(strings.TrimSpace(upstream.Error.Code))

	switch {
	case statusCode == http.StatusConflict || code == "multi_local_model_blocked":
		a.writeAgentAPIError(c, http.StatusConflict, teamhubagentapi.AgentApiErrorCodeMultiLocalModelBlocked, "24 GB unified-memory guard allows at most 1 distinct local model per debate")
	case statusCode == http.StatusTooManyRequests || code == "jury_busy":
		a.writeAgentAPIError(c, http.StatusTooManyRequests, teamhubagentapi.AgentApiErrorCodeJuryBusy, "Another local jury debate is already active under the 24 GB memory guard")
	case statusCode == http.StatusRequestEntityTooLarge || code == "payload_too_large":
		a.writeAgentAPIError(c, http.StatusRequestEntityTooLarge, teamhubagentapi.AgentApiErrorCodePayloadTooLarge, "Debate request exceeds maximum allowed size")
	case statusCode == http.StatusServiceUnavailable || code == "cloud_caller_unavailable" || code == "service_shutting_down":
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Local Arena debate runtime is temporarily unavailable")
	case statusCode >= 400 && statusCode < 500:
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Local Arena debate parameters were rejected")
	default:
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Local Arena debate runtime failed")
	}
}

func buildAgentLocalArenaDebatePayload(req teamhubagentapi.AgentLocalArenaDebateRequest) (map[string]any, string) {
	topic := strings.TrimSpace(req.Topic)
	if topic == "" || utf8.RuneCountInString(topic) > agentJuryMaxTopicRunes {
		return nil, "topic must be between 1 and 500 characters"
	}
	rounds := 1
	if req.Rounds != nil {
		if *req.Rounds < 1 || *req.Rounds > agentJuryMaxRounds {
			return nil, "rounds must be between 1 and 3"
		}
		rounds = *req.Rounds
	}

	payload := map[string]any{
		"topic":  topic,
		"rounds": rounds,
	}

	if req.Context != nil {
		if utf8.RuneCountInString(*req.Context) > agentJuryMaxContextRunes {
			return nil, "context exceeds maximum allowed length of 16000 characters"
		}
		if strings.TrimSpace(*req.Context) != "" {
			payload["context"] = *req.Context
		}
	}

	hasPresetPack := req.PresetPack != nil && strings.TrimSpace(string(*req.PresetPack)) != ""
	hasPersonas := req.Personas != nil && len(*req.Personas) > 0
	if !hasPresetPack && !hasPersonas {
		return nil, "either preset_pack or 2 to 8 personas must be provided"
	}

	magiMode := false
	if hasPresetPack {
		pack := strings.TrimSpace(string(*req.PresetPack))
		if pack != string(teamhubagentapi.AgentLocalArenaPresetPackMagiReadingClub) {
			return nil, "preset_pack must be magi_reading_club"
		}
		if hasPersonas {
			return nil, "personas cannot be combined with preset_pack magi_reading_club"
		}
		magiMode = true
		payload["presetPack"] = pack
		modelID := "local-default"
		if req.ModelId != nil && strings.TrimSpace(*req.ModelId) != "" {
			modelID = strings.TrimSpace(*req.ModelId)
		}
		if len(modelID) > 200 {
			return nil, "model_id exceeds maximum length of 200 characters"
		}
		payload["modelId"] = modelID
	}

	if hasPersonas {
		personas := *req.Personas
		if len(personas) < 2 || len(personas) > 8 {
			return nil, "personas must contain between 2 and 8 participants"
		}
		translated := make([]map[string]any, 0, len(personas))
		hasCloudPersona := false
		for _, p := range personas {
			modelID := strings.TrimSpace(p.ModelId)
			if modelID == "" || len(modelID) > 200 {
				return nil, "each persona requires a valid model_id"
			}
			entry := map[string]any{"modelId": modelID}
			presetID := ""
			if p.PresetId != nil && strings.TrimSpace(string(*p.PresetId)) != "" {
				presetID = strings.TrimSpace(string(*p.PresetId))
				entry["presetId"] = presetID
			}
			customID := ""
			if p.Id != nil && strings.TrimSpace(*p.Id) != "" {
				customID = strings.TrimSpace(*p.Id)
				entry["id"] = customID
			}
			if isMagiPresetID(presetID) {
				magiMode = true
				if p.SystemPrompt != nil && strings.TrimSpace(*p.SystemPrompt) != "" {
					return nil, "MAGI Reading Club sage personas do not allow custom system_prompt overrides"
				}
			} else if isMagiPresetID(customID) {
				return nil, "custom personas cannot use reserved MAGI Reading Club sage IDs"
			}
			if p.Name != nil && strings.TrimSpace(*p.Name) != "" {
				entry["name"] = strings.TrimSpace(*p.Name)
			}
			if p.RoleLabel != nil && strings.TrimSpace(*p.RoleLabel) != "" {
				entry["roleLabel"] = strings.TrimSpace(*p.RoleLabel)
			}
			if p.SystemPrompt != nil && strings.TrimSpace(*p.SystemPrompt) != "" {
				entry["systemPrompt"] = strings.TrimSpace(*p.SystemPrompt)
			}
			if p.Provider != nil {
				provider := strings.TrimSpace(string(*p.Provider))
				if provider != "local" && provider != "cloud" {
					return nil, "persona provider must be local or cloud"
				}
				if provider == "cloud" {
					hasCloudPersona = true
				}
				entry["provider"] = provider
			}
			if p.FocusTags != nil && len(*p.FocusTags) > 0 {
				entry["focusTags"] = *p.FocusTags
			}
			translated = append(translated, entry)
		}
		if magiMode && hasCloudPersona {
			return nil, "MAGI Reading Club is strictly local-only and rejects cloud personas"
		}
		payload["personas"] = translated
	}

	if req.ModeratorModelId != nil && strings.TrimSpace(*req.ModeratorModelId) != "" {
		modModel := strings.TrimSpace(*req.ModeratorModelId)
		if len(modModel) > 200 {
			return nil, "moderator_model_id exceeds maximum length of 200 characters"
		}
		payload["moderatorModelId"] = modModel
	}
	if req.ModeratorProvider != nil {
		provider := strings.TrimSpace(string(*req.ModeratorProvider))
		if provider != "local" && provider != "cloud" {
			return nil, "moderator_provider must be local or cloud"
		}
		if magiMode && provider == "cloud" {
			return nil, "MAGI Reading Club is strictly local-only and rejects cloud moderator_provider"
		}
		payload["moderatorProvider"] = provider
	}

	return payload, ""
}

type nodeLocalArenaDebateTurn struct {
	TurnID           string    `json:"turnId"`
	Round            int       `json:"round"`
	PersonaID        string    `json:"personaId"`
	PersonaName      string    `json:"personaName"`
	RoleLabel        string    `json:"roleLabel"`
	ModelID          string    `json:"modelId"`
	Content          string    `json:"content"`
	PromptTokens     int       `json:"promptTokens"`
	CompletionTokens int       `json:"completionTokens"`
	LatencyMs        float64   `json:"latencyMs"`
	CreatedAt        time.Time `json:"createdAt"`
}

type nodeLocalArenaDebateRound struct {
	RoundNumber int                        `json:"roundNumber"`
	Turns       []nodeLocalArenaDebateTurn `json:"turns"`
}

type nodeLocalArenaDebateResponse struct {
	DebateID         string                          `json:"debateId"`
	Topic            string                          `json:"topic"`
	ModeratorModelID string                          `json:"moderatorModelId"`
	RequestedRounds  int                             `json:"requestedRounds"`
	CompletedRounds  int                             `json:"completedRounds"`
	TotalTokens      int                             `json:"totalTokens"`
	BudgetExhausted  bool                            `json:"budgetExhausted"`
	VerdictCard      teamhubagentapi.JuryVerdictCard `json:"verdict_card"`
	Rounds           []nodeLocalArenaDebateRound     `json:"rounds"`
}

func decodeAgentLocalArenaDebateResponse(raw []byte, includeTranscript bool) (teamhubagentapi.AgentLocalArenaDebateResponse, error) {
	var upstream nodeLocalArenaDebateResponse
	if err := json.Unmarshal(raw, &upstream); err != nil {
		return teamhubagentapi.AgentLocalArenaDebateResponse{}, err
	}
	if strings.TrimSpace(upstream.DebateID) == "" || upstream.VerdictCard.SchemaVersion != juryverdict.SchemaVersion {
		return teamhubagentapi.AgentLocalArenaDebateResponse{}, errors.New("missing debate_id or verdict_card")
	}

	normalizedVerdict := normalizeAgentVerdictCard(upstream.VerdictCard)
	resp := teamhubagentapi.AgentLocalArenaDebateResponse{
		DebateId:         upstream.DebateID,
		Topic:            upstream.Topic,
		ModeratorModelId: upstream.ModeratorModelID,
		RequestedRounds:  upstream.RequestedRounds,
		CompletedRounds:  upstream.CompletedRounds,
		TotalTokens:      upstream.TotalTokens,
		BudgetExhausted:  upstream.BudgetExhausted,
		VerdictCard:      normalizedVerdict,
	}
	if includeTranscript {
		rounds := make([]teamhubagentapi.AgentLocalArenaDebateRound, 0, len(upstream.Rounds))
		for _, r := range upstream.Rounds {
			turns := make([]teamhubagentapi.AgentLocalArenaDebateTurn, 0, len(r.Turns))
			for _, t := range r.Turns {
				latency := int(t.LatencyMs)
				if latency < 0 {
					latency = 0
				}
				turns = append(turns, teamhubagentapi.AgentLocalArenaDebateTurn{
					TurnId:           t.TurnID,
					Round:            t.Round,
					PersonaId:        t.PersonaID,
					PersonaName:      t.PersonaName,
					RoleLabel:        t.RoleLabel,
					ModelId:          t.ModelID,
					Content:          t.Content,
					PromptTokens:     t.PromptTokens,
					CompletionTokens: t.CompletionTokens,
					LatencyMs:        latency,
					CreatedAt:        t.CreatedAt,
				})
			}
			rounds = append(rounds, teamhubagentapi.AgentLocalArenaDebateRound{
				RoundNumber: r.RoundNumber,
				Turns:       turns,
			})
		}
		resp.Rounds = &rounds
	}
	return resp, nil
}

func convertAgentVerdictCardToPublic(card teamhubagentapi.JuryVerdictCard) (httpapi.JuryVerdictCard, error) {
	encoded, err := json.Marshal(card)
	if err != nil {
		return httpapi.JuryVerdictCard{}, err
	}
	var pub httpapi.JuryVerdictCard
	if err := json.Unmarshal(encoded, &pub); err != nil {
		return httpapi.JuryVerdictCard{}, err
	}
	return pub, nil
}

func clipVerdictRunes(s string, maxRunes int) string {
	trimmed := strings.TrimSpace(s)
	runes := []rune(trimmed)
	if len(runes) <= maxRunes {
		return trimmed
	}
	if maxRunes <= 1 {
		return string(runes[:maxRunes])
	}
	return strings.TrimSpace(string(runes[:maxRunes-1])) + "…"
}

func normalizeAgentVerdictCard(card teamhubagentapi.JuryVerdictCard) teamhubagentapi.JuryVerdictCard {
	card.DebateId = clipVerdictRunes(card.DebateId, 128)
	card.Topic = clipVerdictRunes(card.Topic, 500)
	card.Summary = clipVerdictRunes(card.Summary, 2000)
	if card.RoundsCompleted < 1 {
		card.RoundsCompleted = 1
	} else if card.RoundsCompleted > 12 {
		card.RoundsCompleted = 12
	}
	if len(card.Jurors) > juryverdict.MaxJurors {
		card.Jurors = card.Jurors[:juryverdict.MaxJurors]
	}
	for i := range card.Jurors {
		card.Jurors[i].PersonaId = clipVerdictRunes(card.Jurors[i].PersonaId, 128)
		card.Jurors[i].Name = clipVerdictRunes(card.Jurors[i].Name, 120)
		card.Jurors[i].RoleLabel = clipVerdictRunes(card.Jurors[i].RoleLabel, 120)
		card.Jurors[i].ModelId = clipVerdictRunes(card.Jurors[i].ModelId, 200)
		card.Jurors[i].Headline = clipVerdictRunes(card.Jurors[i].Headline, 320)
	}
	if len(card.Consensus) > juryverdict.MaxListItems {
		card.Consensus = card.Consensus[:juryverdict.MaxListItems]
	}
	for i := range card.Consensus {
		card.Consensus[i] = clipVerdictRunes(card.Consensus[i], 400)
	}
	if len(card.RecommendedNextSteps) > juryverdict.MaxListItems {
		card.RecommendedNextSteps = card.RecommendedNextSteps[:juryverdict.MaxListItems]
	}
	for i := range card.RecommendedNextSteps {
		card.RecommendedNextSteps[i] = clipVerdictRunes(card.RecommendedNextSteps[i], 400)
	}
	if len(card.Divergences) > juryverdict.MaxListItems {
		card.Divergences = card.Divergences[:juryverdict.MaxListItems]
	}
	for i := range card.Divergences {
		card.Divergences[i].Topic = clipVerdictRunes(card.Divergences[i].Topic, 240)
		if len(card.Divergences[i].Positions) > juryverdict.MaxJurors {
			card.Divergences[i].Positions = card.Divergences[i].Positions[:juryverdict.MaxJurors]
		}
		for k := range card.Divergences[i].Positions {
			card.Divergences[i].Positions[k].PersonaId = clipVerdictRunes(card.Divergences[i].Positions[k].PersonaId, 128)
			card.Divergences[i].Positions[k].Stance = clipVerdictRunes(card.Divergences[i].Positions[k].Stance, 320)
		}
	}
	return card
}

func convertPublicVerdictCardToAgent(card httpapi.JuryVerdictCard) (teamhubagentapi.JuryVerdictCard, error) {
	encoded, err := json.Marshal(card)
	if err != nil {
		return teamhubagentapi.JuryVerdictCard{}, err
	}
	var out teamhubagentapi.JuryVerdictCard
	if err := json.Unmarshal(encoded, &out); err != nil {
		return teamhubagentapi.JuryVerdictCard{}, err
	}
	return out, nil
}

func agentJuryFragmentTitle(card httpapi.JuryVerdictCard) string {
	prefix := "Jury Verdict: "
	if juryverdict.IsMagiReadingVerdict(card) {
		prefix = "MAGI Reading Verdict: "
	}
	topic := strings.Join(strings.Fields(strings.ReplaceAll(strings.ReplaceAll(card.Topic, "\r", " "), "\n", " ")), " ")
	title := strings.TrimSpace(prefix + topic)
	runes := []rune(title)
	if len(runes) > 120 {
		title = strings.TrimSpace(string(runes[:119])) + "…"
	}
	if title == "" {
		return "Jury Verdict Card"
	}
	return title
}

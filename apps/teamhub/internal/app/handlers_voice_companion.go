package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/lookaround"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/needsyouinbox"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomcreation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/workitem"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const (
	voiceCompanionMaxAwayRecap       = 8
	voiceCompanionMaxFollowUps       = 8
	voiceCompanionMaxHighlights      = 8
	voiceCompanionMaxPocketNotes     = 10
	voiceCompanionMaxCalendarEvents  = 8
	voiceCompanionBargeInAudioBudget = 5 * time.Second
	voiceCompanionBargeInAckEN       = "Got it. Handed to Another Me. Picking back up."
	voiceCompanionBargeInAckZH       = "\u6536\u5230\uff0c\u5df2\u7ecf\u4ea4\u7ed9 Another Me \u53bb\u529e\uff0c\u56de\u6267\u53d1\u5728\u5bf9\u8bdd\u91cc\u4e86\u3002\u54b1\u4eec\u63a5\u7740\u5f80\u4e0b\u542c\u3002"
)

var (
	errVoiceCompanionAnotherMeUnavailable = errors.New("another me room is not ready yet")
	errVoiceCompanionServiceUnavailable   = errors.New("collaboration service is unavailable")

	voiceCompanionUnixPathPattern    = regexp.MustCompile(`/(?:Users|home|var|tmp|opt|etc|private|Applications|Library)(?:/[^\s,;'"()\[\]]+)+`)
	voiceCompanionWindowsPathPattern = regexp.MustCompile(`\b[A-Za-z]:\\[^\s,;'"()\[\]]+`)
	voiceCompanionSpacePattern       = regexp.MustCompile(`\s+`)

	voiceCompanionNow = func() time.Time {
		return time.Now().UTC()
	}

	loadVoiceCompanionBriefingSources = defaultLoadVoiceCompanionBriefingSources
	resolveVoiceCompanionBargeInRoom  = defaultResolveVoiceCompanionBargeInRoom
	commitVoiceCompanionBargeInMsg    = defaultCommitVoiceCompanionBargeInMsg
)

type voiceCompanionLookAroundHighlight struct {
	AgentName  string
	Suggestion httpapi.AgentLookAroundSuggestion
}

type voiceCompanionBriefingSources struct {
	Rooms           []httpapi.RoomListItem
	Activity        httpapi.TenantRoomActivity
	WorkItems       []workitem.Item
	NeedsYou        needsyouinbox.Inbox
	LookAroundItems []voiceCompanionLookAroundHighlight
	PocketNotes     []httpapi.PocketNote
	TrackingItems   []reminder.TrackingItem
}

type voiceCompanionBargeInCommit struct {
	MessageID string
	RunID     *string
}

func (a *App) getVoiceCompanionBriefingContext(c *gin.Context) {
	session := currentPrincipal(c).Session
	if session.AccountID == "" || session.HumanActorID == "" {
		a.writeError(c, http.StatusUnauthorized, "UNAUTHENTICATED", "Active session is required")
		return
	}
	tenantID := c.Param("tenantId")
	humanActorID, ok := a.spaceHuman(c, tenantID)
	if !ok {
		return
	}

	now := voiceCompanionNow().UTC()
	sources := loadVoiceCompanionBriefingSources(
		c.Request.Context(),
		a,
		session.AccountID,
		tenantID,
		humanActorID,
	)

	awayRecap := buildBriefingAwayRecap(sources, humanActorID, now)
	calendarEvents := buildBriefingCalendarEvents(sources.TrackingItems, now)
	meetingFollowUps := buildBriefingFollowUps(sources.NeedsYou, sources.WorkItems, humanActorID)
	pocketNotes := buildBriefingPocketNotes(sources.PocketNotes, now)
	highlights := buildBriefingHighlights(sources.LookAroundItems)

	resp := httpapi.VoiceCompanionBriefingContextResponse{
		DateLabel:        now.Format("2006-01-02"),
		ListenerName:     optionalNonEmptyString(strings.TrimSpace(session.HumanDisplayName)),
		AwayRecap:        awayRecap,
		CalendarEvents:   calendarEvents,
		MeetingFollowUps: meetingFollowUps,
		PocketNotes:      pocketNotes,
		Highlights:       highlights,
		Counts: httpapi.VoiceCompanionBriefingContextCounts{
			AwayRecap:        len(awayRecap),
			CalendarEvents:   len(calendarEvents),
			MeetingFollowUps: len(meetingFollowUps),
			PocketNotes:      len(pocketNotes),
			Highlights:       len(highlights),
		},
	}

	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, resp)
}

func (a *App) submitVoiceCompanionBargeIn(c *gin.Context) {
	session := currentPrincipal(c).Session
	if session.AccountID == "" || session.HumanActorID == "" {
		a.writeError(c, http.StatusUnauthorized, "UNAUTHENTICATED", "Active session is required")
		return
	}
	tenantID := c.Param("tenantId")
	if _, ok := a.spaceHuman(c, tenantID); !ok {
		return
	}

	var req httpapi.VoiceCompanionBargeInRequest
	if decodeJSON(c, &req) != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Barge-in request payload is invalid")
		return
	}

	bargeIn, validationErr := validateVoiceBargeInPayload(req.BriefingId, req.ChapterTitle, req.Utterance, req.TargetActorId)
	if validationErr != "" {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", validationErr)
		return
	}
	briefingID, chapterTitle, utterance, targetActorID := bargeIn.briefingID, bargeIn.chapterTitle, bargeIn.utterance, bargeIn.targetActorID

	ctx := c.Request.Context()
	roomID, err := resolveVoiceCompanionBargeInRoom(ctx, a, session.AccountID, tenantID, targetActorID)
	switch {
	case errors.Is(err, errVoiceCompanionAnotherMeUnavailable), errors.Is(err, errVoiceCompanionServiceUnavailable):
		a.writeError(c, http.StatusServiceUnavailable, "ANOTHER_ME_UNAVAILABLE", "Target voice handoff room is not ready yet")
		return
	case errors.Is(err, pgx.ErrNoRows):
		a.writeError(c, http.StatusNotFound, "NOT_FOUND", "Target agent or workspace was not found")
		return
	case errors.Is(err, roomcreation.ErrDirectRoomDeleting), errors.Is(err, roomcreation.ErrInvalid):
		a.writeError(c, http.StatusForbidden, "FORBIDDEN", "Cannot route barge-in handoff to the requested agent")
		return
	case err != nil:
		a.internalError(c, "resolve voice companion barge-in room", err)
		return
	}

	rawMessage := fmt.Sprintf("[Voice Briefing \u00b7 %s] %s", chapterTitle, utterance)
	idempotencyKey := strings.TrimSpace(c.GetHeader("Idempotency-Key"))
	if !idempotencyKeyPattern.MatchString(idempotencyKey) {
		idempotencyKey = idgen.New("barge_in")
	}

	commit, err := commitVoiceCompanionBargeInMsg(ctx, a, session.AccountID, roomID, rawMessage, idempotencyKey)
	switch {
	case errors.Is(err, collaboration.ErrRoomParticipationLeft):
		a.writeError(c, http.StatusForbidden, "ROOM_LEFT", "Rejoin this Room before sending messages.")
		return
	case errors.Is(err, collaboration.ErrRoomArchived):
		a.writeError(c, http.StatusConflict, "ROOM_ARCHIVED", "Restore this Room before sending messages.")
		return
	case errors.Is(err, pgx.ErrNoRows):
		a.writeError(c, http.StatusNotFound, "ROOM_NOT_FOUND", "Target room was not found")
		return
	case errors.Is(err, collaboration.ErrDirectRoomPeerInactive), errors.Is(err, errVoiceCompanionServiceUnavailable):
		a.writeError(c, http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "Target agent is currently unavailable")
		return
	case errors.Is(err, idempotency.ErrConflict):
		a.writeError(c, http.StatusBadRequest, "IDEMPOTENCY_KEY_REUSED", "Idempotency key was used with different input")
		return
	case err != nil:
		a.internalError(c, "commit voice companion barge-in message", err)
		return
	}

	locale, ackText := selectBargeInAcknowledgement(utterance)
	resp := httpapi.VoiceCompanionBargeInResponse{
		RoomId:              roomID,
		MessageId:           commit.MessageID,
		RunId:               commit.RunID,
		AcknowledgementText: ackText,
	}

	if req.IncludeAudio != nil && *req.IncludeAudio &&
		strings.TrimSpace(a.cfg.NodeServicesURL) != "" &&
		strings.TrimSpace(a.cfg.NodeServicesInternalToken) != "" {
		hostOwner, ownerErr := a.isLocalAiLabHostOwner(c)
		if ownerErr != nil {
			if !errors.Is(ownerErr, errLocalAiHostOwnerUnavailable) && !errors.Is(ownerErr, pgx.ErrNoRows) && a.logger != nil {
				a.logger.Warn("voice_companion.barge_in_host_owner_check_failed", "briefing_id", briefingID, "error", ownerErr)
			}
		} else if hostOwner {
			audioPayload, audioErr := a.fetchNodeServicesJSON(
				ctx,
				http.MethodPost,
				"/v1/voice-companion/dj/speak",
				map[string]any{
					"event_kind": "briefing_ack",
					"summary":    ackText,
					"locale":     locale,
				},
				voiceCompanionBargeInAudioBudget,
			)
			if audioErr != nil {
				if a.logger != nil {
					a.logger.Warn("voice_companion.barge_in_audio_unavailable", "briefing_id", briefingID, "error", audioErr)
				}
			} else if audioBase64, ok := audioPayload["audio_base64"].(string); ok && strings.TrimSpace(audioBase64) != "" {
				encoded := strings.TrimSpace(audioBase64)
				contentType := "audio/wav"
				if ct, ok := audioPayload["content_type"].(string); ok && strings.TrimSpace(ct) != "" {
					contentType = strings.TrimSpace(ct)
				}
				resp.AcknowledgementAudioBase64 = &encoded
				resp.ContentType = &contentType
			}
		}
	}

	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, resp)
}

type voiceCompanionBriefingFetchers struct {
	listRooms       func(ctx context.Context, accountID, tenantID string) ([]httpapi.RoomListItem, error)
	roomActivity    func(ctx context.Context, accountID, tenantID string) (httpapi.TenantRoomActivity, error)
	listWorkItems   func(ctx context.Context, accountID, tenantID string) ([]workitem.Item, error)
	getNeedsYou     func(ctx context.Context, accountID, tenantID string) (needsyouinbox.Inbox, error)
	listLookAround  func(ctx context.Context, accountID, tenantID string, limit int) ([]lookaround.HumanOpenSuggestion, error)
	listPocketNotes func(ctx context.Context, tenantID, humanActorID string) ([]httpapi.PocketNote, error)
	listTracking    func(ctx context.Context, tenantID, humanActorID string) ([]reminder.TrackingItem, error)
}

func defaultVoiceCompanionBriefingFetchers(a *App) voiceCompanionBriefingFetchers {
	var fetchers voiceCompanionBriefingFetchers
	if a == nil {
		return fetchers
	}
	if a.collaboration != nil {
		fetchers.listRooms = func(ctx context.Context, accountID, tenantID string) ([]httpapi.RoomListItem, error) {
			page, err := a.collaboration.ListRooms(ctx, accountID, tenantID, collaboration.Page{Limit: 30})
			if err != nil {
				return nil, err
			}
			return page.Items, nil
		}
		fetchers.roomActivity = func(ctx context.Context, accountID, tenantID string) (httpapi.TenantRoomActivity, error) {
			return a.collaboration.TenantRoomActivity(ctx, accountID, tenantID)
		}
	}
	if a.workItems != nil {
		fetchers.listWorkItems = func(ctx context.Context, accountID, tenantID string) ([]workitem.Item, error) {
			page, err := a.workItems.ListForHuman(ctx, accountID, tenantID, workitem.ListFilter{Limit: 25})
			if err != nil {
				return nil, err
			}
			return page.Items, nil
		}
	}
	if a.needsYouInbox != nil {
		fetchers.getNeedsYou = func(ctx context.Context, accountID, tenantID string) (needsyouinbox.Inbox, error) {
			return a.needsYouInbox.GetInbox(ctx, accountID, tenantID, false, 20)
		}
	}
	if a.lookAround != nil {
		fetchers.listLookAround = func(ctx context.Context, accountID, tenantID string, limit int) ([]lookaround.HumanOpenSuggestion, error) {
			return a.lookAround.ListOpenSuggestionsForHuman(ctx, accountID, tenantID, limit)
		}
	}
	if a.voice != nil {
		fetchers.listPocketNotes = func(ctx context.Context, tenantID, humanActorID string) ([]httpapi.PocketNote, error) {
			page, err := a.voice.ListPocketNotes(ctx, tenantID, humanActorID, pgtype.Date{}, 14)
			if err != nil {
				return nil, err
			}
			return page.Items, nil
		}
	}
	if a.tracking != nil {
		fetchers.listTracking = func(ctx context.Context, tenantID, humanActorID string) ([]reminder.TrackingItem, error) {
			page, err := a.tracking.List(ctx, reminder.TrackingOwner{TenantID: tenantID, ActorID: humanActorID}, "", 20, false)
			if err != nil {
				return nil, err
			}
			return page.Items, nil
		}
	}
	return fetchers
}

func defaultLoadVoiceCompanionBriefingSources(
	ctx context.Context,
	a *App,
	accountID, tenantID, humanActorID string,
) voiceCompanionBriefingSources {
	return loadVoiceCompanionBriefingSourcesWithFetchers(
		ctx,
		a,
		accountID,
		tenantID,
		humanActorID,
		defaultVoiceCompanionBriefingFetchers(a),
	)
}

func loadVoiceCompanionBriefingSourcesWithFetchers(
	ctx context.Context,
	a *App,
	accountID, tenantID, humanActorID string,
	fetchers voiceCompanionBriefingFetchers,
) voiceCompanionBriefingSources {
	var sources voiceCompanionBriefingSources
	var wg sync.WaitGroup
	spawn := func(fn func()) {
		wg.Add(1)
		go func() {
			defer wg.Done()
			fn()
		}()
	}

	if fetchers.listRooms != nil {
		spawn(func() {
			if items, err := fetchers.listRooms(ctx, accountID, tenantID); err == nil {
				sources.Rooms = items
			} else if a != nil && a.logger != nil {
				a.logger.Warn("voice_companion.briefing_context_rooms_failed", "tenant_id", tenantID, "error", err)
			}
		})
	}

	if fetchers.roomActivity != nil {
		spawn(func() {
			if activity, err := fetchers.roomActivity(ctx, accountID, tenantID); err == nil {
				sources.Activity = activity
			} else if a != nil && a.logger != nil {
				a.logger.Warn("voice_companion.briefing_context_activity_failed", "tenant_id", tenantID, "error", err)
			}
		})
	}

	if fetchers.listWorkItems != nil {
		spawn(func() {
			if items, err := fetchers.listWorkItems(ctx, accountID, tenantID); err == nil {
				sources.WorkItems = items
			} else if a != nil && a.logger != nil {
				a.logger.Warn("voice_companion.briefing_context_work_items_failed", "tenant_id", tenantID, "error", err)
			}
		})
	}

	if fetchers.getNeedsYou != nil {
		spawn(func() {
			if inbox, err := fetchers.getNeedsYou(ctx, accountID, tenantID); err == nil {
				sources.NeedsYou = inbox
			} else if a != nil && a.logger != nil {
				a.logger.Warn("voice_companion.briefing_context_needs_you_failed", "tenant_id", tenantID, "error", err)
			}
		})
	}

	if fetchers.listLookAround != nil {
		spawn(func() {
			if items, err := fetchers.listLookAround(ctx, accountID, tenantID, voiceCompanionMaxHighlights*2); err == nil {
				highlights := make([]voiceCompanionLookAroundHighlight, 0, len(items))
				for _, item := range items {
					highlights = append(highlights, voiceCompanionLookAroundHighlight{
						AgentName:  nonEmptyOrDefault(strings.TrimSpace(item.AgentDisplayName), "Look Around"),
						Suggestion: item.Suggestion,
					})
				}
				sources.LookAroundItems = highlights
			} else if a != nil && a.logger != nil {
				a.logger.Warn("voice_companion.briefing_context_look_around_failed", "tenant_id", tenantID, "error", err)
			}
		})
	}

	if fetchers.listPocketNotes != nil {
		spawn(func() {
			if items, err := fetchers.listPocketNotes(ctx, tenantID, humanActorID); err == nil {
				sources.PocketNotes = items
			} else if a != nil && a.logger != nil {
				a.logger.Warn("voice_companion.briefing_context_pocket_notes_failed", "tenant_id", tenantID, "error", err)
			}
		})
	}

	if fetchers.listTracking != nil {
		spawn(func() {
			if items, err := fetchers.listTracking(ctx, tenantID, humanActorID); err == nil {
				sources.TrackingItems = items
			} else if a != nil && a.logger != nil {
				a.logger.Warn("voice_companion.briefing_context_tracking_failed", "tenant_id", tenantID, "error", err)
			}
		})
	}

	wg.Wait()
	return sources
}

func defaultResolveVoiceCompanionBargeInRoom(
	ctx context.Context,
	a *App,
	accountID, tenantID, targetActorID string,
) (string, error) {
	if targetActorID != "" {
		if a.collaboration == nil {
			return "", errVoiceCompanionServiceUnavailable
		}
		direct, err := a.collaboration.OpenDirectRoom(ctx, accountID, tenantID, targetActorID)
		if err != nil {
			return "", err
		}
		return direct.Room.Id, nil
	}

	if a.agents == nil {
		return "", errVoiceCompanionAnotherMeUnavailable
	}
	anotherMe, err := a.agents.AnotherMe(ctx, accountID, tenantID)
	if err != nil {
		return "", err
	}
	if anotherMe.RoomId != nil && strings.TrimSpace(*anotherMe.RoomId) != "" {
		return strings.TrimSpace(*anotherMe.RoomId), nil
	}
	if anotherMe.AgentActorId != nil && strings.TrimSpace(*anotherMe.AgentActorId) != "" && a.collaboration != nil {
		direct, openErr := a.collaboration.OpenDirectRoom(ctx, accountID, tenantID, strings.TrimSpace(*anotherMe.AgentActorId))
		if openErr != nil {
			return "", openErr
		}
		return direct.Room.Id, nil
	}
	return "", errVoiceCompanionAnotherMeUnavailable
}

func defaultCommitVoiceCompanionBargeInMsg(
	ctx context.Context,
	a *App,
	accountID, roomID, rawMessage, idempotencyKey string,
) (voiceCompanionBargeInCommit, error) {
	var textSeg httpapi.MessageSegment
	if err := textSeg.FromTextSegment(httpapi.TextSegment{Type: "text", Content: rawMessage}); err != nil {
		return voiceCompanionBargeInCommit{}, err
	}
	msgReq := httpapi.MessageCreateRequest{
		RawMessage: rawMessage,
		Segments:   []httpapi.MessageSegment{textSeg},
	}
	content, err := collaboration.NormalizeMessageCreateRequest(msgReq)
	if err != nil {
		return voiceCompanionBargeInCommit{}, err
	}
	if a.collaboration == nil {
		return voiceCompanionBargeInCommit{}, errVoiceCompanionServiceUnavailable
	}
	result, err := a.collaboration.CreateMessage(ctx, accountID, roomID, msgReq, content, idempotencyKey)
	if err != nil {
		return voiceCompanionBargeInCommit{}, err
	}
	var message httpapi.Message
	if err := json.Unmarshal(result.Body, &message); err != nil {
		return voiceCompanionBargeInCommit{}, err
	}

	var runID *string
	if statuses, statusErr := a.collaboration.RoomRunStatuses(ctx, accountID, roomID); statusErr == nil {
		for _, status := range statuses {
			if status.Status == httpapi.RoomRunStatusStateActive && strings.TrimSpace(status.RunId) != "" {
				id := strings.TrimSpace(status.RunId)
				runID = &id
				break
			}
		}
	}

	return voiceCompanionBargeInCommit{
		MessageID: message.Id,
		RunID:     runID,
	}, nil
}

func buildBriefingAwayRecap(
	sources voiceCompanionBriefingSources,
	humanActorID string,
	now time.Time,
) []httpapi.VoiceCompanionBriefingAwayRecapItem {
	items := make([]httpapi.VoiceCompanionBriefingAwayRecapItem, 0)
	cutoff := now.Add(-24 * time.Hour)

	runningSet := make(map[string]struct{}, len(sources.Activity.RunningRoomIds))
	for _, id := range sources.Activity.RunningRoomIds {
		runningSet[id] = struct{}{}
	}
	failedSet := make(map[string]struct{}, len(sources.Activity.FailedRoomIds))
	for _, id := range sources.Activity.FailedRoomIds {
		failedSet[id] = struct{}{}
	}

	type roomCandidate struct {
		priority int
		updated  time.Time
		item     httpapi.VoiceCompanionBriefingAwayRecapItem
	}
	candidates := make([]roomCandidate, 0)
	for _, room := range sources.Rooms {
		_, isFailed := failedSet[room.Id]
		_, isRunning := runningSet[room.Id]
		hasUnread := room.UnreadMessageCount > 0
		recentNonSelfMsg := room.LatestMessage != nil &&
			room.LatestMessage.CreatedAt.After(cutoff) &&
			room.LatestMessage.Author.Id != humanActorID
		if !hasUnread && !isFailed && !isRunning && !recentNonSelfMsg {
			continue
		}

		roomName := strings.TrimSpace(room.Name)
		if roomName == "" && room.DirectPeer != nil {
			roomName = strings.TrimSpace(room.DirectPeer.DisplayName)
		}
		roomName = truncateBriefingRunes(nonEmptyOrDefault(roomName, "Room"), 240)

		var summary string
		var highlightedBy *string
		if room.LatestMessage != nil && strings.TrimSpace(room.LatestMessage.RawMessage) != "" {
			summary = sanitizeBriefingText(room.LatestMessage.RawMessage, 400)
			highlightedBy = optionalNonEmptyString(truncateBriefingRunes(strings.TrimSpace(room.LatestMessage.Author.DisplayName), 120))
		}
		if summary == "" {
			switch {
			case isFailed:
				summary = "An agent run reported a failure and needs review."
			case isRunning:
				summary = "Work is currently running in this room."
			default:
				summary = "New unread updates are waiting in this room."
			}
		}

		var unreadCount *int
		if room.UnreadMessageCount > 0 {
			count := int(room.UnreadMessageCount)
			unreadCount = &count
		}

		priority := 3
		if isFailed {
			priority = 0
		} else if hasUnread {
			priority = 1
		} else if isRunning {
			priority = 2
		}

		candidates = append(candidates, roomCandidate{
			priority: priority,
			updated:  room.UpdatedAt,
			item: httpapi.VoiceCompanionBriefingAwayRecapItem{
				RoomName:      roomName,
				Summary:       summary,
				UnreadCount:   unreadCount,
				HighlightedBy: highlightedBy,
			},
		})
	}

	sort.SliceStable(candidates, func(i, j int) bool {
		if candidates[i].priority != candidates[j].priority {
			return candidates[i].priority < candidates[j].priority
		}
		return candidates[i].updated.After(candidates[j].updated)
	})

	for _, candidate := range candidates {
		if len(items) >= voiceCompanionMaxAwayRecap {
			break
		}
		items = append(items, candidate.item)
	}

	// Include recently completed overnight WorkItems (last 24h) within the away recap cap.
	for _, wi := range sources.WorkItems {
		if len(items) >= voiceCompanionMaxAwayRecap {
			break
		}
		if wi.State != string(httpapi.WorkItemStateResolved) || wi.UpdatedAt.Before(cutoff) {
			continue
		}
		roomName := "Overnight Tasks"
		if wi.OriginRoomName != nil && strings.TrimSpace(*wi.OriginRoomName) != "" {
			roomName = truncateBriefingRunes(strings.TrimSpace(*wi.OriginRoomName), 240)
		}
		title := sanitizeBriefingText(wi.Title, 280)
		if title == "" {
			continue
		}
		summary := "Completed: " + title
		if wi.Resolution != nil {
			if res := sanitizeBriefingText(*wi.Resolution, 200); res != "" {
				summary = truncateBriefingRunes(summary+" ("+res+")", 450)
			}
		}
		var highlightedBy *string
		if len(wi.Assignees) > 0 && strings.TrimSpace(wi.Assignees[0].Actor.DisplayName) != "" {
			highlightedBy = optionalNonEmptyString(truncateBriefingRunes(strings.TrimSpace(wi.Assignees[0].Actor.DisplayName), 120))
		} else if strings.TrimSpace(wi.UpdatedBy.DisplayName) != "" {
			highlightedBy = optionalNonEmptyString(truncateBriefingRunes(strings.TrimSpace(wi.UpdatedBy.DisplayName), 120))
		}
		items = append(items, httpapi.VoiceCompanionBriefingAwayRecapItem{
			RoomName:      roomName,
			Summary:       summary,
			HighlightedBy: highlightedBy,
		})
	}

	return items
}

func buildBriefingFollowUps(
	inbox needsyouinbox.Inbox,
	workItems []workitem.Item,
	humanActorID string,
) []httpapi.VoiceCompanionBriefingMeetingFollowUp {
	items := make([]httpapi.VoiceCompanionBriefingMeetingFollowUp, 0)
	seenWorkItems := make(map[string]struct{})

	// 1. Pending Needs You decisions.
	for _, decision := range inbox.Decisions {
		if len(items) >= voiceCompanionMaxFollowUps {
			return items
		}
		if decision.Snoozed {
			continue
		}
		var card httpapi.DecisionRequestedMessageCard
		_ = json.Unmarshal(decision.CardJSON, &card)

		action := sanitizeBriefingText(nonEmptyOrDefault(card.Title, card.Intent), 400)
		if action == "" {
			action = "Pending decision awaiting review."
		}
		var dueAt *string
		if card.ExpiresAt != nil {
			formatted := card.ExpiresAt.UTC().Format(time.RFC3339)
			dueAt = &formatted
		}
		status := httpapi.VoiceCompanionBriefingFollowUpStatusPendingDecision
		items = append(items, httpapi.VoiceCompanionBriefingMeetingFollowUp{
			MeetingTitle: truncateBriefingRunes(nonEmptyOrDefault(strings.TrimSpace(decision.RoomName), "Decision Needed"), 240),
			Action:       action,
			Owner:        optionalNonEmptyString(truncateBriefingRunes(strings.TrimSpace(card.Requester.DisplayName), 120)),
			DueAt:        dueAt,
			Status:       &status,
		})
	}

	// 2. Blocked herdr-core terminals (never expose raw local CWD paths).
	for _, term := range inbox.HerdrTerminals {
		if len(items) >= voiceCompanionMaxFollowUps {
			return items
		}
		if term.Snoozed {
			continue
		}
		title := "Blocked Terminal"
		if term.RoomName != nil && strings.TrimSpace(*term.RoomName) != "" {
			title = strings.TrimSpace(*term.RoomName)
		} else if strings.TrimSpace(term.ComputerName) != "" {
			title = strings.TrimSpace(term.ComputerName)
		}
		label := sanitizeBriefingText(nonEmptyOrDefault(term.Title, nonEmptyOrDefault(term.Name, term.App)), 180)
		reason := sanitizeBriefingText(term.BlockReason, 220)
		action := reason
		if label != "" && reason != "" {
			action = label + ": " + reason
		} else if label != "" {
			action = label + " is waiting for input."
		} else if action == "" {
			action = "Terminal session is blocked and waiting for input."
		}
		status := httpapi.VoiceCompanionBriefingFollowUpStatusBlocked
		items = append(items, httpapi.VoiceCompanionBriefingMeetingFollowUp{
			MeetingTitle: truncateBriefingRunes(title, 240),
			Action:       truncateBriefingRunes(action, 400),
			Status:       &status,
		})
	}

	// 3. Waiting WorkItems from Needs You inbox.
	for _, entry := range inbox.WaitingWorkItems {
		if len(items) >= voiceCompanionMaxFollowUps {
			return items
		}
		if entry.Snoozed {
			continue
		}
		seenWorkItems[entry.WorkItem.ID] = struct{}{}
		title := "Work Items"
		if entry.OriginRoomName != nil && strings.TrimSpace(*entry.OriginRoomName) != "" {
			title = strings.TrimSpace(*entry.OriginRoomName)
		}
		action := sanitizeBriefingText(entry.WorkItem.Title, 400)
		if action == "" {
			continue
		}
		status := httpapi.VoiceCompanionBriefingFollowUpStatusOpen
		if entry.NeedsApproval {
			status = httpapi.VoiceCompanionBriefingFollowUpStatusPendingDecision
		} else if entry.WorkItem.WaitReason != nil && strings.TrimSpace(*entry.WorkItem.WaitReason) != "" {
			status = httpapi.VoiceCompanionBriefingFollowUpStatusBlocked
		}
		items = append(items, httpapi.VoiceCompanionBriefingMeetingFollowUp{
			MeetingTitle: truncateBriefingRunes(title, 240),
			Action:       action,
			Owner:        firstWorkItemAssigneeName(entry.WorkItem),
			Status:       &status,
		})
	}

	// 4. Open/waiting assigned WorkItems not already surfaced.
	for _, wi := range workItems {
		if len(items) >= voiceCompanionMaxFollowUps {
			break
		}
		if _, exists := seenWorkItems[wi.ID]; exists {
			continue
		}
		if wi.State == string(httpapi.WorkItemStateResolved) {
			continue
		}
		if !workItemAssignedToActor(wi, humanActorID) && wi.State != string(httpapi.WorkItemStateWaiting) {
			continue
		}
		action := sanitizeBriefingText(wi.Title, 400)
		if action == "" {
			continue
		}
		title := "Work Items"
		if wi.OriginRoomName != nil && strings.TrimSpace(*wi.OriginRoomName) != "" {
			title = strings.TrimSpace(*wi.OriginRoomName)
		}
		status := httpapi.VoiceCompanionBriefingFollowUpStatusOpen
		if wi.State == string(httpapi.WorkItemStateWaiting) {
			status = httpapi.VoiceCompanionBriefingFollowUpStatusBlocked
		}
		items = append(items, httpapi.VoiceCompanionBriefingMeetingFollowUp{
			MeetingTitle: truncateBriefingRunes(title, 240),
			Action:       action,
			Owner:        firstWorkItemAssigneeName(wi),
			Status:       &status,
		})
	}

	return items
}

func buildBriefingHighlights(
	entries []voiceCompanionLookAroundHighlight,
) []httpapi.VoiceCompanionBriefingHighlight {
	items := make([]httpapi.VoiceCompanionBriefingHighlight, 0)
	if len(entries) == 0 {
		return items
	}

	sorted := append([]voiceCompanionLookAroundHighlight(nil), entries...)
	sort.SliceStable(sorted, func(i, j int) bool {
		pi := lookAroundPriorityRank(sorted[i].Suggestion.Priority)
		pj := lookAroundPriorityRank(sorted[j].Suggestion.Priority)
		if pi != pj {
			return pi < pj
		}
		return sorted[i].Suggestion.UpdatedAt.After(sorted[j].Suggestion.UpdatedAt)
	})

	for _, entry := range sorted {
		if len(items) >= voiceCompanionMaxHighlights {
			break
		}
		title := sanitizeBriefingText(entry.Suggestion.Title, 200)
		body := sanitizeBriefingText(entry.Suggestion.Summary, 400)
		summary := title
		if title != "" && body != "" && !strings.EqualFold(title, body) {
			summary = truncateBriefingRunes(title+": "+body, 500)
		} else if summary == "" {
			summary = body
		}
		if summary == "" {
			continue
		}
		importance := httpapi.VoiceCompanionBriefingHighlightImportanceNormal
		if entry.Suggestion.Priority == httpapi.LookAroundSuggestionPriorityHigh ||
			entry.Suggestion.Priority == httpapi.LookAroundSuggestionPriorityUrgent {
			importance = httpapi.VoiceCompanionBriefingHighlightImportanceHigh
		}
		items = append(items, httpapi.VoiceCompanionBriefingHighlight{
			Source:     truncateBriefingRunes(nonEmptyOrDefault(strings.TrimSpace(entry.AgentName), "Look Around"), 240),
			Summary:    summary,
			Importance: &importance,
		})
	}
	return items
}

func buildBriefingPocketNotes(
	notes []httpapi.PocketNote,
	now time.Time,
) []httpapi.VoiceCompanionBriefingPocketNote {
	items := make([]httpapi.VoiceCompanionBriefingPocketNote, 0)
	cutoffDate := now.AddDate(0, 0, -7).Format("2006-01-02")
	for _, note := range notes {
		if len(items) >= voiceCompanionMaxPocketNotes {
			break
		}
		if note.Date != "" && note.Date < cutoffDate {
			continue
		}
		content := sanitizeBriefingText(note.Text, 1000)
		if content == "" {
			continue
		}
		id := "pocket_" + note.Date
		title := "Pocket Note " + note.Date
		createdAt := note.UpdatedAt.UTC().Format(time.RFC3339)
		items = append(items, httpapi.VoiceCompanionBriefingPocketNote{
			Id:        &id,
			Title:     &title,
			Content:   content,
			CreatedAt: &createdAt,
		})
	}
	return items
}

func buildBriefingCalendarEvents(
	trackingItems []reminder.TrackingItem,
	now time.Time,
) []httpapi.VoiceCompanionBriefingCalendarEvent {
	items := make([]httpapi.VoiceCompanionBriefingCalendarEvent, 0)
	horizon := now.AddDate(0, 0, 7)
	for _, entry := range trackingItems {
		if len(items) >= voiceCompanionMaxCalendarEvents {
			break
		}
		if entry.Status != "" && entry.Status != "open" {
			continue
		}
		if entry.Kind != "meeting" && entry.DueAt == nil {
			continue
		}
		if entry.DueAt != nil && entry.DueAt.After(horizon) {
			continue
		}
		title := sanitizeBriefingText(entry.Content, 240)
		if title == "" {
			continue
		}
		startTime := entry.SourceDate
		var notes *string
		if entry.DueAt != nil {
			startTime = entry.DueAt.UTC().Format(time.RFC3339)
			if entry.DueText != nil && strings.TrimSpace(*entry.DueText) != "" {
				notes = optionalNonEmptyString(sanitizeBriefingText(*entry.DueText, 300))
			}
		} else if entry.DueText != nil && strings.TrimSpace(*entry.DueText) != "" {
			startTime = truncateBriefingRunes(strings.TrimSpace(*entry.DueText), 64)
		}
		if startTime == "" {
			startTime = now.Format("2006-01-02")
		}
		items = append(items, httpapi.VoiceCompanionBriefingCalendarEvent{
			Title:     title,
			StartTime: startTime,
			Notes:     notes,
		})
	}
	return items
}

func lookAroundPriorityRank(p httpapi.LookAroundSuggestionPriority) int {
	switch p {
	case httpapi.LookAroundSuggestionPriorityUrgent:
		return 0
	case httpapi.LookAroundSuggestionPriorityHigh:
		return 1
	case httpapi.LookAroundSuggestionPriorityMedium:
		return 2
	default:
		return 3
	}
}

func firstWorkItemAssigneeName(wi workitem.Item) *string {
	if len(wi.Assignees) == 0 {
		return nil
	}
	return optionalNonEmptyString(truncateBriefingRunes(strings.TrimSpace(wi.Assignees[0].Actor.DisplayName), 120))
}

func workItemAssignedToActor(wi workitem.Item, actorID string) bool {
	for _, assignment := range wi.Assignees {
		if assignment.Actor.ID == actorID {
			return true
		}
	}
	return false
}

func selectBargeInAcknowledgement(utterance string) (locale, text string) {
	for _, r := range utterance {
		if unicode.Is(unicode.Han, r) {
			return "zh", voiceCompanionBargeInAckZH
		}
	}
	return "en", voiceCompanionBargeInAckEN
}

func sanitizeBriefingText(raw string, maxRunes int) string {
	cleaned := voiceCompanionUnixPathPattern.ReplaceAllString(raw, " ")
	cleaned = voiceCompanionWindowsPathPattern.ReplaceAllString(cleaned, " ")
	cleaned = voiceCompanionSpacePattern.ReplaceAllString(cleaned, " ")
	cleaned = strings.TrimSpace(cleaned)
	return truncateBriefingRunes(cleaned, maxRunes)
}

func truncateBriefingRunes(raw string, maxRunes int) string {
	if maxRunes <= 0 || utf8.RuneCountInString(raw) <= maxRunes {
		return raw
	}
	runes := []rune(raw)
	return strings.TrimSpace(string(runes[:maxRunes]))
}

func nonEmptyOrDefault(value, fallback string) string {
	if trimmed := strings.TrimSpace(value); trimmed != "" {
		return trimmed
	}
	return fallback
}

type voiceBargeInFields struct {
	briefingID    string
	chapterTitle  string
	utterance     string
	targetActorID string
}

func validateVoiceBargeInPayload(
	rawBriefingID, rawChapterTitle, rawUtterance string,
	rawTargetActorID *string,
) (voiceBargeInFields, string) {
	out := voiceBargeInFields{
		briefingID:   strings.TrimSpace(rawBriefingID),
		chapterTitle: strings.TrimSpace(rawChapterTitle),
		utterance:    strings.TrimSpace(rawUtterance),
	}
	if out.briefingID == "" || len(out.briefingID) > 128 || !utf8.ValidString(out.briefingID) || strings.ContainsRune(out.briefingID, 0) {
		return voiceBargeInFields{}, "briefing_id must be between 1 and 128 valid UTF-8 characters"
	}
	if out.chapterTitle == "" || utf8.RuneCountInString(out.chapterTitle) > 240 || !utf8.ValidString(out.chapterTitle) || strings.ContainsRune(out.chapterTitle, 0) {
		return voiceBargeInFields{}, "chapter_title must be between 1 and 240 valid UTF-8 characters"
	}
	if out.utterance == "" || utf8.RuneCountInString(out.utterance) > 4000 || !utf8.ValidString(out.utterance) || strings.ContainsRune(out.utterance, 0) {
		return voiceBargeInFields{}, "utterance must be between 1 and 4000 valid UTF-8 characters"
	}
	if rawTargetActorID != nil {
		out.targetActorID = strings.TrimSpace(*rawTargetActorID)
		if out.targetActorID == "" || len(out.targetActorID) > 128 || !utf8.ValidString(out.targetActorID) || strings.ContainsRune(out.targetActorID, 0) {
			return voiceBargeInFields{}, "target_actor_id must be valid UTF-8 without NUL bytes"
		}
	}
	return out, ""
}

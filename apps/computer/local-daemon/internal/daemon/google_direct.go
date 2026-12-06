package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"path/filepath"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/googleoauth"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/transport"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

// serviceFeatureGoogleDirect in runner.welcome's service_features advertises
// that the Agent Service supports capability-gated execute:google_direct RPCs.
const serviceFeatureGoogleDirect = "google_direct"

const maxGoogleDirectLastErrorRunes = 500

// resolveGoogleOAuthManager returns explicit when set, or initializes an
// encrypted FileStore aligned with `linger-computer google connect` under the
// data directory containing stateDirectory.
func resolveGoogleOAuthManager(explicit *googleoauth.Manager, stateDirectory string) *googleoauth.Manager {
	if explicit != nil {
		return explicit
	}
	trimmed := strings.TrimSpace(stateDirectory)
	if trimmed == "" {
		return nil
	}
	clean := filepath.Clean(trimmed)
	storeDir := filepath.Join(clean, "google-oauth")
	if filepath.Base(clean) == "state" {
		storeDir = filepath.Join(filepath.Dir(clean), "google-oauth")
	}
	mgr, err := googleoauth.NewManager(googleoauth.NewFileStore(storeDir))
	if err != nil {
		slog.Warn("google_direct.init_failed", "error", err)
		return nil
	}
	return mgr
}

// handleGoogleDirectCommand executes one authorized Direct Google OAuth RPC on
// the owner's Local Computer using locally encrypted OAuth credentials and
// returns a strictly secret-free result plus fresh token health telemetry.
func (d *Daemon) handleGoogleDirectCommand(ctx context.Context, stream transport.Stream, command protocol.Command) error {
	var request wire.CapabilityGoogleDirect
	if err := json.Unmarshal(command.Payload, &request); err != nil {
		return errors.New("invalid google_direct command")
	}
	expiresAt, err := time.Parse(time.RFC3339Nano, request.ExpiresAt)
	if err != nil {
		return errors.New("invalid google_direct command expiry")
	}

	sendFailed := func(code, message string, retryable bool, health *wire.GoogleDirectTokenHealth) error {
		frame := wire.CapabilityGoogleDirectFailed{
			ProtocolVersion: request.ProtocolVersion,
			CommandID:       request.CommandID,
			RunnerID:        request.RunnerID,
			TenantID:        request.TenantID,
			OwnerActorID:    request.OwnerActorID,
			ConnectionEpoch: request.ConnectionEpoch,
			ExpiresAt:       request.ExpiresAt,
			Type:            wire.TypeExecuted,
			Kind:            wire.KindGoogleDirect,
			Action:          request.Action,
			Outcome:         wire.OutcomeFailed,
			Error: wire.AgentRunnerError{
				Code:      code,
				Message:   message,
				Retryable: retryable,
			},
			TokenHealth: health,
		}
		payload, marshalErr := json.Marshal(frame)
		if marshalErr != nil {
			return marshalErr
		}
		return stream.Send(ctx, protocol.Event{
			Type:            protocol.EventCapabilityGoogleDirectFailed,
			ProtocolVersion: command.ProtocolVersion,
			CommandID:       command.CommandID,
			RunnerID:        command.RunnerID,
			TenantID:        request.TenantID,
			OwnerActorID:    request.OwnerActorID,
			ConnectionEpoch: command.ConnectionEpoch,
			SentAt:          d.now().UTC(),
			Payload:         payload,
		})
	}

	now := d.now()
	switch {
	case request.RunnerID != d.computerID || !d.ownedBy(request.TenantID, request.OwnerActorID):
		return sendFailed("GOOGLE_DIRECT_FORBIDDEN", "This Computer does not belong to the owner.", false, nil)
	case !expiresAt.After(now):
		return sendFailed("GOOGLE_DIRECT_EXPIRED", "The Direct Google OAuth command expired; try again.", true, nil)
	case d.googleOAuth == nil:
		return sendFailed("GOOGLE_DIRECT_UNSUPPORTED", "Direct Google OAuth is not initialized on this Computer.", false, nil)
	}

	callCtx, cancel := context.WithTimeout(ctx, expiresAt.Sub(now))
	defer cancel()

	result, execErr := d.executeGoogleDirectAction(callCtx, request.Action, request.Arguments)
	// Read local token health using a short bounded context detached from
	// callCtx's command deadline so a slow upstream Google API timeout never
	// causes Status() to fail with context.DeadlineExceeded and poison TeamHub
	// with a false Configured:false/error snapshot.
	healthCtx, healthCancel := context.WithTimeout(ctx, 5*time.Second)
	defer healthCancel()
	health, healthOK := d.collectGoogleDirectTokenHealth(healthCtx, execErr)
	if execErr != nil {
		code, message, retryable := classifyGoogleDirectError(execErr)
		slog.Warn("google_direct.action_failed",
			"action", request.Action,
			"code", code,
			"retryable", retryable,
		)
		var healthPtr *wire.GoogleDirectTokenHealth
		if healthOK {
			healthPtr = &health
		}
		return sendFailed(code, message, retryable, healthPtr)
	}

	resultRaw, err := json.Marshal(result)
	if err != nil {
		return sendFailed("GOOGLE_DIRECT_FAILED", "Failed to encode Direct Google OAuth response.", true, &health)
	}

	frame := wire.CapabilityGoogleDirectSucceeded{
		ProtocolVersion: request.ProtocolVersion,
		CommandID:       request.CommandID,
		RunnerID:        request.RunnerID,
		TenantID:        request.TenantID,
		OwnerActorID:    request.OwnerActorID,
		ConnectionEpoch: request.ConnectionEpoch,
		ExpiresAt:       request.ExpiresAt,
		Type:            wire.TypeExecuted,
		Kind:            wire.KindGoogleDirect,
		Action:          request.Action,
		Outcome:         wire.OutcomeSucceeded,
		Result:          resultRaw,
		TokenHealth:     health,
	}
	payload, err := json.Marshal(frame)
	if err != nil {
		return err
	}
	return stream.Send(ctx, protocol.Event{
		Type:            protocol.EventCapabilityGoogleDirectSucceeded,
		ProtocolVersion: command.ProtocolVersion,
		CommandID:       command.CommandID,
		RunnerID:        command.RunnerID,
		TenantID:        request.TenantID,
		OwnerActorID:    request.OwnerActorID,
		ConnectionEpoch: command.ConnectionEpoch,
		SentAt:          d.now().UTC(),
		Payload:         payload,
	})
}

func (d *Daemon) executeGoogleDirectAction(ctx context.Context, action string, rawArgs json.RawMessage) (map[string]any, error) {
	switch action {
	case "status":
		status, err := d.googleOAuth.Status(ctx)
		if err != nil {
			return nil, err
		}
		return googleDirectResultMap(status)

	case "gmail_profile":
		profile, err := googleoauth.NewGmailClient(d.googleOAuth).GetProfile(ctx)
		if err != nil {
			return nil, err
		}
		return googleDirectResultMap(profile)

	case "gmail_list":
		var args struct {
			Query      string   `json:"query"`
			Q          string   `json:"q"`
			LabelIDs   []string `json:"label_ids"`
			MaxResults int      `json:"max_results"`
			PageToken  string   `json:"page_token"`
		}
		if err := decodeOptionalArgs(rawArgs, &args); err != nil {
			return nil, err
		}
		query := strings.TrimSpace(args.Query)
		if query == "" {
			query = strings.TrimSpace(args.Q)
		}
		list, err := googleoauth.NewGmailClient(d.googleOAuth).ListMessages(ctx, googleoauth.ListMessagesOptions{
			Query:      query,
			LabelIDs:   args.LabelIDs,
			MaxResults: args.MaxResults,
			PageToken:  args.PageToken,
		})
		if err != nil {
			return nil, err
		}
		return googleDirectResultMap(list)

	case "gmail_get":
		var args struct {
			MessageID string `json:"message_id"`
			ID        string `json:"id"`
			Format    string `json:"format"`
		}
		if err := decodeOptionalArgs(rawArgs, &args); err != nil {
			return nil, err
		}
		msgID := firstNonEmptyString(args.MessageID, args.ID)
		msg, err := googleoauth.NewGmailClient(d.googleOAuth).GetMessage(ctx, msgID, args.Format)
		if err != nil {
			return nil, err
		}
		return googleDirectResultMap(msg)

	case "gmail_get_draft":
		var args struct {
			DraftID string `json:"draft_id"`
			ID      string `json:"id"`
		}
		if err := decodeOptionalArgs(rawArgs, &args); err != nil {
			return nil, err
		}
		draft, err := googleoauth.NewGmailClient(d.googleOAuth).GetDraft(ctx, firstNonEmptyString(args.DraftID, args.ID))
		if err != nil {
			return nil, err
		}
		return googleDirectResultMap(draft)

	case "gmail_create_draft":
		input, err := decodeGmailDraftArgs(rawArgs)
		if err != nil {
			return nil, err
		}
		draft, err := googleoauth.NewGmailClient(d.googleOAuth).CreateDraft(ctx, input)
		if err != nil {
			return nil, err
		}
		return googleDirectResultMap(draft)

	case "gmail_update_draft":
		var idArgs struct {
			DraftID string `json:"draft_id"`
			ID      string `json:"id"`
		}
		if err := decodeOptionalArgs(rawArgs, &idArgs); err != nil {
			return nil, err
		}
		input, err := decodeGmailDraftArgs(rawArgs)
		if err != nil {
			return nil, err
		}
		draft, err := googleoauth.NewGmailClient(d.googleOAuth).UpdateDraft(ctx, firstNonEmptyString(idArgs.DraftID, idArgs.ID), input)
		if err != nil {
			return nil, err
		}
		return googleDirectResultMap(draft)

	case "gmail_send_draft":
		var args struct {
			DraftID string `json:"draft_id"`
			ID      string `json:"id"`
		}
		if err := decodeOptionalArgs(rawArgs, &args); err != nil {
			return nil, err
		}
		sent, err := googleoauth.NewGmailClient(d.googleOAuth).SendDraft(ctx, firstNonEmptyString(args.DraftID, args.ID))
		if err != nil {
			return nil, err
		}
		return googleDirectResultMap(sent)

	case "gmail_send_email":
		input, err := decodeGmailDraftArgs(rawArgs)
		if err != nil {
			return nil, err
		}
		sent, err := googleoauth.NewGmailClient(d.googleOAuth).SendMessage(ctx, input)
		if err != nil {
			return nil, err
		}
		return googleDirectResultMap(sent)

	case "calendar_list_calendars":
		var args struct {
			MaxResults int    `json:"max_results"`
			PageToken  string `json:"page_token"`
		}
		if err := decodeOptionalArgs(rawArgs, &args); err != nil {
			return nil, err
		}
		list, err := googleoauth.NewCalendarClient(d.googleOAuth).ListCalendars(ctx, googleoauth.ListCalendarsOptions{
			MaxResults: args.MaxResults,
			PageToken:  args.PageToken,
		})
		if err != nil {
			return nil, err
		}
		return googleDirectResultMap(list)

	case "calendar_list_events":
		var args struct {
			CalendarID   string `json:"calendar_id"`
			Query        string `json:"query"`
			Q            string `json:"q"`
			TimeMin      string `json:"time_min"`
			TimeMax      string `json:"time_max"`
			SingleEvents bool   `json:"single_events"`
			OrderBy      string `json:"order_by"`
			MaxResults   int    `json:"max_results"`
			PageToken    string `json:"page_token"`
		}
		if err := decodeOptionalArgs(rawArgs, &args); err != nil {
			return nil, err
		}
		opts := googleoauth.ListEventsOptions{
			Query:        firstNonEmptyString(args.Query, args.Q),
			SingleEvents: args.SingleEvents,
			OrderBy:      args.OrderBy,
			MaxResults:   args.MaxResults,
			PageToken:    args.PageToken,
		}
		if ts := strings.TrimSpace(args.TimeMin); ts != "" {
			parsed, err := time.Parse(time.RFC3339, ts)
			if err != nil {
				return nil, fmt.Errorf("%w: invalid time_min timestamp", googleoauth.ErrInvalidInput)
			}
			opts.TimeMin = parsed
		}
		if ts := strings.TrimSpace(args.TimeMax); ts != "" {
			parsed, err := time.Parse(time.RFC3339, ts)
			if err != nil {
				return nil, fmt.Errorf("%w: invalid time_max timestamp", googleoauth.ErrInvalidInput)
			}
			opts.TimeMax = parsed
		}
		list, err := googleoauth.NewCalendarClient(d.googleOAuth).ListEvents(ctx, args.CalendarID, opts)
		if err != nil {
			return nil, err
		}
		return googleDirectResultMap(list)

	case "calendar_get_event":
		var args struct {
			CalendarID string `json:"calendar_id"`
			EventID    string `json:"event_id"`
			ID         string `json:"id"`
		}
		if err := decodeOptionalArgs(rawArgs, &args); err != nil {
			return nil, err
		}
		evt, err := googleoauth.NewCalendarClient(d.googleOAuth).GetEvent(ctx, args.CalendarID, firstNonEmptyString(args.EventID, args.ID))
		if err != nil {
			return nil, err
		}
		return googleDirectResultMap(evt)

	case "calendar_create_event":
		calendarID, _, input, err := decodeCalendarEventArgs(rawArgs)
		if err != nil {
			return nil, err
		}
		evt, err := googleoauth.NewCalendarClient(d.googleOAuth).CreateEvent(ctx, calendarID, input)
		if err != nil {
			return nil, err
		}
		return googleDirectResultMap(evt)

	case "calendar_update_event":
		calendarID, eventID, input, err := decodeCalendarEventArgs(rawArgs)
		if err != nil {
			return nil, err
		}
		evt, err := googleoauth.NewCalendarClient(d.googleOAuth).UpdateEvent(ctx, calendarID, eventID, input)
		if err != nil {
			return nil, err
		}
		return googleDirectResultMap(evt)

	case "calendar_delete_event":
		var args struct {
			CalendarID  string `json:"calendar_id"`
			EventID     string `json:"event_id"`
			ID          string `json:"id"`
			SendUpdates string `json:"send_updates"`
		}
		if err := decodeOptionalArgs(rawArgs, &args); err != nil {
			return nil, err
		}
		eventID := firstNonEmptyString(args.EventID, args.ID)
		if err := googleoauth.NewCalendarClient(d.googleOAuth).DeleteEvent(ctx, args.CalendarID, eventID, args.SendUpdates); err != nil {
			return nil, err
		}
		calID := strings.TrimSpace(args.CalendarID)
		if calID == "" {
			calID = "primary"
		}
		return map[string]any{
			"deleted":     true,
			"calendar_id": calID,
			"event_id":    strings.TrimSpace(eventID),
		}, nil

	case "drive_list_files":
		var args struct {
			Query                     string `json:"query"`
			Q                         string `json:"q"`
			PageSize                  int    `json:"page_size"`
			PageToken                 string `json:"page_token"`
			OrderBy                   string `json:"order_by"`
			IncludeItemsFromAllDrives bool   `json:"include_items_from_all_drives"`
		}
		if err := decodeOptionalArgs(rawArgs, &args); err != nil {
			return nil, err
		}
		list, err := googleoauth.NewDriveClient(d.googleOAuth).ListFiles(ctx, googleoauth.ListFilesOptions{
			Query:                     firstNonEmptyString(args.Query, args.Q),
			PageSize:                  args.PageSize,
			PageToken:                 args.PageToken,
			OrderBy:                   args.OrderBy,
			IncludeItemsFromAllDrives: args.IncludeItemsFromAllDrives,
		})
		if err != nil {
			return nil, err
		}
		return googleDirectResultMap(list)

	case "drive_get_file":
		var args struct {
			FileID string `json:"file_id"`
			ID     string `json:"id"`
		}
		if err := decodeOptionalArgs(rawArgs, &args); err != nil {
			return nil, err
		}
		file, err := googleoauth.NewDriveClient(d.googleOAuth).GetFile(ctx, firstNonEmptyString(args.FileID, args.ID))
		if err != nil {
			return nil, err
		}
		return googleDirectResultMap(file)

	default:
		return nil, fmt.Errorf("%w: unsupported Direct Google OAuth action %q", googleoauth.ErrInvalidInput, action)
	}
}

func (d *Daemon) collectGoogleDirectTokenHealth(ctx context.Context, execErr error) (wire.GoogleDirectTokenHealth, bool) {
	observedAt := d.now().UTC().Format(time.RFC3339Nano)
	health := wire.GoogleDirectTokenHealth{
		ObservedAt: observedAt,
	}
	statusReadOK := false
	statusCanceled := false
	if d.googleOAuth != nil {
		if status, err := d.googleOAuth.Status(ctx); err == nil {
			statusReadOK = true
			health.Configured = status.Configured
			health.Connected = status.Connected
			health.TokenHealthy = status.TokenHealthy
			health.NeedsReauth = status.NeedsReauth
			health.HasRefreshToken = status.HasRefreshToken
			health.AccountEmail = status.AccountEmail
			if len(status.Scopes) > 0 {
				health.Scopes = append([]string(nil), status.Scopes...)
			}
			if len(status.Services) > 0 {
				health.Services = append([]string(nil), status.Services...)
			}
			if status.TokenExpiresAt != nil && !status.TokenExpiresAt.IsZero() {
				health.TokenExpiresAt = status.TokenExpiresAt.UTC().Format(time.RFC3339Nano)
			}
		} else if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
			statusCanceled = true
		} else {
			health.LastError = sanitizeGoogleDirectLastError(err.Error())
		}
	}
	authErrApplied := false
	if execErr != nil {
		var apiErr *googleoauth.APIError
		switch {
		case errors.Is(execErr, googleoauth.ErrTokenRevoked):
			authErrApplied = true
			health.TokenHealthy = false
			health.NeedsReauth = true
			health.LastError = "Google OAuth refresh token was revoked or expired"
		case errors.As(execErr, &apiErr) && apiErr.IsUnauthorized():
			authErrApplied = true
			health.TokenHealthy = false
			health.NeedsReauth = true
			health.LastError = sanitizeGoogleDirectLastError(apiErr.Error())
		case errors.Is(execErr, googleoauth.ErrNotConnected):
			authErrApplied = true
			health.Connected = false
			health.TokenHealthy = false
			health.NeedsReauth = health.Configured
			health.LastError = sanitizeGoogleDirectLastError(execErr.Error())
		case errors.Is(execErr, googleoauth.ErrNotConfigured):
			authErrApplied = true
			health.Configured = false
			health.Connected = false
			health.TokenHealthy = false
			health.LastError = sanitizeGoogleDirectLastError(execErr.Error())
		}
	}
	if statusCanceled && !statusReadOK && !authErrApplied {
		return wire.GoogleDirectTokenHealth{}, false
	}
	return health, true
}

func classifyGoogleDirectError(err error) (code, message string, retryable bool) {
	var apiErr *googleoauth.APIError
	switch {
	case errors.Is(err, googleoauth.ErrNotConfigured):
		return "GOOGLE_DIRECT_NOT_CONFIGURED", "Direct Google OAuth credentials are not configured on this Computer.", false
	case errors.Is(err, googleoauth.ErrNotConnected):
		return "GOOGLE_DIRECT_NOT_CONNECTED", "Direct Google OAuth account is not connected on this Computer.", false
	case errors.Is(err, googleoauth.ErrTokenRevoked):
		return "GOOGLE_DIRECT_TOKEN_REVOKED", "Google OAuth refresh token was revoked or expired; reconnect Google Direct OAuth.", false
	case errors.Is(err, googleoauth.ErrInvalidInput), errors.Is(err, googleoauth.ErrInvalidScope):
		return "GOOGLE_DIRECT_INVALID", sanitizeGoogleDirectLastError(err.Error()), false
	case errors.Is(err, googleoauth.ErrResponseTooLarge):
		return "GOOGLE_DIRECT_RESPONSE_TOO_LARGE", "Google API response exceeded the maximum allowed size.", false
	case errors.Is(err, context.DeadlineExceeded):
		return "GOOGLE_DIRECT_EXPIRED", "The Direct Google OAuth request timed out; try again.", true
	case errors.As(err, &apiErr):
		return "GOOGLE_DIRECT_API_ERROR", sanitizeGoogleDirectLastError(apiErr.Error()), apiErr.IsRetryable()
	default:
		return "GOOGLE_DIRECT_FAILED", "Direct Google OAuth execution failed on the Local Computer.", true
	}
}

func decodeOptionalArgs(raw json.RawMessage, target any) error {
	if len(raw) == 0 || string(raw) == "null" {
		return nil
	}
	if err := json.Unmarshal(raw, target); err != nil {
		return fmt.Errorf("%w: invalid arguments payload", googleoauth.ErrInvalidInput)
	}
	return nil
}

func decodeGmailDraftArgs(raw json.RawMessage) (googleoauth.GmailDraftInput, error) {
	var args struct {
		To       stringOrSlice `json:"to"`
		Cc       stringOrSlice `json:"cc"`
		Bcc      stringOrSlice `json:"bcc"`
		Subject  string        `json:"subject"`
		BodyText string        `json:"body_text"`
		Body     string        `json:"body"`
		ThreadID string        `json:"thread_id"`
	}
	if err := decodeOptionalArgs(raw, &args); err != nil {
		return googleoauth.GmailDraftInput{}, err
	}
	bodyText := args.BodyText
	if strings.TrimSpace(bodyText) == "" {
		bodyText = args.Body
	}
	return googleoauth.GmailDraftInput{
		To:       []string(args.To),
		Cc:       []string(args.Cc),
		Bcc:      []string(args.Bcc),
		Subject:  args.Subject,
		BodyText: bodyText,
		ThreadID: args.ThreadID,
	}, nil
}

func decodeCalendarEventArgs(raw json.RawMessage) (calendarID, eventID string, input googleoauth.CalendarEventInput, err error) {
	var args struct {
		CalendarID  string                     `json:"calendar_id"`
		EventID     string                     `json:"event_id"`
		ID          string                     `json:"id"`
		Summary     string                     `json:"summary"`
		Description string                     `json:"description"`
		Location    string                     `json:"location"`
		Start       *googleoauth.EventDateTime `json:"start"`
		End         *googleoauth.EventDateTime `json:"end"`
		Attendees   []json.RawMessage          `json:"attendees"`
		SendUpdates string                     `json:"send_updates"`
	}
	if err := decodeOptionalArgs(raw, &args); err != nil {
		return "", "", googleoauth.CalendarEventInput{}, err
	}
	attendees := make([]googleoauth.EventAttendee, 0, len(args.Attendees))
	for _, rawAtt := range args.Attendees {
		var emailOnly string
		if json.Unmarshal(rawAtt, &emailOnly) == nil {
			attendees = append(attendees, googleoauth.EventAttendee{Email: emailOnly})
			continue
		}
		var obj googleoauth.EventAttendee
		if err := json.Unmarshal(rawAtt, &obj); err != nil {
			return "", "", googleoauth.CalendarEventInput{}, fmt.Errorf("%w: invalid attendee entry", googleoauth.ErrInvalidInput)
		}
		attendees = append(attendees, obj)
	}
	return args.CalendarID, firstNonEmptyString(args.EventID, args.ID), googleoauth.CalendarEventInput{
		Summary:     args.Summary,
		Description: args.Description,
		Location:    args.Location,
		Start:       args.Start,
		End:         args.End,
		Attendees:   attendees,
		SendUpdates: args.SendUpdates,
	}, nil
}

type stringOrSlice []string

func (s *stringOrSlice) UnmarshalJSON(data []byte) error {
	if string(data) == "null" {
		*s = nil
		return nil
	}
	var single string
	if json.Unmarshal(data, &single) == nil {
		if trimmed := strings.TrimSpace(single); trimmed != "" {
			*s = []string{trimmed}
		} else {
			*s = nil
		}
		return nil
	}
	var many []string
	if err := json.Unmarshal(data, &many); err != nil {
		return err
	}
	*s = many
	return nil
}

func googleDirectResultMap(v any) (map[string]any, error) {
	encoded, err := json.Marshal(v)
	if err != nil {
		return nil, err
	}
	out := map[string]any{}
	if err := json.Unmarshal(encoded, &out); err != nil {
		return nil, err
	}
	return out, nil
}

func firstNonEmptyString(values ...string) string {
	for _, v := range values {
		if trimmed := strings.TrimSpace(v); trimmed != "" {
			return trimmed
		}
	}
	return ""
}

func sanitizeGoogleDirectLastError(raw string) string {
	cleaned := strings.TrimSpace(strings.ReplaceAll(strings.ReplaceAll(strings.ReplaceAll(raw, "\r", " "), "\n", " "), "\x00", ""))
	if utf8.RuneCountInString(cleaned) <= maxGoogleDirectLastErrorRunes {
		return cleaned
	}
	runes := []rune(cleaned)
	return string(runes[:maxGoogleDirectLastErrorRunes])
}

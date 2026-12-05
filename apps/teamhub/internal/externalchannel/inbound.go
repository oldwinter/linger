package externalchannel

import (
	"bytes"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"
)

// ParsedEvent is a normalized inbound Slack, GitHub, or Linear event ready for
// ACL checking and Room/Thread routing.
type ParsedEvent struct {
	Provider          Provider
	WorkspaceID       string
	ChannelID         string
	ThreadID          string
	ExternalUserID    string
	DisplayName       string
	ExternalMessageID string
	Body              string
	ExternalURL       string
	DirectTrigger     bool
	Ignore            bool
	IgnoreReason      string
	SlackChallenge    string
}

// VerifyInboundSignature verifies Slack, GitHub, or Linear webhook signatures
// in constant time with replay-window enforcement where applicable.
func VerifyInboundSignature(
	provider Provider,
	secret string,
	headers http.Header,
	rawBody []byte,
	now time.Time,
	replayWindow time.Duration,
) error {
	if secret == "" {
		return ErrSignatureInvalid
	}
	if replayWindow <= 0 {
		replayWindow = DefaultReplayWindow
	}
	switch provider {
	case ProviderSlack:
		tsRaw, okTS := singleInboundHeaderValue(headers, "X-Slack-Request-Timestamp")
		sigRaw, okSig := singleInboundHeaderValue(headers, "X-Slack-Signature")
		if !okTS || !okSig || tsRaw == "" || sigRaw == "" {
			return ErrSignatureInvalid
		}
		secs, err := strconv.ParseInt(tsRaw, 10, 64)
		if err != nil || secs <= 0 || !withinWindow(time.Unix(secs, 0), now, replayWindow) {
			return ErrSignatureInvalid
		}
		hexSig, ok := cutPrefixFold(sigRaw, "v0=")
		if !ok {
			return ErrSignatureInvalid
		}
		got, err := decodeHexSHA256(hexSig)
		if err != nil {
			return ErrSignatureInvalid
		}
		mac := hmac.New(sha256.New, []byte(secret))
		mac.Write([]byte("v0:"))
		mac.Write([]byte(tsRaw))
		mac.Write([]byte(":"))
		mac.Write(rawBody)
		if !hmac.Equal(mac.Sum(nil), got) {
			return ErrSignatureInvalid
		}
		return nil
	case ProviderGitHub:
		sigRaw, okSig := singleInboundHeaderValue(headers, "X-Hub-Signature-256")
		if !okSig {
			return ErrSignatureInvalid
		}
		hexSig, ok := cutPrefixFold(sigRaw, "sha256=")
		if !ok {
			return ErrSignatureInvalid
		}
		got, err := decodeHexSHA256(hexSig)
		if err != nil {
			return ErrSignatureInvalid
		}
		mac := hmac.New(sha256.New, []byte(secret))
		mac.Write(rawBody)
		if !hmac.Equal(mac.Sum(nil), got) {
			return ErrSignatureInvalid
		}
		return nil
	case ProviderLinear:
		sigRaw, okSig := singleInboundHeaderValue(headers, "Linear-Signature")
		if !okSig || sigRaw == "" {
			return ErrSignatureInvalid
		}
		if trimmed, ok := cutPrefixFold(sigRaw, "sha256="); ok {
			sigRaw = trimmed
		}
		got, err := decodeHexSHA256(sigRaw)
		if err != nil {
			return ErrSignatureInvalid
		}
		mac := hmac.New(sha256.New, []byte(secret))
		mac.Write(rawBody)
		if !hmac.Equal(mac.Sum(nil), got) {
			return ErrSignatureInvalid
		}
		if err := validateLinearInboundTimestamp(rawBody, now, replayWindow); err != nil {
			return err
		}
		return nil
	default:
		return ErrInvalid
	}
}

// validateLinearInboundTimestamp fails closed whenever webhookTimestamp is
// present in the top-level JSON object and is null, malformed, non-positive,
// duplicated, or outside the replay window.
func validateLinearInboundTimestamp(rawBody []byte, now time.Time, replayWindow time.Duration) error {
	values, malformed := extractTopLevelJSONField(rawBody, "webhookTimestamp")
	if malformed || len(values) > 1 {
		return ErrSignatureInvalid
	}
	if len(values) == 0 {
		return nil
	}
	trimmed := strings.TrimSpace(string(values[0]))
	if trimmed == "" || trimmed == "null" {
		return ErrSignatureInvalid
	}
	ts, parseErr := strconv.ParseInt(trimmed, 10, 64)
	if parseErr != nil || ts <= 0 {
		return ErrSignatureInvalid
	}
	var tsTime time.Time
	if ts >= 1_000_000_000_000 {
		tsTime = time.UnixMilli(ts).UTC()
	} else {
		tsTime = time.Unix(ts, 0).UTC()
	}
	if !withinWindow(tsTime, now, replayWindow) {
		return ErrSignatureInvalid
	}
	return nil
}

func extractTopLevelJSONField(rawBody []byte, targetKey string) ([]json.RawMessage, bool) {
	dec := json.NewDecoder(bytes.NewReader(rawBody))
	dec.UseNumber()
	tok, err := dec.Token()
	if err != nil {
		return nil, false
	}
	delim, ok := tok.(json.Delim)
	if !ok || delim != '{' {
		return nil, false
	}
	var found []json.RawMessage
	for dec.More() {
		keyTok, keyErr := dec.Token()
		if keyErr != nil {
			return found, false
		}
		key, ok := keyTok.(string)
		if !ok {
			return found, false
		}
		var rawVal json.RawMessage
		if decErr := dec.Decode(&rawVal); decErr != nil {
			if key == targetKey {
				return found, true
			}
			return found, false
		}
		if key == targetKey {
			found = append(found, rawVal)
		}
	}
	return found, false
}

func singleInboundHeaderValue(headers http.Header, name string) (string, bool) {
	vals := headers.Values(name)
	if len(vals) > 1 {
		return "", false
	}
	if len(vals) == 0 {
		return "", true
	}
	return strings.TrimSpace(vals[0]), true
}

// ParseInboundEvent extracts a normalized ParsedEvent from a verified Slack,
// GitHub, or Linear webhook payload.
func ParseInboundEvent(
	provider Provider,
	bindingWorkspaceID, botID, botHandle string,
	headers http.Header,
	rawBody []byte,
) (ParsedEvent, error) {
	switch provider {
	case ProviderSlack:
		return parseSlackEvent(bindingWorkspaceID, botID, rawBody)
	case ProviderGitHub:
		return parseGitHubEvent(bindingWorkspaceID, botHandle, headers, rawBody)
	case ProviderLinear:
		return parseLinearEvent(bindingWorkspaceID, botID, botHandle, rawBody)
	default:
		return ParsedEvent{}, ErrInvalid
	}
}

func parseSlackEvent(defaultWorkspaceID, botID string, rawBody []byte) (ParsedEvent, error) {
	var envelope struct {
		Type      string `json:"type"`
		Challenge string `json:"challenge"`
		TeamID    string `json:"team_id"`
		EventID   string `json:"event_id"`
		Event     struct {
			Type        string `json:"type"`
			Subtype     string `json:"subtype"`
			BotID       string `json:"bot_id"`
			User        string `json:"user"`
			UserName    string `json:"username"`
			Channel     string `json:"channel"`
			ChannelType string `json:"channel_type"`
			TS          string `json:"ts"`
			ThreadTS    string `json:"thread_ts"`
			Text        string `json:"text"`
		} `json:"event"`
	}
	if err := json.Unmarshal(rawBody, &envelope); err != nil {
		return ParsedEvent{}, ErrInvalid
	}
	if envelope.Type == "url_verification" && strings.TrimSpace(envelope.Challenge) != "" {
		return ParsedEvent{
			Provider:       ProviderSlack,
			SlackChallenge: envelope.Challenge,
		}, nil
	}
	if envelope.Type != "event_callback" {
		return ParsedEvent{Provider: ProviderSlack, Ignore: true, IgnoreReason: "unsupported_slack_envelope"}, nil
	}
	ev := envelope.Event
	if ev.BotID != "" || ev.Subtype == "bot_message" || ev.Subtype == "message_changed" || ev.Subtype == "message_deleted" {
		return ParsedEvent{Provider: ProviderSlack, Ignore: true, IgnoreReason: "bot_or_edit_event"}, nil
	}
	if botID != "" && ev.User == botID {
		return ParsedEvent{Provider: ProviderSlack, Ignore: true, IgnoreReason: "self_message"}, nil
	}
	if ev.Type != "app_mention" && ev.Type != "message" {
		return ParsedEvent{Provider: ProviderSlack, Ignore: true, IgnoreReason: "unsupported_slack_event_type"}, nil
	}
	workspaceID := strings.TrimSpace(envelope.TeamID)
	if workspaceID == "" {
		workspaceID = defaultWorkspaceID
	}
	channelID := strings.TrimSpace(ev.Channel)
	threadID := strings.TrimSpace(ev.ThreadTS)
	if threadID == "" {
		threadID = strings.TrimSpace(ev.TS)
	}
	userID := strings.TrimSpace(ev.User)
	if workspaceID == "" || channelID == "" || threadID == "" || userID == "" {
		return ParsedEvent{}, ErrInvalid
	}
	isDM := ev.ChannelType == "im" || strings.HasPrefix(channelID, "D")
	directTrigger := ev.Type == "app_mention" || isDM || (botID != "" && strings.Contains(ev.Text, "<@"+botID+">"))
	displayName := strings.TrimSpace(ev.UserName)
	if displayName == "" {
		displayName = userID
	}
	return ParsedEvent{
		Provider:          ProviderSlack,
		WorkspaceID:       workspaceID,
		ChannelID:         channelID,
		ThreadID:          threadID,
		ExternalUserID:    userID,
		DisplayName:       displayName,
		ExternalMessageID: strings.TrimSpace(ev.TS),
		Body:              strings.TrimSpace(ev.Text),
		DirectTrigger:     directTrigger,
	}, nil
}

func parseGitHubEvent(defaultWorkspaceID, botHandle string, headers http.Header, rawBody []byte) (ParsedEvent, error) {
	var payload struct {
		Action     string `json:"action"`
		Repository struct {
			FullName string `json:"full_name"`
		} `json:"repository"`
		Sender struct {
			Login string `json:"login"`
			Name  string `json:"name"`
			Type  string `json:"type"`
		} `json:"sender"`
		Issue struct {
			Number  int    `json:"number"`
			Title   string `json:"title"`
			Body    string `json:"body"`
			HTMLURL string `json:"html_url"`
		} `json:"issue"`
		PullRequest struct {
			Number  int    `json:"number"`
			Title   string `json:"title"`
			Body    string `json:"body"`
			HTMLURL string `json:"html_url"`
		} `json:"pull_request"`
		Comment struct {
			ID      int64  `json:"id"`
			Body    string `json:"body"`
			HTMLURL string `json:"html_url"`
		} `json:"comment"`
	}
	if err := json.Unmarshal(rawBody, &payload); err != nil {
		return ParsedEvent{}, ErrInvalid
	}
	if strings.EqualFold(payload.Sender.Type, "Bot") || strings.HasSuffix(strings.ToLower(payload.Sender.Login), "[bot]") {
		return ParsedEvent{Provider: ProviderGitHub, Ignore: true, IgnoreReason: "bot_sender"}, nil
	}
	if botHandle != "" && strings.EqualFold(strings.TrimPrefix(botHandle, "@"), payload.Sender.Login) {
		return ParsedEvent{Provider: ProviderGitHub, Ignore: true, IgnoreReason: "self_sender"}, nil
	}
	repo := strings.TrimSpace(payload.Repository.FullName)
	if repo == "" {
		repo = defaultWorkspaceID
	}
	number := payload.Issue.Number
	if number == 0 {
		number = payload.PullRequest.Number
	}
	userID := strings.TrimSpace(payload.Sender.Login)
	if repo == "" || number <= 0 || userID == "" {
		return ParsedEvent{Provider: ProviderGitHub, Ignore: true, IgnoreReason: "missing_thread_coordinates"}, nil
	}

	body := strings.TrimSpace(payload.Comment.Body)
	extURL := strings.TrimSpace(payload.Comment.HTMLURL)
	msgID := ""
	if payload.Comment.ID > 0 {
		msgID = strconv.FormatInt(payload.Comment.ID, 10)
	}
	if body == "" {
		if payload.Issue.Body != "" || payload.Issue.Title != "" {
			body = strings.TrimSpace(payload.Issue.Title + "\n\n" + payload.Issue.Body)
			if extURL == "" {
				extURL = payload.Issue.HTMLURL
			}
		} else if payload.PullRequest.Body != "" || payload.PullRequest.Title != "" {
			body = strings.TrimSpace(payload.PullRequest.Title + "\n\n" + payload.PullRequest.Body)
			if extURL == "" {
				extURL = payload.PullRequest.HTMLURL
			}
		}
	}
	if msgID == "" {
		msgID = strings.TrimSpace(headers.Get("X-GitHub-Delivery"))
	}
	displayName := strings.TrimSpace(payload.Sender.Name)
	if displayName == "" {
		displayName = userID
	}
	directTrigger := matchesMentionHandle(body, botHandle)
	return ParsedEvent{
		Provider:          ProviderGitHub,
		WorkspaceID:       repo,
		ChannelID:         repo,
		ThreadID:          fmt.Sprintf("#%d", number),
		ExternalUserID:    userID,
		DisplayName:       displayName,
		ExternalMessageID: msgID,
		Body:              body,
		ExternalURL:       extURL,
		DirectTrigger:     directTrigger,
	}, nil
}

func parseLinearEvent(defaultWorkspaceID, botID, botHandle string, rawBody []byte) (ParsedEvent, error) {
	var payload struct {
		Type           string `json:"type"`
		Action         string `json:"action"`
		OrganizationID string `json:"organizationId"`
		URL            string `json:"url"`
		Actor          struct {
			ID   string `json:"id"`
			Name string `json:"name"`
			Type string `json:"type"`
		} `json:"actor"`
		Data struct {
			ID          string `json:"id"`
			IssueID     string `json:"issueId"`
			Identifier  string `json:"identifier"`
			Title       string `json:"title"`
			Body        string `json:"body"`
			Description string `json:"description"`
			URL         string `json:"url"`
			Team        struct {
				ID  string `json:"id"`
				Key string `json:"key"`
			} `json:"team"`
			Issue struct {
				ID         string `json:"id"`
				Identifier string `json:"identifier"`
				URL        string `json:"url"`
			} `json:"issue"`
			User struct {
				ID   string `json:"id"`
				Name string `json:"name"`
			} `json:"user"`
			Labels []struct {
				Name string `json:"name"`
			} `json:"labels"`
		} `json:"data"`
	}
	if err := json.Unmarshal(rawBody, &payload); err != nil {
		return ParsedEvent{}, ErrInvalid
	}
	switch strings.ToLower(strings.TrimSpace(payload.Actor.Type)) {
	case "application", "oauthclient", "integration", "bot":
		return ParsedEvent{Provider: ProviderLinear, Ignore: true, IgnoreReason: "bot_actor"}, nil
	}
	workspaceID := strings.TrimSpace(payload.OrganizationID)
	if workspaceID == "" {
		workspaceID = defaultWorkspaceID
	}
	channelID := strings.TrimSpace(payload.Data.Team.Key)
	if channelID == "" {
		channelID = strings.TrimSpace(payload.Data.Team.ID)
	}
	if channelID == "" {
		channelID = workspaceID
	}
	threadID := strings.TrimSpace(payload.Data.Issue.Identifier)
	if threadID == "" {
		threadID = strings.TrimSpace(payload.Data.Identifier)
	}
	if threadID == "" {
		threadID = strings.TrimSpace(payload.Data.IssueID)
	}
	if threadID == "" {
		threadID = strings.TrimSpace(payload.Data.ID)
	}
	userID := strings.TrimSpace(payload.Actor.ID)
	displayName := strings.TrimSpace(payload.Actor.Name)
	if userID == "" {
		userID = strings.TrimSpace(payload.Data.User.ID)
		displayName = strings.TrimSpace(payload.Data.User.Name)
	}
	if workspaceID == "" || threadID == "" || userID == "" {
		return ParsedEvent{Provider: ProviderLinear, Ignore: true, IgnoreReason: "missing_linear_coordinates"}, nil
	}
	if botID != "" && userID == botID {
		return ParsedEvent{Provider: ProviderLinear, Ignore: true, IgnoreReason: "self_sender"}, nil
	}
	if displayName == "" {
		displayName = userID
	}

	body := strings.TrimSpace(payload.Data.Body)
	if body == "" {
		body = strings.TrimSpace(payload.Data.Title + "\n\n" + payload.Data.Description)
	}
	extURL := strings.TrimSpace(payload.URL)
	if extURL == "" {
		extURL = strings.TrimSpace(payload.Data.URL)
	}
	if extURL == "" {
		extURL = strings.TrimSpace(payload.Data.Issue.URL)
	}

	handle := strings.TrimPrefix(strings.ToLower(strings.TrimSpace(botHandle)), "@")
	hasBotLabel := false
	for _, lbl := range payload.Data.Labels {
		name := strings.ToLower(strings.TrimSpace(lbl.Name))
		if handle != "" && (name == "bot:"+handle || name == "agent:"+handle) {
			hasBotLabel = true
			break
		}
		if handle == "" && (strings.HasPrefix(name, "bot:") || strings.HasPrefix(name, "agent:")) {
			hasBotLabel = true
			break
		}
	}
	directTrigger := hasBotLabel || matchesMentionHandle(body, botHandle)
	return ParsedEvent{
		Provider:          ProviderLinear,
		WorkspaceID:       workspaceID,
		ChannelID:         channelID,
		ThreadID:          threadID,
		ExternalUserID:    userID,
		DisplayName:       displayName,
		ExternalMessageID: strings.TrimSpace(payload.Data.ID),
		Body:              body,
		ExternalURL:       extURL,
		DirectTrigger:     directTrigger,
	}, nil
}

func matchesMentionHandle(body, botHandle string) bool {
	handle := strings.TrimPrefix(strings.ToLower(strings.TrimSpace(botHandle)), "@")
	lower := strings.ToLower(body)
	if handle == "" {
		for i := 0; i < len(lower); i++ {
			if lower[i] != '@' {
				continue
			}
			if i > 0 && isMentionPrevChar(lower[i-1]) {
				continue
			}
			if i+1 < len(lower) && isMentionHandleChar(lower[i+1]) {
				return true
			}
		}
		return false
	}
	needle := "@" + handle
	for offset := 0; offset < len(lower); {
		idx := strings.Index(lower[offset:], needle)
		if idx < 0 {
			return false
		}
		start := offset + idx
		end := start + len(needle)
		prevOK := start == 0 || !isMentionPrevChar(lower[start-1])
		nextOK := end == len(lower) || !isMentionHandleChar(lower[end])
		if prevOK && nextOK {
			return true
		}
		offset = start + 1
	}
	return false
}

func isMentionPrevChar(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= '0' && b <= '9') || b == '_' || b == '.' || b == '+' || b == '-'
}

func isMentionHandleChar(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= '0' && b <= '9') || b == '_' || b == '-'
}

func decodeHexSHA256(raw string) ([]byte, error) {
	if len(raw) != sha256.Size*2 {
		return nil, ErrSignatureInvalid
	}
	decoded, err := hex.DecodeString(raw)
	if err != nil || len(decoded) != sha256.Size {
		return nil, ErrSignatureInvalid
	}
	return decoded, nil
}

func cutPrefixFold(s, prefix string) (string, bool) {
	if len(s) < len(prefix) || !strings.EqualFold(s[:len(prefix)], prefix) {
		return "", false
	}
	return strings.TrimSpace(s[len(prefix):]), true
}

func withinWindow(ts, now time.Time, window time.Duration) bool {
	diff := now.Sub(ts)
	if diff < 0 {
		diff = -diff
	}
	return diff <= window
}

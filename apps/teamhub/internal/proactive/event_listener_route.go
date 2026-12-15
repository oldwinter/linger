package proactive

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"slices"
	"strings"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
)

// BuildEventListenerEvent projects a validated proactive Event into the
// canonical reminder.EventListenerEvent evaluated against persistent `--on`
// event_listener Routines.
func BuildEventListenerEvent(owner Owner, event Event) (reminder.EventListenerEvent, bool) {
	source := canonicalEventListenerSource(event.Source)
	if source == "" {
		return reminder.EventListenerEvent{}, false
	}

	out := reminder.EventListenerEvent{
		TenantID:          owner.TenantID,
		OwnerActorID:      owner.ActorID,
		Grant:             event.Grant,
		ComputerID:        strings.TrimSpace(event.ComputerID),
		WebhookEndpointID: strings.TrimSpace(event.WebhookEndpointID),
		EventID:           deriveStableProactiveEventID(event),
		Source:            source,
		Event:             strings.ToLower(strings.TrimSpace(event.Kind)),
		Subject:           strings.TrimSpace(event.ExternalID),
		Summary:           event.Summary,
		ActorKind:         string(ClassifyEventActor(event)),
	}
	if event.Actor != nil {
		out.ActorID = strings.TrimSpace(event.Actor.ID)
		out.ActorHandle = strings.TrimSpace(event.Actor.Handle)
		out.ActorDisplayName = strings.TrimSpace(event.Actor.DisplayName)
		out.ActorEmail = strings.TrimSpace(event.Actor.Email)
		out.IsSelfActor = event.Actor.IsSelf
	}

	switch source {
	case "github":
		kinds := ResolveGitHubCanonicalEventKinds(event)
		out.Events = kinds
		if len(kinds) > 0 {
			// Prefer a canonical event name when one resolved.
			for _, k := range kinds {
				if k != strings.ToLower(strings.TrimSpace(event.Kind)) {
					out.Event = k
					break
				}
			}
		}
		if event.GitHub != nil {
			if event.GitHub.Owner != "" && event.GitHub.Repo != "" {
				out.Scope = strings.ToLower(strings.TrimSpace(event.GitHub.Owner) + "/" + strings.TrimSpace(event.GitHub.Repo))
			}
			out.Label = strings.TrimSpace(event.GitHub.LabelName)
			out.Text = strings.TrimSpace(event.GitHub.CommentBody)
			out.Conclusion = reminder.NormalizeWorkflowConclusion(event.GitHub.Conclusion)
		}
		if key, ok := matchableSubscriptionKey(event); ok && key.SourceType == SubscriptionSourceGitHub {
			out.Subject = key.NormalizedKey
			if out.Scope == "" {
				repoPart, _, _ := strings.Cut(key.NormalizedKey, "#")
				out.Scope = strings.ToLower(strings.TrimSpace(repoPart))
			}
		}
		if runKey, ok := githubWorkflowRunKey(event.GitHub); ok {
			if out.Subject == "" || !strings.Contains(out.Subject, "#") {
				out.Subject = runKey.NormalizedKey
			} else if !strings.EqualFold(out.Subject, runKey.NormalizedKey) && !slices.Contains(out.AltSubjects, runKey.NormalizedKey) {
				out.AltSubjects = append(out.AltSubjects, runKey.NormalizedKey)
			}
		}
	case "linear":
		canonical := reminder.NormalizeLinearEventKind(event.Kind)
		out.Event = canonical
		out.Events = []string{canonical, strings.ToLower(strings.TrimSpace(event.Kind))}
		if event.Linear != nil {
			out.Scope = strings.ToLower(strings.TrimSpace(event.Linear.TeamKey))
			out.Project = strings.TrimSpace(event.Linear.ProjectName)
			out.ProjectID = strings.TrimSpace(event.Linear.ProjectID)
			if event.Linear.EventType != "" {
				out.Events = append(out.Events, reminder.NormalizeLinearEventKind(event.Linear.EventType))
			}
		}
		if key, ok := matchableSubscriptionKey(event); ok && key.SourceType == SubscriptionSourceLinear {
			out.Subject = key.NormalizedKey
		}
	case "webhook":
		out.Event = "call"
		out.Events = []string{"call"}
		// Never promote a webhook delivery ID or wh_<id>:<delivery> ExternalID
		// to Subject; Subject is populated strictly from an explicit bare
		// subject_from value.
		out.Subject = ""
		if event.Webhook != nil {
			if out.WebhookEndpointID == "" {
				out.WebhookEndpointID = strings.TrimSpace(event.Webhook.WebhookID)
			}
			if bare := extractBareWebhookSubject(event.Webhook, out.WebhookEndpointID); bare != "" {
				out.Subject = bare
			}
			if event.Webhook.EventType != "" {
				out.Events = append(out.Events, strings.ToLower(strings.TrimSpace(event.Webhook.EventType)))
			}
		}
	case "slack":
		evKind := strings.ToLower(strings.TrimSpace(event.Kind))
		if event.Slack != nil {
			if event.Slack.EventKind != "" {
				evKind = strings.ToLower(strings.TrimSpace(event.Slack.EventKind))
			}
			out.Scope = strings.TrimPrefix(strings.TrimSpace(event.Slack.Channel), "#")
			if event.Slack.ChannelID != "" {
				out.AltScopes = append(out.AltScopes, strings.TrimSpace(event.Slack.ChannelID))
			}
			if event.Slack.ChannelID != "" {
				threadOrMsg := firstNonEmpty(event.Slack.ThreadID, event.Slack.MessageID)
				if threadOrMsg != "" {
					out.Subject = event.Slack.ChannelID + ":" + threadOrMsg
				}
			}
			if out.ActorHandle == "" && event.Slack.Sender != "" {
				out.ActorHandle = event.Slack.Sender
				out.ActorID = event.Slack.Sender
			}
		}
		if evKind == "mention" || (event.Slack != nil && event.Slack.IsMention) {
			out.Event = "mention"
			out.Events = []string{"mention"}
		} else {
			// Only slack.mention is wired in Track 3A; drop unwired Slack kinds.
			return reminder.EventListenerEvent{}, false
		}
	case "gmail", "outlook", "feishu_mail":
		out.Event = "new_mail"
		out.Events = []string{"new_mail"}
		if event.Mail != nil {
			out.Title = strings.TrimSpace(event.Mail.Subject)
			if out.ActorEmail == "" {
				switch {
				case event.Mail.FromStructured || strings.TrimSpace(event.Mail.FromAddress) != "" || strings.TrimSpace(event.Mail.FromName) != "":
					out.ActorEmail = normalizeStructuredEmailAddress(event.Mail.FromAddress)
				case event.Actor == nil && strings.TrimSpace(event.Mail.From) != "":
					if parsed := mailActorFromHeader(event.Mail.From, false); parsed != nil {
						out.ActorEmail = parsed.Email
					}
				}
			}
			if out.ActorDisplayName == "" && strings.TrimSpace(event.Mail.FromName) != "" {
				out.ActorDisplayName = strings.TrimSpace(event.Mail.FromName)
			}
			if out.Subject == "" {
				out.Subject = firstNonEmpty(event.Mail.ThreadID, event.Mail.MessageID)
			}
		}
	case "calendar":
		change := strings.TrimPrefix(strings.ToLower(strings.TrimSpace(event.Kind)), "calendar_")
		if event.Calendar != nil {
			if event.Calendar.Change != "" {
				change = strings.ToLower(strings.TrimSpace(event.Calendar.Change))
			}
			out.Title = strings.TrimSpace(event.Calendar.Summary)
			if out.ActorEmail == "" && event.Calendar.Organizer != "" {
				out.ActorEmail = strings.TrimSpace(event.Calendar.Organizer)
			}
			if out.Subject == "" && event.Calendar.EventID != "" {
				out.Subject = strings.TrimSpace(event.Calendar.EventID)
			}
		}
		out.Event = change
		out.Events = []string{change}
	}

	return out, true
}

func extractBareWebhookSubject(ref *WebhookRef, webhookEndpointID string) string {
	if ref == nil {
		return ""
	}
	if bare := strings.TrimSpace(ref.BareSubject); bare != "" {
		return bare
	}
	raw := strings.TrimSpace(ref.SubjectKey)
	if raw == "" {
		return ""
	}
	candidate := raw
	hookID := strings.ToLower(strings.TrimSpace(firstNonEmpty(ref.WebhookID, webhookEndpointID)))
	if hookID != "" {
		prefix := hookID + ":"
		if len(raw) >= len(prefix) && strings.EqualFold(raw[:len(prefix)], prefix) {
			candidate = strings.TrimSpace(raw[len(prefix):])
		}
	} else if idx := strings.IndexByte(raw, ':'); idx > 0 {
		candidatePrefix := strings.ToLower(raw[:idx])
		if strings.HasPrefix(candidatePrefix, "wh_") {
			candidate = strings.TrimSpace(raw[idx+1:])
		}
	}
	if deliveryID := strings.TrimSpace(ref.DeliveryID); deliveryID != "" && strings.EqualFold(candidate, deliveryID) {
		return ""
	}
	if dedupeKey := strings.TrimSpace(ref.DedupeKey); dedupeKey != "" && strings.EqualFold(candidate, dedupeKey) {
		return ""
	}
	return candidate
}

func deriveStableProactiveEventID(event Event) string {
	if event.Webhook != nil {
		if dedupeKey := strings.TrimSpace(event.Webhook.DedupeKey); dedupeKey != "" {
			return "webhook:" + dedupeKey
		}
		if deliveryID := strings.TrimSpace(event.Webhook.DeliveryID); deliveryID != "" {
			return "delivery:" + deliveryID
		}
	}
	if state := strings.TrimSpace(event.State); state != "" {
		ext := strings.TrimSpace(event.ExternalID)
		if ext != "" {
			combined := ext + "|" + state
			if len(combined) <= 256 {
				return combined
			}
		}
		sum := sha256.Sum256([]byte(ext + "\x00" + state))
		return "state:" + hex.EncodeToString(sum[:16])
	}
	if event.Mail != nil && strings.TrimSpace(event.Mail.MessageID) != "" {
		return "mail:" + strings.TrimSpace(event.Mail.MessageID)
	}
	if event.Slack != nil && strings.TrimSpace(event.Slack.ChannelID) != "" && strings.TrimSpace(event.Slack.MessageID) != "" {
		return "slack:" + strings.TrimSpace(event.Slack.ChannelID) + ":" + strings.TrimSpace(event.Slack.MessageID)
	}
	if event.GitHub != nil && strings.TrimSpace(event.GitHub.CommentID) != "" {
		return "gh-comment:" + strings.TrimSpace(event.GitHub.CommentID)
	}
	if event.Linear != nil && strings.TrimSpace(event.Linear.CommentID) != "" {
		return "lin-comment:" + strings.TrimSpace(event.Linear.CommentID)
	}
	return ""
}

// BuildEventListenerEvents expands any burst-coalesced proactive Event into its
// individual raw EventListenerEvents so `--on` rules evaluate each raw message's
// own sender, text, and metadata before per-listener folding runs.
func BuildEventListenerEvents(owner Owner, event Event) []reminder.EventListenerEvent {
	expanded := ExpandCoalescedEvents(event)
	out := make([]reminder.EventListenerEvent, 0, len(expanded))
	for _, raw := range expanded {
		ev, ok := BuildEventListenerEvent(owner, raw)
		if !ok {
			continue
		}
		out = append(out, ev)
	}
	return out
}

func partitionEventListenerResults(results []reminder.EventListenerTriggerResult) (delivered []reminder.EventListenerTriggerResult, skipped int) {
	for _, res := range results {
		if res.Skipped {
			skipped++
			continue
		}
		delivered = append(delivered, res)
	}
	return delivered, skipped
}

func canonicalEventListenerSource(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case SourceGitHub, "github_issue", "github_pr", "github_pull_request":
		return "github"
	case SourceLinear, "linear_issue", "linear_comment":
		return "linear"
	case SourceWebhook, "webhook_event":
		return "webhook"
	case reminder.ListenerSlack:
		return "slack"
	case reminder.ListenerGmail:
		return "gmail"
	case reminder.ListenerOutlook:
		return "outlook"
	case reminder.ListenerFeishuMail:
		return "feishu_mail"
	case reminder.ListenerGCal, "google_calendar", reminder.ListenerOutlookCalendar, "calendar":
		return "calendar"
	default:
		return ""
	}
}

func (s *Service) routeEventListenerEvent(ctx context.Context, owner Owner, event Event) ([]reminder.EventListenerTriggerResult, error) {
	reminders := s.reminderService()
	if reminders == nil {
		return nil, nil
	}
	listenerEvents := BuildEventListenerEvents(owner, event)
	if len(listenerEvents) == 0 {
		return nil, nil
	}
	var all []reminder.EventListenerTriggerResult
	var errs []error
	for _, listenerEv := range listenerEvents {
		res, err := reminders.TriggerEventListeners(ctx, listenerEv)
		if len(res) > 0 {
			all = append(all, res...)
		}
		if err != nil {
			if revoked(err) {
				return all, err
			}
			errs = append(errs, err)
		}
	}
	return all, errors.Join(errs...)
}

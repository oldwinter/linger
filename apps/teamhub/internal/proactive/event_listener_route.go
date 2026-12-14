package proactive

import (
	"context"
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
		Source:            source,
		Event:             strings.ToLower(strings.TrimSpace(event.Kind)),
		Subject:           strings.TrimSpace(event.ExternalID),
		Summary:           event.Summary,
		ActorKind:         string(ClassifyEventActor(event)),
		WebhookEndpointID: strings.TrimSpace(event.WebhookEndpointID),
	}
	if event.Actor != nil {
		out.ActorID = strings.TrimSpace(event.Actor.ID)
		out.ActorHandle = strings.TrimSpace(event.Actor.Handle)
		out.ActorDisplayName = strings.TrimSpace(event.Actor.DisplayName)
		out.ActorEmail = strings.TrimSpace(event.Actor.Email)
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
		if event.Webhook != nil {
			if out.WebhookEndpointID == "" {
				out.WebhookEndpointID = strings.TrimSpace(event.Webhook.WebhookID)
			}
			if subj := strings.TrimSpace(event.Webhook.SubjectKey); subj != "" {
				out.Subject = subj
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
			out.OnMine = event.Slack.IsOnMine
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
		out.Event = evKind
		out.Events = []string{evKind}
		if evKind == "mention" || (event.Slack != nil && event.Slack.IsMention) {
			out.Events = append(out.Events, "mention", "message")
		}
	case "gmail", "outlook", "feishu_mail":
		out.Event = "new_mail"
		out.Events = []string{"new_mail"}
		if event.Mail != nil {
			out.Title = strings.TrimSpace(event.Mail.Subject)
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
	listenerEv, ok := BuildEventListenerEvent(owner, event)
	if !ok {
		return nil, nil
	}
	return reminders.TriggerEventListeners(ctx, listenerEv)
}

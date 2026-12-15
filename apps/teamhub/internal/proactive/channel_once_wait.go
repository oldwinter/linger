package proactive

import (
	"strings"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/eventupgrade"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
)

// appendChannelAndWebhookOnceWaitEvents emits additional once_wait match keys
// for connected external channels/apps (source="channel") and secret-free
// webhook name/adapter keys (source="webhook") so Automations upgraded by the
// Schedule-to-Event Advisor fire in real time on inbound events.
func appendChannelAndWebhookOnceWaitEvents(owner Owner, event Event, existing []reminder.OnceWaitEvent) []reminder.OnceWaitEvent {
	seen := make(map[string]struct{}, len(existing)+4)
	for _, ev := range existing {
		seen[strings.ToLower(ev.Source)+"|"+strings.ToLower(ev.Key)] = struct{}{}
	}
	out := existing
	appendUnique := func(ev reminder.OnceWaitEvent) {
		k := strings.ToLower(strings.TrimSpace(ev.Source)) + "|" + strings.ToLower(strings.TrimSpace(ev.Key))
		if ev.Source == "" || ev.Key == "" {
			return
		}
		if _, exists := seen[k]; exists {
			return
		}
		seen[k] = struct{}{}
		out = append(out, ev)
	}

	if channelKey, channelKinds := normalizeChannelOnceWaitTarget(event); channelKey != "" {
		appendUnique(reminder.OnceWaitEvent{
			TenantID:          owner.TenantID,
			OwnerActorID:      owner.ActorID,
			Source:            "channel",
			Key:               channelKey,
			EventKind:         channelKinds[0],
			EventKinds:        channelKinds,
			Summary:           event.Summary,
			WebhookEndpointID: event.WebhookEndpointID,
		})
	}

	if event.Webhook != nil {
		kinds := []string{"webhook.received"}
		if rawKind := strings.ToLower(strings.TrimSpace(event.Kind)); rawKind != "" && rawKind != "webhook.received" {
			kinds = append(kinds, rawKind)
		}
		if slug := eventupgrade.NormalizeWebhookNameKey(event.Webhook.EndpointName); slug != "" {
			appendUnique(reminder.OnceWaitEvent{
				TenantID:          owner.TenantID,
				OwnerActorID:      owner.ActorID,
				Source:            string(SubscriptionSourceWebhook),
				Key:               "hook:" + slug,
				EventKind:         "webhook.received",
				EventKinds:        kinds,
				Summary:           event.Summary,
				WebhookEndpointID: event.WebhookEndpointID,
			})
		}
		if adapter := strings.ToLower(strings.TrimSpace(event.Webhook.Adapter)); adapter != "" {
			appendUnique(reminder.OnceWaitEvent{
				TenantID:          owner.TenantID,
				OwnerActorID:      owner.ActorID,
				Source:            string(SubscriptionSourceWebhook),
				Key:               "adapter:" + adapter,
				EventKind:         "webhook.received",
				EventKinds:        kinds,
				Summary:           event.Summary,
				WebhookEndpointID: event.WebhookEndpointID,
			})
		}
	}
	return out
}

func normalizeChannelOnceWaitTarget(event Event) (string, []string) {
	source := strings.ToLower(strings.TrimSpace(event.Source))
	rawKind := strings.ToLower(strings.TrimSpace(event.Kind))
	switch source {
	case "slack":
		kinds := []string{"message", "mention"}
		if rawKind != "" {
			kinds = append(kinds, rawKind)
		}
		return "slack", kinds
	case "gmail", "outlook", "feishu_mail":
		kinds := []string{"new_mail"}
		if rawKind != "" {
			kinds = append(kinds, rawKind)
		}
		return source, kinds
	case "google_calendar", "gcal":
		kinds := []string{"event_updated"}
		if rawKind != "" {
			kinds = append(kinds, rawKind)
		}
		return "google_calendar", kinds
	case "outlook_calendar":
		kinds := []string{"event_updated"}
		if rawKind != "" {
			kinds = append(kinds, rawKind)
		}
		return "outlook_calendar", kinds
	case "wechat", "telegram", "discord":
		kinds := []string{"message"}
		if rawKind != "" {
			kinds = append(kinds, rawKind)
		}
		return source, kinds
	default:
		return "", nil
	}
}

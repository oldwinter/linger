package proactive

import (
	"testing"
)

func TestBuildOnceWaitEventsIncludesChannelAndWebhookKeys(t *testing.T) {
	t.Parallel()

	owner := Owner{TenantID: "ten_1", ActorID: "act_human"}

	slackEvents := BuildOnceWaitEvents(owner, Event{
		TenantID:     owner.TenantID,
		OwnerActorID: owner.ActorID,
		Source:       "slack",
		ExternalID:   "msg_1",
		Kind:         "mention",
		Summary:      "New Slack mention",
	})
	if len(slackEvents) != 1 || slackEvents[0].Source != "channel" || slackEvents[0].Key != "slack" {
		t.Fatalf("expected channel once_wait event for slack, got %+v", slackEvents)
	}

	whEvent, err := WebhookEvent(WebhookEventInput{
		WebhookEndpointID: "wh_0123456789abcdef",
		EndpointName:      "Deploy Alerts",
		TenantID:          owner.TenantID,
		OwnerActorID:      owner.ActorID,
		Adapter:           "stripe",
		EventType:         "invoice.payment_failed",
		SubjectKey:        "sub_1",
		DeliveryID:        "del_1",
		Summary:           "Payment failed",
	})
	if err != nil {
		t.Fatalf("WebhookEvent: %v", err)
	}
	whOnceWaits := BuildOnceWaitEvents(owner, whEvent)
	var hasHookSlug, hasAdapter bool
	for _, ev := range whOnceWaits {
		if ev.Source == "webhook" && ev.Key == "hook:deploy-alerts" {
			hasHookSlug = true
		}
		if ev.Source == "webhook" && ev.Key == "adapter:stripe" {
			hasAdapter = true
		}
	}
	if !hasHookSlug || !hasAdapter {
		t.Fatalf("expected hook:deploy-alerts and adapter:stripe keys, got %+v", whOnceWaits)
	}
}

package proactive

import (
	"context"
	"encoding/json"
	"slices"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// Completed proactive jobs retain the original structured event, even for
// non-matches. Webhooks routed synchronously have no job. Read only their
// metadata and never try to reconstruct actors or text from a redacted preview.
const backtestHistorySQL = `
 SELECT occurred, payload, hook, adapter, subject, dedupe FROM (
 SELECT created_at AS occurred, id::text AS tie, args->'event' AS payload,
        '' AS hook, '' AS adapter, '' AS subject, '' AS dedupe
 FROM river_job
 WHERE kind='proactive.event' AND state='completed'
 AND created_at >= $3 AND created_at < $4
 AND args->'event'->>'tenant_id'=$1 AND args->'event'->>'owner_actor_id'=$2
 AND args->'event'->>'source'=ANY($5::text[])
 UNION ALL
 SELECT received_at, id, NULL, webhook_id, adapter, subject_key, dedupe_key
 FROM webhook_deliveries
 WHERE tenant_id=$1 AND owner_actor_id=$2
 AND received_at >= $3 AND received_at < $4
 AND status IN ('routed_subscription','routed_room','routed_once_wait','routed_event_listener')
 AND (CASE WHEN adapter IN ('github','linear') THEN adapter ELSE 'webhook' END)=ANY($5::text[])
 ) samples ORDER BY occurred, tie LIMIT $6`

func historySources(sources []string) []string {
	out := slices.Clone(sources)
	for _, source := range sources {
		switch source {
		case "github":
			out = append(out, "github_issue", "github_pr", "github_pull_request")
		case "linear":
			out = append(out, "linear_issue", "linear_comment")
		case "calendar":
			out = append(out, "gcal", "google_calendar", "outlook_calendar")
		case "webhook":
			out = append(out, "webhook_event")
		case "channel":
			out = append(out, "slack", "gmail", "outlook", "feishu_mail", "gcal", "google_calendar", "outlook_calendar", "wechat", "telegram", "discord")
		}
	}
	return out
}

type historyRow struct {
	At                             time.Time
	Payload                        []byte
	Hook, Adapter, Subject, Dedupe string
}

func (r historyRow) event(owner Owner) Event {
	if r.Hook == "" {
		var event Event
		if json.Unmarshal(r.Payload, &event) != nil {
			return Event{}
		}
		return event
	}
	event := Event{TenantID: owner.TenantID, OwnerActorID: owner.ActorID, WebhookEndpointID: r.Hook, Source: SourceWebhook,
		Webhook: &WebhookRef{WebhookID: r.Hook, SubjectKey: r.Subject, DedupeKey: r.Dedupe}}
	if r.Adapter == "github" || r.Adapter == "linear" {
		event.Source = r.Adapter
	}
	return event
}

// ReadBacktestHistory runs only in the caller's read-only snapshot. Cache
// authority decisions per grant generation or endpoint for this request only.
func ReadBacktestHistory(ctx context.Context, tx pgx.Tx, auth reminder.Authority, start, end time.Time, sources []string, limit int) ([]reminder.BacktestEvent, bool, error) {
	owner := Owner{TenantID: auth.TenantID, ActorID: auth.ActorID}
	rows, err := tx.Query(ctx, backtestHistorySQL, owner.TenantID, owner.ActorID, start, end, historySources(sources), limit+1)
	if err != nil {
		return nil, false, err
	}
	records, err := pgx.CollectRows(rows, pgx.RowToStructByPos[historyRow])
	if err != nil {
		return nil, false, err
	}
	truncated := len(records) > limit
	q := store.New(tx)
	allowed := make(map[string]bool)
	var out []reminder.BacktestEvent
	for _, record := range records[:min(len(records), limit)] {
		if err := ctx.Err(); err != nil {
			return nil, false, err
		}
		event := record.event(owner)
		if event.TenantID != owner.TenantID || event.OwnerActorID != owner.ActorID || event.authorityCount() != 1 {
			continue
		}
		key := eventAuthorityKey(event)
		if _, ok := allowed[key]; !ok {
			if event.Grant != nil {
				allowed[key], err = historyGrantActive(ctx, tx, q, auth, event.Grant)
			} else {
				err = event.authorize(ctx, q)
				allowed[key] = err == nil
			}
			if err != nil && !revoked(err) {
				return nil, false, err
			}
		}
		if !allowed[key] {
			continue
		}
		for _, raw := range ExpandCoalescedEvents(event) {
			if len(out) == limit {
				return out, true, nil
			}
			listener, ok := BuildEventListenerEvent(owner, raw)
			if !ok {
				source := canonicalEventListenerSource(raw.Source)
				if source == "" && slices.Contains(sources, "channel") {
					source = "channel"
				}
				if source == "" {
					continue
				}
				listener = reminder.EventListenerEvent{Source: source}
			}
			waits := BuildOnceWaitEvents(owner, raw)
			out = append(out, reminder.BacktestEvent{
				At: record.At, Listener: listener, Waits: waits,
				MetadataOnly: record.Hook != "",
				Incomplete:   record.Hook == "" && (raw.validate() != nil || !ok && len(waits) == 0),
			})
		}
	}
	return out, truncated, nil
}

// GrantReference.CheckForOwner takes FOR SHARE. Mirror the same generation,
// active registration and account checks without locking the live connection.
func historyGrantActive(ctx context.Context, tx pgx.Tx, q *store.Queries, auth reminder.Authority, g *reminder.GrantReference) (bool, error) {
	if g.TenantID != auth.TenantID || g.ID == "" || g.Revision < 1 {
		return false, nil
	}
	room, direct, err := reminder.AnotherMeRoom(ctx, q, auth.TenantID, auth.RoomID)
	if err != nil {
		return false, err
	}
	if direct && room.AgentActorID != g.AgentActorID {
		return false, nil
	}
	var ok bool
	err = tx.QueryRow(ctx, `SELECT EXISTS(
 SELECT 1 FROM external_connection_agent_grants g
 JOIN external_connections c ON c.id=g.connection_id AND c.status='active'
 JOIN actors a ON a.account_id=c.account_id AND a.tenant_id=g.tenant_id AND a.id=$2
 JOIN agent_registrations r ON r.tenant_id=g.tenant_id AND r.actor_id=g.agent_actor_id AND r.status='active'
 WHERE g.tenant_id=$1 AND g.id=$3 AND g.revision=$4 AND g.connection_id=$5 AND g.agent_actor_id=$6 AND g.status='active'
 )`, auth.TenantID, auth.ActorID, g.ID, g.Revision, g.ConnectionID, g.AgentActorID).Scan(&ok)
	return ok, err
}

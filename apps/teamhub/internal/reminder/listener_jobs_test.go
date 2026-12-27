package reminder

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/composio"
)

func pollTestProvider(t *testing.T, respond func(string, map[string]string) (int, any)) *composio.Client {
	t.Helper()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var request struct {
			Endpoint   string                         `json:"endpoint"`
			Parameters []struct{ Name, Value string } `json:"parameters"`
		}
		if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
			t.Error(err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		params := map[string]string{}
		for _, p := range request.Parameters {
			params[p.Name] = p.Value
		}
		status, data := respond(request.Endpoint, params)
		payload, err := json.Marshal(map[string]any{"status": status, "data": data, "headers": map[string]string{"retry-after": "125"}})
		if err != nil {
			t.Error(err)
			return
		}
		_, _ = w.Write(payload) // Bounded readers intentionally close oversized responses early.
	}))
	t.Cleanup(server.Close)
	client, err := composio.New(composio.Config{BaseURL: server.URL, APIKey: "synthetic", EnvironmentKey: "test", HTTPClient: server.Client()})
	if err != nil {
		t.Fatal(err)
	}
	client.SetConnectionAuthority(func(context.Context, string) (composio.ConnectionBinding, error) {
		return composio.ConnectionBinding{UserID: client.UserIDForAccount("account_test"), ToolkitSlug: "gmail", AuthConfigID: "ac_test"}, nil
	})
	return client
}

func persistedPollCursor(t *testing.T, cursor pollCursor) pollCursor {
	t.Helper()
	raw, err := cursor.encode()
	if err != nil {
		t.Fatal(err)
	}
	return decodePollCursor(raw)
}

func TestGmailPollResumesSixPagesAndSkipsMissingMessage(t *testing.T) {
	t.Parallel()
	historyCalls := 0
	provider := pollTestProvider(t, func(endpoint string, p map[string]string) (int, any) {
		if endpoint == "/gmail/v1/users/me/history" {
			historyCalls++
			page := 1
			if p["pageToken"] != "" {
				page, _ = strconv.Atoi(p["pageToken"])
			}
			if p["startHistoryId"] != "100" || page != historyCalls {
				t.Errorf("history request %v call %d", p, historyCalls)
			}
			next := ""
			if page < 6 {
				next = strconv.Itoa(page + 1)
			}
			return 200, map[string]any{"historyId": "200", "nextPageToken": next, "history": []any{map[string]any{"messagesAdded": []any{
				map[string]any{"message": map[string]string{"id": fmt.Sprint(page)}},
				map[string]any{"message": map[string]string{"id": "deleted"}},
			}}}}
		}
		if endpoint == "/gmail/v1/users/me/messages/deleted" {
			return 404, map[string]any{}
		}
		return 200, map[string]any{"id": fmt.Sprint(historyCalls), "threadId": "thread", "labelIds": []string{"INBOX"}}
	})
	cursor := pollCursor{V: "100"}
	for i := 1; i <= 6; i++ {
		read, err := fetchGmail(context.Background(), provider, "ca", ListenerSpec{}, cursor)
		if err != nil || len(read.events) != 1 || read.events[0].MessageID != fmt.Sprint(i) {
			t.Fatalf("page %d: %+v %v", i, read, err)
		}
		cursor = persistedPollCursor(t, read.cursor)
		if i < 6 && (cursor.V != "100" || cursor.PageToken != fmt.Sprint(i+1) || read.nextPoll != time.Minute) {
			t.Fatalf("advanced before last page: %+v", read)
		}
	}
	if cursor.V != "200" || cursor.PageToken != "" || historyCalls != 6 {
		t.Fatalf("final cursor %+v, calls %d", cursor, historyCalls)
	}
}

func TestGmailPollKeepsHistoryOnFailedReadAndInvalidPage(t *testing.T) {
	t.Parallel()
	for _, status := range []int{401, 403, 500, 400} {
		t.Run(strconv.Itoa(status), func(t *testing.T) {
			provider := pollTestProvider(t, func(_ string, _ map[string]string) (int, any) { return status, map[string]any{} })
			cursor := pollCursor{V: "100", PageToken: "page2"}
			read, err := fetchGmail(context.Background(), provider, "ca", ListenerSpec{}, cursor)
			if status == 400 {
				if err != nil || read.cursor.V != "100" || read.cursor.PageToken != "" {
					t.Fatalf("invalid continuation should replay committed history: %+v %v", read, err)
				}
			} else if err == nil {
				t.Fatal("failed provider read was accepted")
			}
			if cursor.V != "100" || cursor.PageToken != "page2" {
				t.Fatal("input cursor mutated on error")
			}
		})
	}
}

func TestSlackPollCommitsPagesAndRotatesChannelsAcrossRateLimit(t *testing.T) {
	t.Parallel()
	historyCalls := 0
	provider := pollTestProvider(t, func(endpoint string, p map[string]string) (int, any) {
		switch endpoint {
		case "/auth.test":
			return 200, map[string]any{"ok": true, "team_id": "T", "user_id": "U"}
		case "/conversations.list":
			if p["cursor"] == "" {
				return 200, map[string]any{"ok": true, "channels": []any{map[string]string{"id": "A", "name": "first"}}, "response_metadata": map[string]string{"next_cursor": "second"}}
			}
			return 200, map[string]any{"ok": true, "channels": []any{map[string]string{"id": "B", "name": "second"}}}
		case "/conversations.history":
			historyCalls++
			if p["limit"] != "15" {
				t.Errorf("unexpected limit %v", p)
			}
			switch historyCalls {
			case 1:
				if p["channel"] != "A" || p["oldest"] != "10" || p["cursor"] != "" {
					t.Errorf("first page %v", p)
				}
				return 200, map[string]any{"ok": true, "messages": []any{map[string]string{"ts": "12", "user": "other", "text": "<@U> first"}}, "has_more": true, "response_metadata": map[string]string{"next_cursor": "A2"}}
			case 2:
				return 429, map[string]any{}
			case 3:
				if p["channel"] != "A" || p["oldest"] != "10" || p["cursor"] != "A2" {
					t.Errorf("resume page %v", p)
				}
				return 200, map[string]any{"ok": true, "messages": []any{map[string]string{"ts": "11", "user": "other", "text": "<@U> second"}}}
			case 4:
				if p["channel"] != "B" || p["oldest"] != "20" || p["cursor"] != "" {
					t.Errorf("next channel %v", p)
				}
				return 200, map[string]any{"ok": true, "messages": []any{map[string]string{"ts": "21", "user": "other", "text": "<@U> third"}}}
			}
		}
		t.Errorf("unexpected request %s %v", endpoint, p)
		return 500, map[string]any{}
	})
	spec := ListenerSpec{Channel: "*", PollIntervalSeconds: 600, Match: &ListenerMatch{Kind: "mention"}}
	cursor := pollCursor{Channels: map[string]string{"A": "10", "B": "20"}}
	first, err := fetchSlack(context.Background(), provider, "ca", spec, cursor)
	if err != nil || len(first.events) != 1 || !first.events[0].IsMention {
		t.Fatalf("first page %+v %v", first, err)
	}
	cursor = persistedPollCursor(t, first.cursor)
	if cursor.Channels["A"] != "10" || cursor.Slack.PageToken != "A2" {
		t.Fatalf("premature channel advance: %+v", cursor)
	}
	if _, err = fetchSlack(context.Background(), provider, "ca", spec, cursor); err == nil {
		t.Fatal("missing rate limit")
	} else {
		var limited *composio.RateLimitError
		if !errors.As(err, &limited) || pollFailureDelay(10*time.Minute, err) != 125*time.Second {
			t.Fatalf("retry lost provider delay: %v", err)
		}
	}
	cursor = persistedPollCursor(t, cursor)
	second, err := fetchSlack(context.Background(), provider, "ca", spec, cursor)
	if err != nil || len(second.events) != 1 || second.events[0].MessageID != "11" {
		t.Fatalf("second page %+v %v", second, err)
	}
	cursor = persistedPollCursor(t, second.cursor)
	if cursor.Channels["A"] != "12" || cursor.Slack.ChannelID != "B" || cursor.Slack.PageToken != "" {
		t.Fatalf("completed A %+v", cursor)
	}
	third, err := fetchSlack(context.Background(), provider, "ca", spec, cursor)
	if err != nil || len(third.events) != 1 || third.events[0].MessageID != "21" || third.cursor.Slack.ChannelID != "A" || historyCalls != 4 {
		t.Fatalf("next channel %+v calls=%d err=%v", third, historyCalls, err)
	}
}

func TestSlackDiscoveryPreservesMentionsWhileChannelsWait(t *testing.T) {
	t.Parallel()
	historyCalls := 0
	boundary, mentionTS := "", ""
	provider := pollTestProvider(t, func(endpoint string, p map[string]string) (int, any) {
		switch endpoint {
		case "/auth.test":
			return http.StatusOK, map[string]any{"ok": true, "team_id": "T", "user_id": "U"}
		case "/conversations.list":
			return http.StatusOK, map[string]any{"ok": true, "channels": []any{map[string]string{"id": "A"}, map[string]string{"id": "B"}}}
		case "/conversations.history":
			historyCalls++
			if boundary == "" || p["oldest"] != boundary {
				t.Errorf("history must start at the persisted discovery boundary: %v", p)
			}
			messages := []any{}
			// Simulate Slack filtering an old message and the mention arriving in B
			// after discovery, while A still has its turn to poll.
			for _, ts := range []string{"1000000000.000000", mentionTS} {
				if p["channel"] == "B" && ts != "" && ts > p["oldest"] {
					messages = append(messages, map[string]string{"ts": ts, "text": "<@U> please review"})
				}
			}
			return http.StatusOK, map[string]any{"ok": true, "messages": messages}
		default:
			t.Errorf("unexpected request %s", endpoint)
			return http.StatusInternalServerError, nil
		}
	})
	spec := ListenerSpec{Channel: "*", PollIntervalSeconds: 600, Match: &ListenerMatch{Kind: "mention"}}
	read, err := fetchSlack(context.Background(), provider, "ca", spec, pollCursor{})
	if err != nil || historyCalls != 0 || len(read.events) != 0 || read.nextPoll != time.Minute {
		t.Fatalf("discovery must persist before history: %+v calls=%d err=%v", read, historyCalls, err)
	}
	cursor := persistedPollCursor(t, read.cursor)
	boundary = cursor.Channels["A"]
	if boundary == "" || cursor.Channels["B"] != boundary {
		t.Fatalf("channels did not share a discovery boundary: %+v", cursor)
	}
	mentionTS = fmt.Sprintf("%d.000000", time.Now().Unix()+1)
	read, err = fetchSlack(context.Background(), provider, "ca", spec, cursor)
	if err != nil || len(read.events) != 0 || read.cursor.Slack.ChannelID != "B" {
		t.Fatalf("first channel poll: %+v %v", read, err)
	}
	read, err = fetchSlack(context.Background(), provider, "ca", spec, persistedPollCursor(t, read.cursor))
	if err != nil || historyCalls != 2 || len(read.events) != 1 || read.events[0].MessageID != mentionTS || !read.events[0].IsMention {
		t.Fatalf("mention during rotation lost or history replayed: %+v calls=%d err=%v", read, historyCalls, err)
	}
}

func TestSlackDiscoveryKeepsExistingChannelContinuation(t *testing.T) {
	t.Parallel()
	provider := pollTestProvider(t, func(endpoint string, _ map[string]string) (int, any) {
		if endpoint == "/auth.test" {
			return http.StatusOK, map[string]any{"ok": true, "team_id": "T", "user_id": "U"}
		}
		if endpoint == "/conversations.list" {
			return http.StatusOK, map[string]any{"ok": true, "channels": []any{map[string]string{"id": "A"}, map[string]string{"id": "B"}}}
		}
		t.Errorf("history must wait for discovery to persist: %s", endpoint)
		return http.StatusInternalServerError, nil
	})
	cursor := pollCursor{Channels: map[string]string{"A": "10"}, Slack: &slackPollCursor{ChannelID: "A", PageToken: "A2", Newest: "12"}}
	read, err := fetchSlack(context.Background(), provider, "ca", ListenerSpec{}, cursor)
	if err != nil {
		t.Fatal(err)
	}
	cursor = persistedPollCursor(t, read.cursor)
	if cursor.Channels["A"] != "10" || cursor.Channels["B"] == "" || cursor.Slack.ChannelID != "A" || cursor.Slack.PageToken != "A2" || cursor.Slack.Newest != "12" {
		t.Fatalf("discovery reset an existing checkpoint or page: %+v", cursor)
	}
}

func TestSlackEmptyChannelBootstrapsWithoutReplayingLaterMessages(t *testing.T) {
	t.Parallel()
	calls := 0
	newTS := ""
	provider := pollTestProvider(t, func(endpoint string, p map[string]string) (int, any) {
		if endpoint == "/auth.test" {
			return http.StatusOK, map[string]any{"ok": true, "team_id": "T", "user_id": "U"}
		}
		if endpoint == "/conversations.list" {
			return http.StatusOK, map[string]any{"ok": true, "channels": []any{map[string]string{"id": "A", "name": "first"}}}
		}
		calls++
		messages := []any{}
		if calls > 1 && newTS > p["oldest"] {
			messages = append(messages, map[string]string{"ts": newTS, "text": "new message"})
		}
		return http.StatusOK, map[string]any{"ok": true, "messages": messages}
	})
	spec := ListenerSpec{Channel: "*", PollIntervalSeconds: 600}
	read, err := fetchSlack(context.Background(), provider, "ca", spec, pollCursor{})
	if err != nil || len(read.events) != 0 || !read.cursor.bootstrapped() || calls != 0 {
		t.Fatalf("bootstrap %+v %v", read, err)
	}
	boundary := read.cursor.Channels["A"]
	newTS = fmt.Sprintf("%d.000000", time.Now().Unix()+1)
	read, err = fetchSlack(context.Background(), provider, "ca", spec, persistedPollCursor(t, read.cursor))
	if err != nil || len(read.events) != 0 || read.cursor.Channels["A"] != boundary {
		t.Fatalf("empty poll lost boundary: %+v %v", read, err)
	}
	read, err = fetchSlack(context.Background(), provider, "ca", spec, persistedPollCursor(t, read.cursor))
	if err != nil || len(read.events) != 1 || read.events[0].MessageID != newTS || calls != 2 {
		t.Fatalf("new message dropped: %+v %v", read, err)
	}
}

func TestSlackExpiredPageReplaysTheCommittedChannelCheckpoint(t *testing.T) {
	t.Parallel()
	historyCalls := 0
	provider := pollTestProvider(t, func(endpoint string, p map[string]string) (int, any) {
		switch endpoint {
		case "/auth.test":
			return 200, map[string]any{"ok": true, "team_id": "T", "user_id": "U"}
		case "/conversations.list":
			return 200, map[string]any{"ok": true, "channels": []any{map[string]string{"id": "A", "name": "first"}, map[string]string{"id": "B", "name": "second"}}}
		case "/conversations.history":
			historyCalls++
			if p["channel"] == "B" {
				if p["oldest"] != "20" || p["cursor"] != "" {
					t.Errorf("invalid next channel position: %v", p)
				}
				return 200, map[string]any{"ok": true, "messages": []any{map[string]string{"ts": "21", "text": "next channel"}}}
			}
			if p["oldest"] != "10" {
				t.Errorf("lost committed checkpoint: %v", p)
			}
			if historyCalls == 1 {
				if p["cursor"] != "expired" {
					t.Errorf("expected expired continuation: %v", p)
				}
				return 200, map[string]any{"ok": false, "error": "invalid_cursor"}
			}
			if p["cursor"] != "" {
				t.Errorf("reused expired continuation: %v", p)
			}
			return 200, map[string]any{"ok": true, "messages": []any{
				map[string]string{"ts": "12", "text": "previously delivered"},
				map[string]string{"ts": "11", "text": "not yet delivered"},
			}}
		}
		t.Errorf("unexpected endpoint %s", endpoint)
		return 500, nil
	})
	cursor := pollCursor{Channels: map[string]string{"A": "10", "B": "20"}, Slack: &slackPollCursor{ChannelID: "A", PageToken: "expired", Newest: "12"}}
	spec := ListenerSpec{Channel: "*", PollIntervalSeconds: 600}
	read, err := fetchSlack(context.Background(), provider, "ca", spec, cursor)
	if err != nil || len(read.events) != 0 || read.cursor.Channels["A"] != "10" || read.cursor.Slack.PageToken != "" || read.nextPoll != time.Minute {
		t.Fatalf("expired continuation must retain the committed checkpoint: %+v %v", read, err)
	}
	if cursor.Slack.PageToken != "expired" {
		t.Fatal("input cursor mutated before persistence")
	}
	read, err = fetchSlack(context.Background(), provider, "ca", spec, persistedPollCursor(t, read.cursor))
	if err != nil || len(read.events) != 2 || read.events[0].EventID != "A:12" || read.events[1].EventID != "A:11" || read.cursor.Channels["A"] != "12" || read.cursor.Slack.ChannelID != "B" || historyCalls != 2 {
		t.Fatalf("replay must preserve event identities for receipt deduplication: %+v %v", read, err)
	}
	read, err = fetchSlack(context.Background(), provider, "ca", spec, persistedPollCursor(t, read.cursor))
	if err != nil || len(read.events) != 1 || read.events[0].EventID != "B:21" || read.cursor.Slack.ChannelID != "A" || historyCalls != 3 {
		t.Fatalf("next channel stalled after cursor recovery: %+v %v", read, err)
	}
}

func TestGmailPollReadsBodyInsteadOfPreview(t *testing.T) {
	t.Parallel()
	calls := 0
	body := strings.Repeat("Background information. ", 120) + "Payment failed. Update your card today or service stops."
	provider := pollTestProvider(t, func(endpoint string, p map[string]string) (int, any) {
		calls++
		if endpoint == "/gmail/v1/users/me/history" {
			return 200, map[string]any{"historyId": "200", "history": []any{map[string]any{"messagesAdded": []any{map[string]any{"message": map[string]string{"id": "m1"}}}}}}
		}
		if endpoint != "/gmail/v1/users/me/messages/m1" || p["format"] != "full" {
			t.Errorf("unexpected body request: %s %v", endpoint, p)
		}
		return 200, map[string]any{"id": "m1", "threadId": "t1", "snippet": "Account update", "payload": map[string]any{"mimeType": "text/plain", "body": map[string]string{"data": base64.RawURLEncoding.EncodeToString([]byte(body))}}}
	})
	read, err := fetchGmail(context.Background(), provider, "ca", ListenerSpec{}, pollCursor{V: "100"})
	if err != nil || len(read.events) != 1 || read.events[0].Snippet != body || calls != 2 || read.cursor.V != "200" {
		t.Fatalf("body lost or extra requests: events=%d calls=%d err=%v", len(read.events), calls, err)
	}
}

func TestOutlookPollHydratesNewMailAndPreservesCursorOnBodyFailure(t *testing.T) {
	t.Parallel()
	for _, status := range []int{200, 404, 403, 500} {
		t.Run(strconv.Itoa(status), func(t *testing.T) {
			calls := 0
			provider := pollTestProvider(t, func(endpoint string, p map[string]string) (int, any) {
				if endpoint == "/v1.0/me/mailFolders/inbox/messages/delta" {
					return 200, map[string]any{"@odata.deltaLink": "https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=new", "value": []any{
						map[string]string{"id": "old", "createdDateTime": "2026-10-27T00:00:00Z"},
						map[string]string{"id": "m1", "subject": "Account update", "bodyPreview": "unhelpful preview", "createdDateTime": "2026-10-29T01:00:00Z"},
					}}
				}
				calls++
				if endpoint != "/v1.0/me/messages/m1" || p["$select"] != "body" {
					t.Errorf("body requested for wrong mail: %s %v", endpoint, p)
				}
				return status, map[string]any{"body": map[string]string{"contentType": "html", "content": "<style>padding</style><div hidden>preview</div><p>Update your card today.</p>"}}
			})
			cursor := pollCursor{V: "https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=old", Channels: map[string]string{"since": "2026-10-28T00:00:00Z"}}
			read, err := fetchOutlook(context.Background(), provider, "ca", ListenerSpec{}, cursor)
			if calls != 1 {
				t.Fatalf("body requests=%d", calls)
			}
			switch status {
			case 200:
				if err != nil || len(read.events) != 1 || read.events[0].Snippet != "Update your card today." || read.cursor.V == cursor.V {
					t.Fatalf("read=%+v err=%v", read, err)
				}
			case 404:
				if err != nil || len(read.events) != 0 || read.cursor.V == cursor.V {
					t.Fatalf("deleted mail was not skipped: %+v %v", read, err)
				}
			default:
				if err == nil || read.cursor.V != "" {
					t.Fatalf("body failure must not commit a new cursor: %+v %v", read, err)
				}
			}
		})
	}
}

func TestOversizedMailDoesNotBlockLaterMessages(t *testing.T) {
	t.Parallel()
	for _, source := range []string{"gmail", "outlook"} {
		t.Run(source, func(t *testing.T) {
			metadataReads := 0
			provider := pollTestProvider(t, func(endpoint string, p map[string]string) (int, any) {
				switch endpoint {
				case "/gmail/v1/users/me/history":
					return 200, map[string]any{"historyId": "200", "history": []any{map[string]any{"messagesAdded": []any{
						map[string]any{"message": map[string]string{"id": "large"}}, map[string]any{"message": map[string]string{"id": "small"}},
					}}}}
				case "/v1.0/me/mailFolders/inbox/messages/delta":
					return 200, map[string]any{"@odata.deltaLink": "next", "value": []any{
						map[string]string{"id": "large", "subject": "Large notice", "createdDateTime": "2026-10-29T01:00:00Z"},
						map[string]string{"id": "small", "subject": "Reply today", "createdDateTime": "2026-10-29T01:00:00Z"},
					}}
				}
				large := strings.HasSuffix(endpoint, "/large")
				body := "Please reply today."
				if large {
					body = strings.Repeat("x", 3<<20)
				}
				if source == "outlook" {
					return 200, map[string]any{"body": map[string]string{"contentType": "html", "content": body}}
				}
				id := "small"
				if large {
					id = "large"
				}
				message := map[string]any{"id": id, "threadId": id, "labelIds": []string{"INBOX"}, "payload": map[string]any{"mimeType": "text/plain", "body": map[string]string{"data": base64.RawURLEncoding.EncodeToString([]byte(body))}}}
				if p["format"] == "metadata" {
					metadataReads++
					message["payload"] = map[string]any{"headers": []map[string]string{{"name": "Subject", "value": "Large notice"}}}
				}
				return 200, message
			})
			var read pollRead
			var err error
			if source == "gmail" {
				read, err = fetchGmail(context.Background(), provider, "ca", ListenerSpec{}, pollCursor{V: "100"})
			} else {
				read, err = fetchOutlook(context.Background(), provider, "ca", ListenerSpec{}, pollCursor{V: "https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=old", Channels: map[string]string{"since": "2026-10-28T00:00:00Z"}})
			}
			if err != nil || len(read.events) != 2 {
				t.Fatalf("large mail stalled page: count=%d err=%v", len(read.events), err)
			}
			if !strings.Contains(read.events[0].Snippet, "exceeded the read limit") || read.events[1].Snippet != "Please reply today." {
				t.Fatal("missing body must be explicit while later mail stays readable")
			}
			if source == "gmail" && (metadataReads != 1 || read.cursor.V != "200" || read.events[0].Subject != "Large notice") {
				t.Fatal("Gmail must retain headers and advance history")
			}
			if source == "outlook" && read.cursor.V != "next" {
				t.Fatal("Outlook must advance delta")
			}
		})
	}
}

func TestNextAlignedPollAtConvergesConnectionsPerRoomAndSpreadsRooms(t *testing.T) {
	t.Parallel()
	interval := 10 * time.Minute
	roomA := "room_alpha"
	baseNow := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)
	slot := nextAlignedPollAt(baseNow, interval, roomA)
	guard := min(listenerPollGridGuard, interval/4)
	if !slot.After(baseNow.Add(guard)) || slot.After(baseNow.Add(guard+interval)) {
		t.Fatalf("slot %s out of expected range for now=%s", slot, baseNow)
	}
	if slot.Nanosecond() != 0 {
		t.Fatalf("slot %s must use whole-second precision", slot)
	}

	// Multiple connections in the same Room converge onto the identical next
	// grid tick despite staggered completion times, error-recovery offsets,
	// or finishing slightly early / right on the previous boundary.
	wantNext := slot.Add(interval)
	for _, tc := range []struct {
		name string
		now  time.Time
	}{
		{"on boundary", slot},
		{"10ms before boundary", slot.Add(-10 * time.Millisecond)},
		{"inside guard margin before boundary", slot.Add(-20 * time.Second)},
		{"fast poll after boundary", slot.Add(150 * time.Millisecond)},
		{"slow poll hydration after boundary", slot.Add(42 * time.Second)},
		{"recovered after error backoff", slot.Add(3*time.Minute + 15*time.Second)},
	} {
		got := nextAlignedPollAt(tc.now, interval, roomA)
		if !got.Equal(wantNext) {
			t.Errorf("%s: got %s, want %s", tc.name, got, wantNext)
		}
	}

	// Finishing well ahead of a grid slot (outside the guard margin) snaps to it.
	if got := nextAlignedPollAt(slot.Add(-2*time.Minute), interval, roomA); !got.Equal(slot) {
		t.Fatalf("well before boundary: got %s, want %s", got, slot)
	}

	// Different Rooms distribute across the interval rather than colliding.
	phases := make(map[time.Duration]struct{})
	for i := range 50 {
		s := nextAlignedPollAt(baseNow, interval, fmt.Sprintf("room_%d", i))
		phases[s.Sub(s.Truncate(interval))] = struct{}{}
	}
	if len(phases) < 30 {
		t.Fatalf("expected rooms to distribute across interval, got only %d distinct phases", len(phases))
	}
}

func TestNextPollAtKeepsFastDrainUnalignedAndSnapsSteadyState(t *testing.T) {
	t.Parallel()
	interval := 10 * time.Minute
	roomID := "room_drain"
	now := time.Date(2026, 12, 1, 14, 2, 13, 0, time.UTC)

	fast := nextPollAt(now, interval, time.Minute, roomID)
	if !fast.Equal(now.Add(time.Minute)) {
		t.Fatalf("fast drain should stay unaligned at now+1m: got %s, want %s", fast, now.Add(time.Minute))
	}

	steady := nextPollAt(now, interval, 0, roomID)
	want := nextAlignedPollAt(now, interval, roomID)
	if !steady.Equal(want) {
		t.Fatalf("steady state should align to Room grid: got %s, want %s", steady, want)
	}
}

func TestSlackPollAlignsSingleChannelAndRotatesMultiChannel(t *testing.T) {
	t.Parallel()
	makeProvider := func(channels []map[string]string) *composio.Client {
		return pollTestProvider(t, func(endpoint string, _ map[string]string) (int, any) {
			switch endpoint {
			case "/auth.test":
				return http.StatusOK, map[string]any{"ok": true, "team_id": "T", "user_id": "U"}
			case "/conversations.list":
				return http.StatusOK, map[string]any{"ok": true, "channels": channels}
			case "/conversations.history":
				return http.StatusOK, map[string]any{"ok": true, "messages": []any{}}
			default:
				return http.StatusInternalServerError, nil
			}
		})
	}

	single := makeProvider([]map[string]string{{"id": "A", "name": "general"}})
	spec := ListenerSpec{Channel: "*", PollIntervalSeconds: 600, Match: &ListenerMatch{Kind: "mention"}}
	read, err := fetchSlack(context.Background(), single, "ca", spec, pollCursor{Channels: map[string]string{"A": "10"}})
	if err != nil {
		t.Fatal(err)
	}
	if read.nextPoll != 0 {
		t.Fatalf("single-channel Slack should use steady-state aligned poll (nextPoll=0), got %v", read.nextPoll)
	}

	multi := makeProvider([]map[string]string{{"id": "A", "name": "general"}, {"id": "B", "name": "eng"}, {"id": "C", "name": "ops"}})
	read, err = fetchSlack(context.Background(), multi, "ca", spec, pollCursor{Channels: map[string]string{"A": "10", "B": "10", "C": "10"}})
	if err != nil {
		t.Fatal(err)
	}
	if read.nextPoll != 200*time.Second {
		t.Fatalf("multi-channel Slack should rotate at interval/channels (200s), got %v", read.nextPoll)
	}
}

func TestSlackAuxPollDetectsDelayedReactionAndNormalThreadReply(t *testing.T) {
	t.Parallel()

	phase := 1
	provider := pollTestProvider(t, func(endpoint string, p map[string]string) (int, any) {
		switch endpoint {
		case "/auth.test":
			return http.StatusOK, map[string]any{"ok": true, "team_id": "T_ACME", "user_id": "U_OWNER", "bot_id": "B_BOT"}
		case "/conversations.list":
			return http.StatusOK, map[string]any{"ok": true, "channels": []any{map[string]string{"id": "C_OPS", "name": "ops"}}}
		case "/conversations.history":
			if phase == 1 {
				// Historical pre-checkpoint messages: one bot-authored message (no user field), one thread parent.
				return http.StatusOK, map[string]any{
					"ok": true,
					"messages": []any{
						map[string]any{"ts": "1700000000.000100", "bot_id": "B_BOT", "text": "Deploy summary"},
						map[string]any{"ts": "1700000000.000200", "user": "U_ALICE", "text": "Incident thread", "reply_count": 1, "latest_reply": "1700000000.000250"},
					},
				}
			}
			// Phase 2+: delayed reaction added to old bot message, and normal (non-broadcast) thread reply arrives.
			return http.StatusOK, map[string]any{
				"ok": true,
				"messages": []any{
					map[string]any{
						"ts": "1700000000.000100", "bot_id": "B_BOT", "text": "Deploy summary",
						"reactions": []any{map[string]any{"name": "rocket", "users": []string{"U_BOB"}}},
					},
					map[string]any{
						"ts": "1700000000.000200", "user": "U_ALICE", "text": "Incident thread",
						"reply_count": 2, "latest_reply": "1700000000.000900",
					},
				},
			}
		case "/reactions.get":
			if phase == 1 {
				return http.StatusOK, map[string]any{"ok": true, "message": map[string]any{"ts": p["timestamp"], "bot_id": "B_BOT"}}
			}
			if p["timestamp"] == "1700000000.000100" {
				return http.StatusOK, map[string]any{
					"ok": true,
					"message": map[string]any{
						"ts": "1700000000.000100", "bot_id": "B_BOT",
						"reactions": []any{map[string]any{"name": "rocket", "users": []string{"U_BOB"}}},
					},
				}
			}
			return http.StatusOK, map[string]any{"ok": true, "message": map[string]any{"ts": p["timestamp"], "user": "U_ALICE"}}
		case "/conversations.replies":
			return http.StatusOK, map[string]any{
				"ok": true,
				"messages": []any{
					map[string]any{"ts": "1700000000.000200", "thread_ts": "1700000000.000200", "user": "U_ALICE", "text": "Incident thread"},
					map[string]any{"ts": "1700000000.000250", "thread_ts": "1700000000.000200", "user": "U_CAROL", "text": "Old reply before bootstrap"},
					map[string]any{"ts": "1700000000.000900", "thread_ts": "1700000000.000200", "user": "U_BOB", "text": "New normal thread reply"},
				},
			}
		default:
			t.Errorf("unexpected endpoint %s %v", endpoint, p)
			return http.StatusInternalServerError, nil
		}
	})

	// Phase 1: Bootstrap records baselines without replaying historical messages or replies.
	cursor := pollCursor{Channels: map[string]string{"C_OPS": "1700000000.000300"}}
	bootEvents, bootAux, err := fetchSlackReactionsAndThreads(context.Background(), provider, "ca", cursor, nil)
	if err != nil {
		t.Fatalf("bootstrap fetchSlackReactionsAndThreads: %v", err)
	}
	if len(bootEvents) != 0 {
		t.Fatalf("bootstrap must emit 0 events, got %+v", bootEvents)
	}
	cursor.SlackAux = bootAux
	cursor = persistedPollCursor(t, cursor)

	// Phase 2: Delayed reaction on old pure-bot message + normal thread reply both fire cleanly.
	phase = 2
	events, aux2, err := fetchSlackReactionsAndThreads(context.Background(), provider, "ca", cursor, nil)
	if err != nil {
		t.Fatalf("phase 2 fetchSlackReactionsAndThreads: %v", err)
	}
	var gotReaction, gotThreadReply *ListenerEvent
	for i := range events {
		if events[i].EventKind == "reaction" {
			gotReaction = &events[i]
		}
		if events[i].EventKind == "message" && events[i].MessageID == "1700000000.000900" {
			gotThreadReply = &events[i]
		}
	}
	if gotReaction == nil {
		t.Fatalf("expected delayed reaction event on pre-checkpoint message, got %+v", events)
	}
	if gotReaction.Reaction != "rocket" || gotReaction.TargetBotID != "B_BOT" || !gotReaction.IsOnMine || gotReaction.WorkspaceID != "T_ACME" {
		t.Fatalf("delayed reaction metadata mismatch: %+v", gotReaction)
	}
	if gotThreadReply == nil {
		t.Fatalf("expected normal non-broadcast thread reply 1700000000.000900, got %+v", events)
	}
	if gotThreadReply.ThreadID != "1700000000.000200" || gotThreadReply.Sender != "U_BOB" {
		t.Fatalf("thread reply metadata mismatch: %+v", gotThreadReply)
	}

	// Phase 3: Re-polling same state must emit 0 duplicates.
	cursor.SlackAux = aux2
	cursor = persistedPollCursor(t, cursor)
	events3, _, err := fetchSlackReactionsAndThreads(context.Background(), provider, "ca", cursor, nil)
	if err != nil {
		t.Fatalf("phase 3 fetchSlackReactionsAndThreads: %v", err)
	}
	if len(events3) != 0 {
		t.Fatalf("re-poll must emit 0 duplicates, got %+v", events3)
	}
}

func TestSlackAuxPollDetectsReactionsAndThreadRepliesPastRecentPage25(t *testing.T) {
	t.Parallel()

	// R2-P1-5: Older messages pushed past the newest 25 recent messages (position 26+)
	// must NOT be evicted before reactions.get runs, and stored active thread roots
	// outside the recent 25 must still be polled for normal (non-broadcast) replies.
	phase := 1
	provider := pollTestProvider(t, func(endpoint string, p map[string]string) (int, any) {
		switch endpoint {
		case "/auth.test":
			return http.StatusOK, map[string]any{"ok": true, "team_id": "T_ACME", "user_id": "U_OWNER", "bot_id": "B_BOT"}
		case "/conversations.list":
			return http.StatusOK, map[string]any{"ok": true, "channels": []any{map[string]string{"id": "C_OPS", "name": "ops"}}}
		case "/conversations.history":
			if phase == 1 {
				return http.StatusOK, map[string]any{
					"ok": true,
					"messages": []any{
						map[string]any{"ts": "1700000001.000000", "user": "U_OWNER", "text": "Old message #1"},
						map[string]any{"ts": "1700000002.000000", "user": "U_ALICE", "text": "Old thread root #2", "reply_count": 1, "latest_reply": "1700000002.100000"},
					},
				}
			}
			// Phase 2+: 25 brand-new messages push #1 and #2 completely out of recentPage (positions #26 and #27).
			msgs := make([]any, 0, 25)
			start := 10
			if phase == 3 {
				start = 11 // push #10 out to position #26 on phase 3
			}
			for i := start; i < start+25; i++ {
				msgs = append(msgs, map[string]any{
					"ts":   fmt.Sprintf("17000000%02d.000000", i),
					"user": "U_CAROL",
					"text": fmt.Sprintf("Recent message #%d", i),
				})
			}
			return http.StatusOK, map[string]any{"ok": true, "messages": msgs}
		case "/reactions.get":
			switch p["timestamp"] {
			case "1700000001.000000":
				if phase >= 2 {
					return http.StatusOK, map[string]any{
						"ok": true,
						"message": map[string]any{
							"ts": "1700000001.000000", "user": "U_OWNER", "text": "Old message #1",
							"reactions": []any{map[string]any{"name": "eyes", "users": []string{"U_BOB"}}},
						},
					}
				}
			case "1700000010.000000":
				if phase >= 3 {
					return http.StatusOK, map[string]any{
						"ok": true,
						"message": map[string]any{
							"ts": "1700000010.000000", "user": "U_OWNER", "text": "Recent message #10 scrolled to #26",
							"reactions": []any{map[string]any{"name": "tada", "users": []string{"U_BOB"}}},
						},
					}
				}
			}
			return http.StatusOK, map[string]any{"ok": true, "message": map[string]any{"ts": p["timestamp"], "user": "U_CAROL"}}
		case "/conversations.replies":
			if p["ts"] == "1700000002.000000" && phase >= 2 {
				return http.StatusOK, map[string]any{
					"ok": true,
					"messages": []any{
						map[string]any{"ts": "1700000002.000000", "thread_ts": "1700000002.000000", "user": "U_ALICE", "text": "Old thread root #2"},
						map[string]any{"ts": "1700000002.100000", "thread_ts": "1700000002.000000", "user": "U_CAROL", "text": "Pre-bootstrap reply"},
						map[string]any{"ts": "1700000099.500000", "thread_ts": "1700000002.000000", "user": "U_BOB", "text": "Normal reply after scrolling past #25"},
					},
				}
			}
			return http.StatusOK, map[string]any{"ok": true, "messages": []any{}}
		default:
			t.Errorf("unexpected endpoint %s %v", endpoint, p)
			return http.StatusInternalServerError, nil
		}
	})

	cursor := pollCursor{Channels: map[string]string{"C_OPS": "1700000002.500000"}}
	bootEvents, bootAux, err := fetchSlackReactionsAndThreads(context.Background(), provider, "ca", cursor, nil)
	if err != nil {
		t.Fatalf("phase 1 bootstrap: %v", err)
	}
	if len(bootEvents) != 0 {
		t.Fatalf("phase 1 bootstrap emitted events: %+v", bootEvents)
	}

	phase = 2
	cursor.SlackAux = bootAux
	cursor = persistedPollCursor(t, cursor)
	events2, aux2, err := fetchSlackReactionsAndThreads(context.Background(), provider, "ca", cursor, nil)
	if err != nil {
		t.Fatalf("phase 2 fetchSlackReactionsAndThreads: %v", err)
	}
	var gotOldReaction, gotOldThreadReply bool
	for _, ev := range events2 {
		if ev.EventKind == "reaction" && ev.MessageID == "1700000001.000000" && ev.Reaction == "eyes" && ev.Sender == "U_BOB" {
			gotOldReaction = true
		}
		if ev.EventKind == "message" && ev.ThreadID == "1700000002.000000" && ev.MessageID == "1700000099.500000" && ev.Sender == "U_BOB" {
			gotOldThreadReply = true
		}
	}
	if !gotOldReaction {
		t.Fatalf("R2-P1-5 VIOLATION: missed delayed reaction on scrolled-off message #1; events=%+v", events2)
	}
	if !gotOldThreadReply {
		t.Fatalf("R2-P1-5 VIOLATION: missed normal thread reply on scrolled-off thread root #2; events=%+v", events2)
	}

	// Phase 3: message #10 scrolled off to position #26 and gets a delayed reaction on the next poll.
	phase = 3
	cursor.SlackAux = aux2
	cursor = persistedPollCursor(t, cursor)
	events3, _, err := fetchSlackReactionsAndThreads(context.Background(), provider, "ca", cursor, nil)
	if err != nil {
		t.Fatalf("phase 3 fetchSlackReactionsAndThreads: %v", err)
	}
	foundScrolledReaction := false
	for _, ev := range events3 {
		if ev.EventKind == "reaction" && ev.MessageID == "1700000010.000000" && ev.Reaction == "tada" {
			foundScrolledReaction = true
		}
	}
	if !foundScrolledReaction {
		t.Fatalf("R2-P1-5 VIOLATION: message #10 evicted before scrolling past recent page 25; events=%+v", events3)
	}
}

func TestFetchSlackReactionsAndThreadsStagesOtherChannelAdditionsWithoutEvictingAt48(t *testing.T) {
	t.Parallel()

	provider := pollTestProvider(t, func(endpoint string, p map[string]string) (int, any) {
		switch endpoint {
		case "/auth.test":
			return http.StatusOK, map[string]any{"ok": true, "user_id": "U_OWNER", "team_id": "T_1"}
		case "/conversations.list":
			return http.StatusOK, map[string]any{
				"ok": true,
				"channels": []any{
					map[string]any{"id": "C_A", "name": "chan-a", "is_member": true},
					map[string]any{"id": "C_B", "name": "chan-b", "is_member": true},
				},
			}
		case "/conversations.history":
			if p["channel"] == "C_B" {
				return http.StatusOK, map[string]any{
					"ok": true,
					"messages": []any{
						map[string]any{"ts": "1700000900.000000", "user": "U_CAROL", "text": "Channel B message"},
					},
				}
			}
			// Channel A recent 25 messages do NOT contain oldest tracked ts 1700000001.000000.
			msgs := make([]any, 0, 25)
			for i := 50; i < 75; i++ {
				msgs = append(msgs, map[string]any{
					"ts":   fmt.Sprintf("17000000%02d.000000", i),
					"user": "U_CAROL",
					"text": fmt.Sprintf("Recent A #%d", i),
				})
			}
			return http.StatusOK, map[string]any{"ok": true, "messages": msgs}
		case "/reactions.get":
			if p["channel"] == "C_A" && p["timestamp"] == "1700000001.000000" {
				return http.StatusOK, map[string]any{
					"ok": true,
					"message": map[string]any{
						"ts":           "1700000001.000000",
						"user":         "U_OWNER",
						"text":         "Oldest tracked A message",
						"reply_count":  1,
						"latest_reply": "1700000099.100000",
						"reactions":    []any{map[string]any{"name": "rocket", "users": []string{"U_BOB"}}},
					},
				}
			}
			return http.StatusOK, map[string]any{"ok": true, "message": map[string]any{"ts": p["timestamp"], "user": "U_CAROL"}}
		case "/conversations.replies":
			if p["channel"] == "C_A" && p["ts"] == "1700000001.000000" {
				return http.StatusOK, map[string]any{
					"ok": true,
					"messages": []any{
						map[string]any{"ts": "1700000001.000000", "thread_ts": "1700000001.000000", "user": "U_OWNER", "text": "Oldest tracked A message"},
						map[string]any{"ts": "1700000099.100000", "thread_ts": "1700000001.000000", "user": "U_BOB", "text": "Delayed reply on oldest tracked A message"},
					},
				}
			}
			return http.StatusOK, map[string]any{"ok": true, "messages": []any{}}
		default:
			t.Errorf("unexpected endpoint %s %v", endpoint, p)
			return http.StatusInternalServerError, nil
		}
	})

	// Seed channel A at the 48-entry tracking cap (1700000001..1700000048) with
	// aux poll currently targeting channel B.
	trackedA := make([]string, 0, slackAuxMaxTrackedPerChan)
	for i := 1; i <= slackAuxMaxTrackedPerChan; i++ {
		trackedA = append(trackedA, fmt.Sprintf("17000000%02d.000000", i))
	}
	cursor := pollCursor{
		SlackAux: &slackAuxPollCursor{
			ChannelID: "C_B",
			BootstrappedChannels: map[string]bool{
				"C_A": true,
				"C_B": true,
			},
			TrackedMessages: map[string][]string{
				"C_A": trackedA,
			},
		},
	}

	// While aux polls channel B, 10 new incremental messages arrive in channel A.
	incrementalA := make([]ListenerEvent, 0, 10)
	for i := 60; i < 70; i++ {
		incrementalA = append(incrementalA, ListenerEvent{
			Source:    ListenerSlack,
			EventKind: "message",
			ChannelID: "C_A",
			MessageID: fmt.Sprintf("17000000%02d.000000", i),
		})
	}

	_, auxAfterB, err := fetchSlackReactionsAndThreads(context.Background(), provider, "ca", cursor, incrementalA)
	if err != nil {
		t.Fatalf("aux poll channel B: %v", err)
	}
	if !slices.Contains(auxAfterB.TrackedMessages["C_A"], "1700000001.000000") {
		t.Fatalf("R3-P1-8 VIOLATION: polling channel B evicted oldest tracked timestamp in channel A before A was polled")
	}
	if len(auxAfterB.StagedTrackedMessages["C_A"]) != 10 {
		t.Fatalf("expected 10 staged timestamps for channel A, got %d", len(auxAfterB.StagedTrackedMessages["C_A"]))
	}

	// Next aux poll visits channel A: oldest tracked timestamp MUST still be
	// polled for both its delayed reaction and thread reply before pruning.
	cursor.SlackAux = auxAfterB
	cursor = persistedPollCursor(t, cursor)
	eventsA, auxAfterA, err := fetchSlackReactionsAndThreads(context.Background(), provider, "ca", cursor, nil)
	if err != nil {
		t.Fatalf("aux poll channel A: %v", err)
	}
	var gotReaction, gotReply bool
	for _, ev := range eventsA {
		if ev.EventKind == "reaction" && ev.ChannelID == "C_A" && ev.MessageID == "1700000001.000000" && ev.Reaction == "rocket" {
			gotReaction = true
		}
		if ev.EventKind == "message" && ev.ChannelID == "C_A" && ev.ThreadID == "1700000001.000000" && ev.MessageID == "1700000099.100000" {
			gotReply = true
		}
	}
	if !gotReaction || !gotReply {
		t.Fatalf("R3-P1-8 VIOLATION: missed delayed reaction=%v or thread reply=%v on oldest channel A message; events=%+v", gotReaction, gotReply, eventsA)
	}
	if len(auxAfterA.StagedTrackedMessages["C_A"]) != 0 {
		t.Fatalf("expected channel A staged timestamps to be cleared after A poll, got %v", auxAfterA.StagedTrackedMessages["C_A"])
	}
	if len(auxAfterA.TrackedMessages["C_A"]) != slackAuxMaxTrackedPerChan {
		t.Fatalf("expected channel A tracked messages trimmed to %d after A poll, got %d", slackAuxMaxTrackedPerChan, len(auxAfterA.TrackedMessages["C_A"]))
	}
}

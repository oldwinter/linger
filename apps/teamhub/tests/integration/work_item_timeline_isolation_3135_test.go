package integration_test

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"reflect"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/workitem"
)

func findForceCloseTimelineDetailsFromHTTP3135(t *testing.T, body []byte) map[string]any {
	t.Helper()
	var page struct {
		Items []struct {
			Type     string `json:"type"`
			Activity *struct {
				Kind    string         `json:"kind"`
				Details map[string]any `json:"details"`
			} `json:"activity"`
		} `json:"items"`
	}
	decode(t, body, &page)
	for _, entry := range page.Items {
		if entry.Type == "activity" && entry.Activity != nil && entry.Activity.Kind == "state_transitioned" {
			if force, ok := entry.Activity.Details["force"].(bool); ok && force {
				return entry.Activity.Details
			}
		}
	}
	t.Fatalf("force-close activity not found in HTTP timeline body: %s", string(body))
	return nil
}

func findForceCloseTimelineDetailsFromPage3135(t *testing.T, page workitem.TimelinePage) map[string]any {
	t.Helper()
	for _, entry := range page.Items {
		if entry.Type == "activity" && entry.Activity != nil && entry.Activity.Kind == "state_transitioned" {
			if force, ok := entry.Activity.Details["force"].(bool); ok && force {
				return entry.Activity.Details
			}
		}
	}
	t.Fatalf("force-close activity not found in service timeline page: %+v", page.Items)
	return nil
}

func asStringSlice3135(t *testing.T, raw any) []string {
	t.Helper()
	switch typed := raw.(type) {
	case []string:
		return typed
	case []any:
		out := make([]string, 0, len(typed))
		for _, item := range typed {
			s, ok := item.(string)
			if !ok {
				t.Fatalf("non-string blocking child ID %#v", item)
			}
			out = append(out, s)
		}
		return out
	default:
		t.Fatalf("unexpected blocking_child_work_item_ids type %T (%#v)", raw, raw)
		return nil
	}
}

func TestWorkItemForceCloseTimelineCrossReaderIsolation3135(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice, _, sharedRoomID := newAgentCLIIdentity(t)
	bob := seedPeerHuman(t, env)
	ctx := t.Context()
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)
	svc := workitem.New(env.pool)

	if status, body := putRoomMember(t, env, alice, sharedRoomID, "actor_acme_bob", "member"); status != http.StatusOK {
		t.Fatalf("add bob to shared room status=%d body=%s", status, body)
	}

	// Case 1 (Mixed): Privileged Human Alice force-closes shared parent P1 having
	// both Alice's private child C1 and shared visible child S1.
	st, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/work-items", map[string]any{
		"kind":           "issue",
		"title":          "Shared Parent Force Close Mixed " + suffix,
		"origin_room_id": sharedRoomID,
	}, "wi3135-tl-p1-"+suffix)
	if st != http.StatusCreated {
		t.Fatalf("create P1 status=%d body=%s", st, body)
	}
	var p1 workItemResponse
	decode(t, body, &p1)

	st, _, s1Body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/work-items", map[string]any{
		"kind":                "issue",
		"title":               "Shared Visible Child S1 " + suffix,
		"origin_room_id":      sharedRoomID,
		"parent_work_item_id": p1.ID,
	}, "wi3135-tl-s1-"+suffix)
	if st != http.StatusCreated {
		t.Fatalf("create S1 status=%d body=%s", st, s1Body)
	}
	var s1 workItemResponse
	decode(t, s1Body, &s1)

	c1ID := "wi_3135_tl_priv_c1_" + suffix
	seedPrivateTaskRow3135(t, env, c1ID, 931381, "ALICE_PRIVATE_CHILD_C1_"+suffix, "actor_acme_alice", &p1.ID, "open")

	// Grant official agent access to P1 and S1 only (NOT C1).
	for i, wiID := range []string{p1.ID, s1.ID} {
		if gs, _, gb := env.request(alice, http.MethodPut, "/v0/work-items/"+wiID+"/access-grants/actor_acme_official", nil, fmt.Sprintf("wi3135-tl-grant-m-%d-%s", i, suffix)); gs != http.StatusOK {
			t.Fatalf("grant agent access to %s status=%d body=%s", wiID, gs, gb)
		}
	}

	// Alice force-closes P1; both C1 and S1 are persisted because Alice owns C1 and sees S1.
	st, _, force1 := env.request(alice, http.MethodPost, "/v0/work-items/"+p1.ID+"/transitions", map[string]any{
		"expected_version": p1.Version,
		"state":            "resolved",
		"resolution":       "completed",
		"force":            true,
		"force_reason":     "Force closing P1 with mixed children",
	}, "wi3135-tl-force1-"+suffix)
	if st != http.StatusOK {
		t.Fatalf("Alice force-close P1 status=%d body=%s", st, force1)
	}

	// Unprivileged Human Bob reads P1 timeline via HTTP: C1 absent, S1 present, redacted count == 1.
	st, _, bobTL1 := env.request(bob, http.MethodGet, "/v0/work-items/"+p1.ID+"/timeline", nil, "")
	if st != http.StatusOK {
		t.Fatalf("Bob GET P1 timeline status=%d body=%s", st, bobTL1)
	}
	if strings.Contains(string(bobTL1), c1ID) {
		t.Fatalf("P1 cross-reader leak: Bob timeline exposed private child UUID %s: %s", c1ID, string(bobTL1))
	}
	bobD1 := findForceCloseTimelineDetailsFromHTTP3135(t, bobTL1)
	if got := asStringSlice3135(t, bobD1["blocking_child_work_item_ids"]); !reflect.DeepEqual(got, []string{s1.ID}) {
		t.Fatalf("Bob P1 blocking_child_work_item_ids=%v, want [%s]", got, s1.ID)
	}
	if got := bobD1["redacted_blocking_child_count"]; got != float64(1) {
		t.Fatalf("Bob P1 redacted_blocking_child_count=%#v, want 1", got)
	}

	// Unprivileged Agent reads P1 timeline via ListTimelineForAgent: C1 absent, S1 present, redacted count == 1.
	agentPage1, err := svc.ListTimelineForAgent(ctx, acmeOfficialAgentManagementID, p1.ID, "", 50)
	if err != nil {
		t.Fatalf("Agent ListTimelineForAgent(P1): %v", err)
	}
	agentJSON1, err := json.Marshal(agentPage1)
	if err != nil {
		t.Fatalf("marshal agentPage1: %v", err)
	}
	if strings.Contains(string(agentJSON1), c1ID) {
		t.Fatalf("P1 cross-reader leak: Agent timeline exposed private child UUID %s: %s", c1ID, string(agentJSON1))
	}
	agentD1 := findForceCloseTimelineDetailsFromPage3135(t, agentPage1)
	if got := asStringSlice3135(t, agentD1["blocking_child_work_item_ids"]); !reflect.DeepEqual(got, []string{s1.ID}) {
		t.Fatalf("Agent P1 blocking_child_work_item_ids=%v, want [%s]", got, s1.ID)
	}
	if got := agentD1["redacted_blocking_child_count"]; got != 1 {
		t.Fatalf("Agent P1 redacted_blocking_child_count=%#v, want 1", got)
	}

	// Privileged Human Alice still sees BOTH C1 and S1 with no redacted count.
	st, _, aliceTL1 := env.request(alice, http.MethodGet, "/v0/work-items/"+p1.ID+"/timeline", nil, "")
	if st != http.StatusOK {
		t.Fatalf("Alice GET P1 timeline status=%d body=%s", st, aliceTL1)
	}
	aliceD1 := findForceCloseTimelineDetailsFromHTTP3135(t, aliceTL1)
	aliceIDs1 := asStringSlice3135(t, aliceD1["blocking_child_work_item_ids"])
	if len(aliceIDs1) != 2 || !strings.Contains(string(aliceTL1), c1ID) || !strings.Contains(string(aliceTL1), s1.ID) {
		t.Fatalf("Alice P1 blocking_child_work_item_ids=%v, want both %s and %s", aliceIDs1, c1ID, s1.ID)
	}
	if _, exists := aliceD1["redacted_blocking_child_count"]; exists {
		t.Fatalf("Alice P1 unexpectedly redacted: %+v", aliceD1)
	}

	// Case 2 (Private-only): Privileged Human Alice force-closes shared parent P2 having ONLY private child C2.
	st, _, p2Body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/work-items", map[string]any{
		"kind":           "issue",
		"title":          "Shared Parent Force Close Private Only " + suffix,
		"origin_room_id": sharedRoomID,
	}, "wi3135-tl-p2-"+suffix)
	if st != http.StatusCreated {
		t.Fatalf("create P2 status=%d body=%s", st, p2Body)
	}
	var p2 workItemResponse
	decode(t, p2Body, &p2)

	c2ID := "wi_3135_tl_priv_c2_" + suffix
	seedPrivateTaskRow3135(t, env, c2ID, 931382, "ALICE_PRIVATE_CHILD_C2_"+suffix, "actor_acme_alice", &p2.ID, "open")
	if gs, _, gb := env.request(alice, http.MethodPut, "/v0/work-items/"+p2.ID+"/access-grants/actor_acme_official", nil, "wi3135-tl-grant-p2-"+suffix); gs != http.StatusOK {
		t.Fatalf("grant agent access to P2 status=%d body=%s", gs, gb)
	}
	st, _, force2 := env.request(alice, http.MethodPost, "/v0/work-items/"+p2.ID+"/transitions", map[string]any{
		"expected_version": p2.Version,
		"state":            "resolved",
		"resolution":       "completed",
		"force":            true,
		"force_reason":     "Force closing P2 with private-only child",
	}, "wi3135-tl-force2-"+suffix)
	if st != http.StatusOK {
		t.Fatalf("Alice force-close P2 status=%d body=%s", st, force2)
	}

	// Unprivileged Human Bob reads P2 timeline: C2 absent, blocking_child_work_item_ids absent, redacted count == 1.
	st, _, bobTL2 := env.request(bob, http.MethodGet, "/v0/work-items/"+p2.ID+"/timeline", nil, "")
	if st != http.StatusOK {
		t.Fatalf("Bob GET P2 timeline status=%d body=%s", st, bobTL2)
	}
	if strings.Contains(string(bobTL2), c2ID) {
		t.Fatalf("P2 cross-reader leak: Bob timeline exposed private child UUID %s: %s", c2ID, string(bobTL2))
	}
	bobD2 := findForceCloseTimelineDetailsFromHTTP3135(t, bobTL2)
	if _, exists := bobD2["blocking_child_work_item_ids"]; exists {
		t.Fatalf("Bob P2 blocking_child_work_item_ids should be absent: %+v", bobD2)
	}
	if got := bobD2["redacted_blocking_child_count"]; got != float64(1) {
		t.Fatalf("Bob P2 redacted_blocking_child_count=%#v, want 1", got)
	}

	// Unprivileged Agent reads P2 timeline: C2 absent, blocking_child_work_item_ids absent, redacted count == 1.
	agentPage2, err := svc.ListTimelineForAgent(ctx, acmeOfficialAgentManagementID, p2.ID, "", 50)
	if err != nil {
		t.Fatalf("Agent ListTimelineForAgent(P2): %v", err)
	}
	agentJSON2, err := json.Marshal(agentPage2)
	if err != nil {
		t.Fatalf("marshal agentPage2: %v", err)
	}
	if strings.Contains(string(agentJSON2), c2ID) {
		t.Fatalf("P2 cross-reader leak: Agent timeline exposed private child UUID %s: %s", c2ID, string(agentJSON2))
	}
	agentD2 := findForceCloseTimelineDetailsFromPage3135(t, agentPage2)
	if _, exists := agentD2["blocking_child_work_item_ids"]; exists {
		t.Fatalf("Agent P2 blocking_child_work_item_ids should be absent: %+v", agentD2)
	}
	if got := agentD2["redacted_blocking_child_count"]; got != 1 {
		t.Fatalf("Agent P2 redacted_blocking_child_count=%#v, want 1", got)
	}

	// Privileged Human Alice still sees C2 on P2 timeline cleanly.
	st, _, aliceTL2 := env.request(alice, http.MethodGet, "/v0/work-items/"+p2.ID+"/timeline", nil, "")
	if st != http.StatusOK {
		t.Fatalf("Alice GET P2 timeline status=%d body=%s", st, aliceTL2)
	}
	aliceD2 := findForceCloseTimelineDetailsFromHTTP3135(t, aliceTL2)
	if got := asStringSlice3135(t, aliceD2["blocking_child_work_item_ids"]); !reflect.DeepEqual(got, []string{c2ID}) {
		t.Fatalf("Alice P2 blocking_child_work_item_ids=%v, want [%s]", got, c2ID)
	}
	if _, exists := aliceD2["redacted_blocking_child_count"]; exists {
		t.Fatalf("Alice P2 unexpectedly redacted: %+v", aliceD2)
	}

	// Unauthorized Agent reading private child C2 timeline directly must receive ErrNotFound.
	if _, err := svc.ListTimelineForAgent(ctx, acmeOfficialAgentManagementID, c2ID, "", 50); !errors.Is(err, workitem.ErrNotFound) {
		t.Fatalf("Agent ListTimelineForAgent(C2) err=%v, want ErrNotFound", err)
	}
}

package app

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/imchannel"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/secretbox"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
)

type imChannelHTTPTestCollab struct {
	mu          sync.Mutex
	openCalls   int
	lastChannel httpapi.RoomChannel
	lastLabel   string
}

var (
	_ imchannel.Collaboration = (*imChannelHTTPTestCollab)(nil)
	_ imchannel.Store         = (*imChannelHTTPTestStore)(nil)
	_ imchannel.NodeClient    = (*imChannelHTTPTestNode)(nil)
)

func (c *imChannelHTTPTestCollab) OpenAnotherMeChannel(
	_ context.Context,
	_, _ string,
	channel httpapi.RoomChannel,
	label string,
) (collaboration.DirectRoom, error) {
	c.mu.Lock()
	c.openCalls++
	c.lastChannel = channel
	c.lastLabel = label
	c.mu.Unlock()
	return collaboration.DirectRoom{}, pgx.ErrNoRows
}

func (*imChannelHTTPTestCollab) CreateMessage(
	context.Context,
	string,
	string,
	httpapi.MessageCreateRequest,
	collaboration.MessageContent,
	string,
) (idempotency.Result, error) {
	return idempotency.Result{}, pgx.ErrNoRows
}

func (*imChannelHTTPTestCollab) ListMessages(
	context.Context,
	string,
	string,
	collaboration.Page,
	collaboration.MessageReadStages,
) (httpapi.MessagePage, error) {
	return httpapi.MessagePage{}, nil
}

func (*imChannelHTTPTestCollab) ListRoomEvents(
	context.Context,
	string,
	string,
	int64,
	int32,
) (collaboration.RoomEventPage, error) {
	return collaboration.RoomEventPage{}, nil
}

func (c *imChannelHTTPTestCollab) snapshot() (int, httpapi.RoomChannel, string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.openCalls, c.lastChannel, c.lastLabel
}

type imChannelHTTPTestStore struct {
	mu          sync.Mutex
	bindings    map[string]store.ImChannelBinding
	upsertCalls int
}

func (*imChannelHTTPTestStore) GetIMChannelDecisionState(context.Context, string) (store.GetIMChannelDecisionStateRow, error) {
	return store.GetIMChannelDecisionStateRow{}, pgx.ErrNoRows
}

func (*imChannelHTTPTestStore) MergeIMChannelAdapterState(context.Context, store.MergeIMChannelAdapterStateParams) error {
	return nil
}

func (*imChannelHTTPTestStore) GetAgentRuntimeLocalComputer(context.Context, string) (store.RuntimeLocalComputer, error) {
	return store.RuntimeLocalComputer{}, pgx.ErrNoRows
}

func (s *imChannelHTTPTestStore) ListIMChannelBindingsForActor(_ context.Context, arg store.ListIMChannelBindingsForActorParams) ([]store.ImChannelBinding, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []store.ImChannelBinding
	for _, b := range s.bindings {
		if b.TenantID == arg.TenantID && b.HumanActorID == arg.HumanActorID {
			out = append(out, b)
		}
	}
	return out, nil
}

func (s *imChannelHTTPTestStore) GetIMChannelBindingForActor(_ context.Context, arg store.GetIMChannelBindingForActorParams) (store.ImChannelBinding, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, b := range s.bindings {
		if b.TenantID == arg.TenantID && b.HumanActorID == arg.HumanActorID && b.Provider == arg.Provider {
			return b, nil
		}
	}
	return store.ImChannelBinding{}, pgx.ErrNoRows
}

func (s *imChannelHTTPTestStore) GetIMChannelBindingByID(_ context.Context, id string) (store.ImChannelBinding, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	b, ok := s.bindings[id]
	if !ok {
		return store.ImChannelBinding{}, pgx.ErrNoRows
	}
	return b, nil
}

func (*imChannelHTTPTestStore) ListEnabledIMChannelBindings(context.Context) ([]store.ListEnabledIMChannelBindingsRow, error) {
	return nil, nil
}

func (*imChannelHTTPTestStore) ListEnabledIMChannelWakeRoomIDs(context.Context) ([]string, error) {
	return nil, nil
}

func (*imChannelHTTPTestStore) HasEnabledIMChannelBindingForRoom(context.Context, string) (bool, error) {
	return false, nil
}

func (*imChannelHTTPTestStore) GetChannelRoomForActor(context.Context, store.GetChannelRoomForActorParams) (store.GetChannelRoomForActorRow, error) {
	return store.GetChannelRoomForActorRow{}, pgx.ErrNoRows
}

func (*imChannelHTTPTestStore) ListDecisionsByMessages(context.Context, []string) ([]store.ListDecisionsByMessagesRow, error) {
	return nil, nil
}

func (*imChannelHTTPTestStore) IsDocumentBoundToRoom(context.Context, store.IsDocumentBoundToRoomParams) (bool, error) {
	return false, nil
}

func (*imChannelHTTPTestStore) MarkIMChannelPairingStarted(context.Context, string) error {
	return nil
}

func (*imChannelHTTPTestStore) BeginIMChannelPairing(context.Context, store.BeginIMChannelPairingParams) (int64, error) {
	return 0, nil
}

func (*imChannelHTTPTestStore) CompleteIMChannelSessionCleanup(context.Context, string) error {
	return nil
}

func (*imChannelHTTPTestStore) UpsertIMChannelBinding(context.Context, store.UpsertIMChannelBindingParams) (store.ImChannelBinding, error) {
	return store.ImChannelBinding{}, pgx.ErrNoRows
}

func (*imChannelHTTPTestStore) SetIMChannelBindingEnabled(context.Context, store.SetIMChannelBindingEnabledParams) (store.ImChannelBinding, error) {
	return store.ImChannelBinding{}, pgx.ErrNoRows
}

func (*imChannelHTTPTestStore) DeleteIMChannelBindingAndRecordPendingRevoke(context.Context, store.DeleteIMChannelBindingAndRecordPendingRevokeParams) (string, error) {
	return "", pgx.ErrNoRows
}

func (*imChannelHTTPTestStore) ListIMChannelPendingRevokesForActor(context.Context, store.ListIMChannelPendingRevokesForActorParams) ([]store.ImChannelPendingRevoke, error) {
	return nil, nil
}

func (*imChannelHTTPTestStore) DeleteIMChannelPendingRevoke(context.Context, string) error {
	return nil
}

func (*imChannelHTTPTestStore) UpdateIMChannelRuntimeState(context.Context, store.UpdateIMChannelRuntimeStateParams) (store.UpdateIMChannelRuntimeStateRow, error) {
	return store.UpdateIMChannelRuntimeStateRow{}, pgx.ErrNoRows
}

func (*imChannelHTTPTestStore) ClearIMChannelPendingCardByDecision(context.Context, store.ClearIMChannelPendingCardByDecisionParams) error {
	return nil
}

func (s *imChannelHTTPTestStore) UpsertConfiguredIMChannelBinding(_ context.Context, arg store.UpsertConfiguredIMChannelBindingParams) (store.ImChannelBinding, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.upsertCalls++
	now := time.Now().UTC()
	row := store.ImChannelBinding{
		ID:                arg.ID,
		TenantID:          arg.TenantID,
		AccountID:         arg.AccountID,
		HumanActorID:      arg.HumanActorID,
		Provider:          arg.Provider,
		Enabled:           true,
		SealedCredentials: append([]byte(nil), arg.SealedCredentials...),
		ConfigJson:        append([]byte(nil), arg.ConfigJson...),
		OutboundRoomID:    arg.OutboundRoomID,
		OutboundRoomSeq:   arg.OutboundRoomSeq,
		RuntimeStatus:     "starting",
		PairingCodeHash:   pgtype.Text{String: arg.PairingCodeHash, Valid: arg.PairingCodeHash != ""},
		PairingExpiresAt:  arg.PairingExpiresAt,
		CreatedAt:         pgtype.Timestamptz{Time: now, Valid: true},
		UpdatedAt:         pgtype.Timestamptz{Time: now, Valid: true},
	}
	s.bindings[row.ID] = row
	return row, nil
}

func (*imChannelHTTPTestStore) IssueIMChannelPairingChallenge(context.Context, store.IssueIMChannelPairingChallengeParams) (store.ImChannelBinding, error) {
	return store.ImChannelBinding{}, pgx.ErrNoRows
}

func (*imChannelHTTPTestStore) ClaimIMChannelPairingChallenge(context.Context, store.ClaimIMChannelPairingChallengeParams) (store.ImChannelBinding, error) {
	return store.ImChannelBinding{}, pgx.ErrNoRows
}

func (*imChannelHTTPTestStore) RecordIMChannelPairingFailedAttempt(context.Context, store.RecordIMChannelPairingFailedAttemptParams) (store.RecordIMChannelPairingFailedAttemptRow, error) {
	return store.RecordIMChannelPairingFailedAttemptRow{}, pgx.ErrNoRows
}

func (*imChannelHTTPTestStore) HasActiveIMChannelBindingForBot(context.Context, store.HasActiveIMChannelBindingForBotParams) (bool, error) {
	return false, nil
}

func (*imChannelHTTPTestStore) GetAnotherMeChat(context.Context, store.GetAnotherMeChatParams) (store.GetAnotherMeChatRow, error) {
	return store.GetAnotherMeChatRow{}, pgx.ErrNoRows
}

type imChannelHTTPTestNode struct {
	mu        sync.Mutex
	testCalls int
	lastCfg   map[string]any
}

func (*imChannelHTTPTestNode) Plugins(context.Context) ([]imchannel.Plugin, error) {
	return nil, nil
}

func (*imChannelHTTPTestNode) Reconcile(context.Context) (int, error) {
	return 0, nil
}

func (*imChannelHTTPTestNode) RevokeBinding(context.Context, string, string) error {
	return nil
}

func (*imChannelHTTPTestNode) WakeRoom(context.Context, string) error {
	return nil
}

func (*imChannelHTTPTestNode) StartPairing(context.Context, string, *imchannel.ChannelTarget) (imchannel.NodePairingResult, error) {
	return imchannel.NodePairingResult{}, nil
}

func (*imChannelHTTPTestNode) PollPairing(context.Context, string) (imchannel.NodePairingResult, error) {
	return imchannel.NodePairingResult{}, nil
}

func (*imChannelHTTPTestNode) SubmitPairingVerifyCode(context.Context, string, string) (imchannel.NodePairingResult, error) {
	return imchannel.NodePairingResult{}, nil
}

func (n *imChannelHTTPTestNode) TestChannel(_ context.Context, _ string, _, cfg map[string]any) (imchannel.NodeTestResult, error) {
	n.mu.Lock()
	defer n.mu.Unlock()
	n.testCalls++
	n.lastCfg = cfg
	return imchannel.NodeTestResult{
		OK:           true,
		BotID:        "cli_http_test",
		BotUsername:  "http_dingtalk_bot",
		DisplayLabel: "HTTP DingTalk",
	}, nil
}

func (n *imChannelHTTPTestNode) snapshot() (int, map[string]any) {
	n.mu.Lock()
	defer n.mu.Unlock()
	return n.testCalls, n.lastCfg
}

func TestIMChannelConfigHTTPHandlersRawUTF8AndStrictJSON(t *testing.T) {
	airgap.SetStateFilePath("")
	_, _ = airgap.SetEnabled(false, "im-http-test", false)
	t.Cleanup(func() {
		airgap.SetStateFilePath("")
		_, _ = airgap.SetEnabled(false, "im-http-test", false)
	})

	box, err := secretbox.New(base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{0x51}, 32)))
	if err != nil {
		t.Fatalf("secretbox.New: %v", err)
	}

	rawSessionToken := bytes.Repeat([]byte{0x2a}, 32)
	sessionCookieValue := hex.EncodeToString(rawSessionToken)
	expectedDigest := tokenDigest(rawSessionToken)

	newHarness := func(t *testing.T) (*gin.Engine, *imChannelHTTPTestStore, *imChannelHTTPTestNode, *imChannelHTTPTestCollab) {
		t.Helper()
		st := &imChannelHTTPTestStore{bindings: map[string]store.ImChannelBinding{}}
		node := &imChannelHTTPTestNode{}
		collab := &imChannelHTTPTestCollab{}
		imSvc := imchannel.New(st, collab, nil, box, node, slog.New(slog.NewTextHandler(io.Discard, nil)))
		t.Cleanup(imSvc.Close)
		a := &App{
			cfg: config.ForTest(func(c *config.Config) {
				c.CookieName = "teamhub_session"
			}),
			logger:     slog.New(slog.NewTextHandler(io.Discard, nil)),
			imChannels: imSvc,
			sessionLoaderOverride: func(_ context.Context, digest []byte) (store.GetActiveSessionRow, error) {
				if !bytes.Equal(digest, expectedDigest) {
					return store.GetActiveSessionRow{}, pgx.ErrNoRows
				}
				return store.GetActiveSessionRow{
					HumanTenantID: "ten_http_1",
					AccountID:     "acc_http_1",
					HumanActorID:  "act_http_1",
				}, nil
			},
		}
		engine := gin.New()
		engine.Use(gin.Recovery())
		engine.Use(func(c *gin.Context) {
			c.Set("request_id", "req_im_http_utf8")
			c.Next()
		})
		a.registerContractRoutes(engine)
		return engine, st, node, collab
	}

	routes := []struct {
		name      string
		method    string
		path      string
		isPersist bool
	}{
		{name: "post_test", method: http.MethodPost, path: "/v0/channels/dingtalk/test", isPersist: false},
		{name: "put_config", method: http.MethodPut, path: "/v0/channels/dingtalk/config", isPersist: true},
	}

	mixed256 := strings.Repeat("a", 200) + strings.Repeat("\u4e2d", 40) + strings.Repeat("\U0001f680", 16)
	overlongLabel := "a" + strings.Repeat("\u3042", 43) // 130 bytes -> 127 bytes valid UTF-8
	wantTruncatedLabel := "a" + strings.Repeat("\u3042", 42)
	validCases := []struct {
		name      string
		body      []byte
		wantCard  string
		wantLabel string
	}{
		{
			name:      "valid_256_mixed_codepoints_384_bytes",
			body:      []byte(`{"credentials":{"client_id":"cli_1","client_secret":"sec_1"},"config":{"card_template_id":"` + mixed256 + `"}}`),
			wantCard:  mixed256,
			wantLabel: "HTTP DingTalk",
		},
		{
			name:      "valid_literal_utf8_ufffd_not_falsely_rejected",
			body:      append(append([]byte(`{"credentials":{"client_id":"cli_1","client_secret":"sec_1"},"config":{"card_template_id":"tpl`), 0xef, 0xbf, 0xbd), []byte(`ok"}}`)...),
			wantCard:  "tpl\ufffdok",
			wantLabel: "HTTP DingTalk",
		},
		{
			name:      "valid_escaped_ufffd_not_falsely_rejected",
			body:      []byte(`{"credentials":{"client_id":"cli_1","client_secret":"sec_1"},"config":{"card_template_id":"tpl\ufffdok"}}`),
			wantCard:  "tpl\ufffdok",
			wantLabel: "HTTP DingTalk",
		},
		{
			name:      "custom_multibyte_display_label_127b_forwarded_to_channel_room",
			body:      []byte(`{"credentials":{"client_id":"cli_1","client_secret":"sec_1"},"config":{"card_template_id":"tpl_lbl","display_label":"` + overlongLabel + `"}}`),
			wantCard:  "tpl_lbl",
			wantLabel: wantTruncatedLabel,
		},
	}

	for _, rt := range routes {
		t.Run(rt.name+"/unauthenticated_rejected_by_real_contract_session_middleware", func(t *testing.T) {
			engine, st, node, collab := newHarness(t)
			req := httptest.NewRequest(rt.method, rt.path, strings.NewReader(`{"credentials":{"client_id":"cli_1","client_secret":"sec_1"}}`))
			req.Header.Set("Content-Type", "application/json")
			rec := httptest.NewRecorder()
			engine.ServeHTTP(rec, req)

			if rec.Code != http.StatusUnauthorized {
				t.Fatalf("status = %d, want 401; body=%s", rec.Code, rec.Body.String())
			}
			var errPayload struct {
				Error struct {
					Code string `json:"code"`
				} `json:"error"`
			}
			if err := json.Unmarshal(rec.Body.Bytes(), &errPayload); err != nil {
				t.Fatalf("decode error envelope: %v (body=%s)", err, rec.Body.String())
			}
			if errPayload.Error.Code != "UNAUTHENTICATED" {
				t.Fatalf("error.code = %q, want UNAUTHENTICATED", errPayload.Error.Code)
			}
			if calls, _ := node.snapshot(); calls != 0 {
				t.Fatalf("unauthenticated request unexpectedly called Node TestChannel %d times", calls)
			}
			if openCalls, _, _ := collab.snapshot(); openCalls != 0 {
				t.Fatalf("unauthenticated request unexpectedly called OpenAnotherMeChannel %d times", openCalls)
			}
			st.mu.Lock()
			upserts := st.upsertCalls
			st.mu.Unlock()
			if upserts != 0 {
				t.Fatalf("unauthenticated request unexpectedly persisted %d bindings", upserts)
			}
		})

		for _, tc := range validCases {
			t.Run(rt.name+"/valid/"+tc.name, func(t *testing.T) {
				engine, st, node, collab := newHarness(t)
				req := httptest.NewRequest(rt.method, rt.path, bytes.NewReader(tc.body))
				req.Header.Set("Content-Type", "application/json")
				req.AddCookie(&http.Cookie{Name: "teamhub_session", Value: sessionCookieValue})
				rec := httptest.NewRecorder()
				engine.ServeHTTP(rec, req)

				if rec.Code != http.StatusOK {
					t.Fatalf("status = %d, want 200; body=%s", rec.Code, rec.Body.String())
				}
				testCalls, lastCfg := node.snapshot()
				if testCalls != 1 {
					t.Fatalf("node TestChannel calls = %d, want 1", testCalls)
				}
				if gotCard, _ := lastCfg["card_template_id"].(string); gotCard != tc.wantCard {
					t.Fatalf("node card_template_id = %q, want %q", gotCard, tc.wantCard)
				}
				openCalls, openChannel, openLabel := collab.snapshot()
				st.mu.Lock()
				upserts := st.upsertCalls
				var storedCfg map[string]any
				for _, b := range st.bindings {
					_ = json.Unmarshal(b.ConfigJson, &storedCfg)
				}
				st.mu.Unlock()
				if rt.isPersist {
					if upserts != 1 {
						t.Fatalf("upsertCalls = %d, want 1", upserts)
					}
					if gotStored, _ := storedCfg["card_template_id"].(string); gotStored != tc.wantCard {
						t.Fatalf("persisted card_template_id = %q, want %q", gotStored, tc.wantCard)
					}
					if gotStoredLabel, _ := storedCfg["display_label"].(string); gotStoredLabel != tc.wantLabel {
						t.Fatalf("persisted display_label = %q, want %q", gotStoredLabel, tc.wantLabel)
					}
					if openCalls != 1 || openChannel != "dingtalk" || openLabel != tc.wantLabel {
						t.Fatalf("OpenAnotherMeChannel = (calls=%d channel=%q label=%q), want (1, dingtalk, %q)", openCalls, openChannel, openLabel, tc.wantLabel)
					}
				} else {
					if upserts != 0 {
						t.Fatalf("test endpoint unexpectedly persisted %d bindings", upserts)
					}
					if openCalls != 0 {
						t.Fatalf("test endpoint unexpectedly called OpenAnotherMeChannel %d times", openCalls)
					}
				}
			})
		}
	}

	invalidCases := []struct {
		name string
		body []byte
	}{
		{
			name: "raw_invalid_utf8_0xff_must_not_rewrite_to_ufffd",
			body: append(append([]byte(`{"credentials":{"client_id":"cli_1","client_secret":"sec_1"},"config":{"card_template_id":"tpl`), 0xff), []byte(`bad"}}`)...),
		},
		{
			name: "raw_truncated_multibyte_0xe3_must_not_rewrite_to_ufffd",
			body: append(append([]byte(`{"credentials":{"client_id":"cli_1","client_secret":"sec_1"},"config":{"card_template_id":"tpl`), 0xe3), []byte(`bad"}}`)...),
		},
		{
			name: "unknown_json_field_rejected",
			body: []byte(`{"credentials":{"client_id":"cli_1","client_secret":"sec_1"},"unexpected":true}`),
		},
		{
			name: "trailing_second_json_object_rejected",
			body: []byte(`{"credentials":{"client_id":"cli_1","client_secret":"sec_1"}}{}`),
		},
		{
			name: "escaped_nul_rejected",
			body: []byte(`{"credentials":{"client_id":"cli_1","client_secret":"sec_1"},"config":{"card_template_id":"tpl\u0000bad"}}`),
		},
		{
			name: "malformed_json_rejected",
			body: []byte(`{"credentials":`),
		},
		{
			name: "oversized_over_1mib_rejected",
			body: []byte(`{"credentials":{"client_id":"cli_1","client_secret":"sec_1"},"config":{"display_label":"` + strings.Repeat("a", (1<<20)+16) + `"}}`),
		},
		{
			name: "domain_257_codepoint_card_template_id_rejected",
			body: []byte(`{"credentials":{"client_id":"cli_1","client_secret":"sec_1"},"config":{"card_template_id":"` + mixed256 + "\U0001f680" + `"}}`),
		},
	}

	for _, rt := range routes {
		for _, tc := range invalidCases {
			t.Run(rt.name+"/invalid/"+tc.name, func(t *testing.T) {
				engine, st, node, collab := newHarness(t)
				req := httptest.NewRequest(rt.method, rt.path, bytes.NewReader(tc.body))
				req.Header.Set("Content-Type", "application/json")
				req.AddCookie(&http.Cookie{Name: "teamhub_session", Value: sessionCookieValue})
				rec := httptest.NewRecorder()
				engine.ServeHTTP(rec, req)

				if rec.Code != http.StatusBadRequest {
					t.Fatalf("status = %d, want 400; body=%s", rec.Code, rec.Body.String())
				}
				var errPayload struct {
					Error struct {
						Code string `json:"code"`
					} `json:"error"`
				}
				if err := json.Unmarshal(rec.Body.Bytes(), &errPayload); err != nil {
					t.Fatalf("decode error envelope: %v (body=%s)", err, rec.Body.String())
				}
				if errPayload.Error.Code != "INVALID_REQUEST" {
					t.Fatalf("error.code = %q, want INVALID_REQUEST", errPayload.Error.Code)
				}
				testCalls, _ := node.snapshot()
				if testCalls != 0 {
					t.Fatalf("invalid request unexpectedly called Node TestChannel %d times", testCalls)
				}
				if openCalls, _, _ := collab.snapshot(); openCalls != 0 {
					t.Fatalf("invalid request unexpectedly called OpenAnotherMeChannel %d times", openCalls)
				}
				st.mu.Lock()
				upserts := st.upsertCalls
				bindingCount := len(st.bindings)
				st.mu.Unlock()
				if upserts != 0 || bindingCount != 0 {
					t.Fatalf("invalid request unexpectedly persisted state: upserts=%d bindings=%d", upserts, bindingCount)
				}
			})
		}
	}
}

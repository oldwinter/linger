package app

import (
	"bytes"
	"context"
	"encoding/base64"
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
	"github.com/simplexai-labs/linger/apps/teamhub/internal/imchannel"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/secretbox"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
)

type imChannelHTTPTestCollab struct {
	imchannel.Collaboration
}

func (imChannelHTTPTestCollab) OpenAnotherMeChannel(context.Context, string, string, httpapi.RoomChannel) (collaboration.DirectRoom, error) {
	return collaboration.DirectRoom{}, pgx.ErrNoRows
}

type imChannelHTTPTestStore struct {
	imchannel.Store
	mu          sync.Mutex
	bindings    map[string]store.ImChannelBinding
	upsertCalls int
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

func (s *imChannelHTTPTestStore) HasActiveIMChannelBindingForBot(_ context.Context, _ store.HasActiveIMChannelBindingForBotParams) (bool, error) {
	return false, nil
}

func (s *imChannelHTTPTestStore) GetChannelRoomForActor(_ context.Context, _ store.GetChannelRoomForActorParams) (store.GetChannelRoomForActorRow, error) {
	return store.GetChannelRoomForActorRow{}, pgx.ErrNoRows
}

func (s *imChannelHTTPTestStore) ListIMChannelPendingRevokesForActor(_ context.Context, _ store.ListIMChannelPendingRevokesForActorParams) ([]store.ImChannelPendingRevoke, error) {
	return nil, nil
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

type imChannelHTTPTestNode struct {
	imchannel.NodeClient
	mu        sync.Mutex
	testCalls int
	lastCfg   map[string]any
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

func (n *imChannelHTTPTestNode) Reconcile(_ context.Context) (int, error) {
	return 0, nil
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

	newHarness := func(t *testing.T) (*gin.Engine, *imChannelHTTPTestStore, *imChannelHTTPTestNode) {
		t.Helper()
		st := &imChannelHTTPTestStore{bindings: map[string]store.ImChannelBinding{}}
		node := &imChannelHTTPTestNode{}
		imSvc := imchannel.New(st, imChannelHTTPTestCollab{}, nil, box, node, slog.New(slog.NewTextHandler(io.Discard, nil)))
		t.Cleanup(imSvc.Close)
		a := &App{
			logger:     slog.New(slog.NewTextHandler(io.Discard, nil)),
			imChannels: imSvc,
		}
		engine := gin.New()
		engine.Use(func(c *gin.Context) {
			c.Set("request_id", "req_im_http_utf8")
			c.Set(principalKey, principal{
				Session: store.GetActiveSessionRow{
					HumanTenantID: "ten_http_1",
					AccountID:     "acc_http_1",
					HumanActorID:  "act_http_1",
				},
			})
			c.Next()
		})
		engine.POST("/v0/channels/:provider/test", a.testIMChannel)
		engine.PUT("/v0/channels/:provider/config", a.configureIMChannel)
		return engine, st, node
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
	validCases := []struct {
		name     string
		body     []byte
		wantCard string
	}{
		{
			name:     "valid_256_mixed_codepoints_384_bytes",
			body:     []byte(`{"credentials":{"client_id":"cli_1","client_secret":"sec_1"},"config":{"card_template_id":"` + mixed256 + `"}}`),
			wantCard: mixed256,
		},
		{
			name:     "valid_literal_utf8_ufffd_not_falsely_rejected",
			body:     append(append([]byte(`{"credentials":{"client_id":"cli_1","client_secret":"sec_1"},"config":{"card_template_id":"tpl`), 0xef, 0xbf, 0xbd), []byte(`ok"}}`)...),
			wantCard: "tpl\ufffdok",
		},
		{
			name:     "valid_escaped_ufffd_not_falsely_rejected",
			body:     []byte(`{"credentials":{"client_id":"cli_1","client_secret":"sec_1"},"config":{"card_template_id":"tpl\ufffdok"}}`),
			wantCard: "tpl\ufffdok",
		},
	}

	for _, rt := range routes {
		for _, tc := range validCases {
			t.Run(rt.name+"/valid/"+tc.name, func(t *testing.T) {
				engine, st, node := newHarness(t)
				req := httptest.NewRequest(rt.method, rt.path, bytes.NewReader(tc.body))
				req.Header.Set("Content-Type", "application/json")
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
				} else if upserts != 0 {
					t.Fatalf("test endpoint unexpectedly persisted %d bindings", upserts)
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
				engine, st, node := newHarness(t)
				req := httptest.NewRequest(rt.method, rt.path, bytes.NewReader(tc.body))
				req.Header.Set("Content-Type", "application/json")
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

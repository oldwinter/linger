package app

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voice"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voicekey"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voicemedia"
)

func TestVoiceSessionCreateMeetingCoachAuthorization(t *testing.T) {
	localDispatch := &voicemedia.SpeechDispatchConfig{
		Provider:     "local",
		ComputerID:   "comp_local_1",
		ModelID:      "sensevoice-small",
		Language:     "auto",
		TenantID:     "tenant_space",
		OwnerActorID: "actor_caller",
	}
	cloudDispatch := &voicemedia.SpeechDispatchConfig{
		Provider: "cloud",
		Language: "auto",
	}

	type decodedSpeechPayload struct {
		voicemedia.SpeechDispatchConfig
		MeetingCoachEnabled        *bool  `json:"meeting_coach_enabled"`
		MeetingCoachScopeKey       string `json:"meeting_coach_scope_key"`
		MeetingCoachOwnerAccountID string `json:"meeting_coach_owner_account_id"`
	}

	for _, tc := range []struct {
		name               string
		purpose            string
		session            localAiSessionInput
		hostOwnerAccountID string
		ownerLookupErr     error
		resolution         voice.SpeechResolution
		wantEnabled        bool
		wantScopeKey       string
		wantOwnerAccountID string
	}{
		{
			name:               "host owner local recording authorizes Meeting Coach on default host scope",
			purpose:            voicemedia.PurposeHardwareControl,
			session:            localAiSessionInput{accountID: "account_alice", actorID: "actor_alice", tenantID: "tenant_space"},
			hostOwnerAccountID: "account_alice",
			resolution: voice.SpeechResolution{
				ActiveSpeechProvider: "local",
				Dispatch:             localDispatch,
			},
			wantEnabled:        true,
			wantScopeKey:       meetingCoachHostDefaultScopeKey,
			wantOwnerAccountID: "account_alice",
		},
		{
			name:               "non-host logged-in user local recording fails closed for Meeting Coach",
			purpose:            voicemedia.PurposeHardwareControl,
			session:            localAiSessionInput{accountID: "account_bob", actorID: "actor_bob", tenantID: "tenant_space"},
			hostOwnerAccountID: "account_alice",
			resolution: voice.SpeechResolution{
				ActiveSpeechProvider: "local",
				Dispatch:             localDispatch,
			},
			wantEnabled:        false,
			wantScopeKey:       "",
			wantOwnerAccountID: "",
		},
		{
			name:               "host owner local dictation never authorizes Meeting Coach",
			purpose:            voicemedia.PurposeChatDictation,
			session:            localAiSessionInput{accountID: "account_alice", actorID: "actor_alice", tenantID: "tenant_space"},
			hostOwnerAccountID: "account_alice",
			resolution: voice.SpeechResolution{
				ActiveSpeechProvider: "local",
				Dispatch:             localDispatch,
			},
			wantEnabled:        false,
			wantScopeKey:       "",
			wantOwnerAccountID: "",
		},
		{
			name:               "host owner cloud recording never authorizes local Meeting Coach",
			purpose:            voicemedia.PurposeHardwareControl,
			session:            localAiSessionInput{accountID: "account_alice", actorID: "actor_alice", tenantID: "tenant_space"},
			hostOwnerAccountID: "account_alice",
			resolution: voice.SpeechResolution{
				ActiveSpeechProvider: "cloud",
				Dispatch:             cloudDispatch,
			},
			wantEnabled:        false,
			wantScopeKey:       "",
			wantOwnerAccountID: "",
		},
		{
			name:           "host owner lookup error fails closed without blocking recording creation",
			purpose:        voicemedia.PurposeHardwareControl,
			session:        localAiSessionInput{accountID: "account_alice", actorID: "actor_alice", tenantID: "tenant_space"},
			ownerLookupErr: errors.New("temporary db outage"),
			resolution: voice.SpeechResolution{
				ActiveSpeechProvider: "local",
				Dispatch:             localDispatch,
			},
			wantEnabled:        false,
			wantScopeKey:       "",
			wantOwnerAccountID: "",
		},
		{
			name:               "incomplete principal context fails closed for Meeting Coach",
			purpose:            voicemedia.PurposeHardwareControl,
			session:            localAiSessionInput{accountID: "account_alice", actorID: "", tenantID: "tenant_space"},
			hostOwnerAccountID: "account_alice",
			resolution: voice.SpeechResolution{
				ActiveSpeechProvider: "local",
				Dispatch:             localDispatch,
			},
			wantEnabled:        false,
			wantScopeKey:       "",
			wantOwnerAccountID: "",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			prevOwner := lookupLocalAiHostOwnerAccount
			lookupLocalAiHostOwnerAccount = func(_ context.Context, _ *App) (string, error) {
				if tc.ownerLookupErr != nil {
					return "", tc.ownerLookupErr
				}
				return tc.hostOwnerAccountID, nil
			}
			t.Cleanup(func() {
				lookupLocalAiHostOwnerAccount = prevOwner
			})

			plane := &recordingVoicePlane{}
			a := &App{
				voiceMedia: plane,
				voiceKeys: voicekey.New(nil, nil, voicekey.Config{
					Enabled:     true,
					Environment: map[voicekey.Provider]string{voicekey.Soniox: "soniox-key"},
				}, nil),
				resolveRoomSpeech: func(_ context.Context, _, _ string, _ bool) (voice.SpeechResolution, error) {
					return tc.resolution, nil
				},
			}
			engine := gin.New()
			engine.POST("/v0/rooms/:roomId/voice-sessions", func(c *gin.Context) {
				c.Set("request_id", "req-meeting-coach")
				c.Set(principalKey, principal{
					Session: localAiTestSessionFor(tc.session.accountID, tc.session.actorID, tc.session.tenantID),
				})
				a.createVoiceSession(c)
			})

			rec := httptest.NewRecorder()
			req := httptest.NewRequest(
				http.MethodPost,
				"/v0/rooms/room-1/voice-sessions",
				strings.NewReader(`{"purpose":"`+tc.purpose+`"}`),
			)
			req.Header.Set("Content-Type", "application/json")
			engine.ServeHTTP(rec, req)

			if rec.Code != http.StatusCreated {
				t.Fatalf("status = %d, want 201; body = %s", rec.Code, rec.Body.String())
			}
			if len(plane.created) != 1 {
				t.Fatalf("created sessions = %d, want 1", len(plane.created))
			}
			var decoded decodedSpeechPayload
			if err := json.Unmarshal(plane.created[0].SpeechConfig, &decoded); err != nil {
				t.Fatalf("decode speech_config: %v (raw=%s)", err, string(plane.created[0].SpeechConfig))
			}
			if decoded.Provider != tc.resolution.Dispatch.Provider {
				t.Fatalf("provider = %q, want %q", decoded.Provider, tc.resolution.Dispatch.Provider)
			}
			if decoded.MeetingCoachEnabled == nil {
				t.Fatalf("meeting_coach_enabled was omitted from speech_config: %s", string(plane.created[0].SpeechConfig))
			}
			if *decoded.MeetingCoachEnabled != tc.wantEnabled {
				t.Fatalf("meeting_coach_enabled = %t, want %t", *decoded.MeetingCoachEnabled, tc.wantEnabled)
			}
			if decoded.MeetingCoachScopeKey != tc.wantScopeKey {
				t.Fatalf("meeting_coach_scope_key = %q, want %q", decoded.MeetingCoachScopeKey, tc.wantScopeKey)
			}
			if decoded.MeetingCoachOwnerAccountID != tc.wantOwnerAccountID {
				t.Fatalf("meeting_coach_owner_account_id = %q, want %q", decoded.MeetingCoachOwnerAccountID, tc.wantOwnerAccountID)
			}
		})
	}
}

type localAiSessionInput struct {
	accountID string
	actorID   string
	tenantID  string
}

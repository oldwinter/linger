package agentregistry

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"image"
	"image/color"
	"image/png"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
	api "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
)

const testAvatarInvocationID = "agent-invocation-sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"

type stubAvatarAuthorizer struct {
	auth       agentauth.Authorization
	err        error
	inTxErr    error
	calls      atomic.Int64
	lastToken  atomic.Value
	lastAction atomic.Value
	inTxCalls  atomic.Int64
}

func (s *stubAvatarAuthorizer) Authorize(_ context.Context, token, action string) (agentauth.Authorization, error) {
	s.calls.Add(1)
	s.lastToken.Store(token)
	s.lastAction.Store(action)
	if s.err != nil {
		return agentauth.Authorization{}, s.err
	}
	return s.auth, nil
}

func (s *stubAvatarAuthorizer) AuthorizeInTx(_ context.Context, _ pgx.Tx, _ string, _ string) (agentauth.Authorization, error) {
	s.inTxCalls.Add(1)
	if s.inTxErr != nil {
		return agentauth.Authorization{}, s.inTxErr
	}
	return s.auth, nil
}

func testValidSponsorAuth() agentauth.Authorization {
	return agentauth.Authorization{
		Principal: &agentcredential.Principal{
			TenantID:       "tenant_avatar_1",
			AgentID:        "agent_1",
			AgentActorID:   "actor_agent_1",
			AgentType:      "general",
			SponsorActorID: "actor_sponsor_1",
		},
	}
}

var (
	highPixelPNGOnce    sync.Once
	highPixelPNGDataURL string
	highPixelPNGErr     error
)

func testHighPixelPNGDataURL(t *testing.T) string {
	t.Helper()
	highPixelPNGOnce.Do(func() {
		// 4096x4096 paletted PNG compresses to a few dozen KiB while representing
		// the maximum 16M-pixel canvas accepted by NormalizeUploadedAgentAvatarImage.
		palette := color.Palette{color.NRGBA{R: 38, G: 138, B: 146, A: 255}}
		img := image.NewPaletted(image.Rect(0, 0, agentAvatarMaxDimension, agentAvatarMaxDimension), palette)
		var buf bytes.Buffer
		enc := png.Encoder{CompressionLevel: png.BestSpeed}
		if err := enc.Encode(&buf, img); err != nil {
			highPixelPNGErr = err
			return
		}
		highPixelPNGDataURL = "data:image/png;base64," + base64.StdEncoding.EncodeToString(buf.Bytes())
	})
	if highPixelPNGErr != nil {
		t.Fatalf("encode 4096x4096 png: %v", highPixelPNGErr)
	}
	return highPixelPNGDataURL
}

func testTransparentPNGDataURL(t *testing.T) string {
	t.Helper()
	img := image.NewNRGBA(image.Rect(0, 0, 64, 64))
	for y := 16; y < 48; y++ {
		for x := 16; x < 48; x++ {
			img.SetNRGBA(x, y, color.NRGBA{R: 186, G: 71, B: 52, A: 255})
		}
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatalf("encode transparent png: %v", err)
	}
	return "data:image/png;base64," + base64.StdEncoding.EncodeToString(buf.Bytes())
}

func TestUpdateSponsorAgentAvatarAuthorizesBeforeImageDecode(t *testing.T) {
	t.Parallel()

	highPixelPNG := testHighPixelPNGDataURL(t)
	malformedPNG := "data:image/png;base64,not-valid-base64!!!"
	oversizedBase64 := "data:image/png;base64," + strings.Repeat("A", ((AgentAvatarUploadMaxRawBytes+64)/3+1)*4)

	payloads := map[string]struct {
		invocationID string
		image        string
	}{
		"high_pixel_4096_png": {testAvatarInvocationID, highPixelPNG},
		"malformed_png":       {testAvatarInvocationID, malformedPNG},
		"oversized_payload":   {testAvatarInvocationID, oversizedBase64},
		"bad_invocation_id":   {"not-a-valid-invocation-id", malformedPNG},
	}

	authCases := []struct {
		name       string
		authorizer agentauth.Authorizer
		token      string
		wantErr    error
	}{
		{
			name:       "invalid_token",
			authorizer: &stubAvatarAuthorizer{err: agentauth.ErrCredentialInvalid},
			token:      "th_agent_forged_token",
			wantErr:    agentauth.ErrCredentialInvalid,
		},
		{
			name:       "forbidden_caller",
			authorizer: &stubAvatarAuthorizer{err: agentauth.ErrForbidden},
			token:      "th_agent_forbidden_caller",
			wantErr:    agentauth.ErrForbidden,
		},
		{
			name:       "task_context_forbidden",
			authorizer: &stubAvatarAuthorizer{err: agentauth.ErrTaskContextForbidden},
			token:      "th_agent_task_caller",
			wantErr:    agentauth.ErrTaskContextForbidden,
		},
		{
			name:       "nil_authorizer",
			authorizer: nil,
			token:      "th_agent_any",
			wantErr:    agentauth.ErrCredentialInvalid,
		},
		{
			name:       "nil_principal",
			authorizer: &stubAvatarAuthorizer{auth: agentauth.Authorization{}},
			token:      "th_agent_nil_principal",
			wantErr:    agentauth.ErrCredentialInvalid,
		},
	}

	svc := &Service{}
	for _, ac := range authCases {
		for payloadName, payload := range payloads {
			t.Run(ac.name+"/"+payloadName, func(t *testing.T) {
				t.Parallel()
				img := payload.image
				req := api.AgentUpdateAgentAvatarRequest{
					InvocationId: payload.invocationID,
					AvatarImage:  &img,
				}

				// 1. Public entry point must fail closed with the auth error
				// rather than ErrAgentAvatarInvalid or ErrAgentAvatarImageTooLarge.
				_, pubErr := svc.UpdateSponsorAgentAvatar(context.Background(), ac.authorizer, ac.token, req)
				if !errors.Is(pubErr, ac.wantErr) {
					t.Fatalf("public UpdateSponsorAgentAvatar err=%v, want %v", pubErr, ac.wantErr)
				}

				// 2. Prove NormalizeUploadedAgentAvatarImage, target precheck,
				// and DB commit are never invoked when authorization fails.
				var precheckCalls, normalizeCalls, commitCalls atomic.Int64
				_, err := svc.updateSponsorAgentAvatar(
					context.Background(),
					ac.authorizer,
					ac.token,
					req,
					func(context.Context, string, string, string) error {
						precheckCalls.Add(1)
						return nil
					},
					func(value string) (string, string, error) {
						normalizeCalls.Add(1)
						return NormalizeUploadedAgentAvatarImage(value)
					},
					func(context.Context, agentauth.Authorizer, string, api.AgentUpdateAgentAvatarRequest, preparedAgentAvatarUpdate) (AgentChange, error) {
						commitCalls.Add(1)
						return AgentChange{}, nil
					},
				)
				if !errors.Is(err, ac.wantErr) {
					t.Fatalf("updateSponsorAgentAvatar err=%v, want %v", err, ac.wantErr)
				}
				if normalizeCalls.Load() != 0 {
					t.Fatalf("normalizeImage called %d times on unauthorized request, want 0", normalizeCalls.Load())
				}
				if precheckCalls.Load() != 0 {
					t.Fatalf("precheckTarget called %d times on unauthorized request, want 0", precheckCalls.Load())
				}
				if commitCalls.Load() != 0 {
					t.Fatalf("commit called %d times on unauthorized request, want 0", commitCalls.Load())
				}
			})
		}
	}
}

func TestUpdateSponsorAgentAvatarRejectsUnauthorizedTargetBeforeImageDecode(t *testing.T) {
	t.Parallel()

	highPixelPNG := testHighPixelPNGDataURL(t)
	cases := []struct {
		name        string
		targetID    string
		precheckErr error
		wantErr     error
	}{
		{
			name:        "other_sponsor_agent",
			targetID:    "actor_other_sponsor_agent",
			precheckErr: collaboration.ErrAgentSponsorRequired,
			wantErr:     collaboration.ErrAgentSponsorRequired,
		},
		{
			name:        "missing_or_revoked_agent",
			targetID:    "actor_missing_agent",
			precheckErr: pgx.ErrNoRows,
			wantErr:     pgx.ErrNoRows,
		},
	}

	svc := &Service{}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			auth := &stubAvatarAuthorizer{auth: testValidSponsorAuth()}
			target := tc.targetID
			img := highPixelPNG
			req := api.AgentUpdateAgentAvatarRequest{
				InvocationId: testAvatarInvocationID,
				ActorId:      &target,
				AvatarImage:  &img,
			}

			var precheckCalls, normalizeCalls, commitCalls atomic.Int64
			var gotTenant, gotSponsor, gotActor string
			_, err := svc.updateSponsorAgentAvatar(
				context.Background(),
				auth,
				"th_agent_valid",
				req,
				func(_ context.Context, tenantID, sponsorActorID, actorID string) error {
					precheckCalls.Add(1)
					gotTenant, gotSponsor, gotActor = tenantID, sponsorActorID, actorID
					return tc.precheckErr
				},
				func(value string) (string, string, error) {
					normalizeCalls.Add(1)
					return NormalizeUploadedAgentAvatarImage(value)
				},
				func(context.Context, agentauth.Authorizer, string, api.AgentUpdateAgentAvatarRequest, preparedAgentAvatarUpdate) (AgentChange, error) {
					commitCalls.Add(1)
					return AgentChange{}, nil
				},
			)
			if !errors.Is(err, tc.wantErr) {
				t.Fatalf("err=%v, want %v", err, tc.wantErr)
			}
			if precheckCalls.Load() != 1 {
				t.Fatalf("precheckTarget calls=%d, want 1", precheckCalls.Load())
			}
			if gotTenant != "tenant_avatar_1" || gotSponsor != "actor_sponsor_1" || gotActor != tc.targetID {
				t.Fatalf("precheck args=(%q,%q,%q)", gotTenant, gotSponsor, gotActor)
			}
			if normalizeCalls.Load() != 0 {
				t.Fatalf("normalizeImage called %d times for unauthorized target, want 0", normalizeCalls.Load())
			}
			if commitCalls.Load() != 0 {
				t.Fatalf("commit called %d times for unauthorized target, want 0", commitCalls.Load())
			}
		})
	}
}

func TestValidateSponsorAvatarTargetRow(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name      string
		status    string
		agentType string
		createdBy string
		sponsor   string
		wantErr   error
	}{
		{"active_general_owned", "active", "general", "sponsor_1", "sponsor_1", nil},
		{"active_anotherme_owned", "active", "anotherme", "sponsor_1", "sponsor_1", nil},
		{"revoked_owned", "revoked", "general", "sponsor_1", "sponsor_1", pgx.ErrNoRows},
		{"archived_owned", "archived", "general", "sponsor_1", "sponsor_1", collaboration.ErrAgentSponsorRequired},
		{"wrong_sponsor", "active", "general", "sponsor_2", "sponsor_1", collaboration.ErrAgentSponsorRequired},
		{"unsupported_agent_type", "active", "system", "sponsor_1", "sponsor_1", collaboration.ErrAgentSponsorRequired},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			err := validateSponsorAvatarTargetRow(tc.status, tc.agentType, tc.createdBy, tc.sponsor)
			if !errors.Is(err, tc.wantErr) {
				t.Fatalf("err=%v, want %v", err, tc.wantErr)
			}
		})
	}
}

func TestUpdateSponsorAgentAvatarRejectsInvalidScalarsBeforeImageDecode(t *testing.T) {
	t.Parallel()

	highPixelPNG := testHighPixelPNGDataURL(t)
	badColor := "not-a-color"
	badFigure := "nonexistent-mascot"
	badKey := "invalid-key"

	cases := map[string]api.AgentUpdateAgentAvatarRequest{
		"bad_invocation_id": {InvocationId: "bad-id", AvatarImage: &highPixelPNG},
		"empty_mutation":    {InvocationId: testAvatarInvocationID},
		"bad_color":         {InvocationId: testAvatarInvocationID, Color: &badColor, AvatarImage: &highPixelPNG},
		"bad_figure":        {InvocationId: testAvatarInvocationID, Figure: &badFigure, AvatarImage: &highPixelPNG},
		"bad_avatar_key":    {InvocationId: testAvatarInvocationID, AvatarKey: &badKey, AvatarImage: &highPixelPNG},
	}

	svc := &Service{}
	for name, req := range cases {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			auth := &stubAvatarAuthorizer{auth: testValidSponsorAuth()}
			var precheckCalls, normalizeCalls, commitCalls atomic.Int64
			_, err := svc.updateSponsorAgentAvatar(
				context.Background(),
				auth,
				"th_agent_valid",
				req,
				func(context.Context, string, string, string) error {
					precheckCalls.Add(1)
					return nil
				},
				func(value string) (string, string, error) {
					normalizeCalls.Add(1)
					return NormalizeUploadedAgentAvatarImage(value)
				},
				func(context.Context, agentauth.Authorizer, string, api.AgentUpdateAgentAvatarRequest, preparedAgentAvatarUpdate) (AgentChange, error) {
					commitCalls.Add(1)
					return AgentChange{}, nil
				},
			)
			if !errors.Is(err, ErrAgentAvatarInvalid) {
				t.Fatalf("err=%v, want ErrAgentAvatarInvalid", err)
			}
			if precheckCalls.Load() != 0 || normalizeCalls.Load() != 0 || commitCalls.Load() != 0 {
				t.Fatalf("unexpected side calls: precheck=%d normalize=%d commit=%d",
					precheckCalls.Load(), normalizeCalls.Load(), commitCalls.Load())
			}
		})
	}
}

func TestUpdateSponsorAgentAvatarValidLifecycleUploadUpdateClearReset(t *testing.T) {
	t.Parallel()

	type agentAvatarState struct {
		name      string
		agentType string
		avatarKey pgtype.Text
		imageData string
		updatedAt pgtype.Timestamptz
	}
	states := map[string]*agentAvatarState{
		"actor_agent_1": {
			name:      "Scout",
			agentType: "general",
			avatarKey: pgtype.Text{String: "figure:fox:356B70", Valid: true},
		},
		"actor_agent_2": {
			name:      "Linger",
			agentType: "anotherme",
			avatarKey: pgtype.Text{String: "figure:owl:E3C3D8", Valid: true},
		},
	}

	svc := &Service{}
	auth := &stubAvatarAuthorizer{auth: testValidSponsorAuth()}

	var precheckCalls, normalizeCalls atomic.Int64
	runUpdate := func(t *testing.T, req api.AgentUpdateAgentAvatarRequest) api.AgentUpdateAgentAvatarResponse {
		t.Helper()
		change, err := svc.updateSponsorAgentAvatar(
			context.Background(),
			auth,
			"th_agent_valid",
			req,
			func(_ context.Context, tenantID, sponsorActorID, actorID string) error {
				precheckCalls.Add(1)
				if tenantID != "tenant_avatar_1" || sponsorActorID != "actor_sponsor_1" {
					return collaboration.ErrAgentSponsorRequired
				}
				if _, ok := states[actorID]; !ok {
					return pgx.ErrNoRows
				}
				return nil
			},
			func(value string) (string, string, error) {
				normalizeCalls.Add(1)
				return NormalizeUploadedAgentAvatarImage(value)
			},
			func(_ context.Context, _ agentauth.Authorizer, _ string, req api.AgentUpdateAgentAvatarRequest, p preparedAgentAvatarUpdate) (AgentChange, error) {
				st, ok := states[p.targetID]
				if !ok {
					return AgentChange{}, pgx.ErrNoRows
				}
				current := ResolveAgentAvatarSummary(
					p.caller.TenantID,
					p.targetID,
					st.name,
					st.agentType,
					st.avatarKey,
					st.updatedAt,
				)
				if p.isReset {
					st.avatarKey = pgtype.Text{}
					st.imageData = ""
					st.updatedAt = pgtype.Timestamptz{}
				} else {
					nextKey, mut, err := computeNextAgentAvatarMutation(
						current,
						req,
						p.explicitFigure,
						p.figureDefaultColor,
						p.explicitColor,
						p.dominantHex,
						p.normalizedImage,
					)
					if err != nil {
						return AgentChange{}, err
					}
					st.avatarKey = pgtype.Text{String: nextKey, Valid: true}
					switch {
					case mut.clear:
						st.imageData = ""
						st.updatedAt = pgtype.Timestamptz{}
					case mut.upsert != "":
						st.imageData = mut.upsert
						st.updatedAt = pgtype.Timestamptz{Time: time.Unix(1_700_000_000, 0).UTC(), Valid: true}
					}
				}
				summary := ResolveAgentAvatarSummary(
					p.caller.TenantID,
					p.targetID,
					st.name,
					st.agentType,
					st.avatarKey,
					st.updatedAt,
				)
				body := mustJSON(api.AgentUpdateAgentAvatarResponse{
					Status: api.AgentAvatarUpdateApplied,
					Agent:  summary,
				})
				return AgentChange{Auth: p.caller, Status: http.StatusOK, Body: body}, nil
			},
		)
		if err != nil {
			t.Fatalf("updateSponsorAgentAvatar failed: %v", err)
		}
		if change.Status != http.StatusOK {
			t.Fatalf("status=%d, want 200", change.Status)
		}
		var resp api.AgentUpdateAgentAvatarResponse
		if err := json.Unmarshal(change.Body, &resp); err != nil {
			t.Fatalf("unmarshal response: %v", err)
		}
		return resp
	}

	// 1. Upload opaque PNG with auto_color -> authorizes, prechecks, normalizes, saves custom image.
	opaquePNG := testValidPNGDataURL(t)
	autoColor := true
	resp := runUpdate(t, api.AgentUpdateAgentAvatarRequest{
		InvocationId: testAvatarInvocationID,
		AvatarImage:  &opaquePNG,
		AutoColor:    &autoColor,
	})
	if precheckCalls.Load() != 1 || normalizeCalls.Load() != 1 {
		t.Fatalf("after upload: precheck=%d normalize=%d, want 1/1", precheckCalls.Load(), normalizeCalls.Load())
	}
	if resp.Agent.Kind != api.AgentAvatarKindImage || !resp.Agent.HasAvatarImage || !strings.HasPrefix(resp.Agent.AvatarKey, "image:") {
		t.Fatalf("unexpected upload response: %+v", resp.Agent)
	}
	if !ValidAgentAvatarImage(states["actor_agent_1"].imageData) {
		t.Fatalf("stored normalized image failed ValidAgentAvatarImage")
	}

	// 2. Update/recolor without re-uploading image -> preserves custom image, skips decode.
	newColor := "#216A7A"
	resp = runUpdate(t, api.AgentUpdateAgentAvatarRequest{
		InvocationId: testAvatarInvocationID,
		Color:        &newColor,
	})
	if normalizeCalls.Load() != 1 {
		t.Fatalf("recolor unexpectedly invoked normalizeImage (total=%d)", normalizeCalls.Load())
	}
	if resp.Agent.AvatarKey != "image:216A7A" || resp.Agent.Color != "#216A7A" || !resp.Agent.HasAvatarImage {
		t.Fatalf("unexpected recolor response: %+v", resp.Agent)
	}

	// 3. Upload transparent PNG for another Sponsor-owned Agent (Another Me).
	siblingID := "actor_agent_2"
	alphaPNG := testTransparentPNGDataURL(t)
	resp = runUpdate(t, api.AgentUpdateAgentAvatarRequest{
		InvocationId: testAvatarInvocationID,
		ActorId:      &siblingID,
		AvatarImage:  &alphaPNG,
	})
	if precheckCalls.Load() != 2 || normalizeCalls.Load() != 2 {
		t.Fatalf("after sibling upload: precheck=%d normalize=%d, want 2/2", precheckCalls.Load(), normalizeCalls.Load())
	}
	if resp.Agent.ActorId != siblingID || !resp.Agent.HasAvatarImage || !strings.HasPrefix(states[siblingID].imageData, "data:image/png;base64,") {
		t.Fatalf("unexpected sibling upload response: %+v", resp.Agent)
	}

	// 4. Clear custom image using empty avatar_image string -> falls back to mascot without decode.
	empty := ""
	resp = runUpdate(t, api.AgentUpdateAgentAvatarRequest{
		InvocationId: testAvatarInvocationID,
		AvatarImage:  &empty,
	})
	if precheckCalls.Load() != 2 || normalizeCalls.Load() != 2 {
		t.Fatalf("clear unexpectedly called precheck=%d or normalize=%d", precheckCalls.Load(), normalizeCalls.Load())
	}
	if resp.Agent.Kind != api.AgentAvatarKindFigure || resp.Agent.HasAvatarImage || states["actor_agent_1"].imageData != "" {
		t.Fatalf("unexpected clear response: %+v", resp.Agent)
	}

	// 5. Reset avatar (even if AvatarImage is passed alongside Reset: true) -> skips decode and resets.
	reset := true
	resp = runUpdate(t, api.AgentUpdateAgentAvatarRequest{
		InvocationId: testAvatarInvocationID,
		ActorId:      &siblingID,
		Reset:        &reset,
		AvatarImage:  &alphaPNG,
	})
	if precheckCalls.Load() != 2 || normalizeCalls.Load() != 2 {
		t.Fatalf("reset unexpectedly called precheck=%d or normalize=%d", precheckCalls.Load(), normalizeCalls.Load())
	}
	if resp.Agent.Kind != api.AgentAvatarKindFigure || resp.Agent.HasAvatarImage || states[siblingID].imageData != "" {
		t.Fatalf("unexpected reset response: %+v", resp.Agent)
	}
	if gotAction, _ := auth.lastAction.Load().(string); gotAction != "update_agent_avatar" {
		t.Fatalf("lastAction=%q, want update_agent_avatar", gotAction)
	}
}

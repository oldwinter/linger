package externalchannel

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/composio"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/secretbox"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

type fakeBindingRow struct {
	row store.ExternalChannelBinding
}

func (f fakeBindingRow) Scan(dest ...any) error {
	*(dest[0].(*string)) = f.row.ID
	*(dest[1].(*string)) = f.row.TenantID
	*(dest[2].(*string)) = f.row.AgentActorID
	*(dest[3].(*string)) = f.row.Provider
	*(dest[4].(*string)) = f.row.WorkspaceID
	*(dest[5].(*string)) = f.row.WorkspaceName
	*(dest[6].(*string)) = f.row.ExternalBotID
	*(dest[7].(*string)) = f.row.ExternalBotHandle
	*(dest[8].(*string)) = f.row.OwnerExternalUserID
	*(dest[9].(*pgtype.Text)) = f.row.DefaultRoomID
	*(dest[10].(*string)) = f.row.RelayRouteID
	*(dest[11].(*[]byte)) = f.row.CredentialsCiphertext
	*(dest[12].(*[]byte)) = f.row.CredentialMetadataJson
	*(dest[13].(*bool)) = f.row.MirrorOwnerReplies
	*(dest[14].(*bool)) = f.row.Enabled
	*(dest[15].(*string)) = f.row.CreatedByActorID
	*(dest[16].(*pgtype.Timestamptz)) = f.row.CreatedAt
	*(dest[17].(*pgtype.Timestamptz)) = f.row.UpdatedAt
	*(dest[18].(*int64)) = f.row.Revision
	return nil
}

type fakeOutboundBindingDB struct {
	row store.ExternalChannelBinding
}

func (f *fakeOutboundBindingDB) Exec(context.Context, string, ...any) (pgconn.CommandTag, error) {
	return pgconn.CommandTag{}, errors.New("unexpected Exec")
}

func (f *fakeOutboundBindingDB) Query(context.Context, string, ...any) (pgx.Rows, error) {
	return nil, errors.New("unexpected Query")
}

func (f *fakeOutboundBindingDB) QueryRow(_ context.Context, _ string, _ ...any) pgx.Row {
	return fakeBindingRow{row: f.row}
}

func TestOutboundDeliveryDoesNotFollow307Or308Redirects(t *testing.T) {
	t.Parallel()

	box, err := secretbox.New(base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{0x42}, 32)))
	if err != nil {
		t.Fatal(err)
	}
	sealer := &Service{box: box}

	var targetHits atomic.Int32
	targetServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		targetHits.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true,"ts":"999.000"}`))
	}))
	defer targetServer.Close()

	for _, statusCode := range []int{http.StatusTemporaryRedirect, http.StatusPermanentRedirect} {
		redirector := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Location", targetServer.URL+"/hijack")
			w.WriteHeader(statusCode)
		}))
		defer redirector.Close()

		var authChecks atomic.Int32
		ctx := composio.WithRequestAuthorization(context.Background(), func(context.Context) error {
			authChecks.Add(1)
			return nil
		})

		// 1. Slack bot outbound POST must refuse 307/308 redirect without replaying POST.
		slackSealed, slackMeta, err := sealer.sealCredentials("ten_1", "ecb_slack_1", BindingCredentials{BotToken: "xoxb-secret-token"})
		if err != nil {
			t.Fatal(err)
		}
		slackSvc := &Service{
			db: &fakeOutboundBindingDB{row: store.ExternalChannelBinding{
				ID:                     "ecb_slack_1",
				TenantID:               "ten_1",
				AgentActorID:           "act_agent_1",
				Provider:               "slack",
				WorkspaceID:            "T123",
				ExternalBotID:          "B123",
				CredentialsCiphertext:  slackSealed,
				CredentialMetadataJson: slackMeta,
				Enabled:                true,
			}},
			box: box,
		}
		_, err = slackSvc.postSlackBotChannelMessageToURL(ctx, redirector.URL+"/chat.postMessage", "ten_1", "ecb_slack_1", "act_agent_1", "C123", "hello", "idem_1")
		var outErr *OutboundDeliveryError
		if !errors.As(err, &outErr) || outErr.HTTPStatus != statusCode {
			t.Fatalf("Slack redirect %d err = %v, want OutboundDeliveryError HTTPStatus=%d", statusCode, err, statusCode)
		}
		if targetHits.Load() != 0 {
			t.Fatalf("R3-P2-1 VIOLATION: Slack outbound client followed HTTP %d redirect (%d hits to target)", statusCode, targetHits.Load())
		}
		if authChecks.Load() != 1 {
			t.Fatalf("expected 1 auth check for Slack call, got %d", authChecks.Load())
		}

		// 2. Linear bot outbound GraphQL POST must refuse 307/308 redirect without replaying POST.
		linearSealed, linearMeta, err := sealer.sealCredentials("ten_1", "ecb_linear_1", BindingCredentials{BotToken: "lin_api_secret_token"})
		if err != nil {
			t.Fatal(err)
		}
		linearSvc := &Service{
			db: &fakeOutboundBindingDB{row: store.ExternalChannelBinding{
				ID:                     "ecb_linear_1",
				TenantID:               "ten_1",
				AgentActorID:           "act_agent_1",
				Provider:               "linear",
				WorkspaceID:            "org_1",
				ExternalBotID:          "lin_bot_1",
				CredentialsCiphertext:  linearSealed,
				CredentialMetadataJson: linearMeta,
				Enabled:                true,
			}},
			box: box,
		}
		_, err = linearSvc.postLinearBotIssueCommentToURL(ctx, redirector.URL+"/graphql", "ten_1", "ecb_linear_1", "act_agent_1", "ENG-123", "update")
		outErr = nil
		if !errors.As(err, &outErr) || outErr.HTTPStatus != statusCode {
			t.Fatalf("Linear redirect %d err = %v, want OutboundDeliveryError HTTPStatus=%d", statusCode, err, statusCode)
		}
		if targetHits.Load() != 0 {
			t.Fatalf("R3-P2-1 VIOLATION: Linear outbound client followed HTTP %d redirect (%d hits to target)", statusCode, targetHits.Load())
		}
		if !strings.Contains(outErr.Code, "http_") {
			t.Fatalf("unexpected Linear redirect error code: %+v", outErr)
		}
	}
}

package agentregistry

import (
	"errors"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func TestValidateLockedActiveGeneralHelper(t *testing.T) {
	t.Parallel()

	const sponsorActorID = "actor_sponsor_1"
	activeRow := store.GetAgentRegistrationForUpdateRow{
		ActorID:          "actor_helper_1",
		TenantID:         "tenant_1",
		Status:           "active",
		AgentType:        "general",
		CreatedByActorID: sponsorActorID,
	}
	dbErr := errors.New("lock wait timeout")

	cases := []struct {
		name    string
		row     store.GetAgentRegistrationForUpdateRow
		lockErr error
		caller  string
		wantErr error
	}{
		{
			name:   "active general helper owned by sponsor passes",
			row:    activeRow,
			caller: sponsorActorID,
		},
		{
			name: "concurrently archived helper is rejected after FOR UPDATE",
			row: func() store.GetAgentRegistrationForUpdateRow {
				r := activeRow
				r.Status = "archived"
				return r
			}(),
			caller:  sponsorActorID,
			wantErr: ErrAgentUpdateUnavailable,
		},
		{
			name: "concurrently revoked helper returns not found after FOR UPDATE",
			row: func() store.GetAgentRegistrationForUpdateRow {
				r := activeRow
				r.Status = "revoked"
				return r
			}(),
			caller:  sponsorActorID,
			wantErr: ErrHelperNotFound,
		},
		{
			name: "non-active pending status is rejected after FOR UPDATE",
			row: func() store.GetAgentRegistrationForUpdateRow {
				r := activeRow
				r.Status = "pending"
				return r
			}(),
			caller:  sponsorActorID,
			wantErr: ErrAgentUpdateUnavailable,
		},
		{
			name: "non-general agent type is rejected after FOR UPDATE",
			row: func() store.GetAgentRegistrationForUpdateRow {
				r := activeRow
				r.AgentType = "anotherme"
				return r
			}(),
			caller:  sponsorActorID,
			wantErr: ErrAgentUpdateUnavailable,
		},
		{
			name:    "non-sponsor caller is rejected after FOR UPDATE",
			row:     activeRow,
			caller:  "actor_other_human",
			wantErr: collaboration.ErrAgentSponsorRequired,
		},
		{
			name:    "missing row maps to ErrHelperNotFound",
			lockErr: pgx.ErrNoRows,
			caller:  sponsorActorID,
			wantErr: ErrHelperNotFound,
		},
		{
			name:    "database lock error propagates",
			lockErr: dbErr,
			caller:  sponsorActorID,
			wantErr: dbErr,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			err := validateLockedActiveGeneralHelper(tc.row, tc.lockErr, tc.caller)
			if !errors.Is(err, tc.wantErr) {
				t.Fatalf("validateLockedActiveGeneralHelper() error = %v, want %v", err, tc.wantErr)
			}
		})
	}
}

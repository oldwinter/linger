package typedcard

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
)

func TestCliActionDigestCanonicalAcrossJSONNumberRepresentations(t *testing.T) {
	t.Parallel()

	baseReq := CliActionConfirmationRequest{
		ActionCode:           "privacy.policy.downgrade",
		Domain:               "privacy",
		ComputerID:           "comp_1",
		HostOwnerRequired:    true,
		ExpectedStateVersion: "rev_1",
		SponsorActorID:       "actor_sponsor_1",
		SponsorAccountID:     "acct_owner_1",
	}

	equivalentParams := []string{
		`{"small":5e-7,"big":1e3,"negZero":-0,"frac":1.50,"neg":-12.3400,"nested":{"arr":[1e2,-0.0e5,{"eps":5.0E-7}]}}`,
		`{"big":1000,"frac":1.5,"neg":-12.34,"negZero":0,"nested":{"arr":[100,0,{"eps":0.0000005}]},"small":0.0000005}`,
		`{"small":0.000000500,"big":1000.00,"negZero":0.0,"frac":0.15e+1,"neg":-1.234e1,"nested":{"arr":[1.00e+2,-0,{"eps":5e-7}]}}`,
	}

	var canonicalDigest string
	for i, raw := range equivalentParams {
		req := baseReq
		req.Params = json.RawMessage(raw)
		digest, err := ComputeCliActionDigest(req)
		if err != nil {
			t.Fatalf("case %d ComputeCliActionDigest(%s) failed: %v", i, raw, err)
		}
		if i == 0 {
			canonicalDigest = digest
		} else if digest != canonicalDigest {
			t.Fatalf("case %d digest mismatch across jsonb-equivalent numbers: %q vs %q (params=%s)", i, digest, canonicalDigest, raw)
		}
		req.ActionDigest = canonicalDigest
		if !VerifyCliActionDigest(req) {
			t.Fatalf("case %d VerifyCliActionDigest failed for equivalent params %s", i, raw)
		}
	}

	// Extreme exponents must fail closed with ErrInvalid instead of exhausting memory.
	for _, badParams := range []string{
		`{"n":1e999999}`,
		`{"n":1e-999999}`,
		`{"n":1e1001}`,
		`{"n":1e-1001}`,
		`{"nested":[{"n":1e2000}]}`,
	} {
		req := baseReq
		req.Params = json.RawMessage(badParams)
		if _, err := ComputeCliActionDigest(req); !errors.Is(err, ErrInvalid) {
			t.Fatalf("ComputeCliActionDigest(%s) err=%v, want ErrInvalid", badParams, err)
		}
	}
}

func TestVerifyCliActionExecutionOwnershipChecksAgentComputerBinding(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name              string
		reqSponsor        string
		reqComputer       string
		regNotFound       bool
		regSponsor        string
		regComputer       string
		compNotFound      bool
		compOwner         string
		compStatus        string
		wantErr           error
		wantComputerQuery bool
	}{
		{
			name:              "matching sponsor and bound computer succeeds",
			reqSponsor:        "actor_sponsor_1",
			reqComputer:       "comp_1",
			regSponsor:        "actor_sponsor_1",
			regComputer:       "comp_1",
			compOwner:         "actor_sponsor_1",
			compStatus:        "online",
			wantErr:           nil,
			wantComputerQuery: true,
		},
		{
			name:              "agent migrated to different computer fails closed before touching old computer",
			reqSponsor:        "actor_sponsor_1",
			reqComputer:       "comp_1",
			regSponsor:        "actor_sponsor_1",
			regComputer:       "comp_2",
			compOwner:         "actor_sponsor_1",
			compStatus:        "online",
			wantErr:           ErrForbidden,
			wantComputerQuery: false,
		},
		{
			name:              "agent unbound from computer fails closed",
			reqSponsor:        "actor_sponsor_1",
			reqComputer:       "comp_1",
			regSponsor:        "actor_sponsor_1",
			regComputer:       "",
			wantErr:           ErrForbidden,
			wantComputerQuery: false,
		},
		{
			name:              "sponsor mismatch fails closed",
			reqSponsor:        "actor_sponsor_1",
			reqComputer:       "comp_1",
			regSponsor:        "actor_sponsor_2",
			regComputer:       "comp_1",
			wantErr:           ErrForbidden,
			wantComputerQuery: false,
		},
		{
			name:              "removed computer fails closed",
			reqSponsor:        "actor_sponsor_1",
			reqComputer:       "comp_1",
			regSponsor:        "actor_sponsor_1",
			regComputer:       "comp_1",
			compOwner:         "actor_sponsor_1",
			compStatus:        "removed",
			wantErr:           ErrForbidden,
			wantComputerQuery: true,
		},
		{
			name:              "non-computer action skips computer check when sponsor matches",
			reqSponsor:        "actor_sponsor_1",
			reqComputer:       "",
			regSponsor:        "actor_sponsor_1",
			regComputer:       "comp_2",
			wantErr:           nil,
			wantComputerQuery: false,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			var queriedComputer bool
			q := stubCliActionReuseTx{
				queryRowFn: func(_ context.Context, sql string, _ ...any) pgx.Row {
					if strings.Contains(sql, "FROM agent_registrations") {
						return stubCliActionRow{scanFn: func(dest ...any) error {
							if tc.regNotFound {
								return pgx.ErrNoRows
							}
							*(dest[0].(*string)) = tc.regSponsor
							*(dest[1].(*string)) = tc.regComputer
							return nil
						}}
					}
					if strings.Contains(sql, "FROM local_computers") {
						queriedComputer = true
						return stubCliActionRow{scanFn: func(dest ...any) error {
							if tc.compNotFound {
								return pgx.ErrNoRows
							}
							*(dest[0].(*string)) = tc.compOwner
							*(dest[1].(*string)) = tc.compStatus
							return nil
						}}
					}
					t.Fatalf("unexpected query: %s", sql)
					return nil
				},
			}
			err := verifyCliActionExecutionOwnership(context.Background(), q, "tenant_1", "actor_agent_1", tc.reqSponsor, tc.reqComputer)
			if !errors.Is(err, tc.wantErr) {
				t.Fatalf("verifyCliActionExecutionOwnership err=%v, want %v", err, tc.wantErr)
			}
			if queriedComputer != tc.wantComputerQuery {
				t.Fatalf("queriedComputer=%v, want %v", queriedComputer, tc.wantComputerQuery)
			}
		})
	}
}

func TestVerifyCliActionExecutionOwnershipHumanInitiatedPath(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name         string
		actorKind    string
		actorMissing bool
		computerID   string
		compOwner    string
		compStatus   string
		compMissing  bool
		wantErr      error
	}{
		{
			name:       "human owner with active owned computer succeeds",
			actorKind:  "human",
			computerID: "comp_1",
			compOwner:  "actor_human_1",
			compStatus: "online",
			wantErr:    nil,
		},
		{
			name:       "forged agent actor pretending agent==sponsor fails closed",
			actorKind:  "agent",
			computerID: "comp_1",
			compOwner:  "actor_human_1",
			compStatus: "online",
			wantErr:    ErrForbidden,
		},
		{
			name:         "missing actor fails closed",
			actorMissing: true,
			computerID:   "comp_1",
			compOwner:    "actor_human_1",
			compStatus:   "online",
			wantErr:      ErrForbidden,
		},
		{
			name:       "non-owner human fails closed",
			actorKind:  "human",
			computerID: "comp_1",
			compOwner:  "actor_other_human",
			compStatus: "online",
			wantErr:    ErrForbidden,
		},
		{
			name:       "removed computer fails closed",
			actorKind:  "human",
			computerID: "comp_1",
			compOwner:  "actor_human_1",
			compStatus: "removed",
			wantErr:    ErrForbidden,
		},
		{
			name:       "empty computer id fails closed on human path",
			actorKind:  "human",
			computerID: "",
			wantErr:    ErrForbidden,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			q := stubCliActionReuseTx{
				queryRowFn: func(_ context.Context, sql string, _ ...any) pgx.Row {
					if strings.Contains(sql, "FROM actors") {
						return stubCliActionRow{scanFn: func(dest ...any) error {
							if tc.actorMissing {
								return pgx.ErrNoRows
							}
							*(dest[0].(*string)) = tc.actorKind
							return nil
						}}
					}
					if strings.Contains(sql, "FROM local_computers") {
						return stubCliActionRow{scanFn: func(dest ...any) error {
							if tc.compMissing {
								return pgx.ErrNoRows
							}
							*(dest[0].(*string)) = tc.compOwner
							*(dest[1].(*string)) = tc.compStatus
							return nil
						}}
					}
					t.Fatalf("unexpected query: %s", sql)
					return nil
				},
			}
			err := verifyCliActionExecutionOwnership(
				context.Background(),
				q,
				"tenant_1",
				"actor_human_1",
				"actor_human_1",
				tc.computerID,
			)
			if !errors.Is(err, tc.wantErr) {
				t.Fatalf("verifyCliActionExecutionOwnership(human) err=%v, want %v", err, tc.wantErr)
			}
		})
	}
}

package components_test

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/egoist/mygo/ui"
	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/components"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/edgemodel"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/testutil"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

func TestScenarioCDecisionCardEdgeRiskTriageStripThemes(t *testing.T) {
	em := edgemodel.New(config.EdgeAIPreferences{Enabled: true})
	rawJSON := func(v any) json.RawMessage {
		b, _ := json.Marshal(v)
		return b
	}

	cases := []struct {
		name      string
		cmd       string
		wantBadge string
		dark      bool
	}{
		{
			name:      "safe_readonly_light",
			cmd:       "git status && go test ./internal/edgemodel",
			wantBadge: i18n.T("edge.triage.safe"),
			dark:      false,
		},
		{
			name:      "review_mutation_dark",
			cmd:       "git commit -m 'update config' && pnpm install",
			wantBadge: i18n.T("edge.triage.review"),
			dark:      true,
		},
		{
			name:      "high_risk_destructive_dark",
			cmd:       "rm -rf /var/data && git push --force origin main",
			wantBadge: i18n.T("edge.triage.high"),
			dark:      true,
		},
	}

	for _, tc := range cases {
		tc := tc
		t.Run(tc.name, func(t *testing.T) {
			card := api.DecisionRequestedMessageCard{
				DecisionID: "dec_" + tc.name,
				Kind:       "runtime_permission",
				Status:     "pending",
				Title:      "Execute shell command",
				Version:    1,
				Requester:  api.MessageCardActorRef{ID: "ag_1", Kind: "agent", DisplayName: "Builder"},
				RuntimePermission: rawJSON(api.RuntimePermissionDecisionView{
					Kind:      "code",
					Tool:      "shell",
					Rationale: "Automated check",
					Input:     tc.cmd,
				}),
			}

			st := &components.DecisionCardState{}
			triageCalls := 0
			view := func(c *ui.Context) {
				if tc.dark {
					c.SetTheme(theme.TownDark())
				} else {
					c.SetTheme(theme.TownLight())
				}
				ui.Scroll(c).Fill().Background(c.Theme().Background).Children(func() {
					ui.Column(c).FillWidth().Padding(8, 8).Children(func() {
						components.DecisionCardView(c, "room_1", "Ops", card, st, components.DecisionCardCallbacks{
							TriageCard: func(dc api.DecisionRequestedMessageCard) *edgemodel.DecisionTriageResult {
								triageCalls++
								res, err := em.TriageTeamHubDecision(context.Background(), dc)
								if err != nil {
									return nil
								}
								return &res
							},
						})
					})
				})
			}

			tt := testutil.NewPhoneTester(view, testutil.StandardMobileViewports[0]) // narrow 320x640
			tt.Frame()
			tt.Frame() // second frame should hit per-card cache

			if triageCalls != 1 {
				t.Fatalf("expected per-card triage memoization (1 call across 2 frames), got %d", triageCalls)
			}
			if !tt.HasText(tc.wantBadge) {
				t.Fatalf("expected traffic-light badge %q on decision card", tc.wantBadge)
			}
			if _, ok := tt.Find(i18n.Tf("edge.triage.a11y", map[string]any{"risk": tc.wantBadge})); !ok {
				t.Fatalf("expected triage status a11y label for %q on decision card", tc.wantBadge)
			}
		})
	}
}

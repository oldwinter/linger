package personalpulse

import (
	"fmt"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/lifealchemy"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// isUndercurrentReadyForPulse enforces the Life Alchemy 14-day quiet
// accumulation invariant so collecting, dismissed, muted, or immature (<14d)
// undercurrents never leak into Personal Pulse Ideas or Moments.
func isUndercurrentReadyForPulse(u store.LifeUndercurrentExperiment) bool {
	switch strings.ToLower(strings.TrimSpace(u.Status)) {
	case lifealchemy.StatusCollecting, lifealchemy.StatusDismissed, lifealchemy.StatusMuted:
		return false
	}
	requiredDays := max(int(u.RequiredDays), lifealchemy.UndercurrentRequiredDays)
	return int(u.EvidenceDays) >= requiredDays
}

func buildUndercurrentIdeaCandidates(
	undercurrents []store.LifeUndercurrentExperiment,
	now time.Time,
	alignedWithActiveGoal func(string) bool,
) []candidateIdea {
	return buildUndercurrentIdeaCandidatesLocalized(undercurrents, now, alignedWithActiveGoal, LocaleEn)
}

func buildUndercurrentIdeaCandidatesLocalized(
	undercurrents []store.LifeUndercurrentExperiment,
	now time.Time,
	alignedWithActiveGoal func(string) bool,
	locale Locale,
) []candidateIdea {
	c := pulseCopy(locale)
	candidates := make([]candidateIdea, 0, 2)
	for _, u := range undercurrents {
		if !isUndercurrentReadyForPulse(u) {
			continue
		}
		uTitle, _ := lifealchemy.ScrubPermanent(u.Title, 110)
		uHyp, _ := lifealchemy.ScrubPermanent(u.Hypothesis, 400)
		if uTitle == "" {
			continue
		}
		requiredDays := max(int(u.RequiredDays), lifealchemy.UndercurrentRequiredDays)
		aligned := false
		if alignedWithActiveGoal != nil {
			aligned = alignedWithActiveGoal(uTitle + " " + uHyp)
		}
		candidates = append(candidates, candidateIdea{
			SourceKey:          "undercurrent:" + u.PatternKey,
			OriginKind:         "undercurrent",
			Title:              uTitle,
			Summary:            uHyp,
			WhyNow:             fmt.Sprintf(c.ideaUndercurrentWhyNow, u.EvidenceDays, requiredDays),
			SuggestedFirstStep: c.ideaUndercurrentFirstStep,
			Evidence: []EvidenceItem{{
				Label: fmt.Sprintf(c.ideaUndercurrentEvidenceLabel, u.PatternKey),
				Kind:  "undercurrent",
				Ref:   u.ID,
				Date:  u.UpdatedAt.Time.UTC().Format(dateLayout),
			}},
			Tags:       []string{c.tagRhythm, c.tagUndercurrent},
			Confidence: computeIdeaSignalScoreV2(2, 2, now.Sub(u.UpdatedAt.Time.UTC()), 10, actionableIntentBoost(uTitle+" "+uHyp), aligned),
		})
		if len(candidates) >= 2 {
			break
		}
	}
	return candidates
}

func buildUndercurrentMoments(
	tenantID string,
	undercurrents []store.LifeUndercurrentExperiment,
	withinRefDay func(time.Time) bool,
) []MomentItem {
	return buildUndercurrentMomentsLocalized(tenantID, undercurrents, withinRefDay, LocaleEn)
}

func buildUndercurrentMomentsLocalized(
	tenantID string,
	undercurrents []store.LifeUndercurrentExperiment,
	withinRefDay func(time.Time) bool,
	locale Locale,
) []MomentItem {
	c := pulseCopy(locale)
	moments := make([]MomentItem, 0, 1)
	for _, u := range undercurrents {
		if !isUndercurrentReadyForPulse(u) {
			continue
		}
		if withinRefDay != nil && !withinRefDay(u.UpdatedAt.Time) {
			continue
		}
		uTitle, _ := lifealchemy.ScrubPermanent(u.Title, 130)
		uHyp, _ := lifealchemy.ScrubPermanent(u.Hypothesis, 260)
		if uTitle == "" {
			continue
		}
		requiredDays := max(int(u.RequiredDays), lifealchemy.UndercurrentRequiredDays)
		moments = append(moments, MomentItem{
			Key:         "undercurrent:" + u.ID,
			Category:    "reflections",
			Kind:        "undercurrent",
			Title:       uTitle,
			Summary:     uHyp,
			Timestamp:   u.UpdatedAt.Time.UTC(),
			SourceLabel: c.sourceLifeAlchemy,
			SourceRef:   u.ID,
			RoutePath:   fmt.Sprintf("/t/%s/library/life-alchemy", tenantID),
			Proof: &MomentProof{
				Label:  fmt.Sprintf(c.momentDaysObserved, u.EvidenceDays, requiredDays),
				Status: u.Status,
			},
		})
		if len(moments) >= 1 {
			break
		}
	}
	return moments
}

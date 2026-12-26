package personalinsight

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/emailevidence"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
)

const testSubjectID = "subject:synthetic"

func TestSyntheticFixtureCallsModelWithSelfEvidence(t *testing.T) {
	routed := routeSyntheticFixture(t)
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		calls.Add(1)
		raw, _ := io.ReadAll(request.Body)
		owner := `"owner":{"ownerActorId":"` + testSubjectID + `","tenantId":"tenant_1"}`
		if request.URL.Path != "/v1/model-calls" || strings.Contains(string(raw), `"route"`) || !strings.Contains(string(raw), owner) {
			http.Error(response, "unexpected request "+string(raw), http.StatusBadRequest)
			return
		}
		writeModelCallOutput(response, `{"insights":[]}`)
	}))
	defer server.Close()
	generator := newTestGenerator(t, server.URL)
	result, err := generator.GenerateEvidence(context.Background(), "tenant_1", testSubjectID, EmailGroundingEvidence(testSubjectID, routed))
	if err != nil {
		t.Fatal(err)
	}
	if len(result.Insights) != 0 || len(result.Rejections) != 0 || calls.Load() != 1 {
		t.Fatalf("Synthetic evidence with a self-authored message must call the model once: result=%+v calls=%d", result, calls.Load())
	}
}

func TestGeneratorSkipsModelWithoutAttributablePersonEvidence(t *testing.T) {
	routed := routeForTest(t, []emailevidence.MessageInput{
		{DatasetID: "synthetic-v1", ThreadID: "direct", MessageID: "peer", Direction: emailevidence.DirectionInbound, Body: "Please share the plan."},
		{DatasetID: "synthetic-v1", ThreadID: "status", MessageID: "system", Direction: emailevidence.DirectionInbound, Signals: emailevidence.Signals{Category: "updates"}, Body: "A service status changed."},
	})
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		calls.Add(1)
	}))
	defer server.Close()
	generator := newTestGenerator(t, server.URL)
	result, err := generator.GenerateEvidence(context.Background(), "tenant_1", testSubjectID, EmailGroundingEvidence(testSubjectID, routed))
	if err != nil {
		t.Fatal(err)
	}
	if len(result.Insights) != 0 || len(result.Rejections) != 0 || calls.Load() != 0 {
		t.Fatalf("automated or unattributed messages must not trigger personal Insight generation: result=%+v calls=%d", result, calls.Load())
	}
}

func TestGeneratorSkipsCrossSubjectEmailEvidence(t *testing.T) {
	routed := routeForTest(t, []emailevidence.MessageInput{{
		DatasetID: "synthetic-v1", ThreadID: "preference", MessageID: "self",
		Direction: emailevidence.DirectionOutbound, Body: "I prefer written proposals.",
	}})
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		calls.Add(1)
	}))
	defer server.Close()
	generator := newTestGenerator(t, server.URL)
	result, err := generator.GenerateEvidence(context.Background(), "tenant_1", testSubjectID, EmailGroundingEvidence("subject:other", routed))
	if err != nil {
		t.Fatal(err)
	}
	if len(result.Insights) != 0 || len(result.Rejections) != 0 || calls.Load() != 0 {
		t.Fatalf("cross-subject email evidence must be removed before the model call: result=%+v calls=%d", result, calls.Load())
	}
}

func TestGeneratorAcceptsOneAttributableHumanReport(t *testing.T) {
	routed := routeForTest(t, []emailevidence.MessageInput{{
		DatasetID: "synthetic-v1", ThreadID: "review", MessageID: "peer",
		Direction: emailevidence.DirectionInbound, SenderLocal: "colleague",
		Body: "You consistently turn ambiguous review comments into concrete questions before making a decision.",
	}})
	evidenceID := routed[0].Message.Evidence.EvidenceID
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		calls.Add(1)
		writeModelCallOutput(response, fmt.Sprintf(
			`{"insights":[{"dimension":"decision approach","basis":"reported","statement":"A colleague describes the user as turning ambiguous review comments into concrete questions before deciding.","evidence_ids":[%q]}]}`,
			evidenceID,
		))
	}))
	defer server.Close()
	generator := newTestGenerator(t, server.URL)
	result, err := generator.GenerateEvidence(context.Background(), "tenant_1", testSubjectID, EmailGroundingEvidence(testSubjectID, routed))
	if err != nil {
		t.Fatal(err)
	}
	if calls.Load() != 1 || len(result.Insights) != 1 || result.Insights[0].Basis != InsightBasisReported ||
		len(result.Insights[0].Evidence) != 1 || result.Insights[0].Evidence[0].Authorship != EvidenceAuthorshipOtherHuman {
		t.Fatalf("one attributable human report should reach the model and retain attribution: result=%+v calls=%d", result, calls.Load())
	}
}

func TestGeneratorPersistsPurposeWeightedEvidence(t *testing.T) {
	routed := routeForTest(t, []emailevidence.MessageInput{
		{DatasetID: "synthetic-v1", ThreadID: "planning", MessageID: "m1", Direction: emailevidence.DirectionInbound, Body: "Could you document the deployment plan?"},
		{DatasetID: "synthetic-v1", ThreadID: "review", MessageID: "m2", Direction: emailevidence.DirectionOutbound, Body: "I prefer to turn repeated release questions into runbooks."},
		{DatasetID: "synthetic-v1", ThreadID: "retrospective", MessageID: "m3", Direction: emailevidence.DirectionOutbound, Body: "I write down incident decisions so the next response is repeatable."},
		{DatasetID: "synthetic-v1", ThreadID: "status", MessageID: "m4", Direction: emailevidence.DirectionInbound, Signals: emailevidence.Signals{Category: "CATEGORY_UPDATES"}, Body: "The deployment check needs attention."},
		{DatasetID: "synthetic-v1", ThreadID: "newsletter", MessageID: "m5", Direction: emailevidence.DirectionInbound, Signals: emailevidence.Signals{ListID: true}, Body: "Release engineering weekly."},
	})
	evidenceIDs := make([]string, 0, len(routed))
	for _, item := range routed {
		evidenceIDs = append(evidenceIDs, item.Message.Evidence.EvidenceID)
	}

	server := httptest.NewServer(http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		if request.URL.Path != "/v1/model-calls" || request.Header.Get("Authorization") != "Bearer test-key" {
			http.Error(response, "unexpected request", http.StatusBadRequest)
			return
		}
		var payload map[string]any
		if err := json.NewDecoder(request.Body).Decode(&payload); err != nil {
			http.Error(response, err.Error(), http.StatusBadRequest)
			return
		}
		rawPayload, _ := json.Marshal(payload)
		if strings.Contains(string(rawPayload), "maxItems") || strings.Contains(string(rawPayload), "minItems") {
			http.Error(response, "provider-incompatible array constraint", http.StatusBadRequest)
			return
		}
		output, _ := json.Marshal(map[string]any{"insights": []map[string]any{{
			"dimension":    "work patterns",
			"basis":        "inferred",
			"statement":    "The user turns operational decisions into reusable written guidance so future work is repeatable.",
			"evidence_ids": evidenceIDs,
		}}})
		writeModelCallOutput(response, string(output))
	}))
	defer server.Close()

	generator := newTestGenerator(t, server.URL)
	result, err := generator.GenerateEvidence(context.Background(), "tenant_1", testSubjectID, EmailGroundingEvidence(testSubjectID, routed))
	if err != nil {
		t.Fatal(err)
	}
	if len(result.Insights) != 1 || len(result.Rejections) != 0 {
		t.Fatalf("expected one grounded Insight: %+v", result)
	}
	insight := result.Insights[0]
	if insight.ID == "" || insight.Dimension != "work patterns" || insight.Basis != InsightBasisInferred || len(insight.Evidence) != 5 {
		t.Fatalf("Insight must retain its open dimension, basis, and all cited evidence: %+v", insight)
	}
	strengths := map[emailevidence.MessageClass]emailevidence.Strength{}
	for _, reference := range insight.Evidence {
		if reference.Source.DatasetID != "synthetic-v1" || reference.Source.ThreadID == "" || reference.Source.MessageID == "" || reference.Source.ContentSHA256 == "" || reference.Source.Excerpt == "" {
			t.Fatalf("incomplete evidence reference: %+v", reference)
		}
		strengths[reference.Source.EmailClass] = reference.Strength
	}
	if strengths[emailevidence.MessageClassSelfSent] != emailevidence.StrengthPrimary || strengths[emailevidence.MessageClassDirectInbound] != emailevidence.StrengthSupporting || strengths[emailevidence.MessageClassSystemNotification] != emailevidence.StrengthSupporting || strengths[emailevidence.MessageClassSubscription] != emailevidence.StrengthWeak {
		t.Fatalf("unexpected persisted evidence strengths: %+v", strengths)
	}
}

func TestValidateDraftsRejectsUngroundedPersonalClaims(t *testing.T) {
	routed := routeForTest(t, []emailevidence.MessageInput{
		{DatasetID: "synthetic-v1", ThreadID: "one", MessageID: "self", Direction: emailevidence.DirectionOutbound, Body: "I write runbooks."},
		{DatasetID: "synthetic-v1", ThreadID: "one", MessageID: "peer", Direction: emailevidence.DirectionInbound, Body: "Please share the runbook."},
		{DatasetID: "synthetic-v1", ThreadID: "two", MessageID: "system", Direction: emailevidence.DirectionInbound, Signals: emailevidence.Signals{Category: "updates"}, Body: "A service status changed."},
		{DatasetID: "synthetic-v1", ThreadID: "three", MessageID: "subscription", Direction: emailevidence.DirectionInbound, Signals: emailevidence.Signals{ListID: true}, Body: "A weekly digest."},
		{DatasetID: "synthetic-v1", ThreadID: "four", MessageID: "peer-2", Direction: emailevidence.DirectionInbound, Body: "A second direct request."},
		{DatasetID: "synthetic-v1", ThreadID: "five", MessageID: "marketing", Direction: emailevidence.DirectionInbound, Signals: emailevidence.Signals{Category: "promotions"}, Body: "Buy now."},
	})
	byMessageID := map[string]string{}
	for _, item := range routed {
		byMessageID[item.Message.MessageID] = item.Message.Evidence.EvidenceID
	}

	result := ValidateDrafts(testSubjectID, testSubjectID, routed, []InsightDraft{
		{Dimension: "work patterns", Basis: InsightBasisInferred, Statement: "One self-authored thread cannot establish an inferred pattern.", EvidenceIDs: []string{byMessageID["self"], byMessageID["peer"], byMessageID["system"]}},
		{Dimension: "preferences", Basis: InsightBasisExplicit, Statement: "External messages cannot establish a user preference.", EvidenceIDs: []string{byMessageID["system"], byMessageID["subscription"]}},
		{Dimension: "interests", Basis: InsightBasisExplicit, Statement: "Marketing evidence is excluded.", EvidenceIDs: []string{"gmail:synthetic-v1:five:marketing"}},
		{Dimension: "communication", Basis: InsightBasis("observed"), Statement: "Unknown bases are rejected.", EvidenceIDs: []string{byMessageID["self"]}},
		{Dimension: "", Basis: InsightBasisExplicit, Statement: "A dimension is required.", EvidenceIDs: []string{byMessageID["self"]}},
	})
	if len(result.Insights) != 0 || len(result.Rejections) != 5 {
		t.Fatalf("ungrounded drafts must all be rejected: %+v", result)
	}
	wantCodes := []string{
		"inferred_requires_multiple_contexts",
		"explicit_requires_owner_evidence",
		"ineligible_evidence",
		"invalid_basis",
		"invalid_dimension",
	}
	for index, want := range wantCodes {
		if result.Rejections[index].Code != want {
			t.Fatalf("rejection[%d]=%s, want %s", index, result.Rejections[index].Code, want)
		}
	}
	reported := ValidateDrafts(testSubjectID, testSubjectID, routed, []InsightDraft{{
		Dimension: "collaboration", Basis: InsightBasisReported,
		Statement: "An unattributed message cannot establish a reported observation.", EvidenceIDs: []string{byMessageID["peer"]},
	}})
	if len(reported.Insights) != 0 || len(reported.Rejections) != 1 || reported.Rejections[0].Code != "reported_requires_attributable_human_evidence" {
		t.Fatalf("reported Insight must require an attributable human author: %+v", reported)
	}
}

func TestValidateDraftsRejectsInboundOnlyInference(t *testing.T) {
	routed := routeForTest(t, []emailevidence.MessageInput{
		{DatasetID: "synthetic-v1", ThreadID: "review", MessageID: "alice", Direction: emailevidence.DirectionInbound, SenderLocal: "alice", Body: "You ask for concrete examples when a proposal is ambiguous."},
		{DatasetID: "synthetic-v1", ThreadID: "planning", MessageID: "bob", Direction: emailevidence.DirectionInbound, SenderLocal: "bob", Body: "Your first question was which measurable outcome the plan should change."},
	})
	evidenceIDs := []string{routed[0].Message.Evidence.EvidenceID, routed[1].Message.Evidence.EvidenceID}
	result := ValidateDrafts(testSubjectID, testSubjectID, routed, []InsightDraft{{
		Dimension: "decision approach", Basis: InsightBasisInferred,
		Statement:   "Across collaborators, the user appears to clarify ambiguous proposals by asking for concrete examples and measurable outcomes.",
		EvidenceIDs: evidenceIDs,
	}})
	if len(result.Insights) != 0 || len(result.Rejections) != 1 || result.Rejections[0].Code != "inferred_requires_owner_evidence" {
		t.Fatalf("inbound-only inference must fail closed even with independent human authors: %+v", result)
	}

	sameAuthor := routeForTest(t, []emailevidence.MessageInput{
		{DatasetID: "synthetic-v1", ThreadID: "review", MessageID: "alice-1", Direction: emailevidence.DirectionInbound, SenderLocal: "alice", Body: "You asked for an example."},
		{DatasetID: "synthetic-v1", ThreadID: "planning", MessageID: "alice-2", Direction: emailevidence.DirectionInbound, SenderLocal: "alice", Body: "You asked for an outcome."},
	})
	result = ValidateDrafts(testSubjectID, testSubjectID, sameAuthor, []InsightDraft{{
		Dimension: "decision approach", Basis: InsightBasisInferred, Statement: "One reporter cannot establish a cross-person pattern.",
		EvidenceIDs: []string{sameAuthor[0].Message.Evidence.EvidenceID, sameAuthor[1].Message.Evidence.EvidenceID},
	}})
	if len(result.Insights) != 0 || len(result.Rejections) != 1 || result.Rejections[0].Code != "inferred_requires_owner_evidence" {
		t.Fatalf("inbound-only inference must fail closed before author-count checks: %+v", result)
	}
}

func TestValidateDraftsAcceptsOneExplicitSelfStatement(t *testing.T) {
	routed := routeForTest(t, []emailevidence.MessageInput{
		{DatasetID: "synthetic-v1", ThreadID: "preference", MessageID: "self", Direction: emailevidence.DirectionOutbound, Body: "I prefer written proposals before a decision meeting."},
		{DatasetID: "synthetic-v1", ThreadID: "preference", MessageID: "peer", Direction: emailevidence.DirectionInbound, Body: "I will send the proposal first."},
	})
	evidenceIDs := []string{routed[0].Message.Evidence.EvidenceID, routed[1].Message.Evidence.EvidenceID}
	result := ValidateDrafts(testSubjectID, testSubjectID, routed, []InsightDraft{{
		Dimension: "decision preferences", Basis: InsightBasisExplicit,
		Statement: "The user prefers to review a written proposal before discussing a decision in a meeting.", EvidenceIDs: evidenceIDs,
	}})
	if len(result.Insights) != 1 || len(result.Rejections) != 0 || result.Insights[0].Basis != InsightBasisExplicit || len(result.Insights[0].Evidence) != 2 {
		t.Fatalf("one explicit self-authored statement should ground an Insight: %+v", result)
	}
}

func TestValidateDraftsAcceptsInferenceAcrossSelfAuthoredThreads(t *testing.T) {
	routed := routeForTest(t, []emailevidence.MessageInput{
		{DatasetID: "synthetic-v1", ThreadID: "release", MessageID: "self-1", Direction: emailevidence.DirectionOutbound, Body: "I added the release decision to the runbook."},
		{DatasetID: "synthetic-v1", ThreadID: "incident", MessageID: "self-2", Direction: emailevidence.DirectionOutbound, Body: "I captured the incident decision so we can reuse it next time."},
	})
	result := ValidateDrafts(testSubjectID, testSubjectID, routed, []InsightDraft{{
		Dimension: "work patterns", Basis: InsightBasisInferred,
		Statement:   "The user routinely records operational decisions for future reuse.",
		EvidenceIDs: []string{routed[0].Message.Evidence.EvidenceID, routed[1].Message.Evidence.EvidenceID},
	}})
	if len(result.Insights) != 1 || len(result.Rejections) != 0 || result.Insights[0].Basis != InsightBasisInferred {
		t.Fatalf("two self-authored threads should ground an inferred Insight: %+v", result)
	}
}

func TestValidateDraftsDeduplicatesEvidenceAndRejectsTooManyCandidates(t *testing.T) {
	routed := routeForTest(t, []emailevidence.MessageInput{{
		DatasetID: "synthetic-v1", ThreadID: "one", MessageID: "self", Direction: emailevidence.DirectionOutbound, Body: "I write runbooks.",
	}})
	selfID := routed[0].Message.Evidence.EvidenceID
	duplicate := ValidateDrafts(testSubjectID, testSubjectID, routed, []InsightDraft{{
		Dimension: "work habits", Basis: InsightBasisExplicit, Statement: "Duplicate evidence is normalized.", EvidenceIDs: []string{selfID, selfID},
	}})
	if len(duplicate.Insights) != 1 || len(duplicate.Rejections) != 0 || len(duplicate.Insights[0].Evidence) != 1 {
		t.Fatalf("duplicate evidence must be stored once before applying evidence thresholds: %+v", duplicate)
	}

	tooMany := make([]InsightDraft, maxInsights+1)
	result := ValidateDrafts(testSubjectID, testSubjectID, routed, tooMany)
	if len(result.Insights) != 0 || len(result.Rejections) != 1 || result.Rejections[0].Code != "too_many_insights" {
		t.Fatalf("too many candidates must be rejected before per-candidate validation: %+v", result)
	}
}

func newTestGenerator(t *testing.T, agentServiceURL string) *HTTPGenerator {
	t.Helper()
	models, err := roomagent.NewModelCallClient(agentServiceURL, "test-key")
	if err != nil {
		t.Fatal(err)
	}
	return NewHTTPGenerator(models, time.Minute)
}

func writeModelCallOutput(response http.ResponseWriter, output string) {
	response.Header().Set("Content-Type", "application/json")
	_, _ = response.Write([]byte(`{"model":"codex","output":` + output + `}`))
}

func TestParseInsightDraftsRejectsExtraFieldsAndTrailingContent(t *testing.T) {
	for _, output := range []string{
		`{}`,
		`{"insights":null}`,
		`{"insights":[],"explanation":"none"}`,
		`{"insights":[]} trailing`,
		`{"insights":[{"dimension":"work patterns","basis":"explicit","statement":"x","evidence_ids":[],"confidence":1}]}`,
	} {
		if _, err := parseInsightDrafts([]byte(output)); err == nil {
			t.Fatalf("expected invalid output error for %q", output)
		}
	}
}

func routeSyntheticFixture(t *testing.T) []emailevidence.WeightedEvidence {
	t.Helper()
	raw, err := os.ReadFile("../emailevidence/testdata/synthetic_gmail_generation.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixture struct {
		Messages []emailevidence.MessageInput `json:"messages"`
	}
	if err = json.Unmarshal(raw, &fixture); err != nil {
		t.Fatal(err)
	}
	return routeForTest(t, fixture.Messages)
}

func routeForTest(t *testing.T, inputs []emailevidence.MessageInput) []emailevidence.WeightedEvidence {
	t.Helper()
	classified, err := emailevidence.Classify(inputs)
	if err != nil {
		t.Fatal(err)
	}
	return emailevidence.InsightEvidence(classified)
}

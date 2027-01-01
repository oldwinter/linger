package proactive

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/contracts-go/nodeservicesinternal"
)

// AgentEventJudge adapts the Agent Service's event rules call to an EventJudge.
func AgentEventJudge(call func(context.Context, *nodeservicesinternal.JudgeProactiveEventParams, nodeservicesinternal.ProactiveEventJudgeRequest) (nodeservicesinternal.ProactiveEventJudgement, error)) EventJudge {
	return func(ctx context.Context, request EventJudgeRequest) (string, error) {
		if call == nil {
			return "", ErrNoJudge
		}
		var body nodeservicesinternal.ProactiveEventJudgeRequest
		body.Rules = request.Rules.Rules
		body.ShadowRules = make([]nodeservicesinternal.ProactiveShadowRule, 0, len(request.Rules.ShadowRules))
		for _, rule := range request.Rules.ShadowRules {
			body.ShadowRules = append(body.ShadowRules, nodeservicesinternal.ProactiveShadowRule{Id: rule.ID, Text: rule.Text})
		}
		body.MandateRules = make([]nodeservicesinternal.ProactiveMandateRule, 0, len(request.Rules.MandateRules))
		for _, rule := range request.Rules.MandateRules {
			body.MandateRules = append(body.MandateRules, nodeservicesinternal.ProactiveMandateRule{
				Id: rule.ID, Text: rule.Text, Mandate: nodeservicesinternal.ProactiveMandateStrength(rule.Mandate),
			})
		}
		if body.Rules == nil {
			body.Rules = []string{}
		}
		body.OpenItems = make([]struct {
			Content    string     `json:"content"`
			DueAt      *time.Time `json:"dueAt,omitempty"`
			DueText    *string    `json:"dueText,omitempty"`
			SourceDate *string    `json:"sourceDate,omitempty"`
		}, len(request.OpenItems))
		for i, item := range request.OpenItems {
			open := &body.OpenItems[i]
			open.Content = item.Content
			open.DueAt = item.DueAt
			open.DueText = item.DueText
			open.SourceDate = item.SourceDate
		}
		params := &nodeservicesinternal.JudgeProactiveEventParams{}
		if request.SummaryRunes > 0 {
			params.XLingerEventSummaryRunes = &request.SummaryRunes
		}
		judgement, err := call(ctx, params, body)
		if err != nil {
			return "", err
		}
		if strings.TrimSpace(judgement.Instructions) == "" {
			return "", errors.New("proactive event rules are empty")
		}
		return judgement.Instructions, nil
	}
}

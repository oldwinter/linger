package agentruntimestate

import (
	"context"
	"encoding/json"
	"fmt"
	"regexp"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

// A review binds to source content, never a position or a model-generated ID.
// Keep source lines in the sponsor's editor so undo needs no second copy.
type memoryReview = httpapi.AgentMemoryReview
type memoryFact = httpapi.AgentMemoryFact

// ErrMemoryLocked distinguishes a sponsor decision from a stale revision.
var ErrMemoryLocked = fmt.Errorf("memory source locked by a review: %w", ErrConflict)

const maxMemoryReviews = 100

var fieldLine = regexp.MustCompile(`^([\pL][\pL\pN _./-]{0,63})\s*[:：]\s*(\S.*)$`)

func factParts(line string) (string, string) {
	value := bulletLeadRegex.ReplaceAllString(strings.TrimSpace(line), "")
	value = isoDateLeadRegex.ReplaceAllString(value, "")
	value = fromSuffixRegex.ReplaceAllString(value, "")
	value = bracketDateSuffix.ReplaceAllString(value, "")
	if field := fieldLine.FindStringSubmatch(value); field != nil && !strings.HasPrefix(field[2], "//") {
		return strings.TrimSpace(field[1]), strings.TrimSpace(field[2])
	}
	return "", strings.TrimSpace(value)
}

func reviewFacts(agentID, markdown string) []memoryFact {
	facts := []memoryFact{}
	section, fence := "", ""
	for index, raw := range strings.Split(markdown, "\n") {
		next, marker := nextMarkdownFenceState(raw, fence)
		fence = next
		line := strings.TrimSpace(raw)
		if marker || fence != "" || line == "" {
			continue
		}
		if strings.HasPrefix(line, "#") {
			section = strings.TrimSpace(strings.TrimLeft(line, "#"))
			continue
		}
		if len(line) > 2000 || len(section) > 256 || strings.HasPrefix(raw, "    ") || strings.HasPrefix(raw, "\t") || strings.HasPrefix(line, ">") {
			continue
		}
		topic, value := factParts(line)
		if value == "" {
			continue
		}
		key := strings.ToLower(normalizeMemoryLineKey(value))
		// Collapse identical values even when source citations or dates differ.
		id := sha256HexString(strings.Join([]string{agentID, section, strings.ToLower(normalizeMemoryLineKey(topic)), key}, "\x00"))
		facts = append(facts, memoryFact{Id: id, Line: index, Section: section, Topic: topic, ValueKey: sha256HexString(key)})
	}
	return facts
}

func storedReviews(doc []byte) []memoryReview {
	var data struct {
		Reviews []memoryReview `json:"_reviews"`
	}
	if !strings.Contains(string(doc), `"_reviews"`) {
		return []memoryReview{}
	}
	_ = json.Unmarshal(doc, &data)
	return data.Reviews
}

func writeReviews(doc []byte, reviews []memoryReview) ([]byte, error) {
	if len(reviews) == 0 && !strings.Contains(string(doc), `"_reviews"`) {
		return doc, nil
	}
	var data map[string]json.RawMessage
	if err := json.Unmarshal(doc, &data); err != nil {
		return nil, err
	}
	delete(data, "_reviews")
	if len(reviews) > 0 {
		raw, err := json.Marshal(reviews)
		if err != nil {
			return nil, err
		}
		data["_reviews"] = raw
	}
	return json.Marshal(data)
}

func reviewIndex(reviews []memoryReview, id string) int {
	return slices.IndexFunc(reviews, func(item memoryReview) bool { return item.Id != nil && *item.Id == id })
}

func validateReview(ctx context.Context, queries *store.Queries, tenantID string, target sponsorAgentMemoryTarget, memory string, reviews []memoryReview, next memoryReview) error {
	if next.Id != nil || !next.Action.Valid() || len(next.FactIds) < 2 || len(next.FactIds) > 20 || len(reviews) >= maxMemoryReviews {
		return ErrInvalid
	}
	if (next.Action == "correct") != (next.Correction != nil) || (next.Action == "scope") != (next.RoomId != nil) {
		return ErrInvalid
	}
	if text := next.Correction; text != nil {
		if strings.TrimSpace(*text) == "" || !utf8.ValidString(*text) || utf8.RuneCountInString(*text) > 500 || strings.IndexFunc(*text, unicode.IsControl) >= 0 || strings.ContainsAny(*text, "\u2028\u2029") {
			return ErrInvalid
		}
	}
	if room := next.RoomId; room != nil {
		if len(next.FactIds) != 2 || *room == "" || len(*room) > 128 || strings.ContainsRune(*room, 0) {
			return ErrInvalid
		}
		for _, actorID := range []string{target.callerActorID, target.agentActorID} {
			member, err := queries.IsActiveRoomMember(ctx, store.IsActiveRoomMemberParams{RoomID: *room, TenantID: tenantID, ActorID: actorID})
			if err != nil {
				return err
			}
			if !member {
				return ErrMemoryForbidden
			}
		}
	}
	byID := map[string]memoryFact{}
	for _, fact := range reviewFacts(target.agentManagementID, memory) {
		byID[fact.Id] = fact
	}
	seen := map[string]bool{}
	for _, id := range next.FactIds {
		fact, ok := byID[id]
		if !ok || seen[fact.ValueKey] {
			return ErrInvalid
		}
		seen[fact.ValueKey] = true
		for _, r := range reviews {
			if slices.Contains(r.FactIds, id) {
				return ErrConflict
			}
		}
	}
	return nil
}

// Background consolidation may move facts but cannot silently rewrite a human
// choice. Explicit forget takes precedence. A deferral never locks its sources.
func reconcileReviews(agentID string, reviews []memoryReview, memory, forgotten string) ([]memoryReview, error) {
	if len(reviews) == 0 {
		return reviews, nil
	}
	available := map[string]bool{}
	for _, fact := range reviewFacts(agentID, memory) {
		available[fact.Id] = true
	}
	kept := make([]memoryReview, 0, len(reviews))
	for _, r := range reviews {
		if r.Correction != nil && MatchesForgetFact(*r.Correction, forgotten) {
			continue
		}
		if slices.ContainsFunc(r.FactIds, func(id string) bool { return !available[id] }) {
			if r.Action != "defer" && forgotten == "" {
				return nil, ErrMemoryLocked
			}
			continue
		}
		kept = append(kept, r)
	}
	return kept, nil
}

// Avoid hiding unrelated summaries when the rejected value is a short
// identifier. Match whole ASCII words, and allow adjacent CJK characters.
func mentionsReviewValue(line, value string) bool {
	word := func(b byte) bool { return b >= 'a' && b <= 'z' || b >= '0' && b <= '9' || b == '_' }
	if value == "" {
		return false
	}
	for start := 0; start < len(line); {
		i := strings.Index(line[start:], value)
		if i < 0 {
			return false
		}
		i += start
		end := i + len(value)
		if (i == 0 || !word(value[0]) || !word(line[i-1])) && (end == len(line) || !word(value[len(value)-1]) || !word(line[end])) {
			return true
		}
		start = end
	}
	return false
}

// Project the winner into the same read-only MEMORY.md and summary used on
// activation. Exact copies in auxiliary summaries must not override the choice.
func projectMemoryReviews(agentID, roomID string, doc []byte, maintenance bool, suppressed ...string) ([]byte, error) {
	reviews := storedReviews(doc)
	if len(reviews) == 0 && len(suppressed) == 0 {
		return doc, nil
	}
	clean, err := writeReviews(doc, nil)
	if err != nil || maintenance {
		return clean, err
	}
	hidden := map[string]bool{}
	winners := map[string]bool{}
	var selected []string
	for _, r := range reviews {
		if r.Action == "defer" {
			continue
		}
		index := 0
		if r.Action == "scope" && *r.RoomId != roomID {
			index = 1
		}
		if r.Action == "correct" {
			selected = append(selected, "- "+strings.TrimSpace(*r.Correction))
		} else {
			winners[r.FactIds[index]] = true
		}
		for _, id := range r.FactIds {
			if !winners[id] {
				hidden[id] = true
			}
		}
	}
	if len(hidden) == 0 && len(suppressed) == 0 {
		return clean, nil
	}
	var data map[string]json.RawMessage
	if err := json.Unmarshal(clean, &data); err != nil {
		return nil, err
	}
	fields := extractStoredMemoryFields(clean)
	lines := strings.Split(fields.Memory, "\n")
	omit := map[int]bool{}
	for _, fact := range reviewFacts(agentID, fields.Memory) {
		if winners[fact.Id] {
			selected = append(selected, lines[fact.Line])
			delete(winners, fact.Id)
		}
		if hidden[fact.Id] {
			omit[fact.Line] = true
			_, value := factParts(lines[fact.Line])
			suppressed = append(suppressed, strings.ToLower(value))
		}
	}
	out := make([]string, 0, len(lines))
	for i, line := range lines {
		if !omit[i] {
			out = append(out, line)
		}
	}
	for _, r := range reviews {
		if r.Action == "correct" {
			out = append(out, "- "+strings.TrimSpace(*r.Correction))
		}
	}
	memory := strings.Join(out, "\n")
	if len(memory) > maxAgentMemoryBytes {
		return nil, ErrInvalid
	}
	scrub := func(text string) string {
		parts := strings.Split(text, "\n")
		return strings.Join(slices.DeleteFunc(parts, func(line string) bool {
			lower := strings.ToLower(line)
			return slices.ContainsFunc(suppressed, func(value string) bool { return mentionsReviewValue(lower, value) })
		}), "\n")
	}
	summary := strings.Join(append(selected, scrub(fields.Summary)), "\n")
	summary = strings.TrimSpace(summary)
	if len(summary) > maxAgentMemorySummaryBytes {
		summary = strings.ToValidUTF8(summary[:maxAgentMemorySummaryBytes], "")
	}
	delete(data, "pending")
	data["memory"], _ = json.Marshal(memory)
	data["summary"], _ = json.Marshal(summary)
	var journals map[string]string
	if json.Unmarshal(data["journals"], &journals) == nil && journals != nil {
		for k, v := range journals {
			journals[k] = scrub(v)
		}
		data["journals"], _ = json.Marshal(journals)
	}
	var sessions map[string]map[string]json.RawMessage
	if json.Unmarshal(data["sessions"], &sessions) == nil && sessions != nil {
		for _, session := range sessions {
			for _, key := range []string{"summary", "raw_memory"} {
				var value string
				if json.Unmarshal(session[key], &value) == nil {
					session[key], _ = json.Marshal(scrub(value))
				}
			}
		}
		data["sessions"], _ = json.Marshal(sessions)
	}
	return json.Marshal(data)
}

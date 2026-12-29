package proactive

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/pgutil"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// Rule statuses and sources. Memory's nightly dreaming writes every newly
// learned rule as shadow; only active rules decide what AnotherMe does.
const (
	RuleShadow  = "shadow"
	RuleActive  = "active"
	RuleLearned = "learned"
	RuleByHuman = "user"
)

// Actions a judgment takes on one matter.
const (
	ActionNotify = "notify"
	ActionTrack  = "track"
	ActionSilent = "silent"
)

const (
	// maxRuleRunes matches the length Memory's dreaming may write.
	maxRuleRunes = 200
	// maxSpecificRules matches the DB CHECK constraint on proactive_guidelines.rules.
	maxSpecificRules = 20
	// maxClues matches the DB CHECK constraint on proactive_guidelines.clues.
	maxClues = 20
	// maxChangeNoteRunes matches proactive_guidelines_change_note_check.
	maxChangeNoteRunes = 4000
	// maxClueMatterRunes matches Memory dreaming's clue matter limit.
	maxClueMatterRunes = 120
	// maxClueKindRunes matches Memory dreaming's clue kind limit.
	maxClueKindRunes = 60
	// maxClueTimeRunes matches Memory dreaming's clue time limit.
	maxClueTimeRunes = 40
	// clueRetentionDays matches Memory dreaming's 14-day clue retention window.
	clueRetentionDays = 14
	// maxDeletedRules bounds what deleted rules are remembered against
	// relearning; the oldest go first.
	maxDeletedRules = 20
	// maxMatterRunes bounds how a Run names the matter of a divergence.
	maxMatterRunes = 300
	// keptDivergences is how many of a Human's latest shadow divergences stay.
	keptDivergences = 100
	// listedDivergences is how many of them My Rules shows.
	listedDivergences = 50
	// listedMandates is how many acts under mandates My Rules shows.
	listedMandates = 50
)

// Rule is one of a Human's own rules. Its ID is kept for its life; text and
// GuidelineVersion change when the Human edits it.
type Rule struct {
	ID         string     `json:"id"`
	Text       string     `json:"text"`
	Status     string     `json:"status"`
	Pinned     bool       `json:"pinned"`
	Source     string     `json:"source"`
	CreatedAt  time.Time  `json:"created_at"`
	PromotedAt *time.Time `json:"promoted_at"`
	// GuidelineVersion is the version that first held the rule as written.
	GuidelineVersion int `json:"guideline_version"`
	// Mandate is what the Human allows Another Me to do beyond reminding
	// when this rule applies. Only the Human sets it, on an active rule.
	Mandate string `json:"mandate"`
	// HerdrCore optionally scopes this rule to herdr-core events matching the
	// given machine, cwd, app, and labels attributes.
	HerdrCore *HerdrCoreRuleCondition `json:"herdr_core,omitempty"`
}

// DeletedRule is a rule the Human deleted; dreaming does not write it again
// without new feedback.
type DeletedRule struct {
	Text      string    `json:"text"`
	DeletedAt time.Time `json:"deleted_at"`
}

// Clue is an observation dreaming keeps until it is strong enough to be a
// rule. Memory owns its shape; TeamHub only shows it.
type Clue struct {
	Matter   string  `json:"matter"`
	Kind     string  `json:"kind"`
	Time     *string `json:"time"`
	Leaning  string  `json:"leaning"`
	Seen     int     `json:"seen"`
	LastSeen string  `json:"last_seen"`
}

// Guideline is one version of a Human's own rules: the shared general part
// lives with the Agent Service. Clues stay raw so a version the Human writes
// carries them over exactly as Memory wrote them.
type Guideline struct {
	Version      int
	Rules        []Rule
	DeletedRules []DeletedRule
	Clues        json.RawMessage
}

// DefaultGuideline is a new Human's guideline: general rules only.
func DefaultGuideline() Guideline { return Guideline{Version: 1} }

// ShadowRule is a rule that does not decide yet; a judgment records where it
// would have decided differently.
type ShadowRule struct {
	ID   string `json:"id"`
	Text string `json:"text"`
}

// MandateRule is an active rule under which the Human allows Another Me to
// create a Work Item, or create and delegate it.
type MandateRule struct {
	ID      string `json:"id"`
	Text    string `json:"text"`
	Mandate string `json:"mandate"`
}

// JudgeRules is what one judgment reads of a guideline.
type JudgeRules struct {
	Version      int           `json:"version"`
	Rules        []string      `json:"rules"`
	ShadowRules  []ShadowRule  `json:"shadow_rules"`
	MandateRules []MandateRule `json:"mandate_rules"`
}

// JudgeRules splits the guideline into the active rules that decide and the
// shadow rules that are only compared.
func (g Guideline) JudgeRules() JudgeRules {
	return g.judgeRules(nil)
}

// JudgeRulesForEvent splits the guideline for one outside event, evaluating
// optional herdr_core attribute conditions so rules scoped to specific
// machines, directories, apps, or labels apply only to matching events.
func (g Guideline) JudgeRulesForEvent(event Event) JudgeRules {
	return g.judgeRules(&event)
}

func (g Guideline) judgeRules(event *Event) JudgeRules {
	judge := JudgeRules{Version: g.Version, Rules: []string{}, ShadowRules: []ShadowRule{}, MandateRules: []MandateRule{}}
	for _, rule := range g.Rules {
		if rule.HerdrCore != nil && !rule.HerdrCore.Empty() {
			if event == nil || event.Source != SourceHerdrCore || event.HerdrCore == nil ||
				!MatchHerdrCoreCondition(rule.HerdrCore, *event.HerdrCore) {
				continue
			}
		}
		switch rule.Status {
		case RuleActive:
			judge.Rules = append(judge.Rules, rule.Text)
			if mandateRank(rule.Mandate) > 0 {
				judge.MandateRules = append(judge.MandateRules, MandateRule{ID: rule.ID, Text: rule.Text, Mandate: rule.Mandate})
			}
		case RuleShadow:
			judge.ShadowRules = append(judge.ShadowRules, ShadowRule{ID: rule.ID, Text: rule.Text})
		}
	}
	return judge
}

func (g Guideline) rule(id string) int {
	return slices.IndexFunc(g.Rules, func(rule Rule) bool { return rule.ID == id })
}

func guidelineFromRow(row store.GetLatestProactiveGuidelineRow) (Guideline, error) {
	guideline := Guideline{Version: int(row.Version), Clues: row.Clues}
	if err := json.Unmarshal(row.Rules, &guideline.Rules); err != nil {
		return Guideline{}, err
	}
	if err := json.Unmarshal(row.DeletedRules, &guideline.DeletedRules); err != nil {
		return Guideline{}, err
	}
	return guideline, nil
}

func latestGuideline(ctx context.Context, queries *store.Queries, owner Owner) (Guideline, error) {
	row, err := queries.GetLatestProactiveGuideline(ctx, store.GetLatestProactiveGuidelineParams{
		TenantID: owner.TenantID, OwnerActorID: owner.ActorID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return DefaultGuideline(), nil
	}
	if err != nil {
		return Guideline{}, err
	}
	return guidelineFromRow(row)
}

// StoredGuideline reads the Human's latest guideline version, written by
// Memory's nightly dreaming or the Human's own changes; a Human without one
// uses the default.
func StoredGuideline(pool *pgxpool.Pool) GuidelineSource {
	return func(ctx context.Context, owner Owner) (Guideline, error) {
		return latestGuideline(ctx, store.New(pool), owner)
	}
}

// ErrRuleNotFound means the Human has no such rule, or none in the state the
// command needs.
var ErrRuleNotFound = errors.New("proactive rule not found")

// ErrInvalidRule means a rule command or a divergence is malformed.
var ErrInvalidRule = errors.New("proactive rule command is invalid")

// ErrRuleLimitReached means the Human's proactive rule book already holds the maximum allowed rules.
var ErrRuleLimitReached = errors.New("proactive rule limit reached")

// errGuidelineStoreUnavailable distinguishes a nil Service or database pool from
// input validation failures so nil-pool unit tests cannot false-pass.
var errGuidelineStoreUnavailable = errors.New("proactive guideline store is unavailable")

// ShadowDivergence is one matter a Run judged differently from a shadow rule.
type ShadowDivergence struct {
	ID               string    `json:"id"`
	RuleID           string    `json:"rule_id"`
	GuidelineVersion int       `json:"guideline_version"`
	Matter           string    `json:"matter"`
	ShadowAction     string    `json:"shadow_action"`
	TakenAction      string    `json:"taken_action"`
	CreatedAt        time.Time `json:"created_at"`
}

// RuleBook is what My Rules shows: the Human's rules, the clues not yet
// strong enough to be rules, where shadow rules would have decided
// differently, and what Another Me did under the Human's mandates.
type RuleBook struct {
	Version     int                `json:"version"`
	Rules       []Rule             `json:"rules"`
	Clues       []Clue             `json:"clues"`
	Divergences []ShadowDivergence `json:"divergences"`
	Mandates    []RuleMandate      `json:"mandates"`
}

// Rules returns the Human's rule book.
func (s *Service) Rules(ctx context.Context, owner Owner) (RuleBook, error) {
	queries := store.New(s.pool)
	guideline, err := latestGuideline(ctx, queries, owner)
	if err != nil {
		return RuleBook{}, err
	}
	book := RuleBook{Version: guideline.Version, Rules: guideline.Rules, Clues: []Clue{}, Divergences: []ShadowDivergence{}, Mandates: []RuleMandate{}}
	if book.Rules == nil {
		book.Rules = []Rule{}
	}
	if len(guideline.Clues) > 0 {
		if err := json.Unmarshal(guideline.Clues, &book.Clues); err != nil {
			return RuleBook{}, err
		}
	}
	rows, err := queries.ListProactiveShadowDivergences(ctx, store.ListProactiveShadowDivergencesParams{
		TenantID: owner.TenantID, OwnerActorID: owner.ActorID, Take: listedDivergences,
	})
	if err != nil {
		return RuleBook{}, err
	}
	for _, row := range rows {
		book.Divergences = append(book.Divergences, ShadowDivergence{
			ID: row.ID, RuleID: row.RuleID, GuidelineVersion: int(row.GuidelineVersion), Matter: row.Matter,
			ShadowAction: row.ShadowAction, TakenAction: row.TakenAction, CreatedAt: row.CreatedAt.Time,
		})
	}
	mandates, err := queries.ListProactiveMandates(ctx, store.ListProactiveMandatesParams{
		TenantID: owner.TenantID, OwnerActorID: owner.ActorID, Take: listedMandates,
	})
	if err != nil {
		return RuleBook{}, err
	}
	for _, row := range mandates {
		mandate := RuleMandate{WorkItemID: row.WorkItemID, Number: row.Number, Title: row.Title, Revoked: row.Revoked.Bool, RecordedAt: row.OccurredAt.Time}
		if err := json.Unmarshal(row.Details, &mandate.Mandate); err != nil {
			return RuleBook{}, err
		}
		book.Mandates = append(book.Mandates, mandate)
	}
	return book, nil
}

// PinRule pins or unpins a rule. Dreaming never removes or rewrites a pinned
// rule.
func (s *Service) PinRule(ctx context.Context, owner Owner, ruleID string, pinned bool) (RuleBook, error) {
	note := "The Human unpinned a rule."
	if pinned {
		note = "The Human pinned a rule."
	}
	return s.changeRule(ctx, owner, ruleID, note, func(guideline *Guideline, index int, _ time.Time) error {
		guideline.Rules[index].Pinned = pinned
		return nil
	})
}

// EditRule rewrites a rule's text. The rule becomes the Human's own, which
// dreaming never removes or rewrites; its status is kept.
func (s *Service) EditRule(ctx context.Context, owner Owner, ruleID, text string) (RuleBook, error) {
	return s.EditRuleWithCondition(ctx, owner, ruleID, text, nil, false)
}

// EditRuleWithCondition rewrites a rule's text and optionally updates or clears
// its herdr_core attribute filter.
func (s *Service) EditRuleWithCondition(
	ctx context.Context,
	owner Owner,
	ruleID, text string,
	herdrCore *HerdrCoreRuleCondition,
	clearHerdrCore bool,
) (RuleBook, error) {
	text = strings.TrimSpace(text)
	if text == "" || !utf8.ValidString(text) || strings.ContainsRune(text, 0) || utf8.RuneCountInString(text) > maxRuleRunes {
		return RuleBook{}, ErrInvalidRule
	}
	var normalized *HerdrCoreRuleCondition
	if herdrCore != nil {
		var err error
		normalized, err = herdrCore.Normalize()
		if err != nil {
			return RuleBook{}, err
		}
	}
	return s.changeRule(ctx, owner, ruleID, "The Human edited a rule.", func(guideline *Guideline, index int, _ time.Time) error {
		for other, rule := range guideline.Rules {
			if other != index && rule.Text == text {
				return ErrInvalidRule
			}
		}
		rule := &guideline.Rules[index]
		if rule.Text != text {
			rule.Text = text
			rule.GuidelineVersion = guideline.Version + 1
		}
		if clearHerdrCore {
			rule.HerdrCore = nil
		} else if herdrCore != nil {
			rule.HerdrCore = normalized
		}
		rule.Source = RuleByHuman
		return nil
	})
}

// DeleteRule removes a rule and remembers its text, so dreaming does not
// learn it again from the evidence it was learned from.
func (s *Service) DeleteRule(ctx context.Context, owner Owner, ruleID string) (RuleBook, error) {
	return s.changeRule(ctx, owner, ruleID, "The Human deleted a rule.", func(guideline *Guideline, index int, now time.Time) error {
		deleted := DeletedRule{Text: guideline.Rules[index].Text, DeletedAt: now}
		guideline.Rules = slices.Delete(guideline.Rules, index, index+1)
		guideline.DeletedRules = append([]DeletedRule{deleted}, slices.DeleteFunc(guideline.DeletedRules, func(old DeletedRule) bool {
			return old.Text == deleted.Text
		})...)
		if len(guideline.DeletedRules) > maxDeletedRules {
			guideline.DeletedRules = guideline.DeletedRules[:maxDeletedRules]
		}
		return nil
	})
}

// PromoteRule makes a shadow rule active, so it decides from the next
// judgment on.
func (s *Service) PromoteRule(ctx context.Context, owner Owner, ruleID string) (RuleBook, error) {
	return s.changeRule(ctx, owner, ruleID, "The Human promoted a shadow rule to active.", func(guideline *Guideline, index int, now time.Time) error {
		rule := &guideline.Rules[index]
		if rule.Status != RuleShadow {
			return ErrRuleNotFound
		}
		rule.Status = RuleActive
		rule.PromotedAt = &now
		return nil
	})
}

// SetRuleMandate sets what Another Me may do beyond reminding when an active
// rule applies. Lowering it, or deleting the rule, revokes the mandate for
// later acts; acts already taken keep their records. A shadow rule carries
// none until it is promoted.
func (s *Service) SetRuleMandate(ctx context.Context, owner Owner, ruleID, mandate string) (RuleBook, error) {
	if mandate != MandateNone && mandateRank(mandate) == 0 {
		return RuleBook{}, ErrInvalidRule
	}
	return s.changeRule(ctx, owner, ruleID, "The Human set a rule's mandate to "+mandate+".", func(guideline *Guideline, index int, _ time.Time) error {
		rule := &guideline.Rules[index]
		if rule.Status != RuleActive && mandate != MandateNone {
			return ErrInvalidRule
		}
		rule.Mandate = mandate
		return nil
	})
}

// changeRule appends the next guideline version with one rule changed. A
// concurrent version, by dreaming or another command, makes it start over on
// the newer one.
func (s *Service) changeRule(ctx context.Context, owner Owner, ruleID, note string, change func(*Guideline, int, time.Time) error) (RuleBook, error) {
	for attempt := 0; ; attempt++ {
		err := s.appendGuideline(ctx, owner, ruleID, note, change)
		if attempt < 2 && isGuidelineVersionTaken(err) {
			continue
		}
		if err != nil {
			return RuleBook{}, err
		}
		return s.Rules(ctx, owner)
	}
}

func isValidPGText(value string) bool {
	return utf8.ValidString(value) && !strings.ContainsRune(value, 0)
}

func (s *Service) withGuidelineLock(ctx context.Context, owner Owner, fn func(q *store.Queries) error) error {
	if s == nil || s.pool == nil {
		return errGuidelineStoreUnavailable
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended('proactive-guidelines|' || $1 || '|' || $2, 0))`, owner.TenantID, owner.ActorID); err != nil {
		return err
	}
	if err := fn(store.New(tx)); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

func (s *Service) appendGuideline(ctx context.Context, owner Owner, ruleID, note string, change func(*Guideline, int, time.Time) error) error {
	if !utf8.ValidString(note) || strings.ContainsRune(note, 0) || utf8.RuneCountInString(note) > 4000 {
		return ErrInvalidRule
	}
	return s.withGuidelineLock(ctx, owner, func(queries *store.Queries) error {
		guideline, err := latestGuideline(ctx, queries, owner)
		if err != nil {
			return err
		}
		index := guideline.rule(ruleID)
		if index < 0 {
			return ErrRuleNotFound
		}
		before, err := json.Marshal(guideline.Rules)
		if err != nil {
			return err
		}
		if err := change(&guideline, index, s.clockNow().UTC()); err != nil {
			return err
		}
		rules, err := json.Marshal(guideline.Rules)
		if err != nil || string(rules) == string(before) {
			return err
		}
		if guideline.DeletedRules == nil {
			guideline.DeletedRules = []DeletedRule{}
		}
		deleted, err := json.Marshal(guideline.DeletedRules)
		if err != nil {
			return err
		}
		return queries.InsertProactiveGuideline(ctx, store.InsertProactiveGuidelineParams{
			TenantID: owner.TenantID, OwnerActorID: owner.ActorID, Version: int32(guideline.Version + 1),
			Rules: rules, DeletedRules: deleted, Clues: guideline.Clues, ChangeNote: note,
		})
	})
}

// AddHumanRule appends one active Human-authored rule to the owner's proactive
// guideline book. If an active rule with the same text already exists, it is
// returned unchanged so repeated clicks from Moments feedback stay idempotent.
func (s *Service) AddHumanRule(ctx context.Context, owner Owner, text string, changeNote string) (Rule, error) {
	return s.UpsertHumanRuleReplacing(ctx, owner, "", text, changeNote)
}

// UpsertHumanRuleReplacing writes one active Human-authored rule, replacing
// replaceRuleID in place when provided so changing feedback on the same item
// never leaves conflicting permanent rules behind.
func (s *Service) UpsertHumanRuleReplacing(ctx context.Context, owner Owner, replaceRuleID, text, changeNote string) (Rule, error) {
	cleaned := strings.TrimSpace(text)
	if cleaned == "" || !utf8.ValidString(cleaned) || strings.ContainsRune(cleaned, 0) || utf8.RuneCountInString(cleaned) > maxRuleRunes {
		return Rule{}, ErrInvalidRule
	}
	if !utf8.ValidString(changeNote) || strings.ContainsRune(changeNote, 0) {
		return Rule{}, ErrInvalidRule
	}
	note := strings.TrimSpace(changeNote)
	if utf8.RuneCountInString(note) > 4000 {
		return Rule{}, ErrInvalidRule
	}
	if note == "" {
		note = "human added rule"
	}
	replaceRuleID = strings.TrimSpace(replaceRuleID)
	if !utf8.ValidString(replaceRuleID) || strings.ContainsRune(replaceRuleID, 0) {
		return Rule{}, ErrInvalidRule
	}
	for attempt := 0; ; attempt++ {
		var resultRule Rule
		err := s.withGuidelineLock(ctx, owner, func(queries *store.Queries) error {
			guideline, err := latestGuideline(ctx, queries, owner)
			if err != nil {
				return err
			}
			now := s.clockNow().UTC()
			nextVersion := guideline.Version + 1

			replaceIdx := -1
			if replaceRuleID != "" {
				replaceIdx = guideline.rule(replaceRuleID)
			}
			for i, existing := range guideline.Rules {
				if existing.Status == RuleActive && strings.EqualFold(strings.TrimSpace(existing.Text), cleaned) {
					if replaceIdx >= 0 && replaceIdx != i {
						guideline.Rules = slices.Delete(guideline.Rules, replaceIdx, replaceIdx+1)
						if err := s.insertGuidelineVersion(ctx, queries, owner, nextVersion, guideline, note); err != nil {
							return err
						}
					}
					resultRule = existing
					return nil
				}
			}

			if replaceIdx >= 0 {
				guideline.Rules[replaceIdx].Text = cleaned
				guideline.Rules[replaceIdx].Status = RuleActive
				guideline.Rules[replaceIdx].Source = RuleByHuman
				guideline.Rules[replaceIdx].GuidelineVersion = nextVersion
				if guideline.Rules[replaceIdx].PromotedAt == nil {
					guideline.Rules[replaceIdx].PromotedAt = &now
				}
				resultRule = guideline.Rules[replaceIdx]
			} else {
				if len(guideline.Rules) >= maxSpecificRules {
					return ErrRuleLimitReached
				}
				resultRule = Rule{
					ID:               ids.New("pr"),
					Text:             cleaned,
					Status:           RuleActive,
					Pinned:           false,
					Source:           RuleByHuman,
					CreatedAt:        now,
					PromotedAt:       &now,
					GuidelineVersion: nextVersion,
					Mandate:          MandateNone,
				}
				guideline.Rules = append(guideline.Rules, resultRule)
			}

			return s.insertGuidelineVersion(ctx, queries, owner, nextVersion, guideline, note)
		})
		if attempt < 8 && isGuidelineVersionTaken(err) {
			continue
		}
		if err != nil {
			return Rule{}, err
		}
		return resultRule, nil
	}
}

// DeleteRuleIfExists removes ruleID from the Human's proactive guideline book
// when present and succeeds silently if the rule was already removed.
func (s *Service) DeleteRuleIfExists(ctx context.Context, owner Owner, ruleID string) error {
	ruleID = strings.TrimSpace(ruleID)
	if ruleID == "" {
		return nil
	}
	_, err := s.DeleteRule(ctx, owner, ruleID)
	if errors.Is(err, ErrRuleNotFound) {
		return nil
	}
	return err
}

func validateAndNormalizeMomentClueInput(owner Owner, clue Clue, changeNote string) (Clue, string, error) {
	if strings.TrimSpace(owner.TenantID) == "" || strings.TrimSpace(owner.ActorID) == "" ||
		!isValidPGText(owner.TenantID) || !isValidPGText(owner.ActorID) {
		return Clue{}, "", ErrInvalidRule
	}
	if !isValidPGText(clue.Matter) || !isValidPGText(clue.Kind) || !isValidPGText(clue.LastSeen) || !isValidPGText(changeNote) {
		return Clue{}, "", ErrInvalidRule
	}
	var clueTime *string
	if clue.Time != nil {
		if !isValidPGText(*clue.Time) {
			return Clue{}, "", ErrInvalidRule
		}
		trimmedTime := strings.TrimSpace(*clue.Time)
		if utf8.RuneCountInString(trimmedTime) > maxClueTimeRunes {
			trimmedTime = strings.TrimSpace(string([]rune(trimmedTime)[:maxClueTimeRunes]))
		}
		if trimmedTime != "" {
			clueTime = &trimmedTime
		}
	}
	matter := strings.TrimSpace(clue.Matter)
	if matter == "" {
		return Clue{}, "", ErrInvalidRule
	}
	if utf8.RuneCountInString(matter) > maxClueMatterRunes {
		matter = strings.TrimSpace(string([]rune(matter)[:maxClueMatterRunes]))
	}
	kind := strings.TrimSpace(clue.Kind)
	if kind == "" {
		kind = "moments"
	}
	if utf8.RuneCountInString(kind) > maxClueKindRunes {
		kind = strings.TrimSpace(string([]rune(kind)[:maxClueKindRunes]))
	}
	switch clue.Leaning {
	case "remind_directly", "track_for_follow_up", "stay_silent":
	default:
		return Clue{}, "", ErrInvalidRule
	}
	note := strings.TrimSpace(changeNote)
	if utf8.RuneCountInString(note) > maxChangeNoteRunes {
		return Clue{}, "", ErrInvalidRule
	}
	if note == "" {
		note = "recorded clue from Moments feedback"
	}
	return Clue{
		Matter:  matter,
		Kind:    kind,
		Time:    clueTime,
		Leaning: clue.Leaning,
	}, note, nil
}

// RecordMomentClue records or increments a quiet learning clue in the owner's
// proactive guideline book so nightly Dreaming can generalize patterns into
// shadow rules without polluting permanent Human-authored rule slots.
func (s *Service) RecordMomentClue(ctx context.Context, owner Owner, clue Clue, changeNote string) (Clue, error) {
	normalized, note, err := validateAndNormalizeMomentClueInput(owner, clue, changeNote)
	if err != nil {
		return Clue{}, err
	}
	if s == nil {
		return Clue{}, errGuidelineStoreUnavailable
	}
	for attempt := 0; ; attempt++ {
		var saved Clue
		err := s.withGuidelineLock(ctx, owner, func(queries *store.Queries) error {
			guideline, err := latestGuideline(ctx, queries, owner)
			if err != nil {
				return err
			}
			now := s.clockNow().UTC()
			today := now.Format("2006-01-02")
			cutoff := now.AddDate(0, 0, -clueRetentionDays).Format("2006-01-02")

			var existingClues []Clue
			if len(guideline.Clues) > 0 {
				if err := json.Unmarshal(guideline.Clues, &existingClues); err != nil {
					return err
				}
			}
			kept := make([]Clue, 0, len(existingClues)+1)
			matchedIdx := -1
			for _, item := range existingClues {
				if item.LastSeen != "" && item.LastSeen < cutoff {
					continue
				}
				if strings.EqualFold(strings.TrimSpace(item.Kind), normalized.Kind) &&
					strings.EqualFold(strings.TrimSpace(item.Matter), normalized.Matter) {
					matchedIdx = len(kept)
				}
				kept = append(kept, item)
			}

			if matchedIdx >= 0 {
				kept[matchedIdx].Leaning = normalized.Leaning
				kept[matchedIdx].Seen++
				kept[matchedIdx].LastSeen = today
				if normalized.Time != nil {
					kept[matchedIdx].Time = normalized.Time
				}
				saved = kept[matchedIdx]
			} else {
				saved = Clue{
					Matter:   normalized.Matter,
					Kind:     normalized.Kind,
					Time:     normalized.Time,
					Leaning:  normalized.Leaning,
					Seen:     1,
					LastSeen: today,
				}
				kept = append(kept, saved)
			}

			if len(kept) > maxClues {
				slices.SortStableFunc(kept, func(a, b Clue) int {
					if a.LastSeen != b.LastSeen {
						return strings.Compare(b.LastSeen, a.LastSeen)
					}
					return b.Seen - a.Seen
				})
				kept = kept[:maxClues]
			}

			cluesJSON, err := json.Marshal(kept)
			if err != nil {
				return err
			}
			guideline.Clues = cluesJSON
			return s.insertGuidelineVersion(ctx, queries, owner, guideline.Version+1, guideline, note)
		})
		if attempt < 8 && isGuidelineVersionTaken(err) {
			continue
		}
		if err != nil {
			return Clue{}, err
		}
		return saved, nil
	}
}

func (s *Service) insertGuidelineVersion(ctx context.Context, queries *store.Queries, owner Owner, nextVersion int, guideline Guideline, note string) error {
	rules := guideline.Rules
	if rules == nil {
		rules = []Rule{}
	}
	rulesJSON, err := json.Marshal(rules)
	if err != nil {
		return err
	}
	deleted := guideline.DeletedRules
	if deleted == nil {
		deleted = []DeletedRule{}
	}
	deletedJSON, err := json.Marshal(deleted)
	if err != nil {
		return err
	}
	cluesJSON := guideline.Clues
	if len(cluesJSON) == 0 {
		cluesJSON = json.RawMessage("[]")
	}
	return queries.InsertProactiveGuideline(ctx, store.InsertProactiveGuidelineParams{
		TenantID:     owner.TenantID,
		OwnerActorID: owner.ActorID,
		Version:      int32(nextVersion),
		Rules:        rulesJSON,
		DeletedRules: deletedJSON,
		Clues:        cluesJSON,
		ChangeNote:   note,
	})
}

// RuleSnapshot returns the Human's latest guideline version, active/shadow
// rules, and deleted-rule tombstones for lossless Local Recovery snapshots.
func (s *Service) RuleSnapshot(ctx context.Context, owner Owner) (int, []Rule, []DeletedRule, error) {
	guideline, err := latestGuideline(ctx, store.New(s.pool), owner)
	if err != nil {
		return 0, nil, nil, err
	}
	rules := guideline.Rules
	if rules == nil {
		rules = []Rule{}
	}
	deleted := guideline.DeletedRules
	if deleted == nil {
		deleted = []DeletedRule{}
	}
	return guideline.Version, rules, deleted, nil
}

// ApplyRuleSnapshot appends a new proactive guideline version carrying the
// supplied rules and optional deleted rules while preserving the Human's
// current learning clues. Used by Vault Mirror apply-back and Local Recovery
// rollback without altering schema or losing dreaming clues.
func (s *Service) ApplyRuleSnapshot(
	ctx context.Context,
	owner Owner,
	nextRules []Rule,
	deletedRules []DeletedRule,
	changeNote string,
) (RuleBook, error) {
	if len(nextRules) > maxSpecificRules {
		return RuleBook{}, ErrRuleLimitReached
	}
	seenText := make(map[string]struct{}, len(nextRules))
	seenID := make(map[string]struct{}, len(nextRules))
	cleaned := make([]Rule, 0, len(nextRules))
	now := s.clockNow().UTC()
	for _, rule := range nextRules {
		text := strings.TrimSpace(rule.Text)
		if text == "" || !utf8.ValidString(text) || strings.ContainsRune(text, 0) || utf8.RuneCountInString(text) > maxRuleRunes {
			return RuleBook{}, ErrInvalidRule
		}
		if _, dup := seenText[text]; dup {
			return RuleBook{}, ErrInvalidRule
		}
		seenText[text] = struct{}{}

		id := strings.TrimSpace(rule.ID)
		if id == "" {
			id = ids.New("pr")
		}
		if _, dup := seenID[id]; dup {
			id = ids.New("pr")
		}
		seenID[id] = struct{}{}

		status := strings.TrimSpace(rule.Status)
		if status != RuleActive && status != RuleShadow {
			return RuleBook{}, ErrInvalidRule
		}
		mandate := strings.TrimSpace(rule.Mandate)
		if mandate == "" {
			mandate = MandateNone
		}
		if mandate != MandateNone && (status != RuleActive || mandateRank(mandate) == 0) {
			return RuleBook{}, ErrInvalidRule
		}
		source := strings.TrimSpace(rule.Source)
		if source != RuleByHuman && source != RuleLearned {
			source = RuleByHuman
		}
		createdAt := rule.CreatedAt.UTC()
		if createdAt.IsZero() {
			createdAt = now
		}
		var promotedAt *time.Time
		if rule.PromotedAt != nil && !rule.PromotedAt.IsZero() {
			ts := rule.PromotedAt.UTC()
			promotedAt = &ts
		} else if status == RuleActive {
			ts := now
			promotedAt = &ts
		}
		var cond *HerdrCoreRuleCondition
		if rule.HerdrCore != nil && !rule.HerdrCore.Empty() {
			normCond, err := rule.HerdrCore.Normalize()
			if err != nil {
				return RuleBook{}, err
			}
			cond = normCond
		}
		cleaned = append(cleaned, Rule{
			ID:               id,
			Text:             text,
			Status:           status,
			Pinned:           rule.Pinned,
			Source:           source,
			CreatedAt:        createdAt,
			PromotedAt:       promotedAt,
			GuidelineVersion: rule.GuidelineVersion,
			Mandate:          mandate,
			HerdrCore:        cond,
		})
	}
	note := strings.TrimSpace(changeNote)
	if note == "" {
		note = "Applied proactive rule snapshot."
	}
	if utf8.RuneCountInString(note) > 4000 {
		note = string([]rune(note)[:4000])
	}
	for attempt := 0; ; attempt++ {
		queries := store.New(s.pool)
		guideline, err := latestGuideline(ctx, queries, owner)
		if err != nil {
			return RuleBook{}, err
		}
		nextVersion := guideline.Version + 1
		versioned := make([]Rule, len(cleaned))
		copy(versioned, cleaned)
		for i := range versioned {
			if versioned[i].GuidelineVersion <= 0 {
				versioned[i].GuidelineVersion = nextVersion
			}
		}
		guideline.Rules = versioned
		if deletedRules != nil {
			trimmedDeleted := slices.Clone(deletedRules)
			if len(trimmedDeleted) > maxDeletedRules {
				trimmedDeleted = trimmedDeleted[:maxDeletedRules]
			}
			guideline.DeletedRules = trimmedDeleted
		}
		err = s.insertGuidelineVersion(ctx, queries, owner, nextVersion, guideline, note)
		if attempt < 2 && isGuidelineVersionTaken(err) {
			continue
		}
		if err != nil {
			return RuleBook{}, err
		}
		return s.Rules(ctx, owner)
	}
}

func isGuidelineVersionTaken(err error) bool {
	return pgutil.IsUniqueViolation(err, "proactive_guidelines_pkey")
}

// ShadowDivergenceInput is what a Run reports when one of the Human's shadow
// rules would have handled a matter differently from what it did.
type ShadowDivergenceInput struct {
	RuleID       string `json:"rule_id"`
	Matter       string `json:"matter"`
	ShadowAction string `json:"shadow_action"`
	TakenAction  string `json:"taken_action"`
}

func validAction(action string) bool {
	return action == ActionNotify || action == ActionTrack || action == ActionSilent
}

// RecordShadowDivergence records that a current shadow rule would have
// handled a matter differently, under the guideline version that holds it.
func (s *Service) RecordShadowDivergence(ctx context.Context, owner Owner, input ShadowDivergenceInput) (ShadowDivergence, error) {
	matter := strings.TrimSpace(input.Matter)
	if !validAction(input.ShadowAction) || !validAction(input.TakenAction) || input.ShadowAction == input.TakenAction ||
		matter == "" || utf8.RuneCountInString(matter) > maxMatterRunes {
		return ShadowDivergence{}, ErrInvalidRule
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return ShadowDivergence{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	queries := store.New(tx)
	guideline, err := latestGuideline(ctx, queries, owner)
	if err != nil {
		return ShadowDivergence{}, err
	}
	index := guideline.rule(input.RuleID)
	if index < 0 || guideline.Rules[index].Status != RuleShadow {
		return ShadowDivergence{}, ErrRuleNotFound
	}
	divergence := ShadowDivergence{
		RuleID: input.RuleID, GuidelineVersion: guideline.Version, Matter: matter,
		ShadowAction: input.ShadowAction, TakenAction: input.TakenAction,
	}
	kept, err := queries.CreateProactiveShadowDivergence(ctx, store.CreateProactiveShadowDivergenceParams{
		ID: ids.New("psd"), TenantID: owner.TenantID, OwnerActorID: owner.ActorID, RuleID: divergence.RuleID,
		GuidelineVersion: int32(divergence.GuidelineVersion), Matter: matter,
		ShadowAction: divergence.ShadowAction, TakenAction: divergence.TakenAction,
	})
	if err != nil {
		return ShadowDivergence{}, err
	}
	divergence.ID, divergence.CreatedAt = kept.ID, kept.CreatedAt.Time
	if err := queries.PruneProactiveShadowDivergences(ctx, store.PruneProactiveShadowDivergencesParams{
		TenantID: owner.TenantID, OwnerActorID: owner.ActorID, Keep: keptDivergences,
	}); err != nil {
		return ShadowDivergence{}, err
	}
	return divergence, tx.Commit(ctx)
}

// Package meetingworkspace owns Anarlog Wave 1 meeting workspace features:
// owner-private meeting memos with strict share-privacy isolation,
// non-destructive transcript revisions and speaker bindings ("This is me"),
// bilingual structured summary templates, custom Auto format preferences with
// anti-prompt-injection isolation, and fused summary configuration.
package meetingworkspace

import (
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strings"
	"time"
)

// LengthMode controls the verbosity of generated meeting summaries and quick notes.
type LengthMode string

const (
	// LengthModeConcise produces short, high-signal bullets.
	LengthModeConcise LengthMode = "concise"
	// LengthModeStandard produces balanced meeting notes.
	LengthModeStandard LengthMode = "standard"
	// LengthModeDetailed produces comprehensive notes with fuller context.
	LengthModeDetailed LengthMode = "detailed"
)

// QuickNotesBounds bounds quick-note section and bullet counts for a length mode.
type QuickNotesBounds struct {
	MaxSections int
	MaxBullets  int
}

// BoundsForLengthMode returns the quick-notes density caps for a length mode.
func BoundsForLengthMode(mode LengthMode) QuickNotesBounds {
	switch mode {
	case LengthModeConcise:
		return QuickNotesBounds{MaxSections: 2, MaxBullets: 2}
	case LengthModeDetailed:
		return QuickNotesBounds{MaxSections: 6, MaxBullets: 5}
	default:
		return QuickNotesBounds{MaxSections: 4, MaxBullets: 3}
	}
}

// ValidLengthMode reports whether value is one of concise, standard, or detailed.
func ValidLengthMode(value string) bool {
	switch LengthMode(value) {
	case LengthModeConcise, LengthModeStandard, LengthModeDetailed:
		return true
	default:
		return false
	}
}

// AllowedTemplateVariables lists the sole placeholder names permitted inside
// custom templates and Auto format instructions.
var AllowedTemplateVariables = []string{
	"meeting_title",
	"meeting_date",
	"attendees",
	"duration",
	"length_mode",
	"output_language",
	"memo_outline",
}

var (
	// ErrInvalidTemplateVariable reports an unknown or malformed {{variable}} placeholder.
	ErrInvalidTemplateVariable = errors.New("template contains disallowed or malformed placeholder variable")

	templatePlaceholderPattern = regexp.MustCompile(`\{\{([^}]*)\}\}`)
	templateSlugPattern        = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,63}$`)
	speakerIDPattern           = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,63}$`)
	openAPIIDPattern           = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$`)
)

// ValidateTemplateVariables verifies that every declared variable belongs to
// AllowedTemplateVariables and that every {{placeholder}} reference in
// instructions belongs to the intersection of AllowedTemplateVariables and
// declared. Unbalanced braces, unrecognized variables, or placeholders absent
// from declared are rejected fail-closed.
func ValidateTemplateVariables(instructions string, declared []string) error {
	allowedSet := make(map[string]struct{}, len(declared))
	for _, name := range declared {
		trimmed := strings.TrimSpace(name)
		if !slices.Contains(AllowedTemplateVariables, trimmed) {
			return fmt.Errorf("%w: %q", ErrInvalidTemplateVariable, name)
		}
		allowedSet[trimmed] = struct{}{}
	}
	stripped := templatePlaceholderPattern.ReplaceAllString(instructions, "")
	if strings.Contains(stripped, "{{") || strings.Contains(stripped, "}}") {
		return fmt.Errorf("%w: unbalanced template braces", ErrInvalidTemplateVariable)
	}
	for _, match := range templatePlaceholderPattern.FindAllStringSubmatch(instructions, -1) {
		raw := strings.TrimSpace(match[1])
		if !slices.Contains(AllowedTemplateVariables, raw) {
			return fmt.Errorf("%w: %q", ErrInvalidTemplateVariable, raw)
		}
		if _, ok := allowedSet[raw]; !ok {
			return fmt.Errorf("%w: %q is not allowed by template variable allowlist", ErrInvalidTemplateVariable, raw)
		}
	}
	return nil
}

func effectiveAllowedVariables(declared []string) map[string]struct{} {
	allowedSet := make(map[string]struct{}, len(declared))
	for _, name := range declared {
		trimmed := strings.TrimSpace(name)
		if slices.Contains(AllowedTemplateVariables, trimmed) {
			allowedSet[trimmed] = struct{}{}
		}
	}
	return allowedSet
}

// LocalizedText carries paired English and Simplified Chinese display text.
type LocalizedText struct {
	En   string `json:"en"`
	ZhCN string `json:"zh_cn"`
}

// TemplateSection defines one structured output section in a summary template.
type TemplateSection struct {
	Key         string `json:"key"`
	HeadingEn   string `json:"heading_en"`
	HeadingZhCN string `json:"heading_zh_cn,omitempty"`
	Guidance    string `json:"guidance,omitempty"`
}

// Template describes either an immutable built-in template or a user-owned custom template.
type Template struct {
	ID                 string            `json:"id"`
	Slug               string            `json:"slug"`
	IsBuiltin          bool              `json:"is_builtin"`
	IsFavorite         bool              `json:"is_favorite"`
	Name               LocalizedText     `json:"name"`
	Description        LocalizedText     `json:"description"`
	Sections           []TemplateSection `json:"sections"`
	PromptInstructions string            `json:"prompt_instructions"`
	AllowedVariables   []string          `json:"allowed_variables"`
	DefaultLengthMode  LengthMode        `json:"default_length_mode"`
	CreatedAt          *time.Time        `json:"created_at,omitempty"`
	UpdatedAt          *time.Time        `json:"updated_at,omitempty"`
}

// BuiltinTemplates returns the 6 immutable bilingual summary templates.
// Simplified Chinese labels use Go Unicode escapes to satisfy the repository's
// ASCII-source English-only policy while delivering native UTF-8 zh-CN strings
// at runtime.
func BuiltinTemplates() []Template {
	return []Template{
		{
			ID:        "auto",
			Slug:      "auto",
			IsBuiltin: true,
			Name: LocalizedText{
				En:   "Auto",
				ZhCN: "\u81ea\u52a8\uff08Auto\uff09",
			},
			Description: LocalizedText{
				En:   "Adapts sections to the meeting type while honoring your custom Auto format preference.",
				ZhCN: "\u6839\u636e\u4f1a\u8bae\u5185\u5bb9\u81ea\u52a8\u9002\u914d\u7ed3\u6784\uff0c\u5e76\u9075\u5faa\u4f60\u7684\u81ea\u5b9a\u4e49 Auto \u683c\u5f0f\u504f\u597d\u3002",
			},
			Sections: []TemplateSection{
				{
					Key:         "overview",
					HeadingEn:   "Overview",
					HeadingZhCN: "\u4f1a\u8bae\u6982\u89c8",
					Guidance:    "Summarize the core purpose and outcome of the meeting.",
				},
				{
					Key:         "key_points",
					HeadingEn:   "Key Discussion Points",
					HeadingZhCN: "\u6838\u5fc3\u8ba8\u8bba\u8981\u70b9",
					Guidance:    "Group topics clearly, prioritizing themes from the owner's private memo when present.",
				},
				{
					Key:         "next_steps",
					HeadingEn:   "Decisions & Next Steps",
					HeadingZhCN: "\u51b3\u8bae\u4e0e\u4e0b\u4e00\u6b65",
					Guidance:    "List concrete decisions, owners, and due dates supported by the transcript.",
				},
			},
			PromptInstructions: "Select the clearest structure for the conversation and highlight outcomes, owners, and open questions.",
			AllowedVariables:   append([]string(nil), AllowedTemplateVariables...),
			DefaultLengthMode:  LengthModeStandard,
		},
		{
			ID:        "decisions_actions",
			Slug:      "decisions_actions",
			IsBuiltin: true,
			Name: LocalizedText{
				En:   "Decisions & Action Items",
				ZhCN: "\u51b3\u7b56\u4e0e\u5f85\u529e",
			},
			Description: LocalizedText{
				En:   "Focuses strictly on finalized decisions, assigned tasks, deadlines, and open blockers.",
				ZhCN: "\u805a\u7126\u5df2\u786e\u8ba4\u7684\u51b3\u7b56\u3001\u8d1f\u8d23\u4eba\u5f85\u529e\u3001\u622a\u6b62\u65f6\u95f4\u4e0e\u5f85\u89e3\u51b3\u963b\u585e\u3002",
			},
			Sections: []TemplateSection{
				{
					Key:         "decisions",
					HeadingEn:   "Decisions Made",
					HeadingZhCN: "\u5df2\u786e\u8ba4\u51b3\u7b56",
					Guidance:    "Record every explicit agreement and rationale.",
				},
				{
					Key:         "action_items",
					HeadingEn:   "Action Items",
					HeadingZhCN: "\u5f85\u529e\u4e8b\u9879",
					Guidance:    "Include owner, concrete deliverable, and target date when stated.",
				},
				{
					Key:         "open_questions",
					HeadingEn:   "Open Questions & Risks",
					HeadingZhCN: "\u5f85\u786e\u8ba4\u95ee\u9898\u4e0e\u98ce\u9669",
					Guidance:    "Capture unresolved items and dependencies needing follow-up.",
				},
			},
			PromptInstructions: "Prioritize explicit commitments, named owners, target dates, and unresolved risks over narrative recap.",
			AllowedVariables:   []string{"meeting_title", "meeting_date", "attendees", "memo_outline"},
			DefaultLengthMode:  LengthModeStandard,
		},
		{
			ID:        "one_on_one",
			Slug:      "one_on_one",
			IsBuiltin: true,
			Name: LocalizedText{
				En:   "1-on-1",
				ZhCN: "\u4e00\u5bf9\u4e00\u6c9f\u901a",
			},
			Description: LocalizedText{
				En:   "Captures check-in updates, feedback, blockers, growth topics, and mutual commitments.",
				ZhCN: "\u8bb0\u5f55\u8fd1\u51b5\u540c\u6b65\u3001\u53cd\u9988\u5efa\u8bae\u3001\u56f0\u96be\u963b\u585e\u3001\u6210\u957f\u8bae\u9898\u4e0e\u53cc\u65b9\u7ea6\u5b9a\u3002",
			},
			Sections: []TemplateSection{
				{
					Key:         "updates",
					HeadingEn:   "Progress & Context",
					HeadingZhCN: "\u8fdb\u5c55\u4e0e\u80cc\u666f",
					Guidance:    "Summarize current priorities and wins shared during the check-in.",
				},
				{
					Key:         "feedback_blockers",
					HeadingEn:   "Feedback & Blockers",
					HeadingZhCN: "\u53cd\u9988\u4e0e\u963b\u585e",
					Guidance:    "Capture candid feedback, coaching points, and support requested.",
				},
				{
					Key:         "commitments",
					HeadingEn:   "Follow-Ups",
					HeadingZhCN: "\u540e\u7eed\u8ddf\u8fdb",
					Guidance:    "List concrete actions each participant agreed to take before the next 1-on-1.",
				},
			},
			PromptInstructions: "Keep tone constructive and attribute coaching feedback, requests for help, and commitments clearly.",
			AllowedVariables:   []string{"meeting_title", "meeting_date", "attendees", "memo_outline"},
			DefaultLengthMode:  LengthModeStandard,
		},
		{
			ID:        "product_review",
			Slug:      "product_review",
			IsBuiltin: true,
			Name: LocalizedText{
				En:   "Product / Requirement Review",
				ZhCN: "\u4ea7\u54c1/\u9700\u6c42\u8bc4\u5ba1",
			},
			Description: LocalizedText{
				En:   "Structures scope, user value, design/engineering tradeoffs, acceptance criteria, and launch milestones.",
				ZhCN: "\u68b3\u7406\u9700\u6c42\u8303\u56f4\u3001\u7528\u6237\u4ef7\u503c\u3001\u8bbe\u8ba1\u4e0e\u6280\u672f\u6743\u8861\u3001\u9a8c\u6536\u6807\u51c6\u4e0e\u4e0a\u7ebf\u91cc\u7a0b\u7891\u3002",
			},
			Sections: []TemplateSection{
				{
					Key:         "scope",
					HeadingEn:   "Scope & Goals",
					HeadingZhCN: "\u8303\u56f4\u4e0e\u76ee\u6807",
					Guidance:    "Summarize target user problem, in-scope requirements, and explicit non-goals.",
				},
				{
					Key:         "tradeoffs",
					HeadingEn:   "Design & Technical Tradeoffs",
					HeadingZhCN: "\u8bbe\u8ba1\u4e0e\u6280\u672f\u6743\u8861",
					Guidance:    "Capture options debated, constraints, edge cases, and chosen approach.",
				},
				{
					Key:         "milestones",
					HeadingEn:   "Acceptance & Milestones",
					HeadingZhCN: "\u9a8c\u6536\u6807\u51c6\u4e0e\u6392\u671f",
					Guidance:    "List agreed acceptance checks, owners, and release dates.",
				},
			},
			PromptInstructions: "Preserve concrete requirements, edge cases, scope cuts, and technical constraints without omitting caveats.",
			AllowedVariables:   []string{"meeting_title", "meeting_date", "attendees", "duration", "memo_outline"},
			DefaultLengthMode:  LengthModeDetailed,
		},
		{
			ID:        "customer_interview",
			Slug:      "customer_interview",
			IsBuiltin: true,
			Name: LocalizedText{
				En:   "Customer / User Interview",
				ZhCN: "\u5ba2\u6237/\u7528\u6237\u8bbf\u8c08",
			},
			Description: LocalizedText{
				En:   "Distills customer workflow, pain points, feature requests, verbatim quotes, and product opportunities.",
				ZhCN: "\u63d0\u70bc\u5ba2\u6237\u5de5\u4f5c\u6d41\u3001\u75db\u70b9\u3001\u529f\u80fd\u8bc9\u6c42\u3001\u539f\u8bdd\u5f15\u7528\u4e0e\u4ea7\u54c1\u673a\u4f1a\u3002",
			},
			Sections: []TemplateSection{
				{
					Key:         "profile",
					HeadingEn:   "Customer Context",
					HeadingZhCN: "\u5ba2\u6237\u80cc\u666f\u4e0e\u573a\u666f",
					Guidance:    "Capture the interviewee's role, workflow, and current tools.",
				},
				{
					Key:         "pain_points",
					HeadingEn:   "Pain Points & Friction",
					HeadingZhCN: "\u6838\u5fc3\u75db\u70b9\u4e0e\u963b\u529b",
					Guidance:    "List concrete frustrations and workarounds mentioned by the user.",
				},
				{
					Key:         "requests",
					HeadingEn:   "Requests & Verbatim Signals",
					HeadingZhCN: "\u9700\u6c42\u8bc9\u6c42\u4e0e\u5173\u952e\u539f\u8bdd",
					Guidance:    "Capture feature requests, buying signals, and short representative quotes.",
				},
			},
			PromptInstructions: "Distinguish observed user behaviors and direct quotes from interviewer hypotheses.",
			AllowedVariables:   []string{"meeting_title", "meeting_date", "attendees", "memo_outline"},
			DefaultLengthMode:  LengthModeDetailed,
		},
		{
			ID:        "course_podcast",
			Slug:      "course_podcast",
			IsBuiltin: true,
			Name: LocalizedText{
				En:   "Course / Podcast Notes",
				ZhCN: "\u8bfe\u7a0b/\u64ad\u5ba2\u7b14\u8bb0",
			},
			Description: LocalizedText{
				En:   "Organizes core thesis, frameworks, key concepts, examples, and personal takeaways.",
				ZhCN: "\u6574\u7406\u6838\u5fc3\u89c2\u70b9\u3001\u65b9\u6cd5\u6846\u67b6\u3001\u5173\u952e\u6982\u5ff5\u3001\u6848\u4f8b\u4e0e\u4e2a\u4eba\u542f\u53d1\u3002",
			},
			Sections: []TemplateSection{
				{
					Key:         "thesis",
					HeadingEn:   "Core Thesis",
					HeadingZhCN: "\u6838\u5fc3\u89c2\u70b9",
					Guidance:    "Summarize the central argument or learning objective.",
				},
				{
					Key:         "concepts",
					HeadingEn:   "Key Concepts & Frameworks",
					HeadingZhCN: "\u5173\u952e\u6982\u5ff5\u4e0e\u6846\u67b6",
					Guidance:    "Extract mental models, definitions, and structured steps.",
				},
				{
					Key:         "takeaways",
					HeadingEn:   "Examples & Takeaways",
					HeadingZhCN: "\u6848\u4f8b\u4e0e\u5b9e\u8df5\u542f\u53d1",
					Guidance:    "Record memorable examples, references, and practical takeaways.",
				},
			},
			PromptInstructions: "Focus on durable concepts, clear explanations, and memorable examples rather than conversational filler.",
			AllowedVariables:   []string{"meeting_title", "meeting_date", "duration", "memo_outline"},
			DefaultLengthMode:  LengthModeDetailed,
		},
	}
}

// LookupBuiltinTemplate finds one of the 6 built-in templates by ID or slug.
func LookupBuiltinTemplate(idOrSlug string) (Template, bool) {
	normalized := strings.TrimSpace(strings.ToLower(idOrSlug))
	for _, tpl := range BuiltinTemplates() {
		if tpl.ID == normalized || tpl.Slug == normalized {
			return tpl, true
		}
	}
	return Template{}, false
}

// IsBuiltinTemplate reports whether idOrSlug refers to an immutable built-in template.
func IsBuiltinTemplate(idOrSlug string) bool {
	_, ok := LookupBuiltinTemplate(idOrSlug)
	return ok
}

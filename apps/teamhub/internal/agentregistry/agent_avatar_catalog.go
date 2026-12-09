package agentregistry

import (
	"regexp"
	"strings"

	"github.com/jackc/pgx/v5/pgtype"
	api "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
)

// CanonicalAgentFigure describes one built-in curated mascot character and its
// default primary brand color hex (without a leading '#').
type CanonicalAgentFigure struct {
	Name         string
	DefaultColor string
}

// CanonicalAgentFigures mirrors the curated 24-character gallery in
// apps/web/src/features/rooms/members/agent-avatar.ts,
// apps/teamhub/internal/studio/projection.go, and mobile/corebridge/avatars.go
// in hash-significant order so fallback avatars match across every client.
var CanonicalAgentFigures = []CanonicalAgentFigure{
	{Name: "panther", DefaultColor: "3B6969"},
	{Name: "pelican", DefaultColor: "3D618B"},
	{Name: "chameleon", DefaultColor: "AC5E4F"},
	{Name: "dandelion", DefaultColor: "5A7D7B"},
	{Name: "hermit_crab", DefaultColor: "BA8C3E"},
	{Name: "polar_bear", DefaultColor: "BA4734"},
	{Name: "giraffe", DefaultColor: "4E6488"},
	{Name: "fox", DefaultColor: "356B70"},
	{Name: "stingray", DefaultColor: "35558A"},
	{Name: "kiwi", DefaultColor: "415E4A"},
	{Name: "lavender", DefaultColor: "576C88"},
	{Name: "moose", DefaultColor: "3C5C44"},
	{Name: "axolotl", DefaultColor: "4B6188"},
	{Name: "crane", DefaultColor: "744C3B"},
	{Name: "narwhal", DefaultColor: "317277"},
	{Name: "cotton_boll", DefaultColor: "69898C"},
	{Name: "octopus", DefaultColor: "7C4B56"},
	{Name: "pitcher_plant", DefaultColor: "8B4543"},
	{Name: "zebra", DefaultColor: "D2A356"},
	{Name: "whale", DefaultColor: "216A7A"},
	{Name: "broccoli", DefaultColor: "A6483D"},
	{Name: "meerkat", DefaultColor: "4D747B"},
	{Name: "starfish", DefaultColor: "3A629A"},
	{Name: "frog", DefaultColor: "4A644E"},
}

var (
	canonicalFigureDefaults = buildCanonicalFigureDefaults()
	avatarHexColorPattern   = regexp.MustCompile(`^[0-9a-fA-F]{6}$`)
)

func buildCanonicalFigureDefaults() map[string]string {
	out := make(map[string]string, len(CanonicalAgentFigures))
	for _, entry := range CanonicalAgentFigures {
		out[entry.Name] = entry.DefaultColor
	}
	return out
}

// CanonicalAvatarFigureOptions returns the built-in mascot catalog for Agent CLI discovery.
func CanonicalAvatarFigureOptions() []api.AgentAvatarFigureOption {
	options := make([]api.AgentAvatarFigureOption, 0, len(CanonicalAgentFigures))
	for _, entry := range CanonicalAgentFigures {
		options = append(options, api.AgentAvatarFigureOption{
			Name:         entry.Name,
			DefaultColor: "#" + entry.DefaultColor,
		})
	}
	return options
}

// DefaultColorForAgentFigure returns the canonical 6-digit uppercase hex color
// (without '#') for figure when it is one of the 24 curated mascots.
func DefaultColorForAgentFigure(figure string) (string, bool) {
	color, ok := canonicalFigureDefaults[strings.TrimSpace(figure)]
	return color, ok
}

// NormalizeAvatarColor normalizes an optional '#RRGGBB' or 'RRGGBB' hex color
// to uppercase 6-digit 'RRGGBB'.
func NormalizeAvatarColor(raw string) (string, bool) {
	hex := strings.ToUpper(strings.TrimPrefix(strings.TrimSpace(raw), "#"))
	if !avatarHexColorPattern.MatchString(hex) {
		return "", false
	}
	return hex, true
}

// CanonicalAvatarKeyFromSeed hashes seed with the unsigned 32-bit hash*31 loop
// shared by Web, TeamHub, and Mobile to pick a deterministic fallback mascot.
func CanonicalAvatarKeyFromSeed(seed string) string {
	trimmed := strings.TrimSpace(seed)
	if trimmed == "" {
		trimmed = "agent"
	}
	var hash uint32
	for _, r := range trimmed {
		hash = hash*31 + uint32(r)
	}
	entry := CanonicalAgentFigures[int(hash%uint32(len(CanonicalAgentFigures)))]
	return "figure:" + entry.Name + ":" + entry.DefaultColor
}

// ParseCanonicalAgentAvatarKey parses a `figure:<known>:RRGGBB` or `image:RRGGBB` key.
func ParseCanonicalAgentAvatarKey(key string) (kind api.AgentAvatarSummaryKind, figure string, colorHex string, ok bool) {
	parts := strings.Split(strings.TrimSpace(key), ":")
	switch len(parts) {
	case 2:
		if parts[0] != "image" {
			return "", "", "", false
		}
		hex, valid := NormalizeAvatarColor(parts[1])
		if !valid {
			return "", "", "", false
		}
		return api.AgentAvatarKindImage, "", hex, true
	case 3:
		if parts[0] != "figure" {
			return "", "", "", false
		}
		if _, known := canonicalFigureDefaults[parts[1]]; !known {
			return "", "", "", false
		}
		hex, valid := NormalizeAvatarColor(parts[2])
		if !valid {
			return "", "", "", false
		}
		return api.AgentAvatarKindFigure, parts[1], hex, true
	default:
		return "", "", "", false
	}
}

// ResolveAgentAvatarSummary builds the resolved Agent avatar summary for CLI responses,
// guaranteeing a deterministic per-agent mascot fallback even when kind is "image".
func ResolveAgentAvatarSummary(
	tenantID, actorID, displayName, agentType string,
	configuredKey pgtype.Text,
	avatarUpdatedAt pgtype.Timestamptz,
) api.AgentAvatarSummary {
	seed := strings.TrimSpace(actorID)
	if seed == "" {
		seed = strings.TrimSpace(displayName)
	}
	seededKey := CanonicalAvatarKeyFromSeed(seed)
	_, fallbackFigure, fallbackHex, _ := ParseCanonicalAgentAvatarKey(seededKey)

	resolvedKey := seededKey
	resolvedKind := api.AgentAvatarKindFigure
	resolvedFigure := fallbackFigure
	resolvedHex := fallbackHex

	if configuredKey.Valid {
		if kind, fig, hex, ok := ParseCanonicalAgentAvatarKey(configuredKey.String); ok {
			resolvedKind = kind
			resolvedHex = hex
			if kind == api.AgentAvatarKindImage {
				resolvedKey = "image:" + hex
				resolvedFigure = fallbackFigure
			} else {
				resolvedKey = "figure:" + fig + ":" + hex
				resolvedFigure = fig
			}
		}
	}

	resolvedType := api.AgentAvatarAgentTypeGeneral
	if agentType == "anotherme" {
		resolvedType = api.AgentAvatarAgentTypeAnotherMe
	}

	summary := api.AgentAvatarSummary{
		ActorId:        actorID,
		Name:           displayName,
		AgentType:      resolvedType,
		AvatarKey:      resolvedKey,
		Kind:           resolvedKind,
		Figure:         resolvedFigure,
		Color:          "#" + resolvedHex,
		HasAvatarImage: avatarUpdatedAt.Valid,
	}
	if avatarUpdatedAt.Valid {
		imageURL := agentAvatarImageURL(tenantID, actorID, agentAvatarImageVersion(avatarUpdatedAt))
		summary.AvatarImageUrl = &imageURL
	}
	return summary
}

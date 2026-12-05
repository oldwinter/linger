package androide2e

import (
	"encoding/xml"
	"fmt"
	"regexp"
	"strconv"
	"strings"

	"github.com/oldwinter/linger/mobile/internal/i18n"
)

// Bounds represents an Android accessibility node's screen rectangle in pixels.
type Bounds struct {
	Left   int
	Top    int
	Right  int
	Bottom int
}

// Width returns the horizontal span in pixels.
func (b Bounds) Width() int { return b.Right - b.Left }

// Height returns the vertical span in pixels.
func (b Bounds) Height() int { return b.Bottom - b.Top }

// IsValid reports whether the bounds have a positive area.
func (b Bounds) IsValid() bool { return b.Width() > 0 && b.Height() > 0 }

// Center returns the pixel midpoint suitable for `adb shell input tap`.
func (b Bounds) Center() (int, int) {
	return b.Left + b.Width()/2, b.Top + b.Height()/2
}

var boundsRE = regexp.MustCompile(`^\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]$`)

// ParseBounds parses UIAutomator's "[left,top][right,bottom]" attribute.
func ParseBounds(raw string) (Bounds, error) {
	m := boundsRE.FindStringSubmatch(strings.TrimSpace(raw))
	if len(m) != 5 {
		return Bounds{}, fmt.Errorf("invalid UIAutomator bounds %q", raw)
	}
	vals := make([]int, 4)
	for i := 0; i < 4; i++ {
		v, err := strconv.Atoi(m[i+1])
		if err != nil {
			return Bounds{}, fmt.Errorf("invalid coordinate in bounds %q: %w", raw, err)
		}
		vals[i] = v
	}
	return Bounds{Left: vals[0], Top: vals[1], Right: vals[2], Bottom: vals[3]}, nil
}

// UINode represents a flattened accessibility node from `uiautomator dump`.
type UINode struct {
	Text        string
	ResourceID  string
	Class       string
	Package     string
	ContentDesc string
	Clickable   bool
	Enabled     bool
	Selected    bool
	Checked     bool
	Bounds      Bounds
}

type xmlHierarchy struct {
	Nodes []xmlNode `xml:"node"`
}

type xmlNode struct {
	Text        string    `xml:"text,attr"`
	ResourceID  string    `xml:"resource-id,attr"`
	Class       string    `xml:"class,attr"`
	Package     string    `xml:"package,attr"`
	ContentDesc string    `xml:"content-desc,attr"`
	Clickable   string    `xml:"clickable,attr"`
	Enabled     string    `xml:"enabled,attr"`
	Selected    string    `xml:"selected,attr"`
	Checked     string    `xml:"checked,attr"`
	Bounds      string    `xml:"bounds,attr"`
	Children    []xmlNode `xml:"node"`
}

// ParseUIHierarchy parses a `uiautomator dump` XML payload into flattened UINodes.
func ParseUIHierarchy(rawXML string) ([]UINode, error) {
	idx := strings.Index(rawXML, "<hierarchy")
	if idx < 0 {
		return nil, fmt.Errorf("UIAutomator XML does not contain <hierarchy>")
	}
	trimmed := rawXML[idx:]
	var h xmlHierarchy
	if err := xml.Unmarshal([]byte(trimmed), &h); err != nil {
		return nil, fmt.Errorf("parse UIAutomator XML: %w", err)
	}
	var out []UINode
	var walk func(list []xmlNode)
	walk = func(list []xmlNode) {
		for _, n := range list {
			b, _ := ParseBounds(n.Bounds)
			out = append(out, UINode{
				Text:        strings.TrimSpace(n.Text),
				ResourceID:  strings.TrimSpace(n.ResourceID),
				Class:       strings.TrimSpace(n.Class),
				Package:     strings.TrimSpace(n.Package),
				ContentDesc: strings.TrimSpace(n.ContentDesc),
				Clickable:   n.Clickable == "true",
				Enabled:     n.Enabled != "false",
				Selected:    n.Selected == "true",
				Checked:     n.Checked == "true",
				Bounds:      b,
			})
			if len(n.Children) > 0 {
				walk(n.Children)
			}
		}
	}
	walk(h.Nodes)
	return out, nil
}

// LocalizedLabels returns the English and Simplified Chinese translations for
// every provided i18n key, deduplicated and non-empty.
func LocalizedLabels(keys ...string) []string {
	seen := map[string]bool{}
	var out []string
	for _, key := range keys {
		for _, loc := range []string{"en", "zh-Hans"} {
			val := strings.TrimSpace(i18n.Tp(loc, key, nil))
			if val == "" || val == key || seen[val] {
				continue
			}
			seen[val] = true
			out = append(out, val)
		}
	}
	return out
}

// LocalizedFormattedLabels formats key across English and Simplified Chinese
// using per-locale ICU arguments (supporting nested localized placeholders such
// as sort mode labels), deduplicated and non-empty.
func LocalizedFormattedLabels(key string, argsFn func(locale string) map[string]any) []string {
	seen := map[string]bool{}
	var out []string
	for _, loc := range []string{"en", "zh-Hans"} {
		var args map[string]any
		if argsFn != nil {
			args = argsFn(loc)
		}
		val := strings.TrimSpace(i18n.Tp(loc, key, args))
		if val == "" || val == key || seen[val] {
			continue
		}
		seen[val] = true
		out = append(out, val)
	}
	return out
}

// NodeQuery specifies how to locate a UINode in a UIAutomator snapshot.
type NodeQuery struct {
	ExactTexts       []string
	ContainsTexts    []string
	ExcludeTexts     []string
	ResourceIDs      []string
	Classes          []string
	ExcludeClasses   []string
	PreferClickable  bool
	RequireClickable bool
	RequireEnabled   bool
	MinTopY          int
	MaxBottomY       int
}

// FindNode returns the best matching UINode for query. Exact matches take
// priority over substring matches, and clickable matches win when preferred.
func FindNode(nodes []UINode, q NodeQuery) (UINode, bool) {
	bestScore := -1
	var best UINode

	for _, n := range nodes {
		if !n.Bounds.IsValid() {
			continue
		}
		if q.RequireClickable && !n.Clickable {
			continue
		}
		if q.RequireEnabled && !n.Enabled {
			continue
		}
		if q.MinTopY > 0 && n.Bounds.Top < q.MinTopY {
			continue
		}
		if q.MaxBottomY > 0 && n.Bounds.Bottom > q.MaxBottomY {
			continue
		}
		if matchesAnyClass(n.Class, q.ExcludeClasses) {
			continue
		}
		if len(q.Classes) > 0 && !matchesAnyClass(n.Class, q.Classes) {
			continue
		}
		if matchesAnyExcludedText(n, q.ExcludeTexts) {
			continue
		}
		score := matchNodeScore(n, q)
		if score < 0 {
			continue
		}
		if q.PreferClickable && n.Clickable {
			score += 20
		}
		if n.Enabled {
			score += 5
		}
		if score > bestScore {
			bestScore = score
			best = n
		}
	}
	return best, bestScore >= 0
}

func matchesAnyClass(className string, targets []string) bool {
	if className == "" || len(targets) == 0 {
		return false
	}
	for _, want := range targets {
		if want != "" && strings.EqualFold(className, want) {
			return true
		}
	}
	return false
}

func matchesAnyExcludedText(n UINode, excludes []string) bool {
	if len(excludes) == 0 {
		return false
	}
	lowText := strings.ToLower(n.Text)
	lowDesc := strings.ToLower(n.ContentDesc)
	for _, ex := range excludes {
		if ex == "" {
			continue
		}
		lowEx := strings.ToLower(ex)
		if strings.Contains(lowText, lowEx) || strings.Contains(lowDesc, lowEx) {
			return true
		}
	}
	return false
}

func matchNodeScore(n UINode, q NodeQuery) int {
	hasExplicitMatcher := len(q.ResourceIDs) > 0 || len(q.ExactTexts) > 0 || len(q.ContainsTexts) > 0
	for _, rid := range q.ResourceIDs {
		if rid != "" && (n.ResourceID == rid || strings.HasSuffix(n.ResourceID, ":id/"+rid)) {
			return 100
		}
	}
	for _, want := range q.ExactTexts {
		if want == "" {
			continue
		}
		if strings.EqualFold(n.Text, want) || strings.EqualFold(n.ContentDesc, want) {
			return 80
		}
	}
	for _, sub := range q.ContainsTexts {
		if sub == "" {
			continue
		}
		lowSub := strings.ToLower(sub)
		if strings.Contains(strings.ToLower(n.Text), lowSub) ||
			strings.Contains(strings.ToLower(n.ContentDesc), lowSub) {
			return 50
		}
	}
	if !hasExplicitMatcher && len(q.Classes) > 0 && matchesAnyClass(n.Class, q.Classes) {
		return 40
	}
	return -1
}

// VisibleLabels returns up to limit distinct non-empty labels for diagnostics.
func VisibleLabels(nodes []UINode, limit int) []string {
	if limit <= 0 {
		limit = 30
	}
	seen := map[string]bool{}
	var out []string
	for _, n := range nodes {
		label := n.Text
		if label == "" {
			label = n.ContentDesc
		}
		if label == "" || seen[label] {
			continue
		}
		seen[label] = true
		out = append(out, label)
		if len(out) >= limit {
			break
		}
	}
	return out
}

// HasVisibleContent reports whether nodes contains at least one on-screen node
// with non-empty text or accessibility content description. Android UIAutomator
// dumps taken mid-transition (for example while an Activity or Overlay swaps)
// or on an empty launcher window often contain only unnamed container views.
func HasVisibleContent(nodes []UINode) bool {
	for _, n := range nodes {
		if !n.Bounds.IsValid() {
			continue
		}
		if n.Text != "" || n.ContentDesc != "" {
			return true
		}
	}
	return false
}

// HasPackage reports whether any node in nodes belongs to the specified Android package.
func HasPackage(nodes []UINode, pkg string) bool {
	pkg = strings.TrimSpace(pkg)
	if pkg == "" {
		return false
	}
	for _, n := range nodes {
		if n.Package == pkg {
			return true
		}
	}
	return false
}

// VisiblePackages returns up to limit distinct non-empty Android package names
// present in nodes for foreground-window and timeout diagnostics.
func VisiblePackages(nodes []UINode, limit int) []string {
	if limit <= 0 {
		limit = 10
	}
	seen := map[string]bool{}
	var out []string
	for _, n := range nodes {
		if n.Package == "" || seen[n.Package] {
			continue
		}
		seen[n.Package] = true
		out = append(out, n.Package)
		if len(out) >= limit {
			break
		}
	}
	return out
}

// IsPermissionDialogVisible reports whether Android's runtime permission
// controller dialog is currently foregrounded.
func IsPermissionDialogVisible(nodes []UINode) bool {
	for _, n := range nodes {
		if strings.Contains(n.Package, "permissioncontroller") ||
			strings.Contains(n.Package, "packageinstaller") {
			return true
		}
		if strings.Contains(n.ResourceID, "permission_allow") ||
			strings.Contains(n.ResourceID, "permission_deny") {
			return true
		}
	}
	return false
}

// FindPermissionDenyButton locates the Deny / Don't allow button in an Android
// system runtime permission dialog.
func FindPermissionDenyButton(nodes []UINode) (UINode, bool) {
	return FindNode(nodes, NodeQuery{
		ResourceIDs: []string{
			"permission_deny_button",
			"permission_deny_and_dont_ask_again_button",
		},
		ContainsTexts:   []string{"Don't allow", "Don\u2019t allow", "Deny"},
		PreferClickable: true,
	})
}

// IsANRDialogVisible reports whether Android's "Application Not Responding"
// system dialog is currently foregrounded.
func IsANRDialogVisible(nodes []UINode) bool {
	for _, n := range nodes {
		if strings.Contains(n.ResourceID, "aerr_close") ||
			strings.Contains(n.ResourceID, "aerr_wait") {
			return true
		}
		lowText := strings.ToLower(n.Text)
		if strings.Contains(lowText, "isn't responding") ||
			strings.Contains(lowText, "isn\u2019t responding") ||
			strings.Contains(lowText, "not responding") {
			return true
		}
	}
	return false
}

// FindPermissionAllowButton locates the Allow / While using the app button in
// an Android system runtime permission dialog.
func FindPermissionAllowButton(nodes []UINode) (UINode, bool) {
	return FindNode(nodes, NodeQuery{
		ResourceIDs: []string{
			"permission_allow_foreground_only_button",
			"permission_allow_one_time_button",
			"permission_allow_button",
		},
		ContainsTexts:   []string{"While using the app", "Allow"},
		PreferClickable: true,
	})
}

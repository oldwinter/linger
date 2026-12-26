// Package htmltext shares visibility rules for plain-text HTML extraction.
package htmltext

import (
	"regexp"
	"strings"

	"golang.org/x/net/html"
)

// A semicolon inside a CSS comment or quoted value is not a declaration boundary.
// Only comments and escaped line breaks can continue across CSS lines.
var styleLiteral = regexp.MustCompile(`(?s:/\*.*?(?:\*/|$))|"(?:\\(?s:\r\n|.)|[^"\\\r\n\f])*(?:"|[\r\n\f]|$)|'(?:\\(?s:\r\n|.)|[^'\\\r\n\f])*(?:'|[\r\n\f]|$)`)

// Hidden reports explicit hiding on an element without evaluating stylesheets.
func Hidden(node *html.Node) bool {
	for _, attr := range node.Attr {
		if attr.Key == "hidden" || (attr.Key == "style" && hidesText(attr.Val)) {
			return true
		}
	}
	return false
}

type inlineVisibility struct {
	hidden, important bool
}

// Within one style attribute, the last declaration of equal priority wins.
func (v *inlineVisibility) set(hidden, important bool) {
	if important || !v.important {
		v.hidden, v.important = hidden, important
	}
}

func hidesText(style string) bool {
	style = styleLiteral.ReplaceAllStringFunc(style, func(token string) string {
		if token[0] == '/' {
			// Separate tokens so no/**/ne cannot become the keyword none.
			return " "
		}
		return `""`
	})
	var display, visibility, msoHide inlineVisibility
	for declaration := range strings.SplitSeq(strings.ToLower(style), ";") {
		name, value, ok := strings.Cut(declaration, ":")
		if !ok {
			continue
		}
		value, priority, important := strings.Cut(value, "!")
		if important && strings.TrimSpace(priority) != "important" {
			continue
		}
		value = strings.TrimSpace(value)
		// Ignore unsupported values rather than clearing an explicit hide.
		switch strings.TrimSpace(name) {
		case "display":
			switch value {
			case "none", "block", "inline", "inline-block", "contents", "flow", "flow-root", "list-item",
				"flex", "inline-flex", "grid", "inline-grid", "table", "inline-table",
				"table-row", "table-cell", "table-caption", "table-column", "table-column-group",
				"table-row-group", "table-header-group", "table-footer-group", "ruby",
				"initial", "inherit", "unset", "revert", "revert-layer":
				display.set(value == "none", important)
			}
		case "visibility":
			switch value {
			case "hidden", "visible", "initial", "inherit", "unset", "revert", "revert-layer":
				visibility.set(value == "hidden", important)
			}
		case "mso-hide":
			if value == "all" || value == "none" {
				msoHide.set(value == "all", important)
			}
		}
	}
	return display.hidden || visibility.hidden || msoHide.hidden
}

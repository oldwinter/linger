// Package htmltext shares visibility rules for plain-text HTML extraction.
package htmltext

import (
	"golang.org/x/net/html"
)

// VisibilityRule describes an element's declared CSS visibility state.
type VisibilityRule uint8

const (
	// VisibilityInherit inherits visibility from the parent element.
	VisibilityInherit VisibilityRule = iota
	// VisibilityVisible explicitly makes the element's text visible, overriding
	// an inherited visibility: hidden or visibility: collapse from an ancestor.
	VisibilityVisible
	// VisibilityHidden hides the element's own text via visibility: hidden or
	// visibility: collapse while allowing descendants to override it.
	VisibilityHidden
)

// ElementVisibility describes how an element's own attributes and inline style
// affect plain-text extraction without evaluating stylesheets.
type ElementVisibility struct {
	// SkipSubtree reports whether the element and its entire subtree are hidden
	// regardless of descendant styles (hidden attribute, display: none, or
	// mso-hide: all).
	SkipSubtree bool
	// Visibility reports the element's inheritable CSS visibility declaration.
	Visibility VisibilityRule
}

// EffectiveHidden reports whether text directly inside this element is hidden
// given the inherited visibility state from its parent.
func (v ElementVisibility) EffectiveHidden(inheritedHidden bool) bool {
	if v.SkipSubtree {
		return true
	}
	switch v.Visibility {
	case VisibilityVisible:
		return false
	case VisibilityHidden:
		return true
	default:
		return inheritedHidden
	}
}

// Inspect reports the subtree-pruning and inheritable visibility rules declared
// directly on node without evaluating stylesheets.
func Inspect(node *html.Node) ElementVisibility {
	if node == nil || node.Type != html.ElementNode {
		return ElementVisibility{}
	}
	var vis ElementVisibility
	seenStyle := false
	for _, attr := range node.Attr {
		if attr.Namespace != "" {
			continue
		}
		if attr.Key == "hidden" {
			return ElementVisibility{SkipSubtree: true}
		}
		if attr.Key == "style" && !seenStyle {
			seenStyle = true
			vis = inspectStyle(attr.Val)
			if vis.SkipSubtree {
				return vis
			}
		}
	}
	return vis
}

// Hidden reports whether node itself explicitly hides text without considering
// inherited visibility or descendant overrides. Callers walking a DOM tree
// should use Inspect so visibility: visible descendants of a visibility: hidden
// or visibility: collapse ancestor remain visible.
func Hidden(node *html.Node) bool {
	vis := Inspect(node)
	return vis.SkipSubtree || vis.Visibility == VisibilityHidden
}

type inlineDecl[T any] struct {
	value     T
	important bool
}

// Within one style attribute, the last declaration of equal priority wins.
func (d *inlineDecl[T]) set(value T, important bool) {
	if important || !d.important {
		d.value, d.important = value, important
	}
}

// CSS keywords are ASCII case-insensitive; non-ASCII runes must not fold to ASCII.
func lowerASCII(s string) string {
	for i := range len(s) {
		if c := s[i]; c >= 'A' && c <= 'Z' {
			b := []byte(s)
			for j := i; j < len(b); j++ {
				if b[j] >= 'A' && b[j] <= 'Z' {
					b[j] += 'a' - 'A'
				}
			}
			return string(b)
		}
	}
	return s
}

func inspectStyle(style string) ElementVisibility {
	var display, msoHide inlineDecl[bool]
	var visibility inlineDecl[VisibilityRule]
	scanner := cssScanner{src: style}
	for {
		tok := scanner.next()
		if tok.kind == cssTokenEOF {
			break
		}
		if tok.kind == cssTokenSemicolon {
			continue
		}
		if tok.kind != cssTokenIdent {
			scanner.skipToSemicolon()
			continue
		}
		name := lowerASCII(tok.value)
		if name != "display" && name != "visibility" && name != "mso-hide" {
			scanner.skipToSemicolon()
			continue
		}
		colon := scanner.next()
		if colon.kind != cssTokenColon {
			if colon.kind != cssTokenSemicolon && colon.kind != cssTokenEOF {
				scanner.skipToSemicolon()
			}
			continue
		}
		first := scanner.next()
		if first.kind == cssTokenEOF || first.kind == cssTokenSemicolon {
			continue
		}
		if first.kind != cssTokenIdent {
			scanner.skipToSemicolon()
			continue
		}
		important := false
		second := scanner.next()
		switch second.kind {
		case cssTokenEOF, cssTokenSemicolon:
		case cssTokenBang:
			third := scanner.next()
			if third.kind != cssTokenIdent || lowerASCII(third.value) != "important" {
				if third.kind != cssTokenEOF && third.kind != cssTokenSemicolon {
					scanner.skipToSemicolon()
				}
				continue
			}
			fourth := scanner.next()
			if fourth.kind != cssTokenEOF && fourth.kind != cssTokenSemicolon {
				scanner.skipToSemicolon()
				continue
			}
			important = true
		default:
			scanner.skipToSemicolon()
			continue
		}
		value := lowerASCII(first.value)
		// Ignore unsupported values rather than clearing an explicit hide.
		switch name {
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
			case "hidden", "collapse":
				visibility.set(VisibilityHidden, important)
			case "visible", "initial":
				visibility.set(VisibilityVisible, important)
			case "inherit", "unset", "revert", "revert-layer":
				visibility.set(VisibilityInherit, important)
			}
		case "mso-hide":
			if value == "all" || value == "none" {
				msoHide.set(value == "all", important)
			}
		}
	}
	if display.value || msoHide.value {
		return ElementVisibility{SkipSubtree: true}
	}
	return ElementVisibility{Visibility: visibility.value}
}

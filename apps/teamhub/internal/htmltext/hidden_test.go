package htmltext

import (
	"testing"

	"golang.org/x/net/html"
)

func elementWithAttrs(attrs ...html.Attribute) *html.Node {
	return &html.Node{
		Type: html.ElementNode,
		Data: "div",
		Attr: attrs,
	}
}

func elementWithStyle(style string) *html.Node {
	return elementWithAttrs(html.Attribute{Key: "style", Val: style})
}

func TestInspectSubtreeAndInheritableVisibility(t *testing.T) {
	tests := []struct {
		name        string
		node        *html.Node
		want        ElementVisibility
		wantHidden  bool
		effFromShow bool
		effFromHide bool
	}{
		{
			name:        "nil node inherits",
			node:        nil,
			want:        ElementVisibility{SkipSubtree: false, Visibility: VisibilityInherit},
			wantHidden:  false,
			effFromShow: false,
			effFromHide: true,
		},
		{
			name:        "document node inherits",
			node:        &html.Node{Type: html.DocumentNode},
			want:        ElementVisibility{SkipSubtree: false, Visibility: VisibilityInherit},
			wantHidden:  false,
			effFromShow: false,
			effFromHide: true,
		},
		{
			name:        "plain element inherits",
			node:        elementWithAttrs(),
			want:        ElementVisibility{SkipSubtree: false, Visibility: VisibilityInherit},
			wantHidden:  false,
			effFromShow: false,
			effFromHide: true,
		},
		{
			name:        "hidden attribute prunes subtree even before display override",
			node:        elementWithAttrs(html.Attribute{Key: "hidden"}, html.Attribute{Key: "style", Val: "display:block!important;visibility:visible!important"}),
			want:        ElementVisibility{SkipSubtree: true},
			wantHidden:  true,
			effFromShow: true,
			effFromHide: true,
		},
		{
			name:        "hidden attribute prunes subtree even after style attribute",
			node:        elementWithAttrs(html.Attribute{Key: "style", Val: "visibility:visible"}, html.Attribute{Key: "hidden"}),
			want:        ElementVisibility{SkipSubtree: true},
			wantHidden:  true,
			effFromShow: true,
			effFromHide: true,
		},
		{
			name:        "namespaced hidden attribute is ignored",
			node:        elementWithAttrs(html.Attribute{Namespace: "xml", Key: "hidden"}),
			want:        ElementVisibility{SkipSubtree: false, Visibility: VisibilityInherit},
			wantHidden:  false,
			effFromShow: false,
			effFromHide: true,
		},
		{
			name:        "display none prunes subtree even with visibility visible",
			node:        elementWithStyle("display:none;visibility:visible"),
			want:        ElementVisibility{SkipSubtree: true},
			wantHidden:  true,
			effFromShow: true,
			effFromHide: true,
		},
		{
			name:        "mso-hide all prunes subtree even with visibility visible",
			node:        elementWithStyle("mso-hide:all;visibility:visible"),
			want:        ElementVisibility{SkipSubtree: true},
			wantHidden:  true,
			effFromShow: true,
			effFromHide: true,
		},
		{
			name:        "visibility hidden is inheritable and does not prune subtree",
			node:        elementWithStyle("visibility: hidden"),
			want:        ElementVisibility{SkipSubtree: false, Visibility: VisibilityHidden},
			wantHidden:  true,
			effFromShow: true,
			effFromHide: true,
		},
		{
			name:        "visibility collapse is inheritable and does not prune subtree",
			node:        elementWithStyle("VISIBILITY: collapse"),
			want:        ElementVisibility{SkipSubtree: false, Visibility: VisibilityHidden},
			wantHidden:  true,
			effFromShow: true,
			effFromHide: true,
		},
		{
			name:        "visibility collapse overridden by visibility visible",
			node:        elementWithStyle("visibility: collapse; visibility: visible"),
			want:        ElementVisibility{SkipSubtree: false, Visibility: VisibilityVisible},
			wantHidden:  false,
			effFromShow: false,
			effFromHide: false,
		},
		{
			name:        "visibility collapse important beats later non-important visible",
			node:        elementWithStyle("visibility: collapse !important; visibility: visible"),
			want:        ElementVisibility{SkipSubtree: false, Visibility: VisibilityHidden},
			wantHidden:  true,
			effFromShow: true,
			effFromHide: true,
		},
		{
			name:        "visibility collapse important overridden by visible important",
			node:        elementWithStyle("visibility: collapse !important; visibility: visible !important"),
			want:        ElementVisibility{SkipSubtree: false, Visibility: VisibilityVisible},
			wantHidden:  false,
			effFromShow: false,
			effFromHide: false,
		},
		{
			name:        "visibility visible important beats later non-important collapse",
			node:        elementWithStyle("visibility: visible !important; visibility: collapse"),
			want:        ElementVisibility{SkipSubtree: false, Visibility: VisibilityVisible},
			wantHidden:  false,
			effFromShow: false,
			effFromHide: false,
		},
		{
			name:        "visibility collapse ignores invalid follow-up",
			node:        elementWithStyle("visibility: collapse; visibility: bogus"),
			want:        ElementVisibility{SkipSubtree: false, Visibility: VisibilityHidden},
			wantHidden:  true,
			effFromShow: true,
			effFromHide: true,
		},
		{
			name:        "visibility collapse with comments and important",
			node:        elementWithStyle("/* a */ visibility /* b */ : /* c */ collapse ! /* d */ important"),
			want:        ElementVisibility{SkipSubtree: false, Visibility: VisibilityHidden},
			wantHidden:  true,
			effFromShow: true,
			effFromHide: true,
		},
		{
			name:        "comment splitting collapse keyword does not hide",
			node:        elementWithStyle("visibility: col/**/lapse"),
			want:        ElementVisibility{SkipSubtree: false, Visibility: VisibilityInherit},
			wantHidden:  false,
			effFromShow: false,
			effFromHide: true,
		},
		{
			name:        "visibility initial resets to visible",
			node:        elementWithStyle("visibility: initial"),
			want:        ElementVisibility{SkipSubtree: false, Visibility: VisibilityVisible},
			wantHidden:  false,
			effFromShow: false,
			effFromHide: false,
		},
		{
			name:        "visibility inherit preserves parent state",
			node:        elementWithStyle("visibility: inherit"),
			want:        ElementVisibility{SkipSubtree: false, Visibility: VisibilityInherit},
			wantHidden:  false,
			effFromShow: false,
			effFromHide: true,
		},
		{
			name:        "visibility unset preserves parent state",
			node:        elementWithStyle("visibility: unset"),
			want:        ElementVisibility{SkipSubtree: false, Visibility: VisibilityInherit},
			wantHidden:  false,
			effFromShow: false,
			effFromHide: true,
		},
		{
			name:        "visibility revert preserves parent state",
			node:        elementWithStyle("visibility: revert"),
			want:        ElementVisibility{SkipSubtree: false, Visibility: VisibilityInherit},
			wantHidden:  false,
			effFromShow: false,
			effFromHide: true,
		},
		{
			name:        "visibility revert-layer preserves parent state",
			node:        elementWithStyle("visibility: revert-layer"),
			want:        ElementVisibility{SkipSubtree: false, Visibility: VisibilityInherit},
			wantHidden:  false,
			effFromShow: false,
			effFromHide: true,
		},
		{
			name:        "visibility visible then inherit restores inheritance",
			node:        elementWithStyle("visibility: visible; visibility: inherit"),
			want:        ElementVisibility{SkipSubtree: false, Visibility: VisibilityInherit},
			wantHidden:  false,
			effFromShow: false,
			effFromHide: true,
		},
		{
			name:        "display none cleared by display block keeps visibility hidden inheritable",
			node:        elementWithStyle("display: none; visibility: hidden; display: block"),
			want:        ElementVisibility{SkipSubtree: false, Visibility: VisibilityHidden},
			wantHidden:  true,
			effFromShow: true,
			effFromHide: true,
		},
		{
			name:        "duplicate style attribute keeps first per HTML5",
			node:        elementWithAttrs(html.Attribute{Key: "style", Val: "visibility:collapse"}, html.Attribute{Key: "style", Val: "visibility:visible"}),
			want:        ElementVisibility{SkipSubtree: false, Visibility: VisibilityHidden},
			wantHidden:  true,
			effFromShow: true,
			effFromHide: true,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got := Inspect(tc.node)
			if got != tc.want {
				t.Fatalf("Inspect() = %+v, want %+v", got, tc.want)
			}
			if h := Hidden(tc.node); h != tc.wantHidden {
				t.Fatalf("Hidden() = %v, want %v", h, tc.wantHidden)
			}
			if eff := got.EffectiveHidden(false); eff != tc.effFromShow {
				t.Fatalf("EffectiveHidden(false) = %v, want %v", eff, tc.effFromShow)
			}
			if eff := got.EffectiveHidden(true); eff != tc.effFromHide {
				t.Fatalf("EffectiveHidden(true) = %v, want %v", eff, tc.effFromHide)
			}
		})
	}
}

func TestInspectUsesStrictCSSWhitespaceAndASCIICaseFolding(t *testing.T) {
	tests := []struct {
		name  string
		style string
		want  ElementVisibility
	}{
		{
			name:  "leading NBSP prevents display block override",
			style: "display:none;display:\u00a0block",
			want:  ElementVisibility{SkipSubtree: true},
		},
		{
			name:  "trailing NBSP prevents display block override",
			style: "display:none;display:block\u00a0",
			want:  ElementVisibility{SkipSubtree: true},
		},
		{
			name:  "NBSP before property name prevents display block override",
			style: "display:none;\u00a0display:block",
			want:  ElementVisibility{SkipSubtree: true},
		},
		{
			name:  "NBSP in important priority prevents override",
			style: "display:none !important;display:block !\u00a0important",
			want:  ElementVisibility{SkipSubtree: true},
		},
		{
			name:  "vertical tab is not CSS whitespace",
			style: "display:none;display:\vblock",
			want:  ElementVisibility{SkipSubtree: true},
		},
		{
			name:  "leading NBSP prevents visibility visible override",
			style: "visibility:hidden;visibility:\u00a0visible",
			want:  ElementVisibility{Visibility: VisibilityHidden},
		},
		{
			name:  "NBSP in important priority prevents visibility collapse override",
			style: "visibility:collapse !important;visibility:visible !\u00a0important",
			want:  ElementVisibility{Visibility: VisibilityHidden},
		},
		{
			name:  "unicode Kelvin sign does not fold to ASCII k",
			style: "display:none;display:bloc\u212a",
			want:  ElementVisibility{SkipSubtree: true},
		},
		{
			name:  "valid ASCII CSS whitespace characters are trimmed",
			style: " \t\n\r\fdisplay\t\n\r\f:\t\n\r\fnone\t\n\r\f!\t\n\r\fimportant \t\n\r\f",
			want:  ElementVisibility{SkipSubtree: true},
		},
		{
			name:  "valid ASCII CSS whitespace allows visibility override",
			style: "visibility:collapse; \t\n\r\fvisibility\t\n\r\f:\t\n\r\fvisible\t\n\r\f",
			want:  ElementVisibility{Visibility: VisibilityVisible},
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if got := Inspect(elementWithStyle(tc.style)); got != tc.want {
				t.Fatalf("Inspect(%q) = %+v, want %+v", tc.style, got, tc.want)
			}
		})
	}
}

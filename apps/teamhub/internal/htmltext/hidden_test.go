package htmltext

import (
	"strings"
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

func TestInspectBlocksSemicolonsInParenthesesURLsAndBlocks(t *testing.T) {
	tests := []struct {
		name  string
		style string
		want  ElementVisibility
	}{
		{
			name:  "semicolon inside unquoted url data URI does not split declaration",
			style: "display:none;background:url(data:image/gif;display:block;x)",
			want:  ElementVisibility{SkipSubtree: true},
		},
		{
			name:  "semicolon inside uppercase URL function does not split declaration",
			style: "display:none;background:URL(data:image/gif;display:block;x)",
			want:  ElementVisibility{SkipSubtree: true},
		},
		{
			name:  "semicolon inside hex-escaped url function does not split declaration",
			style: `display:none;background:\75 rl(data:image/gif;display:block;x)`,
			want:  ElementVisibility{SkipSubtree: true},
		},
		{
			name:  "semicolon and closing paren inside quoted url does not split declaration",
			style: `display:none;background:url("data:image/gif;);display:block;x")`,
			want:  ElementVisibility{SkipSubtree: true},
		},
		{
			name:  "escaped closing paren inside unquoted url does not close url",
			style: `display:none;background:url(data:image/gif;x\);display:block;x)`,
			want:  ElementVisibility{SkipSubtree: true},
		},
		{
			name:  "unclosed url fails safe without splitting later text",
			style: "display:none;background:url(data:image/gif;display:block",
			want:  ElementVisibility{SkipSubtree: true},
		},
		{
			name:  "semicolon inside parenthesized custom property does not split declaration",
			style: "display:none;--x:(a;display:block;b)",
			want:  ElementVisibility{SkipSubtree: true},
		},
		{
			name:  "semicolon inside bracket block does not split declaration",
			style: "display:none;--x:[a;display:block;b]",
			want:  ElementVisibility{SkipSubtree: true},
		},
		{
			name:  "semicolon inside brace block does not split declaration",
			style: "display:none;--x:{a;display:block;b}",
			want:  ElementVisibility{SkipSubtree: true},
		},
		{
			name:  "semicolon inside nested mixed blocks does not split declaration",
			style: "display:none;--x:((a;[b;{c;display:block;}]))",
			want:  ElementVisibility{SkipSubtree: true},
		},
		{
			name:  "mismatched closing delimiter inside nested block stays inside block",
			style: "display:none;--x:([a);display:block",
			want:  ElementVisibility{SkipSubtree: true},
		},
		{
			name:  "unclosed parenthesis fails safe without splitting",
			style: "display:none;--x:(a;display:block",
			want:  ElementVisibility{SkipSubtree: true},
		},
		{
			name:  "closing paren inside comment does not close outer paren block",
			style: "display:none;--x:(a /* ) */ ;display:block;b)",
			want:  ElementVisibility{SkipSubtree: true},
		},
		{
			name:  "escaped closing paren does not close outer paren block",
			style: `display:none;--x:(a \) ;display:block;b)`,
			want:  ElementVisibility{SkipSubtree: true},
		},
		{
			name:  "malformed display without colon does not swallow next declaration",
			style: "display;display:none",
			want:  ElementVisibility{SkipSubtree: true},
		},
		{
			name:  "malformed display with too many tokens does not swallow next declaration",
			style: "display:a b c d;display:none",
			want:  ElementVisibility{SkipSubtree: true},
		},
		{
			name:  "malformed display with bare bang does not swallow next declaration",
			style: "display:none !;display:none",
			want:  ElementVisibility{SkipSubtree: true},
		},
		{
			name:  "malformed display with bogus priority does not swallow next declaration",
			style: "display:none !bogus;display:none",
			want:  ElementVisibility{SkipSubtree: true},
		},
		{
			name:  "malformed display with extra token after important does not swallow next declaration",
			style: "display:none !important extra;display:none",
			want:  ElementVisibility{SkipSubtree: true},
		},
		{
			name:  "malformed display with leading bang does not swallow next declaration",
			style: "display:!important;display:none",
			want:  ElementVisibility{SkipSubtree: true},
		},
		{
			name:  "escaped semicolon does not split declaration",
			style: `display:none;color:red\;display:block`,
			want:  ElementVisibility{SkipSubtree: true},
		},
		{
			name:  "function value does not match display block keyword",
			style: "display:none;display:block(x)",
			want:  ElementVisibility{SkipSubtree: true},
		},
		{
			name:  "semicolon inside parens does not clear visibility hidden",
			style: "visibility:hidden;--x:(a;visibility:visible;b)",
			want:  ElementVisibility{Visibility: VisibilityHidden},
		},
		{
			name:  "valid override after closed url is honored",
			style: "display:none;background:url(data:image/gif;display:block;x);display:block",
			want:  ElementVisibility{},
		},
		{
			name:  "valid override after closed paren block is honored",
			style: "display:none;--x:(a;display:block;b);display:block",
			want:  ElementVisibility{},
		},
		{
			name:  "bad unquoted url terminates at first closing paren per CSS Syntax 3",
			style: `display:none;background:url(a"b);display:block`,
			want:  ElementVisibility{},
		},
		{
			name:  "deeply nested unclosed parens fail safe in linear time",
			style: "display:none;--x:" + strings.Repeat("(", 10000) + ";display:block",
			want:  ElementVisibility{SkipSubtree: true},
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

func TestInspectDecodesCSSEscapes(t *testing.T) {
	tests := []struct {
		name  string
		style string
		want  ElementVisibility
	}{
		{
			name:  "hex escape in display value",
			style: `display:\6e one`,
			want:  ElementVisibility{SkipSubtree: true},
		},
		{
			name:  "hex escape in display property name",
			style: `dis\70 lay:none`,
			want:  ElementVisibility{SkipSubtree: true},
		},
		{
			name:  "six-digit uppercase hex escape without trailing space",
			style: `display:\00006Eone`,
			want:  ElementVisibility{SkipSubtree: true},
		},
		{
			name:  "six-digit uppercase hex escape consumes single trailing space",
			style: `display:\00006E one`,
			want:  ElementVisibility{SkipSubtree: true},
		},
		{
			name:  "six-digit hex escape leaves second space as token separator",
			style: `display:\00006E  one`,
			want:  ElementVisibility{},
		},
		{
			name:  "adjacent hex escapes decode full keyword",
			style: `display:\6e\6f\6e\65`,
			want:  ElementVisibility{SkipSubtree: true},
		},
		{
			name:  "hex escape consumes CRLF as single trailing whitespace",
			style: "display:\\6e\r\none",
			want:  ElementVisibility{SkipSubtree: true},
		},
		{
			name:  "hex escapes in property name value and important priority",
			style: `\64 isplay:\6e one !\69 mportant; display:block`,
			want:  ElementVisibility{SkipSubtree: true},
		},
		{
			name:  "hex-escaped display block override is honored",
			style: `display:none; display:\62 lock`,
			want:  ElementVisibility{},
		},
		{
			name:  "hex escape in visibility hidden",
			style: `visibility:\68 idden`,
			want:  ElementVisibility{Visibility: VisibilityHidden},
		},
		{
			name:  "hex escape in visibility collapse",
			style: `visibility:\63 ollapse`,
			want:  ElementVisibility{Visibility: VisibilityHidden},
		},
		{
			name:  "hex escape in visibility visible override",
			style: `vis\69 bility:\68 idden; visibility:\76 isible`,
			want:  ElementVisibility{Visibility: VisibilityVisible},
		},
		{
			name:  "hex escape in mso-hide all",
			style: `mso-\68 ide:\61 ll`,
			want:  ElementVisibility{SkipSubtree: true},
		},
		{
			name:  "escaped hyphen in property name",
			style: `mso\-hide:all`,
			want:  ElementVisibility{SkipSubtree: true},
		},
		{
			name:  "escaped non-hex characters and hex e in none",
			style: `display:\n\o\n\65`,
			want:  ElementVisibility{SkipSubtree: true},
		},
		{
			name:  "comment before keyword does not break display none",
			style: `display:/*x*/none`,
			want:  ElementVisibility{SkipSubtree: true},
		},
		{
			name:  "comment inside keyword splits tokens",
			style: `display:no/*x*/ne`,
			want:  ElementVisibility{},
		},
		{
			name:  "escaped colon is part of ident rather than declaration separator",
			style: `display\:none`,
			want:  ElementVisibility{},
		},
		{
			name:  "escaped exclamation mark does not make declaration important",
			style: `display:none \!important; display:block`,
			want:  ElementVisibility{},
		},
		{
			name:  "zero hex escape decodes to replacement character",
			style: `display:\0 none`,
			want:  ElementVisibility{},
		},
		{
			name:  "out-of-range hex escape decodes to replacement character",
			style: `display:\110000 none`,
			want:  ElementVisibility{},
		},
		{
			name:  "surrogate hex escape decodes to replacement character",
			style: `display:\d800 none`,
			want:  ElementVisibility{},
		},
		{
			name:  "trailing backslash at EOF decodes to replacement character",
			style: `display:none\`,
			want:  ElementVisibility{},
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

func TestInspectMalformedAndInvalidUTF8StylesNeverPanic(t *testing.T) {
	inputs := []string{
		"",
		`\`,
		`\\`,
		`/*`,
		`"`,
		`'`,
		`(`,
		`[`,
		`{`,
		`url(`,
		`url("`,
		"url(\x00",
		"display:none;content:\"\xff\xfe;display:block",
		"display:none;background:url(\xff\xfe;display:block)",
		"display:\\\xff\xfe;display:none",
		"display:none;background:url(a\\\n;display:block",
		"display:none;background:url(a b;display:block",
	}
	for _, style := range inputs {
		_ = Inspect(elementWithStyle(style))
	}
}

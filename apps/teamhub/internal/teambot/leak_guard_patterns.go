package teambot

import (
	"regexp"
	"regexp/syntax"
)

// Compile the mixed-gap form once per validated rule, alongside the original
// in the bounded rule cache. RE2 decides at each gap whether it separates words
// or interrupts a word, without enumerating combinations of candidate strings.
type guardPattern struct {
	*regexp.Regexp
	mixed *regexp.Regexp
}

func newGuardPattern(re *regexp.Regexp) guardPattern {
	p := guardPattern{Regexp: re}
	if re == nil {
		return p
	}
	tree, err := syntax.Parse(re.String(), syntax.Perl)
	if err != nil {
		return p
	}
	marker := &syntax.Regexp{Op: syntax.OpLiteral, Rune: []rune{guardGap}}
	skip := &syntax.Regexp{Op: syntax.OpStar, Sub: []*syntax.Regexp{marker}}
	hasSpace := false
	atom := func(r *syntax.Regexp, acceptsSpace bool) *syntax.Regexp {
		if acceptsSpace {
			hasSpace = true
			r = &syntax.Regexp{Op: syntax.OpAlternate, Sub: []*syntax.Regexp{r, marker}}
		}
		return &syntax.Regexp{Op: syntax.OpConcat, Sub: []*syntax.Regexp{skip, r}}
	}
	var rewrite func(*syntax.Regexp) *syntax.Regexp
	rewrite = func(r *syntax.Regexp) *syntax.Regexp {
		switch r.Op {
		case syntax.OpLiteral:
			seq := &syntax.Regexp{Op: syntax.OpConcat}
			for _, ch := range r.Rune {
				letter := &syntax.Regexp{Op: syntax.OpLiteral, Flags: r.Flags, Rune: []rune{ch}}
				seq.Sub = append(seq.Sub, atom(letter, ch == ' '))
			}
			return seq
		case syntax.OpCharClass:
			for i := 0; i < len(r.Rune); i += 2 {
				if r.Rune[i] <= ' ' && ' ' <= r.Rune[i+1] {
					return atom(r, true)
				}
			}
			return atom(r, false)
		case syntax.OpAnyChar, syntax.OpAnyCharNotNL:
			return atom(r, true)
		default:
			for i, sub := range r.Sub {
				r.Sub[i] = rewrite(sub)
			}
			return r
		}
	}
	tree = rewrite(tree)
	if hasSpace {
		// Preserve the original and both uniform views if the expanded
		// expression exceeds the regexp compiler's size budget.
		p.mixed, _ = regexp.Compile(tree.String())
	}
	return p
}

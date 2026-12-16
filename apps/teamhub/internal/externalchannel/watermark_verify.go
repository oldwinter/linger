package externalchannel

import (
	"bytes"
	"html"
	"strings"

	xnethtml "golang.org/x/net/html"
)

// parseHTMLTagAttrs scans attribute name/value pairs from the attribute tail of
// an HTML start tag (bytes between the end of the tag name and the closing '>').
func parseHTMLTagAttrs(attrSlice string) map[string]string {
	var attrs map[string]string
	n := len(attrSlice)
	i := 0
	for i < n {
		for i < n && (isHTMLWhitespace(attrSlice[i]) || attrSlice[i] == '/' || attrSlice[i] == '>') {
			i++
		}
		if i >= n {
			break
		}
		nameStart := i
		for i < n && !isHTMLWhitespace(attrSlice[i]) && attrSlice[i] != '=' && attrSlice[i] != '/' && attrSlice[i] != '>' {
			i++
		}
		name := asciiLowerTagName(attrSlice[nameStart:i])
		for i < n && isHTMLWhitespace(attrSlice[i]) {
			i++
		}
		val := ""
		if i < n && attrSlice[i] == '=' {
			i++
			for i < n && isHTMLWhitespace(attrSlice[i]) {
				i++
			}
			if i < n && (attrSlice[i] == '"' || attrSlice[i] == '\'') {
				q := attrSlice[i]
				i++
				valStart := i
				for i < n && attrSlice[i] != q {
					i++
				}
				val = attrSlice[valStart:i]
				if i < n {
					i++
				}
			} else {
				valStart := i
				for i < n && !isHTMLWhitespace(attrSlice[i]) && attrSlice[i] != '>' {
					i++
				}
				val = attrSlice[valStart:i]
			}
		}
		if name != "" {
			if attrs == nil {
				attrs = make(map[string]string)
			}
			if _, exists := attrs[name]; !exists {
				attrs[name] = html.UnescapeString(val)
			}
		}
	}
	return attrs
}

// hasMathMLHTMLIntegrationEncoding reports whether a MathML <annotation-xml>
// start tag carries an encoding attribute matching "text/html" or
// "application/xhtml+xml" ASCII case-insensitively (WHATWG 13.2.6.5).
func hasMathMLHTMLIntegrationEncoding(attrSlice string) bool {
	attrs := parseHTMLTagAttrs(attrSlice)
	enc := strings.TrimSpace(attrs["encoding"])
	return strings.EqualFold(enc, "text/html") || strings.EqualFold(enc, "application/xhtml+xml")
}

// hasFontBreakoutAttr reports whether a foreign <font> start tag carries color,
// face, or size attributes that trigger WHATWG 13.2.6.5 breakout back to HTML.
func hasFontBreakoutAttr(attrSlice string) bool {
	attrs := parseHTMLTagAttrs(attrSlice)
	if len(attrs) == 0 {
		return false
	}
	_, hasColor := attrs["color"]
	_, hasFace := attrs["face"]
	_, hasSize := attrs["size"]
	return hasColor || hasFace || hasSize
}

func parseHTMLWithScripting(raw string, scripting bool) (*xnethtml.Node, error) {
	return xnethtml.ParseWithOptions(strings.NewReader(raw), xnethtml.ParseOptionEnableScripting(scripting))
}

// Inline !important declarations cannot make a hidden ancestor visible or
// constrain arbitrary document CSS. Rebuild the body without either source of
// styling instead of trying to interpret individual selectors or declarations.
func hasSafeWatermarkContext(doc, body *xnethtml.Node) bool {
	if body.Namespace != "" || body.Parent == nil || body.Parent.Data != "html" || body.Parent.Parent != doc {
		return false
	}
	for _, root := range []*xnethtml.Node{body, body.Parent} {
		for _, attr := range root.Attr {
			switch attr.Key {
			case "hidden", "style", "inert", "aria-hidden":
				return false
			}
		}
	}
	for n := range doc.Descendants() {
		if isDocumentStylesheet(n) {
			return false
		}
	}
	return true
}

func isDocumentStylesheet(n *xnethtml.Node) bool {
	if n.Type != xnethtml.ElementNode {
		return false
	}
	if n.Data == "style" {
		return true
	}
	if n.Data == "link" {
		for _, attr := range n.Attr {
			if attr.Key == "rel" {
				for _, rel := range strings.Fields(attr.Val) {
					if strings.EqualFold(rel, "stylesheet") {
						return true
					}
				}
			}
		}
	}
	return false
}

// verifyTopLevelHTMLWatermark verifies under BOTH scripting-disabled (email
// client) and scripting-enabled WHATWG HTML5 parsers that candidate produces a
// visible <body> element whose final non-whitespace direct child is the exact
// attribution watermark paragraph. Any parser error — including x/net/html's
// 512-node nesting cap — fails closed so callers fall back to safe <pre>
// escaping instead of trusting an unverified DOM.
func verifyTopLevelHTMLWatermark(candidate, _ string, footer string) bool {
	for _, scripting := range []bool{false, true} {
		doc, err := parseHTMLWithScripting(candidate, scripting)
		if err != nil {
			return false
		}
		bodyNode := findFirstElement(doc, "body")
		if bodyNode == nil || !hasSafeWatermarkContext(doc, bodyNode) {
			return false
		}
		if !isMatchingAttributionParagraph(lastNonWhitespaceChild(bodyNode), footer) {
			return false
		}
	}
	return true
}

// enforceVerifiedTopLevelHTMLWatermark guarantees fail-closed that the returned
// HTML ALWAYS parses under both scripting-disabled and scripting-enabled WHATWG
// HTML5 parsers with a visible <body> whose last direct child is watermarkBlock.
func enforceVerifiedTopLevelHTMLWatermark(originalTrimmed, candidate, watermarkBlock, footer string) string {
	if verifyTopLevelHTMLWatermark(candidate, watermarkBlock, footer) {
		return candidate
	}
	if repaired, ok := renderSanitizedHTMLBodyWithWatermark(originalTrimmed, watermarkBlock, footer); ok &&
		verifyTopLevelHTMLWatermark(repaired, watermarkBlock, footer) {
		return repaired
	}
	// Ultimate fail-closed fallback: HTML-escape untrusted content into <pre>
	// so no parser state differential can ever drop or swallow the watermark.
	return "<pre>" + html.EscapeString(originalTrimmed) + "</pre>\n" + watermarkBlock
}

// renderSanitizedHTMLBodyWithWatermark parses originalTrimmed with the WHATWG
// HTML5 parser, converts any <frameset> to <div> and <plaintext> to <pre>, and
// serializes the resulting body children followed by watermarkBlock.
func renderSanitizedHTMLBodyWithWatermark(originalTrimmed, watermarkBlock, footer string) (string, bool) {
	doc, err := parseHTMLWithScripting(originalTrimmed, false)
	if err != nil {
		return "", false
	}
	var walk func(n *xnethtml.Node)
	walk = func(n *xnethtml.Node) {
		if n.Type == xnethtml.ElementNode && n.Namespace == "" {
			switch n.Data {
			case "frameset":
				n.Data = "div"
				n.Attr = []xnethtml.Attribute{{Key: "data-linger-neutralized", Val: "frameset"}}
			case "plaintext":
				n.Data = "pre"
				n.Attr = nil
			}
		}
		for c := n.FirstChild; c != nil; {
			next := c.NextSibling
			if isDocumentStylesheet(c) {
				n.RemoveChild(c)
			} else {
				walk(c)
			}
			c = next
		}
	}
	walk(doc)

	container := findFirstElement(doc, "body")
	if container == nil {
		container = findFirstElement(doc, "html")
	}
	if container == nil {
		return "", false
	}
	if tail := lastNonWhitespaceChild(container); isMatchingAttributionParagraph(tail, footer) {
		container.RemoveChild(tail)
	}
	var buf bytes.Buffer
	for c := container.FirstChild; c != nil; c = c.NextSibling {
		if c.Type == xnethtml.ElementNode && c.Data == "head" {
			continue
		}
		if err := xnethtml.Render(&buf, c); err != nil {
			return "", false
		}
	}
	rendered := strings.TrimRight(buf.String(), " \t\r\n")
	if rendered == "" {
		return watermarkBlock, true
	}
	return rendered + "\n" + watermarkBlock, true
}

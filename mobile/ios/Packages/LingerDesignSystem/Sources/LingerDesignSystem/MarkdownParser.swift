import Foundation

/// Column alignment for a GFM pipe table column.
public enum MdTableAlignment: Equatable, Hashable, Sendable {
    case leading
    case center
    case trailing
}

/// One list item. `checked` is nil for plain items and true/false for task checklist items.
public struct MdListItem: Equatable, Hashable, Sendable {
    public let checked: Bool?
    public let blocks: [MdBlock]

    public init(checked: Bool? = nil, blocks: [MdBlock]) {
        self.checked = checked
        self.blocks = blocks
    }
}

/// A styled run of inline text. `url` is set for links and autolinks.
public struct MdRun: Equatable, Hashable, Sendable {
    public var text: String
    public var bold: Bool
    public var italic: Bool
    public var strike: Bool
    public var code: Bool
    public var url: String?

    public init(
        text: String,
        bold: Bool = false,
        italic: Bool = false,
        strike: Bool = false,
        code: Bool = false,
        url: String? = nil
    ) {
        self.text = text
        self.bold = bold
        self.italic = italic
        self.strike = strike
        self.code = code
        self.url = url
    }
}

/// Block-level AST node parsed from chat Markdown.
public enum MdBlock: Equatable, Hashable, Sendable {
    case paragraph([MdRun])
    case heading(level: Int, runs: [MdRun])
    case list(ordered: Bool, start: Int, items: [MdListItem])
    case quote([MdBlock])
    case code(language: String, code: String, isClosed: Bool)
    case table(headers: [[MdRun]], alignments: [MdTableAlignment], rows: [[[MdRun]]])
    case rule
}

/// Dependency-free, streaming-safe Markdown parser mirroring Android `MarkdownParser.kt`
/// with added GFM pipe table support. Unrecognized constructs stay literal so parsing
/// never fails or flickers while tokens stream incrementally.
public enum MarkdownParser {
    private static let escapable = Set("\\`*_{}[]()#+-.!~|>")

    public static func parse(_ markdown: String) -> [MdBlock] {
        let normalized = markdown
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
        let lines = normalized.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
        return parseBlocks(lines)
    }

    /// Strips Markdown syntax down to clean single-line preview text for room list rows.
    public static func stripMarkdownPreview(_ markdown: String) -> String {
        let blocks = parse(markdown)
        var parts: [String] = []
        func collect(_ list: [MdBlock]) {
            for block in list {
                switch block {
                case .paragraph(let runs), .heading(_, let runs):
                    let text = runs.map(\.text).joined()
                    if !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        parts.append(text)
                    }
                case .list(_, _, let items):
                    for item in items { collect(item.blocks) }
                case .quote(let inner):
                    collect(inner)
                case .code(let lang, let code, _):
                    let first = code.split(separator: "\n").first.map(String.init) ?? ""
                    let prefix = lang.isEmpty ? "" : "[\(lang)] "
                    if !first.isEmpty { parts.append(prefix + first) }
                case .table(let headers, _, _):
                    let headerText = headers.map { $0.map(\.text).joined() }.joined(separator: " · ")
                    if !headerText.isEmpty { parts.append(headerText) }
                case .rule:
                    break
                }
            }
        }
        collect(blocks)
        let joined = parts.joined(separator: " ")
        let collapsed = joined
            .replacingOccurrences(of: "\n", with: " ")
            .replacingOccurrences(of: "\t", with: " ")
        return collapsed
            .split(whereSeparator: \.isWhitespace)
            .joined(separator: " ")
    }

    /// Matches core's `shell.openUrl` https-only policy plus mailto links.
    public static func isOpenableLink(_ url: String) -> Bool {
        let lower = url.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return lower.hasPrefix("https://") || lower.hasPrefix("mailto:")
    }

    // MARK: - Block Parsing

    private static func parseBlocks(_ lines: [String]) -> [MdBlock] {
        var blocks: [MdBlock] = []
        var i = 0
        while i < lines.count {
            let line = lines[i]
            if line.trimmingCharacters(in: .whitespaces).isEmpty {
                i += 1
                continue
            }

            if let fence = matchFenceStart(line) {
                var body: [String] = []
                var closed = false
                i += 1
                while i < lines.count {
                    if isClosingFence(lines[i], fenceToken: fence.token) {
                        closed = true
                        i += 1
                        break
                    }
                    body.append(removeIndent(lines[i], count: fence.indent))
                    i += 1
                }
                blocks.append(.code(language: fence.language, code: body.joined(separator: "\n"), isClosed: closed))
                continue
            }

            if let heading = matchHeading(line) {
                blocks.append(.heading(level: heading.level, runs: parseInline(heading.text)))
                i += 1
                continue
            }

            if isThematicRule(line) {
                blocks.append(.rule)
                i += 1
                continue
            }

            if let (tableBlock, nextIndex) = parseTable(lines: lines, startIndex: i) {
                blocks.append(tableBlock)
                i = nextIndex
                continue
            }

            if matchQuote(line) != nil {
                var inner: [String] = []
                while i < lines.count, let content = matchQuote(lines[i]) {
                    inner.append(content)
                    i += 1
                }
                blocks.append(.quote(parseBlocks(inner)))
                continue
            }

            if let marker = matchListMarker(line) {
                let (listBlock, nextIndex) = parseList(lines: lines, startIndex: i, first: marker)
                blocks.append(listBlock)
                i = nextIndex
                continue
            }

            var para: [String] = []
            while i < lines.count && !lines[i].trimmingCharacters(in: .whitespaces).isEmpty {
                if !para.isEmpty && startsBlock(lines: lines, index: i) {
                    break
                }
                para.append(lines[i].trimmingCharacters(in: .whitespaces))
                i += 1
            }
            blocks.append(.paragraph(parseInline(para.joined(separator: "\n"))))
        }
        return blocks
    }

    private struct FenceStart {
        let indent: Int
        let token: String
        let language: String
    }

    private static func matchFenceStart(_ line: String) -> FenceStart? {
        let chars = Array(line)
        var idx = 0
        while idx < chars.count && idx < 3 && chars[idx] == " " {
            idx += 1
        }
        let indent = idx
        guard idx < chars.count, chars[idx] == "`" || chars[idx] == "~" else { return nil }
        let ch = chars[idx]
        var count = 0
        while idx + count < chars.count && chars[idx + count] == ch {
            count += 1
        }
        guard count >= 3 else { return nil }
        let rest = String(chars[(idx + count)...])
        if ch == "`" && rest.contains("`") { return nil }
        return FenceStart(
            indent: indent,
            token: String(repeating: String(ch), count: count),
            language: rest.trimmingCharacters(in: .whitespaces)
        )
    }

    private static func isClosingFence(_ line: String, fenceToken: String) -> Bool {
        guard indentOf(line) <= 3 else { return false }
        let trimmed = line.trimmingCharacters(in: .whitespaces)
        guard trimmed.count >= fenceToken.count, let fenceChar = fenceToken.first else { return false }
        return trimmed.allSatisfy { $0 == fenceChar }
    }

    private static func matchHeading(_ line: String) -> (level: Int, text: String)? {
        let chars = Array(line)
        var idx = 0
        while idx < chars.count && idx < 3 && chars[idx] == " " { idx += 1 }
        var hashes = 0
        while idx + hashes < chars.count && chars[idx + hashes] == "#" && hashes < 7 { hashes += 1 }
        guard hashes >= 1 && hashes <= 6 else { return nil }
        idx += hashes
        if idx < chars.count {
            guard chars[idx] == " " || chars[idx] == "\t" else { return nil }
            while idx < chars.count && (chars[idx] == " " || chars[idx] == "\t") { idx += 1 }
        }
        var content = String(chars[idx...]).trimmingCharacters(in: .whitespaces)
        while content.hasSuffix("#") {
            let candidate = String(content.dropLast())
            if candidate.isEmpty || candidate.hasSuffix(" ") || candidate.hasSuffix("\t") {
                content = candidate.trimmingCharacters(in: .whitespaces)
            } else {
                break
            }
        }
        return (hashes, content)
    }

    private static func isThematicRule(_ line: String) -> Bool {
        guard indentOf(line) <= 3 else { return false }
        let stripped = line.filter { $0 != " " && $0 != "\t" }
        guard stripped.count >= 3, let first = stripped.first else { return false }
        guard first == "-" || first == "*" || first == "_" else { return false }
        return stripped.allSatisfy { $0 == first }
    }

    private static func matchQuote(_ line: String) -> String? {
        let chars = Array(line)
        var idx = 0
        while idx < chars.count && idx < 3 && chars[idx] == " " { idx += 1 }
        guard idx < chars.count && chars[idx] == ">" else { return nil }
        idx += 1
        if idx < chars.count && chars[idx] == " " { idx += 1 }
        return String(chars[idx...])
    }

    // MARK: - GFM Pipe Table Parsing

    private static func parseTable(lines: [String], startIndex: Int) -> (MdBlock, Int)? {
        guard startIndex + 1 < lines.count else { return nil }
        let headerLine = lines[startIndex]
        let sepLine = lines[startIndex + 1]
        guard headerLine.contains("|"), sepLine.contains("|") else { return nil }
        guard let alignments = parseTableSeparator(sepLine) else { return nil }
        let headerCells = splitTableRow(headerLine)
        guard !headerCells.isEmpty && headerCells.count == alignments.count else { return nil }

        let headers = headerCells.map { parseInline($0) }
        var rows: [[[MdRun]]] = []
        var i = startIndex + 2
        while i < lines.count {
            let candidate = lines[i]
            if candidate.trimmingCharacters(in: .whitespaces).isEmpty || !candidate.contains("|") {
                break
            }
            if startsNonTableBlock(candidate) { break }
            var cells = splitTableRow(candidate)
            if cells.count < alignments.count {
                cells.append(contentsOf: Array(repeating: "", count: alignments.count - cells.count))
            } else if cells.count > alignments.count {
                cells = Array(cells.prefix(alignments.count))
            }
            rows.append(cells.map { parseInline($0) })
            i += 1
        }
        return (.table(headers: headers, alignments: alignments, rows: rows), i)
    }

    private static func parseTableSeparator(_ line: String) -> [MdTableAlignment]? {
        let cells = splitTableRow(line)
        guard !cells.isEmpty else { return nil }
        var alignments: [MdTableAlignment] = []
        for cell in cells {
            let t = cell.trimmingCharacters(in: .whitespaces)
            guard !t.isEmpty else { return nil }
            let leftColon = t.hasPrefix(":")
            let rightColon = t.hasSuffix(":")
            let innerStart = leftColon ? t.index(after: t.startIndex) : t.startIndex
            let innerEnd = rightColon ? t.index(before: t.endIndex) : t.endIndex
            guard innerStart < innerEnd else { return nil }
            let dashes = t[innerStart ..< innerEnd]
            guard dashes.count >= 1 && dashes.allSatisfy({ $0 == "-" }) else { return nil }
            if leftColon && rightColon {
                alignments.append(.center)
            } else if rightColon {
                alignments.append(.trailing)
            } else {
                alignments.append(.leading)
            }
        }
        return alignments
    }

    private static func splitTableRow(_ line: String) -> [String] {
        var trimmed = line.trimmingCharacters(in: .whitespaces)
        if trimmed.hasPrefix("|") { trimmed.removeFirst() }
        if trimmed.hasSuffix("|") && !trimmed.hasSuffix("\\|") { trimmed.removeLast() }
        var cells: [String] = []
        var current = ""
        let chars = Array(trimmed)
        var i = 0
        while i < chars.count {
            if chars[i] == "\\" && i + 1 < chars.count && chars[i + 1] == "|" {
                current.append("|")
                i += 2
            } else if chars[i] == "|" {
                cells.append(current.trimmingCharacters(in: .whitespaces))
                current = ""
                i += 1
            } else {
                current.append(chars[i])
                i += 1
            }
        }
        cells.append(current.trimmingCharacters(in: .whitespaces))
        return cells
    }

    // MARK: - List Parsing

    private struct ListMarker {
        let indent: Int
        let ordered: Bool
        let number: Int
        let contentOffset: Int
        let content: String
    }

    private static func matchListMarker(_ line: String) -> ListMarker? {
        if isThematicRule(line) { return nil }
        let chars = Array(line)
        var idx = 0
        while idx < chars.count && chars[idx] == " " { idx += 1 }
        let indent = idx
        guard idx < chars.count else { return nil }

        // Bullet list: -, *, +
        if chars[idx] == "-" || chars[idx] == "*" || chars[idx] == "+" {
            let afterMarker = idx + 1
            if afterMarker == chars.count {
                return ListMarker(indent: indent, ordered: false, number: 0, contentOffset: indent + 2, content: "")
            }
            guard chars[afterMarker] == " " || chars[afterMarker] == "\t" else { return nil }
            var cIdx = afterMarker
            while cIdx < chars.count && (chars[cIdx] == " " || chars[cIdx] == "\t") { cIdx += 1 }
            return ListMarker(
                indent: indent,
                ordered: false,
                number: 0,
                contentOffset: cIdx,
                content: String(chars[cIdx...])
            )
        }

        // Ordered list: 1. or 1)
        var dIdx = idx
        while dIdx < chars.count && chars[dIdx].isNumber && (dIdx - idx) < 9 { dIdx += 1 }
        if dIdx > idx && dIdx < chars.count && (chars[dIdx] == "." || chars[dIdx] == ")") {
            let digits = String(chars[idx ..< dIdx])
            let num = Int(digits) ?? 1
            let afterPunct = dIdx + 1
            if afterPunct == chars.count {
                return ListMarker(indent: indent, ordered: true, number: num, contentOffset: afterPunct + 1, content: "")
            }
            guard chars[afterPunct] == " " || chars[afterPunct] == "\t" else { return nil }
            var cIdx = afterPunct
            while cIdx < chars.count && (chars[cIdx] == " " || chars[cIdx] == "\t") { cIdx += 1 }
            return ListMarker(
                indent: indent,
                ordered: true,
                number: num,
                contentOffset: cIdx,
                content: String(chars[cIdx...])
            )
        }

        return nil
    }

    private static func parseList(lines: [String], startIndex: Int, first: ListMarker) -> (MdBlock, Int) {
        var items: [MdListItem] = []
        var i = startIndex
        var currentMarker: ListMarker? = first

        while let marker = currentMarker, marker.ordered == first.ordered, marker.indent == first.indent {
            var itemLines = [marker.content]
            i += 1

            while i < lines.count {
                let line = lines[i]
                if line.trimmingCharacters(in: .whitespaces).isEmpty {
                    let nextNonBlank = ((i + 1) ..< lines.count).first {
                        !lines[$0].trimmingCharacters(in: .whitespaces).isEmpty
                    }
                    if let nb = nextNonBlank, indentOf(lines[nb]) > first.indent {
                        itemLines.append("")
                        i += 1
                        continue
                    }
                    break
                }
                let ind = indentOf(line)
                if ind > first.indent {
                    itemLines.append(removeIndent(line, count: min(ind, marker.contentOffset)))
                    i += 1
                    continue
                }
                if !startsBlock(lines: lines, index: i),
                   let last = itemLines.last,
                   !last.trimmingCharacters(in: .whitespaces).isEmpty
                {
                    itemLines.append(line.trimmingCharacters(in: .whitespaces))
                    i += 1
                    continue
                }
                break
            }

            items.append(buildListItem(itemLines))

            var peek = i
            while peek < lines.count && lines[peek].trimmingCharacters(in: .whitespaces).isEmpty {
                peek += 1
            }
            if peek < lines.count,
               let nextM = matchListMarker(lines[peek]),
               nextM.ordered == first.ordered,
               nextM.indent == first.indent
            {
                i = peek
                currentMarker = nextM
            } else {
                currentMarker = nil
            }
        }

        return (.list(ordered: first.ordered, start: first.ordered ? first.number : 1, items: items), i)
    }

    private static func buildListItem(_ itemLines: [String]) -> MdListItem {
        let firstLine = itemLines.first ?? ""
        if firstLine.count >= 4,
           firstLine.hasPrefix("["),
           let secondIdx = firstLine.index(firstLine.startIndex, offsetBy: 1, limitedBy: firstLine.endIndex),
           let thirdIdx = firstLine.index(firstLine.startIndex, offsetBy: 2, limitedBy: firstLine.endIndex),
           let fourthIdx = firstLine.index(firstLine.startIndex, offsetBy: 3, limitedBy: firstLine.endIndex)
        {
            let stateChar = firstLine[secondIdx]
            let closeBracket = firstLine[thirdIdx]
            let spaceAfter = firstLine[fourthIdx]
            if (stateChar == " " || stateChar == "x" || stateChar == "X"),
               closeBracket == "]",
               spaceAfter == " " || spaceAfter == "\t"
            {
                let restFirst = String(firstLine[firstLine.index(after: fourthIdx)...])
                let content = [restFirst] + Array(itemLines.dropFirst())
                return MdListItem(checked: stateChar != " ", blocks: parseBlocks(content))
            }
        }
        return MdListItem(checked: nil, blocks: parseBlocks(itemLines))
    }

    private static func startsNonTableBlock(_ line: String) -> Bool {
        matchFenceStart(line) != nil
            || matchHeading(line) != nil
            || isThematicRule(line)
            || matchQuote(line) != nil
            || matchListMarker(line) != nil
    }

    private static func startsBlock(lines: [String], index: Int) -> Bool {
        if startsNonTableBlock(lines[index]) { return true }
        if index + 1 < lines.count,
           lines[index].contains("|"),
           parseTableSeparator(lines[index + 1]) != nil
        {
            return true
        }
        return false
    }

    private static func indentOf(_ line: String) -> Int {
        var n = 0
        for ch in line {
            if ch == " " { n += 1 }
            else if ch == "\t" { n += 4 }
            else { return n }
        }
        return n
    }

    private static func removeIndent(_ line: String, count: Int) -> String {
        var removed = 0
        var idx = line.startIndex
        while idx < line.endIndex && removed < count && line[idx] == " " {
            removed += 1
            idx = line.index(after: idx)
        }
        return String(line[idx...])
    }

    // MARK: - Inline Parsing

    public static func parseInline(_ text: String) -> [MdRun] {
        var out: [MdRun] = []
        parseInlineInto(Array(text), style: MdRun(text: ""), out: &out)
        return mergeRuns(out)
    }

    private static func parseInlineInto(_ chars: [Character], style: MdRun, out: inout [MdRun]) {
        var buf = ""
        func flush() {
            if !buf.isEmpty {
                var run = style
                run.text = buf
                out.append(run)
                buf = ""
            }
        }

        var i = 0
        while i < chars.count {
            let c = chars[i]
            if c == "\\" && i + 1 < chars.count && escapable.contains(chars[i + 1]) {
                buf.append(chars[i + 1])
                i += 2
                continue
            }

            if c == "`" {
                let ticks = countRun(chars, start: i, char: "`")
                if let close = findBacktickClose(chars, from: i + ticks, ticks: ticks) {
                    flush()
                    let raw = String(chars[(i + ticks) ..< close])
                    let code: String
                    if raw.count >= 2 && raw.hasPrefix(" ") && raw.hasSuffix(" ")
                        && !raw.trimmingCharacters(in: .whitespaces).isEmpty
                    {
                        code = String(raw.dropFirst().dropLast())
                    } else {
                        code = raw
                    }
                    var codeRun = style
                    codeRun.text = code
                    codeRun.code = true
                    out.append(codeRun)
                    i = close + ticks
                } else {
                    buf.append(String(chars[i ..< (i + ticks)]))
                    i += ticks
                }
                continue
            }

            if c == "[" {
                if style.url == nil, let link = matchLink(chars, start: i) {
                    flush()
                    var linkedStyle = style
                    linkedStyle.url = link.url
                    parseInlineInto(Array(link.label), style: linkedStyle, out: &out)
                    i = link.end
                } else {
                    buf.append(c)
                    i += 1
                }
                continue
            }

            if c == "<" && style.url == nil {
                if let close = ((i + 1) ..< chars.count).first(where: { chars[$0] == ">" }) {
                    let candidate = String(chars[(i + 1) ..< close])
                    if isAutolink(candidate) {
                        flush()
                        var linkRun = style
                        linkRun.text = candidate
                        linkRun.url = candidate
                        out.append(linkRun)
                        i = close + 1
                        continue
                    }
                }
                buf.append(c)
                i += 1
                continue
            }

            if (c == "h" || c == "H") && style.url == nil && startsBareUrl(chars, at: i) {
                let end = bareUrlEnd(chars, start: i)
                flush()
                let url = String(chars[i ..< end])
                var linkRun = style
                linkRun.text = url
                linkRun.url = url
                out.append(linkRun)
                i = end
                continue
            }

            if c == "~" && i + 1 < chars.count && chars[i + 1] == "~" {
                if let close = findDoubleCharClose(chars, from: i + 2, char: "~") {
                    flush()
                    var strikeStyle = style
                    strikeStyle.strike = true
                    parseInlineInto(Array(chars[(i + 2) ..< close]), style: strikeStyle, out: &out)
                    i = close + 2
                } else {
                    buf.append("~~")
                    i += 2
                }
                continue
            }

            if c == "*" || c == "_" {
                let run = countRun(chars, start: i, char: c)
                if let consumed = tryEmphasis(chars, start: i, delim: c, run: run, style: style, buf: &buf, out: &out) {
                    i += consumed
                } else {
                    buf.append(String(chars[i ..< (i + run)]))
                    i += run
                }
                continue
            }

            buf.append(c)
            i += 1
        }
        flush()
    }

    private static func tryEmphasis(
        _ chars: [Character],
        start: Int,
        delim: Character,
        run: Int,
        style: MdRun,
        buf: inout String,
        out: inout [MdRun]
    ) -> Int? {
        guard start + run < chars.count, !chars[start + run].isWhitespace else { return nil }
        if delim == "_" && start > 0 && (chars[start - 1].isLetter || chars[start - 1].isNumber) {
            return nil
        }
        let width = run >= 2 ? 2 : 1
        guard let close = findEmphasisClose(chars, from: start + width, width: width, delim: delim) else {
            return nil
        }
        if !buf.isEmpty {
            var flushed = style
            flushed.text = buf
            out.append(flushed)
            buf = ""
        }
        var nextStyle = style
        if width == 2 {
            nextStyle.bold = true
        } else {
            nextStyle.italic = true
        }
        parseInlineInto(Array(chars[(start + width) ..< close]), style: nextStyle, out: &out)
        return close + width - start
    }

    private static func findEmphasisClose(_ chars: [Character], from: Int, width: Int, delim: Character) -> Int? {
        var i = from
        while i < chars.count {
            let c = chars[i]
            if c == "\\" {
                i += 2
                continue
            }
            if c == "`" {
                let ticks = countRun(chars, start: i, char: "`")
                if let close = findBacktickClose(chars, from: i + ticks, ticks: ticks) {
                    i = close + ticks
                } else {
                    i += ticks
                }
                continue
            }
            if c == delim {
                let run = countRun(chars, start: i, char: delim)
                let before = i > 0 ? chars[i - 1] : nil
                let afterClose = (i + width) < chars.count ? chars[i + width] : nil
                let wordBoundaryOk = delim != "_"
                    || afterClose == nil
                    || !(afterClose!.isLetter || afterClose!.isNumber)
                if (run == width || run >= 3),
                   i > from,
                   let before, !before.isWhitespace,
                   wordBoundaryOk
                {
                    return i + run - width
                }
                i += run
                continue
            }
            i += 1
        }
        return nil
    }

    private static func findDoubleCharClose(_ chars: [Character], from: Int, char: Character) -> Int? {
        guard from + 1 < chars.count else { return nil }
        var i = from + 1
        while i + 1 < chars.count {
            if chars[i] == char && chars[i + 1] == char {
                return i
            }
            i += 1
        }
        return nil
    }

    private static func countRun(_ chars: [Character], start: Int, char: Character) -> Int {
        var n = 0
        while start + n < chars.count && chars[start + n] == char { n += 1 }
        return n
    }

    private static func findBacktickClose(_ chars: [Character], from: Int, ticks: Int) -> Int? {
        var i = from
        while i < chars.count {
            if chars[i] == "`" {
                let run = countRun(chars, start: i, char: "`")
                if run == ticks { return i }
                i += run
            } else {
                i += 1
            }
        }
        return nil
    }

    private struct LinkMatch {
        let label: String
        let url: String
        let end: Int
    }

    private static func matchLink(_ chars: [Character], start: Int) -> LinkMatch? {
        var depth = 0
        var i = start
        var labelEnd: Int?
        while i < chars.count {
            switch chars[i] {
            case "\\":
                i += 1
            case "[":
                depth += 1
            case "]":
                depth -= 1
                if depth == 0 {
                    labelEnd = i
                }
            default:
                break
            }
            if labelEnd != nil { break }
            i += 1
        }
        guard let endLabel = labelEnd, endLabel + 1 < chars.count, chars[endLabel + 1] == "(" else {
            return nil
        }
        var parens = 0
        var j = endLabel + 2
        while j < chars.count {
            let c = chars[j]
            if c == "(" { parens += 1 }
            if c == ")" {
                if parens == 0 { break }
                parens -= 1
            }
            if c == " " || c == "\n" { return nil }
            j += 1
        }
        guard j < chars.count else { return nil }
        let url = String(chars[(endLabel + 2) ..< j]).trimmingCharacters(in: .whitespaces)
        guard !url.isEmpty else { return nil }
        return LinkMatch(label: String(chars[(start + 1) ..< endLabel]), url: url, end: j + 1)
    }

    private static func isAutolink(_ candidate: String) -> Bool {
        let lower = candidate.lowercased()
        let okScheme = lower.hasPrefix("https://") || lower.hasPrefix("http://") || lower.hasPrefix("mailto:")
        return okScheme && !candidate.contains(where: { $0.isWhitespace || $0 == "<" })
    }

    private static func startsBareUrl(_ chars: [Character], at i: Int) -> Bool {
        if i > 0 {
            let prev = chars[i - 1]
            if prev.isLetter || prev.isNumber || prev == "/" || prev == "@" { return false }
        }
        let slice = String(chars[i ..< min(chars.count, i + 8)]).lowercased()
        return slice.hasPrefix("https://") || slice.hasPrefix("http://")
    }

    private static func bareUrlEnd(_ chars: [Character], start: Int) -> Int {
        var end = start
        while end < chars.count && !chars[end].isWhitespace && chars[end] != "<" {
            end += 1
        }
        let trailingPunct = Set<Character>(".,;:!?'\"*_~")
        while end > start {
            let last = chars[end - 1]
            let sub = chars[start ..< end]
            let openParens = sub.filter { $0 == "(" }.count
            let closeParens = sub.filter { $0 == ")" }.count
            let unbalanced = last == ")" && openParens < closeParens
            if trailingPunct.contains(last) || unbalanced {
                end -= 1
            } else {
                break
            }
        }
        return end
    }

    private static func mergeRuns(_ runs: [MdRun]) -> [MdRun] {
        var merged: [MdRun] = []
        for run in runs where !run.text.isEmpty {
            if var last = merged.last,
               last.bold == run.bold,
               last.italic == run.italic,
               last.strike == run.strike,
               last.code == run.code,
               last.url == run.url
            {
                last.text += run.text
                merged[merged.count - 1] = last
            } else {
                merged.append(run)
            }
        }
        return merged
    }

    /// Non-overlapping ranges of `@mention` tokens in `text`, longest token first at each position.
    public static func mentionRanges(in text: String, mentions: [String]) -> [Range<String.Index>] {
        let tokens = Array(Set(mentions.filter { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }))
            .sorted { $0.count > $1.count }
        guard !tokens.isEmpty, !text.isEmpty else { return [] }
        var ranges: [Range<String.Index>] = []
        var idx = text.startIndex
        while idx < text.endIndex {
            let rest = text[idx...]
            if let token = tokens.first(where: { rest.hasPrefix($0) }),
               let end = text.index(idx, offsetBy: token.count, limitedBy: text.endIndex)
            {
                ranges.append(idx ..< end)
                idx = end
            } else {
                idx = text.index(after: idx)
            }
        }
        return ranges
    }
}

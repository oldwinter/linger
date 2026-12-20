import SwiftUI
import UIKit

/// Visual styling tokens for one Markdown surface (peer bubble vs own bubble).
public struct TownMarkdownStyle: Equatable, Sendable {
    public let ink: Color
    public let muted: Color
    public let link: Color
    public let inlineCodeBg: Color
    public let inlineCodeInk: Color
    public let quoteBar: Color
    public let surface: Color
    public let mentionBg: Color?
    public let mentionInk: Color?

    public init(
        ink: Color,
        muted: Color,
        link: Color,
        inlineCodeBg: Color,
        inlineCodeInk: Color,
        quoteBar: Color,
        surface: Color,
        mentionBg: Color?,
        mentionInk: Color?
    ) {
        self.ink = ink
        self.muted = muted
        self.link = link
        self.inlineCodeBg = inlineCodeBg
        self.inlineCodeInk = inlineCodeInk
        self.quoteBar = quoteBar
        self.surface = surface
        self.mentionBg = mentionBg
        self.mentionInk = mentionInk
    }

    public static func peer(colors: TownColors) -> TownMarkdownStyle {
        TownMarkdownStyle(
            ink: colors.ink,
            muted: colors.inkSecondary,
            link: colors.info,
            inlineCodeBg: colors.muted,
            inlineCodeInk: colors.ink,
            quoteBar: colors.borderStrong,
            surface: colors.bubblePeer,
            mentionBg: colors.info.opacity(colors.isDark ? 0.16 : 0.10),
            mentionInk: colors.info
        )
    }

    public static func own(
        colors: TownColors,
        bubbleBg: Color? = nil,
        bubbleInk: Color? = nil,
        isLightSurface: Bool? = nil
    ) -> TownMarkdownStyle {
        let surface = bubbleBg ?? colors.bubbleOwn
        let ink = bubbleInk ?? colors.bubbleOwnInk
        let useCustom = bubbleBg != nil && bubbleInk != nil
        let lightSurface = isLightSurface ?? !colors.isDark
        return TownMarkdownStyle(
            ink: ink,
            muted: ink.opacity(0.78),
            link: ink,
            inlineCodeBg: ink.opacity(useCustom && lightSurface ? 0.10 : 0.14),
            inlineCodeInk: ink,
            quoteBar: ink.opacity(0.36),
            surface: surface,
            mentionBg: useCustom ? ink.opacity(lightSurface ? 0.12 : 0.18) : colors.mentionOwnBg,
            mentionInk: useCustom ? ink : colors.mentionOwnInk
        )
    }
}

/// Native SwiftUI Markdown renderer matching Android `TownMarkdown.kt` plus GFM pipe tables
/// and obsidian syntax-tinted code blocks with one-tap copy.
public struct TownMarkdownView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    public let markdown: String
    public let style: TownMarkdownStyle
    public let mentions: [String]
    public let onCopyCode: ((String) -> Void)?

    public init(
        markdown: String,
        style: TownMarkdownStyle,
        mentions: [String] = [],
        onCopyCode: ((String) -> Void)? = nil
    ) {
        self.markdown = markdown
        self.style = style
        self.mentions = mentions
        self.onCopyCode = onCopyCode
    }

    public var body: some View {
        let blocks = MarkdownParser.parse(markdown)
        MarkdownBlocksView(
            blocks: blocks,
            style: style,
            mentions: mentions,
            onCopyCode: onCopyCode
        )
    }
}

private struct MarkdownBlocksView: View {
    let blocks: [MdBlock]
    let style: TownMarkdownStyle
    let mentions: [String]
    let onCopyCode: ((String) -> Void)?

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            ForEach(Array(blocks.enumerated()), id: \.offset) { _, block in
                MarkdownBlockView(
                    block: block,
                    style: style,
                    mentions: mentions,
                    onCopyCode: onCopyCode
                )
            }
        }
    }
}

private struct MarkdownBlockView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    let block: MdBlock
    let style: TownMarkdownStyle
    let mentions: [String]
    let onCopyCode: ((String) -> Void)?

    var body: some View {
        switch block {
        case .paragraph(let runs):
            Text(buildAttributedString(runs: runs, style: style, mentions: mentions, baseFont: TownTypography.body))
                .font(TownTypography.body)
                .foregroundStyle(style.ink)
                .lineSpacing(3)
                .fixedSize(horizontal: false, vertical: true)

        case .heading(let level, let runs):
            let headingFont: Font = switch level {
            case 1: .system(size: 18, weight: .semibold)
            case 2: .system(size: 16.5, weight: .semibold)
            default: .system(size: 15, weight: .semibold)
            }
            Text(buildAttributedString(runs: runs, style: style, mentions: mentions, baseFont: headingFont))
                .font(headingFont)
                .foregroundStyle(style.ink)
                .lineSpacing(2)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.top, level <= 2 ? 2 : 0)

        case .list(let ordered, let start, let items):
            VStack(alignment: .leading, spacing: 4) {
                ForEach(Array(items.enumerated()), id: \.offset) { idx, item in
                    HStack(alignment: .top, spacing: 8) {
                        Group {
                            if let checked = item.checked {
                                RoundedRectangle(cornerRadius: 3.5, style: .continuous)
                                    .fill(checked ? style.muted : Color.clear)
                                    .overlay(
                                        RoundedRectangle(cornerRadius: 3.5, style: .continuous)
                                            .stroke(style.muted, lineWidth: 1)
                                    )
                                    .overlay {
                                        if checked {
                                            TownIcon(.townCheck, size: 10, tint: style.surface)
                                        }
                                    }
                                    .frame(width: 15, height: 15)
                                    .padding(.top, 3)
                                    .accessibilityLabel(
                                        TownL10n.string(
                                            checked ? "markdown_task_done" : "markdown_task_open",
                                            language: language
                                        )
                                    )
                            } else if ordered {
                                Text("\(start + idx).")
                                    .font(TownTypography.body)
                                    .monospacedDigit()
                                    .foregroundStyle(style.muted)
                                    .frame(minWidth: 16, alignment: .trailing)
                            } else {
                                Circle()
                                    .fill(style.muted)
                                    .frame(width: 4.5, height: 4.5)
                                    .padding(.top, 8)
                                    .frame(width: 14, alignment: .trailing)
                            }
                        }

                        let itemStyle = item.checked == true
                            ? TownMarkdownStyle(
                                ink: style.muted,
                                muted: style.muted,
                                link: style.link,
                                inlineCodeBg: style.inlineCodeBg,
                                inlineCodeInk: style.inlineCodeInk,
                                quoteBar: style.quoteBar,
                                surface: style.surface,
                                mentionBg: style.mentionBg,
                                mentionInk: style.mentionInk
                            )
                            : style
                        MarkdownBlocksView(
                            blocks: item.blocks,
                            style: itemStyle,
                            mentions: mentions,
                            onCopyCode: onCopyCode
                        )
                    }
                }
            }

        case .quote(let inner):
            HStack(alignment: .top, spacing: 10) {
                RoundedRectangle(cornerRadius: 2, style: .continuous)
                    .fill(style.quoteBar)
                    .frame(width: 2.5)
                MarkdownBlocksView(
                    blocks: inner,
                    style: TownMarkdownStyle(
                        ink: style.muted,
                        muted: style.muted,
                        link: style.link,
                        inlineCodeBg: style.inlineCodeBg,
                        inlineCodeInk: style.inlineCodeInk,
                        quoteBar: style.quoteBar,
                        surface: style.surface,
                        mentionBg: style.mentionBg,
                        mentionInk: style.mentionInk
                    ),
                    mentions: mentions,
                    onCopyCode: onCopyCode
                )
            }
            .fixedSize(horizontal: false, vertical: true)

        case .code(let lang, let code, _):
            MarkdownCodePlateView(languageTag: lang, code: code, onCopyCode: onCopyCode)

        case .table(let headers, let alignments, let rows):
            MarkdownTableView(
                headers: headers,
                alignments: alignments,
                rows: rows,
                style: style,
                mentions: mentions
            )

        case .rule:
            TownHairline(color: style.quoteBar)
                .padding(.vertical, 4)
        }
    }
}

private struct MarkdownCodePlateView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    let languageTag: String
    let code: String
    let onCopyCode: ((String) -> Void)?

    @State private var copied = false

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                Text(languageTag.isEmpty ? TownL10n.string("markdown_code_label", language: language) : languageTag)
                    .font(TownTypography.badge)
                    .foregroundStyle(colors.codePlateMuted)
                    .lineLimit(1)
                Spacer(minLength: 4)
                Button {
                    UIPasteboard.general.string = code
                    copied = true
                    onCopyCode?(code)
                    Task {
                        try? await Task.sleep(for: .milliseconds(1500))
                        copied = false
                    }
                } label: {
                    HStack(spacing: 4) {
                        TownIcon(copied ? .townCheck : .townCopy, size: 13, tint: copied ? colors.ok : colors.codePlateMuted)
                        Text(TownL10n.string(copied ? "common_copied" : "markdown_code_copy_a11y", language: language))
                            .font(.system(size: 11, weight: .medium))
                            .foregroundStyle(copied ? colors.ok : colors.codePlateMuted)
                    }
                    .frame(minHeight: 32)
                    .padding(.horizontal, 8)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(TownL10n.string(copied ? "common_copied" : "markdown_code_copy_a11y", language: language))
            }
            .padding(.leading, 10)
            .padding(.trailing, 4)
            .background(colors.codePlateHeader)

            ScrollView(.horizontal, showsIndicators: true) {
                Text(syntaxHighlightedCode(code, language: languageTag, colors: colors))
                    .font(.system(size: 12, weight: .regular, design: .monospaced))
                    .lineSpacing(3.5)
                    .fixedSize(horizontal: true, vertical: true)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 9)
            }
        }
        .background(colors.codePlateBg)
        .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .stroke(colors.codePlateBorder, lineWidth: 0.75)
        )
    }
}

private struct MarkdownTableView: View {
    @Environment(\.townColors) private var colors

    let headers: [[MdRun]]
    let alignments: [MdTableAlignment]
    let rows: [[[MdRun]]]
    let style: TownMarkdownStyle
    let mentions: [String]

    var body: some View {
        ScrollView(.horizontal, showsIndicators: true) {
            Grid(alignment: .leading, horizontalSpacing: 0, verticalSpacing: 0) {
                GridRow {
                    ForEach(Array(headers.enumerated()), id: \.offset) { colIdx, runs in
                        Text(buildAttributedString(runs: runs, style: style, mentions: mentions, baseFont: TownTypography.badge))
                            .font(TownTypography.badge.weight(.semibold))
                            .foregroundStyle(style.ink)
                            .multilineTextAlignment(textAlignment(for: colIdx))
                            .frame(maxWidth: .infinity, alignment: frameAlignment(for: colIdx))
                            .padding(.horizontal, 10)
                            .padding(.vertical, 7)
                    }
                }
                .background(colors.muted.opacity(colors.isDark ? 0.9 : 0.75))

                ForEach(Array(rows.enumerated()), id: \.offset) { rowIdx, row in
                    TownHairline(color: colors.borderHairline)
                    GridRow {
                        ForEach(Array(row.enumerated()), id: \.offset) { colIdx, runs in
                            Text(buildAttributedString(runs: runs, style: style, mentions: mentions, baseFont: TownTypography.meta))
                                .font(TownTypography.meta)
                                .monospacedDigit()
                                .foregroundStyle(style.ink)
                                .multilineTextAlignment(textAlignment(for: colIdx))
                                .frame(maxWidth: .infinity, alignment: frameAlignment(for: colIdx))
                                .padding(.horizontal, 10)
                                .padding(.vertical, 7)
                        }
                    }
                    .background(rowIdx.isMultiple(of: 2) ? Color.clear : colors.muted.opacity(colors.isDark ? 0.35 : 0.30))
                }
            }
            .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .stroke(colors.borderHairline, lineWidth: 0.75)
            )
        }
    }

    private func textAlignment(for col: Int) -> TextAlignment {
        guard col < alignments.count else { return .leading }
        switch alignments[col] {
        case .leading: return .leading
        case .center: return .center
        case .trailing: return .trailing
        }
    }

    private func frameAlignment(for col: Int) -> Alignment {
        guard col < alignments.count else { return .leading }
        switch alignments[col] {
        case .leading: return .leading
        case .center: return .center
        case .trailing: return .trailing
        }
    }
}

// MARK: - Inline AttributedString & Code Syntax Highlighting

public func buildAttributedString(
    runs: [MdRun],
    style: TownMarkdownStyle,
    mentions: [String],
    baseFont: Font
) -> AttributedString {
    var result = AttributedString()
    for run in runs {
        if let rawUrl = run.url, MarkdownParser.isOpenableLink(rawUrl), let destination = URL(string: rawUrl) {
            var attr = AttributedString(run.text)
            applyRunAttributes(&attr, run: run, style: style)
            attr.link = destination
            attr.foregroundColor = style.link
            attr.underlineStyle = .single
            result.append(attr)
        } else if run.code || mentions.isEmpty || style.mentionInk == nil {
            var attr = AttributedString(run.text)
            applyRunAttributes(&attr, run: run, style: style)
            result.append(attr)
        } else {
            let text = run.text
            let ranges = MarkdownParser.mentionRanges(in: text, mentions: mentions)
            if ranges.isEmpty {
                var attr = AttributedString(text)
                applyRunAttributes(&attr, run: run, style: style)
                result.append(attr)
            } else {
                var cursor = text.startIndex
                for range in ranges {
                    if cursor < range.lowerBound {
                        var plain = AttributedString(String(text[cursor ..< range.lowerBound]))
                        applyRunAttributes(&plain, run: run, style: style)
                        result.append(plain)
                    }
                    var mentionAttr = AttributedString(String(text[range]))
                    applyRunAttributes(&mentionAttr, run: run, style: style)
                    mentionAttr.foregroundColor = style.mentionInk
                    if let bg = style.mentionBg {
                        mentionAttr.backgroundColor = bg
                    }
                    mentionAttr.inlinePresentationIntent = .stronglyEmphasized
                    result.append(mentionAttr)
                    cursor = range.upperBound
                }
                if cursor < text.endIndex {
                    var tail = AttributedString(String(text[cursor...]))
                    applyRunAttributes(&tail, run: run, style: style)
                    result.append(tail)
                }
            }
        }
    }
    return result
}

private func applyRunAttributes(_ attr: inout AttributedString, run: MdRun, style: TownMarkdownStyle) {
    var intents: InlinePresentationIntent = []
    if run.bold { intents.insert(.stronglyEmphasized) }
    if run.italic { intents.insert(.emphasized) }
    if run.strike { intents.insert(.strikethrough) }
    if run.code { intents.insert(.code) }
    if !intents.isEmpty {
        attr.inlinePresentationIntent = intents
    }
    if run.code {
        attr.font = .system(size: 12.5, weight: .regular, design: .monospaced)
        attr.backgroundColor = style.inlineCodeBg
        attr.foregroundColor = style.inlineCodeInk
    }
}

private let syntaxKeywords: Set<String> = [
    "func", "let", "var", "struct", "class", "enum", "actor", "protocol", "import", "return",
    "if", "else", "guard", "switch", "case", "for", "while", "async", "await", "try", "catch",
    "throws", "public", "private", "internal", "static", "true", "false", "nil",
    "package", "type", "interface", "defer", "go", "select", "chan", "range", "const",
    "def", "from", "with", "as", "in", "not", "and", "or", "None", "True", "False",
    "function", "export", "default", "new", "typeof", "await", "null", "undefined",
]

private func syntaxHighlightedCode(_ code: String, language: String, colors: TownColors) -> AttributedString {
    let keywordColor = Color(sRGBHex: 0x86BAFF)
    let stringColor = Color(sRGBHex: 0x5ED9AC)
    let commentColor = colors.codePlateMuted
    let numberColor = Color(sRGBHex: 0xF5BD66)

    var out = AttributedString()
    let lines = code.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
    for (lineIdx, line) in lines.enumerated() {
        let trimmed = line.trimmingCharacters(in: .whitespaces)
        if trimmed.hasPrefix("//") || trimmed.hasPrefix("#") || trimmed.hasPrefix("--") {
            var comment = AttributedString(line)
            comment.foregroundColor = commentColor
            out.append(comment)
        } else if trimmed.hasPrefix("+") && (language == "diff" || language == "patch") {
            var add = AttributedString(line)
            add.foregroundColor = colors.diffAdd
            out.append(add)
        } else if trimmed.hasPrefix("-") && (language == "diff" || language == "patch") {
            var del = AttributedString(line)
            del.foregroundColor = colors.diffDel
            out.append(del)
        } else if trimmed.hasPrefix("@@") && (language == "diff" || language == "patch") {
            var hunk = AttributedString(line)
            hunk.foregroundColor = colors.diffHunk
            out.append(hunk)
        } else {
            let chars = Array(line)
            var i = 0
            while i < chars.count {
                let c = chars[i]
                if c == "\"" || c == "'" {
                    let quote = c
                    var j = i + 1
                    while j < chars.count {
                        if chars[j] == "\\" && j + 1 < chars.count {
                            j += 2
                        } else if chars[j] == quote {
                            j += 1
                            break
                        } else {
                            j += 1
                        }
                    }
                    var strAttr = AttributedString(String(chars[i ..< j]))
                    strAttr.foregroundColor = stringColor
                    out.append(strAttr)
                    i = j
                } else if c.isLetter || c == "_" {
                    var j = i + 1
                    while j < chars.count && (chars[j].isLetter || chars[j].isNumber || chars[j] == "_") {
                        j += 1
                    }
                    let word = String(chars[i ..< j])
                    var wordAttr = AttributedString(word)
                    wordAttr.foregroundColor = syntaxKeywords.contains(word) ? keywordColor : colors.codePlateInk
                    out.append(wordAttr)
                    i = j
                } else if c.isNumber {
                    var j = i + 1
                    while j < chars.count && (chars[j].isNumber || chars[j] == ".") {
                        j += 1
                    }
                    var numAttr = AttributedString(String(chars[i ..< j]))
                    numAttr.foregroundColor = numberColor
                    out.append(numAttr)
                    i = j
                } else {
                    var chAttr = AttributedString(String(c))
                    chAttr.foregroundColor = colors.codePlateInk
                    out.append(chAttr)
                    i += 1
                }
            }
        }
        if lineIdx < lines.count - 1 {
            out.append(AttributedString("\n"))
        }
    }
    return out
}

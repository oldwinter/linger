import Foundation
import LingerDesignSystem
import XCTest

final class Wave3MarkdownAndStreamingTests: XCTestCase {
    func testMarkdownBlocksHeadingsTablesCodeQuotesListsAndInlineStyles() {
        let md = """
        ## Milestone Summary

        Checked **bold**, *italic*, ~~strike~~, `inline_code`, and snake_case_token.

        > First quoted line
        > - Nested bullet

        | Module | Status | Latency |
        | :--- | :---: | ---: |
        | Rooms | Ready | 12 ms |
        | Chat | Ready | 4 ms |

        - [x] Synced 81 avatars
        - [ ] Wire LiveKit

        1. First step
        2. Second step

        ```swift
        let x = 42
        ```

        ---

        Visit [Docs](https://lingerx.dev/docs) or https://example.com/status.
        """

        let blocks = MarkdownParser.parse(md)
        XCTAssertTrue(blocks.contains { if case .heading(2, _) = $0 { return true }; return false })
        XCTAssertTrue(blocks.contains { if case .quote = $0 { return true }; return false })
        XCTAssertTrue(blocks.contains { if case .rule = $0 { return true }; return false })

        // Verify GFM Table AST
        let table = blocks.compactMap { block -> ([[MdRun]], [MdTableAlignment], [[[MdRun]]])? in
            if case .table(let h, let a, let r) = block { return (h, a, r) }
            return nil
        }.first
        XCTAssertNotNil(table)
        XCTAssertEqual(table?.0.count, 3)
        XCTAssertEqual(table?.1, [.leading, .center, .trailing])
        XCTAssertEqual(table?.2.count, 2)
        XCTAssertEqual(table?.2[0][2].first?.text, "12 ms")

        // Verify Code Block AST
        let code = blocks.compactMap { block -> (String, String, Bool)? in
            if case .code(let lang, let body, let closed) = block { return (lang, body, closed) }
            return nil
        }.first
        XCTAssertEqual(code?.0, "swift")
        XCTAssertEqual(code?.1, "let x = 42")
        XCTAssertEqual(code?.2, true)

        // Verify Task List & Ordered List
        let lists = blocks.compactMap { block -> (Bool, Int, [MdListItem])? in
            if case .list(let ordered, let start, let items) = block { return (ordered, start, items) }
            return nil
        }
        XCTAssertEqual(lists.count, 2)
        XCTAssertEqual(lists[0].2.map(\.checked), [true, false])
        XCTAssertEqual(lists[1].0, true)
        XCTAssertEqual(lists[1].2.count, 2)

        // Verify snake_case stays literal (no accidental italic)
        let inline = MarkdownParser.parseInline("Check snake_case_token and **bold** and `code`")
        XCTAssertTrue(inline.contains { $0.text.contains("snake_case_token") && !$0.italic })
        XCTAssertTrue(inline.contains { $0.text == "bold" && $0.bold })
        XCTAssertTrue(inline.contains { $0.text == "code" && $0.code })

        // Verify link safety policy
        XCTAssertTrue(MarkdownParser.isOpenableLink("https://lingerx.dev/docs"))
        XCTAssertTrue(MarkdownParser.isOpenableLink("mailto:team@lingerx.dev"))
        XCTAssertFalse(MarkdownParser.isOpenableLink("javascript:alert(1)"))
        XCTAssertFalse(MarkdownParser.isOpenableLink("http://insecure.local"))
        XCTAssertFalse(MarkdownParser.isOpenableLink("file:///etc/passwd"))
    }

    func testStreamingIncrementalTokensParseSmoothlyIncludingUnclosedFence() {
        let chunks = [
            "## Progress\n",
            "\nWorking on **streaming",
            " Markdown** updates.\n\n",
            "```swift\nlet step = 1\n",
            "let step2 = 2\n",
            "```\n\nDone.",
        ]

        var accumulated = ""
        for (idx, chunk) in chunks.enumerated() {
            accumulated += chunk
            let blocks = MarkdownParser.parse(accumulated)
            XCTAssertFalse(blocks.isEmpty)
            if idx == 3 || idx == 4 {
                // Mid-stream unclosed code fence must still render as a code block without dropping text
                let openCode = blocks.compactMap { b -> (String, String, Bool)? in
                    if case .code(let l, let c, let closed) = b { return (l, c, closed) }
                    return nil
                }.first
                XCTAssertEqual(openCode?.0, "swift")
                XCTAssertEqual(openCode?.2, false)
                XCTAssertTrue(openCode?.1.contains("let step = 1") == true)
            }
        }

        let finalBlocks = MarkdownParser.parse(accumulated)
        let finalCode = finalBlocks.compactMap { b -> Bool? in
            if case .code(_, _, let closed) = b { return closed }
            return nil
        }.first
        XCTAssertEqual(finalCode, true)
    }

    func testMentionRangesAndPreviewStripping() {
        let text = "@Scout and @Scout Pro please review"
        let ranges = MarkdownParser.mentionRanges(in: text, mentions: ["@Scout", "@Scout Pro"])
        XCTAssertEqual(ranges.count, 2)
        XCTAssertEqual(String(text[ranges[0]]), "@Scout")
        XCTAssertEqual(String(text[ranges[1]]), "@Scout Pro")

        let preview = MarkdownParser.stripMarkdownPreview("## Title\n\n**Hello** `world` [link](https://lingerx.dev)")
        XCTAssertEqual(preview, "Title Hello world link")
    }
}

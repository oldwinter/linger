package dev.oldwinter.lingerx.ui.components

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class MarkdownParserTest {

    @Test
    fun tableKeepsEscapedTrailingPipesAndPipesInsideInlineCode() {
        val table = MarkdownParser.parse("Label | Value\n--- | ---\nA | value\\|\nB | `a | b` |").single() as MdBlock.Table
        assertEquals("value|", table.rows[1][1].single().text)
        assertEquals(MdRun("a | b", code = true), table.rows[2][1].single())
    }

    private fun inline(text: String) = MarkdownParser.parseInline(text)

    @Test
    fun `plain text stays one run`() {
        assertEquals(listOf(MdRun("hello world")), inline("hello world"))
    }

    @Test
    fun `bold italic strike and code runs`() {
        assertEquals(
            listOf(
                MdRun("a "),
                MdRun("bold", bold = true),
                MdRun(" "),
                MdRun("it", italic = true),
                MdRun(" "),
                MdRun("gone", strike = true),
                MdRun(" "),
                MdRun("x = 1", code = true),
            ),
            inline("a **bold** *it* ~~gone~~ `x = 1`"),
        )
    }

    @Test
    fun `nested emphasis and triple delimiters`() {
        assertEquals(
            listOf(MdRun("a ", bold = true), MdRun("b", bold = true, italic = true), MdRun(" c", bold = true)),
            inline("**a *b* c**"),
        )
        assertEquals(listOf(MdRun("x", bold = true, italic = true)), inline("***x***"))
    }

    @Test
    fun `snake_case and unmatched delimiters stay literal`() {
        assertEquals(listOf(MdRun("use snake_case_name here")), inline("use snake_case_name here"))
        assertEquals(listOf(MdRun("2 * 3 = 6")), inline("2 * 3 = 6"))
        assertEquals(listOf(MdRun("open **bold")), inline("open **bold"))
        assertEquals(listOf(MdRun("tick ` alone")), inline("tick ` alone"))
    }

    @Test
    fun `code spans do not parse emphasis inside`() {
        assertEquals(listOf(MdRun("**not bold**", code = true)), inline("`**not bold**`"))
        assertEquals(listOf(MdRun("a`b", code = true)), inline("`` a`b ``"))
    }

    @Test
    fun `escapes produce literal characters`() {
        assertEquals(listOf(MdRun("*not italic*")), inline("\\*not italic\\*"))
    }

    @Test
    fun `markdown links autolinks and bare urls`() {
        assertEquals(
            listOf(MdRun("see "), MdRun("docs", url = "https://example.com/a_(b)"), MdRun(".")),
            inline("see [docs](https://example.com/a_(b))."),
        )
        assertEquals(
            listOf(MdRun("https://x.dev", url = "https://x.dev")),
            inline("<https://x.dev>"),
        )
        assertEquals(
            listOf(MdRun("go to "), MdRun("https://linger.dev/path?q=1", url = "https://linger.dev/path?q=1"), MdRun(", then")),
            inline("go to https://linger.dev/path?q=1, then"),
        )
        assertEquals(
            listOf(MdRun("("), MdRun("https://a.dev", url = "https://a.dev"), MdRun(")")),
            inline("(https://a.dev)"),
        )
    }

    @Test
    fun `bold link label keeps both styles`() {
        assertEquals(
            listOf(MdRun("ship", bold = true, url = "https://a.dev")),
            inline("[**ship**](https://a.dev)"),
        )
    }

    @Test
    fun `only https and mailto links are openable`() {
        assertTrue(MarkdownParser.isOpenableLink("https://a.dev"))
        assertTrue(MarkdownParser.isOpenableLink("mailto:a@b.c"))
        assertFalse(MarkdownParser.isOpenableLink("http://a.dev"))
        assertFalse(MarkdownParser.isOpenableLink("javascript:alert(1)"))
        assertFalse(MarkdownParser.isOpenableLink("intent://x"))
    }

    @Test
    fun `paragraphs keep soft line breaks and split on blank lines`() {
        val blocks = MarkdownParser.parse("line one\nline two\n\nsecond")
        assertEquals(
            listOf(
                MdBlock.Paragraph(listOf(MdRun("line one\nline two"))),
                MdBlock.Paragraph(listOf(MdRun("second"))),
            ),
            blocks,
        )
    }

    @Test
    fun `headings rules and hashtags`() {
        val blocks = MarkdownParser.parse("# Title #\n---\n#hashtag\n### Small")
        assertEquals(
            listOf(
                MdBlock.Heading(1, listOf(MdRun("Title"))),
                MdBlock.Rule,
                MdBlock.Paragraph(listOf(MdRun("#hashtag"))),
                MdBlock.Heading(3, listOf(MdRun("Small"))),
            ),
            blocks,
        )
    }

    @Test
    fun `fenced code keeps content verbatim with language`() {
        val blocks = MarkdownParser.parse("before\n```kotlin\nval x = **1**\n\n  indented\n```\nafter")
        assertEquals(
            listOf(
                MdBlock.Paragraph(listOf(MdRun("before"))),
                MdBlock.Code("kotlin", "val x = **1**\n\n  indented"),
                MdBlock.Paragraph(listOf(MdRun("after"))),
            ),
            blocks,
        )
    }

    @Test
    fun `unclosed fence runs to the end`() {
        assertEquals(listOf(MdBlock.Code("", "a\nb")), MarkdownParser.parse("~~~\na\nb"))
    }

    @Test
    fun `bullet ordered and task lists`() {
        val blocks = MarkdownParser.parse("- one\n- **two**\n\n3. three\n4. four\n\n- [ ] todo\n- [x] done")
        assertEquals(
            listOf(
                MdBlock.ListBlock(
                    ordered = false,
                    start = 1,
                    items = listOf(
                        MdListItem(null, listOf(MdBlock.Paragraph(listOf(MdRun("one"))))),
                        MdListItem(null, listOf(MdBlock.Paragraph(listOf(MdRun("two", bold = true))))),
                    ),
                ),
                MdBlock.ListBlock(
                    ordered = true,
                    start = 3,
                    items = listOf(
                        MdListItem(null, listOf(MdBlock.Paragraph(listOf(MdRun("three"))))),
                        MdListItem(null, listOf(MdBlock.Paragraph(listOf(MdRun("four"))))),
                    ),
                ),
                MdBlock.ListBlock(
                    ordered = false,
                    start = 1,
                    items = listOf(
                        MdListItem(false, listOf(MdBlock.Paragraph(listOf(MdRun("todo"))))),
                        MdListItem(true, listOf(MdBlock.Paragraph(listOf(MdRun("done"))))),
                    ),
                ),
            ),
            blocks,
        )
    }

    @Test
    fun `nested list and blank line between items`() {
        val blocks = MarkdownParser.parse("1. parent\n   - child\n\n2. next")
        assertEquals(
            listOf(
                MdBlock.ListBlock(
                    ordered = true,
                    start = 1,
                    items = listOf(
                        MdListItem(
                            null,
                            listOf(
                                MdBlock.Paragraph(listOf(MdRun("parent"))),
                                MdBlock.ListBlock(
                                    false,
                                    1,
                                    listOf(MdListItem(null, listOf(MdBlock.Paragraph(listOf(MdRun("child")))))),
                                ),
                            ),
                        ),
                        MdListItem(null, listOf(MdBlock.Paragraph(listOf(MdRun("next"))))),
                    ),
                ),
            ),
            blocks,
        )
    }

    @Test
    fun `block quote parses nested blocks`() {
        val blocks = MarkdownParser.parse("> quoted **text**\n> - item\nafter")
        assertEquals(
            listOf(
                MdBlock.Quote(
                    listOf(
                        MdBlock.Paragraph(listOf(MdRun("quoted "), MdRun("text", bold = true))),
                        MdBlock.ListBlock(false, 1, listOf(MdListItem(null, listOf(MdBlock.Paragraph(listOf(MdRun("item"))))))),
                    ),
                ),
                MdBlock.Paragraph(listOf(MdRun("after"))),
            ),
            blocks,
        )
    }

    @Test
    fun `emphasis text is not a list item`() {
        assertEquals(
            listOf(MdBlock.Paragraph(listOf(MdRun("note", italic = true), MdRun(" here")))),
            MarkdownParser.parse("*note* here"),
        )
    }

    @Test
    fun `mention ranges prefer the longest token`() {
        assertEquals(
            listOf(0..5, 11..22),
            mentionRanges("@Scout and @Scout Prime!", listOf("@Scout", "@Scout Prime")),
        )
        assertEquals(emptyList<IntRange>(), mentionRanges("no mentions", listOf("@Scout")))
    }

    @Test
    fun tablePreservesInlineStylesEscapedPipesAndFollowingParagraph() {
        val blocks = MarkdownParser.parse("Summary\n| Name | Done |\n| :--- | ---: |\n| **A** | one\\|two |\nNext")
        assertEquals(3, blocks.size)
        val rows = (blocks[1] as MdBlock.Table).rows
        assertEquals(2, rows.size)
        assertEquals(true, rows[1][0].single().bold)
        assertEquals("one|two", rows[1][1].single().text)
        assertEquals("Next", (blocks.last() as MdBlock.Paragraph).runs.single().text)
    }

    @Test
    fun unmatchedTableColumnsStayLiteral() {
        val blocks = MarkdownParser.parse("A | B | C\n--- | ---\n1 | 2")
        assertEquals(true, blocks.all { it is MdBlock.Paragraph })
    }

    @Test fun trailingEmptyTableCellsDoNotEndTheTableOrAddExtraColumns() {
        val table = MarkdownParser.parse("A | B\n--- | ---\n1 | \n2 |\n| 3 | 4 | \n5 | value\\|").single() as MdBlock.Table
        assertEquals(5, table.rows.size)
        assertTrue(table.rows.all { it.size == 2 })
        assertEquals("", table.rows[1].last().joinToString("") { it.text })
        assertEquals("", table.rows[2].last().joinToString("") { it.text })
        assertEquals("4", table.rows[3].last().single().text)
        assertEquals("value|", table.rows.last().last().single().text)
    }
}

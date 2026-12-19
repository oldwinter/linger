# Extract a table from local documents

In **Library → New → Extract a table from files**, choose up to 24 files. Each file becomes one row in selection order. Choosing a file here does not import it into the Library. The file picker grants access to the selected files only.

1. Set up to 12 columns. Use the label in the source as the column name. For example, `Supplier | Vendor` matches either label and names the column `Supplier`. Choose Text, Number or Date. Under **Column templates**, save a named set or apply one you saved earlier.
2. Choose **Extract table**. Select any cell with the mouse or keyboard to check the original text. PDF references include the page. Line numbers refer to the extracted text, so DOCX line numbers may differ from the layout in Word.
3. Check **Conflict** for distinct values and **Check type** for a value that fails validation. Pick a matching line or use **All lines** to search the document. For a missing label, choose a line before entering a value. Apply or undo a correction without changing the original file.
4. **Stop extraction** keeps completed rows. **Resume extraction** continues unfinished rows while this dialog stays open. **Retry** rereads a single file, preserving corrections on unchanged text. If the file changed or became unavailable, a failed retry retains the previous result. To replace a file or adjust labels, export your work before choosing **Edit files and columns**.
5. **Export CSV** downloads a UTF-8 file with a row number, file name, read status and each column’s value, review status and source location. Unresolved cells stay blank. Failed, unsupported and waiting rows keep their status. Spreadsheet formula prefixes are escaped with an apostrophe, including in names and headers. Handle the downloaded file as sensitive data.

## What matches

Try two UTF-8 text files with the default English columns.

```text
Supplier: North
Total: 1,200.50
Date: 2026-12-19
```

```text
Supplier: South
Total: 210
Total: 240
```

The second row has conflicting totals and a missing date. Blank values and values made only of dashes, underscores or question marks stay unresolved. Labels are literal, case-insensitive and start a line. Use a colon (including full-width), equals sign, tab or two-cell Markdown row. Numbers allow decimal points, comma grouping, currency symbols and percentages. Dates use year-first calendar order with hyphens, slashes, dots or Chinese date markers. Values retain source formatting. Use Text for other formats, such as amounts with a currency code. Check complex layouts manually. The extractor does not infer fields from prose.

## Local limits and privacy

- Supported inputs are UTF-8 TXT and Markdown, text PDFs up to 100 pages and the main body of DOCX files. Scans need OCR first. Encrypted or damaged documents may fail individually. Office package checks apply before reading Word text.
- The limits are 10 MiB per file, 250,000 extracted characters, 10,000 nonempty lines, 8,192 characters per line and 30 seconds per read. DOCX body XML is limited to 2 million characters.
- Processing runs in the signed-in browser. The extractor never sends documents to a model, resolves embedded links or executes document instructions. It adds no server endpoint, CLI command or background job. Closing the dialog, reloading or leaving the page discards the batch.
- Only explicitly saved template names, labels and types persist, up to 20 templates per account and space in this browser. Delete individual templates in the dialog. Signing out or clearing preferences under **This browser** removes local templates.

package audit

import (
	"bytes"
	"encoding/csv"
	"encoding/json"
	"strings"
	"testing"
	"time"

	xnethtml "golang.org/x/net/html"
)

func TestExportJSONFormatAndOfflineVerification(t *testing.T) {
	events := buildSampleAirgapChain(t, 4)
	meta := ReportMeta{
		ReportID:         "rep-2026-12-001",
		TenantID:         "tenant-acme",
		OrganizationName: "Acme Corp Intranet",
		GeneratedAt:      time.Date(2026, 12, 13, 12, 0, 0, 0, time.UTC),
		WindowStart:      time.Date(2026, 12, 13, 10, 0, 0, 0, time.UTC),
		WindowEnd:        time.Date(2026, 12, 13, 12, 0, 0, 0, time.UTC),
		PolicyVersion:    "policy-v4",
	}

	report := BuildComplianceReport(meta, events, EvaluateOptions{})
	rawJSON, err := ExportJSON(report)
	if err != nil {
		t.Fatalf("ExportJSON: %v", err)
	}

	// Verify required top-level and integrity_proof keys for lingerx-license-tool verify-audit compatibility.
	var envelope map[string]any
	if err := json.Unmarshal(rawJSON, &envelope); err != nil {
		t.Fatalf("unmarshal envelope: %v", err)
	}
	for _, key := range []string{"report_meta", "summary", "events", "integrity_proof"} {
		if _, ok := envelope[key]; !ok {
			t.Errorf("JSON export missing required top-level key %q", key)
		}
	}
	proofObj, ok := envelope["integrity_proof"].(map[string]any)
	if !ok {
		t.Fatalf("integrity_proof is not an object: %T", envelope["integrity_proof"])
	}
	for _, key := range []string{"first_seq", "last_seq", "first_prev_hash", "head_hash"} {
		if _, ok := proofObj[key]; !ok {
			t.Errorf("integrity_proof missing required key %q", key)
		}
	}

	// Offline verification succeeds on authentic report.
	vr, err := VerifyReportJSON(rawJSON)
	if err != nil {
		t.Fatalf("VerifyReportJSON: %v", err)
	}
	if !vr.Valid || !vr.ChainResult.Valid || !vr.SummaryMatches {
		t.Fatalf("VerifyReportJSON(authentic) = %+v, want Valid=true", vr)
	}
	if vr.RecomputedSummary.Verdict != VerdictZeroExfiltrationVerified {
		t.Fatalf("Recomputed verdict = %q, want ZERO_EXFILTRATION_VERIFIED", vr.RecomputedSummary.Verdict)
	}

	// Tampering with exported JSON event bytes fails offline verification at exact seq.
	tamperedReport := report
	tamperedReport.Events = cloneEvents(report.Events)
	tamperedReport.Events[2].BytesSent += 1
	tamperedJSON, err := ExportJSON(tamperedReport)
	if err != nil {
		t.Fatalf("ExportJSON(tampered): %v", err)
	}
	tamperedVR, err := VerifyReportJSON(tamperedJSON)
	if err != nil {
		t.Fatalf("VerifyReportJSON(tampered): %v", err)
	}
	if tamperedVR.Valid || tamperedVR.ChainResult.FirstInvalidSeq != 3 {
		t.Fatalf("VerifyReportJSON(tampered) = %+v, want Valid=false FirstInvalidSeq=3", tamperedVR)
	}

	// Forging summary counters while keeping chain intact is also rejected by VerifyReportJSON.
	forgedSummaryReport := report
	forgedSummaryReport.Summary.InternetBytesSent = 12345
	forgedJSON, err := ExportJSON(forgedSummaryReport)
	if err != nil {
		t.Fatalf("ExportJSON(forged summary): %v", err)
	}
	forgedVR, err := VerifyReportJSON(forgedJSON)
	if err != nil {
		t.Fatalf("VerifyReportJSON(forged summary): %v", err)
	}
	if forgedVR.Valid || forgedVR.SummaryMatches {
		t.Fatalf("VerifyReportJSON must detect forged summary, got %+v", forgedVR)
	}

	// Windowed non-genesis slice (seq 2..4) exports and verifies via its IntegrityProof anchor.
	windowSlice := cloneEvents(events[1:4])
	windowReport := BuildComplianceReport(meta, windowSlice, EvaluateOptions{
		WindowAnchorSeq:      windowSlice[0].Seq,
		WindowAnchorPrevHash: windowSlice[0].PrevHash,
	})
	windowJSON, err := ExportJSON(windowReport)
	if err != nil {
		t.Fatalf("ExportJSON(window): %v", err)
	}
	windowVR, err := VerifyReportJSON(windowJSON)
	if err != nil || !windowVR.Valid || windowVR.ChainResult.FirstSeq != 2 || windowVR.ChainResult.LastSeq != 4 {
		t.Fatalf("VerifyReportJSON(window) = (%+v, %v), want Valid=true seq 2..4", windowVR, err)
	}
}

func TestExportCSVFormulaInjectionSanitizationAndRFC4180(t *testing.T) {
	// Unit-test every formula trigger prefix directly.
	formulaCases := []struct {
		in   string
		want string
	}{
		{"=CMD|' /C calc'!A0", "'=CMD|' /C calc'!A0"},
		{"+1+1", "'+1+1"},
		{"-2+3+cmd|' /C calc'!A0", "'-2+3+cmd|' /C calc'!A0"},
		{"@SUM(1+1)*cmd|' /C calc'!A0", "'@SUM(1+1)*cmd|' /C calc'!A0"},
		{"\t=1+1", "'\t=1+1"},
		{"\r=1+1", "'\r=1+1"},
		{"\n=1+1", "'\n=1+1"},
		{"  =HYPERLINK(\"evil\")", "'  =HYPERLINK(\"evil\")"},
		{"safe-actor-01", "safe-actor-01"},
		{"private_lan", "private_lan"},
		{"1024", "1024"},
		{"", ""},
	}
	for _, tc := range formulaCases {
		if got := SanitizeCSVCell(tc.in); got != tc.want {
			t.Errorf("SanitizeCSVCell(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}

	// Full ExportCSV test with formula payloads embedded in audit events.
	events := []AuditEvent{
		{
			Seq:                    1,
			TenantID:               "=HYPERLINK(\"calc\")",
			EventID:                "evt-csv-1",
			EventType:              EventTypeEgressAttempt,
			OccurredAt:             time.Date(2026, 12, 13, 10, 0, 0, 0, time.UTC),
			ActorID:                "+cmd|' /C calc'!A0",
			ActorRole:              "-admin",
			ComputerID:             "@SUM(A1:A2)",
			Action:                 "\t=IMPORTXML()",
			Outcome:                "\r=1+1",
			PolicyVersion:          "v1,with,commas \"quoted\"",
			NetworkMode:            "strict_airgap",
			DomainClass:            DomainClassPrivateLAN,
			TargetHost:             "macstudio.corp.local",
			BytesSent:              128,
			RedactedTotal:          2,
			RedactedCategoryCounts: map[string]int{"TAX_ID": 1, "CONTRACT": 1},
			AirgapLocked:           true,
			PrevHash:               GenesisPrevHash,
			EventHash:              strings.Repeat("a", 64),
		},
	}

	rawCSV, err := ExportCSV(events)
	if err != nil {
		t.Fatalf("ExportCSV: %v", err)
	}
	// RFC 4180 CRLF line endings.
	if !bytes.Contains(rawCSV, []byte("\r\n")) {
		t.Fatal("ExportCSV must use RFC 4180 CRLF line endings")
	}

	records, err := csv.NewReader(bytes.NewReader(rawCSV)).ReadAll()
	if err != nil {
		t.Fatalf("csv.Reader.ReadAll: %v", err)
	}
	if len(records) != 2 {
		t.Fatalf("CSV rows = %d, want 2 (header + 1 data row)", len(records))
	}
	row := records[1]
	if row[1] != "'=HYPERLINK(\"calc\")" {
		t.Errorf("tenant_id cell = %q, want neutralized formula", row[1])
	}
	if row[5] != "'+cmd|' /C calc'!A0" {
		t.Errorf("actor_id cell = %q, want neutralized formula", row[5])
	}
	if row[6] != "'-admin" {
		t.Errorf("actor_role cell = %q, want neutralized formula", row[6])
	}
	if row[7] != "'@SUM(A1:A2)" {
		t.Errorf("computer_id cell = %q, want neutralized formula", row[7])
	}
	if row[8] != "'\t=IMPORTXML()" {
		t.Errorf("action cell = %q, want neutralized tab formula", row[8])
	}
	// Go's encoding/csv Writer with UseCRLF=true quotes fields containing CR and
	// strips bare CR; the leading single quote still neutralizes the formula.
	if row[9] != "'=1+1" {
		t.Errorf("outcome cell = %q, want neutralized formula prefix \"'=1+1\"", row[9])
	}
	if row[10] != "v1,with,commas \"quoted\"" {
		t.Errorf("RFC 4180 quoted/comma field round-trip = %q", row[10])
	}
	if row[22] != "CONTRACT=1;TAX_ID=1" {
		t.Errorf("redacted_categories cell = %q, want deterministic sorted CONTRACT=1;TAX_ID=1", row[22])
	}
}

func TestExportHTMLZeroExternalResourcesPrintStylesAndXSSEscaping(t *testing.T) {
	events := buildSampleAirgapChain(t, 2)
	clean := BuildComplianceReport(ReportMeta{}, events, EvaluateOptions{})
	cleanHTML, err := ExportHTML(clean, HTMLExportOptions{})
	if err != nil || !bytes.Contains(cleanHTML, []byte(VerdictZeroExfiltrationVerified)) {
		t.Fatalf("valid airgap certificate missing its verdict: %v", err)
	}
	// Inject hostile XSS payloads into rendered metadata and event fields.
	xssScript := `<script>alert("xss")</script>`
	xssImg := `"><img src=x onerror=alert(1)>`
	xssAttr := `' onmouseover='alert(2)`

	events[0].ActorID = xssScript
	events[0].Action = xssImg
	events[0].Outcome = xssAttr
	// Matching hashes cannot certify a structurally invalid outcome.
	h1, err := ComputeEventHash(events[0])
	if err != nil {
		t.Fatalf("ComputeEventHash(0): %v", err)
	}
	events[0].EventHash = h1
	events[1].PrevHash = h1
	h2, err := ComputeEventHash(events[1])
	if err != nil {
		t.Fatalf("ComputeEventHash(1): %v", err)
	}
	events[1].EventHash = h2

	report := BuildComplianceReport(ReportMeta{
		ReportID:         `rep-</title><script>pwn()</script>`,
		TenantID:         "tenant-acme",
		OrganizationName: `Acme <b>&</b> <script>evil()</script>`,
		GeneratedAt:      time.Date(2026, 12, 13, 12, 0, 0, 0, time.UTC),
		WindowStart:      time.Date(2026, 12, 13, 10, 0, 0, 0, time.UTC),
		WindowEnd:        time.Date(2026, 12, 13, 12, 0, 0, 0, time.UTC),
		PolicyVersion:    "policy-v4",
	}, events, EvaluateOptions{})

	rawHTML, err := ExportHTML(report, HTMLExportOptions{})
	if err != nil {
		t.Fatalf("ExportHTML: %v", err)
	}
	html := string(rawHTML)
	lower := strings.ToLower(html)
	if report.Summary.ChainVerified || strings.Contains(html, string(VerdictZeroExfiltrationVerified)) {
		t.Fatal("invalid outcome received a zero-exfiltration certificate")
	}

	// 1. Strict XSS escaping assertions: verify raw tags are escaped AND parse the
	// real HTML DOM to prove zero injected elements or event-handler attributes exist.
	for _, forbiddenRaw := range []string{
		"<script",
		"</script>",
		"<img ",
		`"><img`,
		"</title><script>",
	} {
		if strings.Contains(lower, strings.ToLower(forbiddenRaw)) {
			t.Errorf("rendered HTML contains unescaped XSS fragment %q", forbiddenRaw)
		}
	}
	if !strings.Contains(html, "&lt;script&gt;alert(&#34;xss&#34;)&lt;/script&gt;") {
		t.Error("expected HTML-escaped actor XSS payload in output")
	}
	if !strings.Contains(html, "&#34;&gt;&lt;img src=x onerror=alert(1)&gt;") {
		t.Error("expected HTML-escaped img XSS payload in output")
	}
	doc, err := xnethtml.Parse(strings.NewReader(html))
	if err != nil {
		t.Fatalf("parse rendered HTML DOM: %v", err)
	}
	var walkDOM func(n *xnethtml.Node)
	walkDOM = func(n *xnethtml.Node) {
		if n.Type == xnethtml.ElementNode {
			switch strings.ToLower(n.Data) {
			case "script", "img", "link", "iframe", "object", "embed":
				t.Errorf("forbidden HTML element <%s> found in compliance certificate DOM", n.Data)
			}
			for _, attr := range n.Attr {
				k := strings.ToLower(attr.Key)
				v := strings.ToLower(attr.Val)
				if strings.HasPrefix(k, "on") {
					t.Errorf("forbidden event-handler attribute %q=%q found on <%s>", attr.Key, attr.Val, n.Data)
				}
				if (k == "href" || k == "src") && (strings.HasPrefix(v, "http://") || strings.HasPrefix(v, "https://") || strings.HasPrefix(v, "//") || strings.HasPrefix(v, "javascript:")) {
					t.Errorf("forbidden external/script attribute %q=%q on <%s>", attr.Key, attr.Val, n.Data)
				}
			}
		}
		for c := n.FirstChild; c != nil; c = c.NextSibling {
			walkDOM(c)
		}
	}
	walkDOM(doc)

	// 2. Strict zero-external-resource assertions (zero CDN/fonts/external links/scripts).
	for _, forbiddenExternal := range []string{
		"http://",
		"https://",
		"//cdn",
		"<link",
		"<iframe",
		"<object",
		"<embed",
		"@import",
		"url(",
		"fonts.googleapis",
		"fonts.gstatic",
	} {
		if strings.Contains(lower, forbiddenExternal) {
			t.Errorf("rendered HTML must contain zero external references, found %q", forbiddenExternal)
		}
	}

	// 3. Required @media print rules, compliance verdict seal, integrity proof, and offline CLI instructions.
	for _, required := range []string{
		"@media print",
		"print-color-adjust: exact",
		string(VerdictChainIntegrityViolation),
		report.IntegrityProof.FirstPrevHash,
		report.IntegrityProof.HeadHash,
		"lingerx-license-tool verify-audit --file &lt;report.json&gt;",
	} {
		if !strings.Contains(html, required) {
			t.Errorf("rendered HTML missing required content %q", required)
		}
	}

	// Custom filename in footer command is also escaped cleanly.
	customHTML, err := ExportHTML(report, HTMLExportOptions{
		ReportFilename: "acme-2026-12.json",
	})
	if err != nil {
		t.Fatalf("ExportHTML(custom filename): %v", err)
	}
	if !strings.Contains(string(customHTML), "lingerx-license-tool verify-audit --file acme-2026-12.json") {
		t.Error("expected custom filename in offline verification footer command")
	}
}

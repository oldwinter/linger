package lingercontext

import (
	"fmt"
	"strings"
	"testing"
)

func TestIsWindowsReservedDeviceNameMatrix(t *testing.T) {
	reserved := []string{
		"CON", "con", "Con",
		"PRN", "prn",
		"AUX", "aux",
		"NUL", "nul",
		"CONIN", "conin",
		"CONOUT", "conout",
		"CONIN$", "conin$",
		"CONOUT$", "conout$",
		"CON.txt", "con.tar.gz",
		"con .txt", "con   .txt", "con . .txt", "con..txt",
		"nul .txt", "aux .txt", "prn .txt",
		"conin .txt", "conout .txt", "conin$ .txt", "conout$ .txt",
		"con ", "con.", "nul ", "aux.",
		"CON:stream", "conin :$DATA",
		"COM\u00b9", "COM\u00b2", "COM\u00b3",
		"com\u00b9.log", "com\u00b2 .txt", "com\u00b3 .md",
		"LPT\u00b9", "LPT\u00b2", "LPT\u00b3",
		"lpt\u00b9.txt", "lpt\u00b2 .txt", "lpt\u00b3 .log",
	}
	for d := 0; d <= 9; d++ {
		reserved = append(reserved,
			fmt.Sprintf("COM%d", d),
			fmt.Sprintf("com%d.txt", d),
			fmt.Sprintf("com%d .txt", d),
			fmt.Sprintf("LPT%d", d),
			fmt.Sprintf("lpt%d.txt", d),
			fmt.Sprintf("lpt%d .txt", d),
		)
	}
	for _, seg := range reserved {
		if !isWindowsReservedDeviceName(seg) {
			t.Errorf("isWindowsReservedDeviceName(%q) = false, want true", seg)
		}
	}

	allowed := []string{
		"",
		".",
		"..",
		".hidden.md",
		"console.txt",
		"config.yaml",
		"community.md",
		"aux_notes.txt",
		"normal.txt",
		"null.txt",
		"printer.txt",
		"com.txt",
		"lpt.txt",
		"com10.txt",
		"lpt10.txt",
		"com1a.txt",
		"conin_log.txt",
		"conout_log.txt",
		"conin2.txt",
		"conout2.txt",
		"draft .txt",
		"foo.",
		"foo ",
		"com\u00b4.txt",
	}
	for _, seg := range allowed {
		if isWindowsReservedDeviceName(seg) {
			t.Errorf("isWindowsReservedDeviceName(%q) = true, want false", seg)
		}
	}
}

func TestValidateWindowsRelativePathMatrix(t *testing.T) {
	reservedPaths := []string{
		"CON",
		"PRN",
		"AUX",
		"NUL",
		"CONIN",
		"CONOUT",
		"CONIN$",
		"CONOUT$",
		"con.txt",
		"con .txt",
		"con   .txt",
		"nul .txt",
		"aux .txt",
		"prn .txt",
		"com0",
		"COM0",
		"com0.txt",
		"com0 .txt",
		"com1 .txt",
		"COM9.log",
		"lpt0",
		"LPT0",
		"lpt0.txt",
		"lpt0 .txt",
		"lpt1 .txt",
		"LPT9.log",
		"conin.txt",
		"conin .txt",
		"conout.txt",
		"conout .txt",
		"CONIN$.txt",
		"CONOUT$.txt",
		"CONIN$ .txt",
		"CONOUT$ .txt",
		"COM\u00b9",
		"COM\u00b2.log",
		"COM\u00b3",
		"com\u00b9 .txt",
		"LPT\u00b9",
		"LPT\u00b2.txt",
		"LPT\u00b3",
		"lpt\u00b3 .txt",
		"notes/con .txt",
		"notes/CONIN/report.txt",
		"notes/COM0/report.txt",
		"notes/LPT0/report.txt",
		"notes/nul .txt/report.txt",
	}
	for _, rel := range reservedPaths {
		err := validateWindowsRelativePath(rel)
		if err == nil {
			t.Errorf("validateWindowsRelativePath(%q) = nil, want reserved-name error", rel)
			continue
		}
		if !strings.Contains(err.Error(), "reserved Windows name") {
			t.Errorf("validateWindowsRelativePath(%q) = %q, want reserved Windows name error", rel, err.Error())
		}
	}

	unrepresentablePaths := []string{
		"",
		".",
		"..",
		"notes/",
		"/notes",
		"notes//file.txt",
		"notes/.",
		"notes/..",
		"con ",
		"con.",
		"foo.",
		"foo ",
		"notes/con ",
		"notes/foo.",
		"notes/a:stream",
		"notes/CON:stream",
		"notes/a<b.txt",
		"notes/a>b.txt",
		"notes/a\"b.txt",
		"notes/a\\b.txt",
		"notes/a|b.txt",
		"notes/a?b.txt",
		"notes/a*b.txt",
		"notes/a\x00b.txt",
		"notes/con\t.txt",
	}
	for _, rel := range unrepresentablePaths {
		err := validateWindowsRelativePath(rel)
		if err == nil {
			t.Errorf("validateWindowsRelativePath(%q) = nil, want unrepresentable error", rel)
			continue
		}
		if !strings.Contains(err.Error(), "not representable on Windows") {
			t.Errorf("validateWindowsRelativePath(%q) = %q, want not representable error", rel, err.Error())
		}
	}

	allowedPaths := []string{
		"console.txt",
		"config.yaml",
		"community.md",
		"aux_notes.txt",
		"normal.txt",
		"null.txt",
		"com10.txt",
		"lpt10.txt",
		"conin_log.txt",
		"conout_log.txt",
		"notes/console.txt",
		"notes/config.yaml",
		"notes/community.md",
		"notes/aux_notes.txt",
		"notes/normal.txt",
		"notes/draft .txt",
		".teamhub/cli/config.json",
		"Donn\u00e9es/normal file.md",
		"notes/My Report (v1.2).md",
	}
	for _, rel := range allowedPaths {
		if err := validateWindowsRelativePath(rel); err != nil {
			t.Errorf("validateWindowsRelativePath(%q) = %v, want nil", rel, err)
		}
	}
}

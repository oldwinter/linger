package agentregistry

import (
	"archive/zip"
	"bytes"
	"os"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/skill"
)

func TestBackgroundCardExcerpt(t *testing.T) {
	for label, limit := range map[string]int{"background-context-card.md": 2400, "style-profile.md": 3600, "other": 800} {
		note := strings.Repeat("\U0001F33F", limit)
		if got := knowledgeExcerpt(note, label); got != note {
			t.Fatalf("%s lost content", label)
		}
		if got := knowledgeExcerpt(note+"x", label); utf8.RuneCountInString(got) != limit || !strings.HasSuffix(got, "...") {
			t.Fatalf("incorrect excerpt for %s", label)
		}
	}
}

func TestSkillAssetsZIPRoundTrip(t *testing.T) {
	files := []skill.PackageFile{
		{Path: "SKILL.md", Content: []byte("---\nname: briefing\ndescription: Weekly brief\n---\n# Summary\n")},
		{Path: "assets/sections/intro.md", Content: []byte("# Introduction\n")},
		{Path: "assets/data.csv", Content: []byte("a,b\r\n1,2\r\n")},
		{Path: "references/auth-and-config.md", Content: []byte("Login steps")},
		{Path: "1:/notes.md", Content: []byte("Notes")},
		{Path: "references/token-budget.md", Content: []byte("Example")},
		{Path: "references/logo.png", Content: []byte{0, 1, 2, 255}},
	}
	var buf bytes.Buffer
	if err := writeSkillPackageZIP(&buf, "briefing", files); err != nil {
		t.Fatal(err)
	}
	pkg, err := skill.ParsePackage(bytes.NewReader(buf.Bytes()), int64(buf.Len()), skill.DefaultPackageLimits())
	if err != nil {
		t.Fatal(err)
	}
	if len(pkg.Files) != len(files) {
		t.Fatal("files lost")
	}
	for _, want := range files {
		found := false
		for _, got := range pkg.Files {
			if want.Path == got.Path && bytes.Equal(want.Content, got.Content) {
				found = true
			}
		}
		if !skill.SafeSkillFilePath(want.Path) {
			t.Fatalf("cannot read archived file %q", want.Path)
		}
		if !found {
			t.Fatal(want.Path)
		}
	}
}

func TestSkillAssetsRejectUnsafeZIP(t *testing.T) {
	for _, name := range []string{
		".env", ".env.local", "secrets/.env", "config/.keys/info.txt", "references/id_rsa", "examples/id_ed25519",
		"config/server.pem", "config/credentials.json", "mycert.pfx", "server.key", "keys/store.jks",
		"db.kdbx", "private.ppk", "client.p12", "server.keystore", "config/cert.PEM.bak",
		"assets/../file.md", "/assets/file.md", "assets/C:/drive.txt", "assets/.env.local", "assets/.ssh/id_rsa", "assets/server.PEM",
		"assets/private-key.txt", "assets/keys/api_key.json", "assets/credentials.json", "assets/secret.txt", "assets/a\\b.txt", "assets/link.txt",
	} {
		var buf bytes.Buffer
		w := zip.NewWriter(&buf)
		md, err := w.Create("SKILL.md")
		if err != nil {
			t.Fatal(err)
		}
		if _, err = md.Write([]byte("---\nname: brief\ndescription: Weekly brief\n---\n# Brief\n")); err != nil {
			t.Fatal(err)
		}
		h := &zip.FileHeader{Name: name}
		if name == "assets/link.txt" {
			h.SetMode(os.ModeSymlink | 0777)
		} else if skill.SafeSkillFilePath(name) {
			t.Errorf("unsafe historical path %q", name)
		}
		f, err := w.CreateHeader(h)
		if err != nil {
			t.Fatal(err)
		}
		if _, err = f.Write([]byte("../outside")); err != nil {
			t.Fatal(err)
		}
		if err = w.Close(); err != nil {
			t.Fatal(err)
		}
		if _, err = skill.ParsePackage(bytes.NewReader(buf.Bytes()), int64(buf.Len()), skill.DefaultPackageLimits()); err == nil {
			t.Errorf("accepted %q", name)
		}
	}
}

func TestSkillAssetsRejectHiddenWrapper(t *testing.T) {
	var buf bytes.Buffer
	files := []skill.PackageFile{
		{Path: "SKILL.md", Content: []byte("---\nname: brief\ndescription: Brief\n---\n# Brief\n")},
	}
	if err := writeSkillPackageZIP(&buf, ".hidden", files); err != nil {
		t.Fatal(err)
	}
	if _, err := skill.ParsePackage(bytes.NewReader(buf.Bytes()), int64(buf.Len()), skill.DefaultPackageLimits()); err == nil {
		t.Fatal("hidden wrapper was stripped before validation")
	}
}

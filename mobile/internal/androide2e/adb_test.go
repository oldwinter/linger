package androide2e

import (
	"archive/zip"
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestShellQuotePreservesDeepLinkSpecialChars(t *testing.T) {
	uri := "lingerx://pair?v=1&host=127.0.0.1&port=48210&tls=1&fp=abc_123-XYZ&code=sec'ret&name=Android+E2E"
	quoted := ShellQuote(uri)
	if !strings.HasPrefix(quoted, "'") || !strings.HasSuffix(quoted, "'") {
		t.Fatalf("expected single-quoted string, got %q", quoted)
	}
	if !strings.Contains(quoted, "v=1&host=127.0.0.1&port=48210") {
		t.Fatalf("expected ampersands preserved inside single quotes, got %q", quoted)
	}
	if !strings.Contains(quoted, `sec'\''ret`) {
		t.Fatalf("expected embedded single quote escaped, got %q", quoted)
	}
}

func TestABIForMyGoPlatform(t *testing.T) {
	cases := []struct {
		abi     string
		want    string
		wantErr bool
	}{
		{"arm64-v8a", "android/arm64", false},
		{"x86_64", "android/amd64", false},
		{"armeabi-v7a", "android/arm", false},
		{"mips64", "", true},
		{"", "", true},
	}
	for _, tc := range cases {
		got, err := ABIForMyGoPlatform(tc.abi)
		if tc.wantErr {
			if err == nil {
				t.Errorf("ABIForMyGoPlatform(%q) expected error, got %q", tc.abi, got)
			}
			continue
		}
		if err != nil || got != tc.want {
			t.Errorf("ABIForMyGoPlatform(%q) = (%q, %v), want (%q, nil)", tc.abi, got, err, tc.want)
		}
	}
}

func TestVerifyAPKContainsABI(t *testing.T) {
	writeFakeAPK := func(t *testing.T, entries []string) string {
		t.Helper()
		p := filepath.Join(t.TempDir(), "test.apk")
		f, err := os.Create(p)
		if err != nil {
			t.Fatalf("create fake apk: %v", err)
		}
		zw := zip.NewWriter(f)
		for _, name := range entries {
			w, err := zw.Create(name)
			if err != nil {
				t.Fatalf("zip create %s: %v", name, err)
			}
			_, _ = w.Write([]byte("ELF"))
		}
		if err := zw.Close(); err != nil {
			t.Fatalf("zip close: %v", err)
		}
		if err := f.Close(); err != nil {
			t.Fatalf("file close: %v", err)
		}
		return p
	}

	x86APK := writeFakeAPK(t, []string{"AndroidManifest.xml", "lib/x86_64/libmygoapp.so"})
	abis, err := VerifyAPKContainsABI(x86APK, "x86_64")
	if err != nil {
		t.Fatalf("expected x86_64 APK to match x86_64 device: %v", err)
	}
	if len(abis) != 1 || abis[0] != "x86_64" {
		t.Fatalf("unexpected packaged ABIs: %v", abis)
	}

	armAPK := writeFakeAPK(t, []string{"AndroidManifest.xml", "lib/arm64-v8a/libmygoapp.so"})
	if _, err := VerifyAPKContainsABI(armAPK, "x86_64"); err == nil {
		t.Fatal("expected arm64-only APK on x86_64 emulator to fail ABI check")
	} else if !strings.Contains(err.Error(), "mygo build -platform android/amd64") {
		t.Fatalf("expected actionable rebuild hint in error, got: %v", err)
	}
}

func TestParseAndSelectADBDevices(t *testing.T) {
	raw := `List of devices attached
emulator-5554          device product:sdk_gphone64_x86_64 model:sdk_gphone64_x86_64 device:emu64xa transport_id:1
R5CW12345AB            offline usb:1-1 transport_id:2
`
	devs := ParseADBDevices(raw)
	if len(devs) != 2 {
		t.Fatalf("expected 2 devices, got %d (%+v)", len(devs), devs)
	}
	sel, err := SelectDevice(devs, "")
	if err != nil {
		t.Fatalf("SelectDevice sole online: %v", err)
	}
	if sel.Serial != "emulator-5554" || sel.Model != "sdk_gphone64_x86_64" {
		t.Fatalf("unexpected selected device: %+v", sel)
	}

	if _, err := SelectDevice(devs, "R5CW12345AB"); err == nil {
		t.Fatal("expected error for offline preferred serial")
	}
	if _, err := SelectDevice(nil, ""); err == nil {
		t.Fatal("expected error when no devices connected")
	}

	twoOnline := []ADBDevice{
		{Serial: "emulator-5554", State: "device"},
		{Serial: "R5CW12345AB", State: "device"},
	}
	if _, err := SelectDevice(twoOnline, ""); err == nil {
		t.Fatal("expected error when multiple online devices exist without --serial")
	}
	if got, err := SelectDevice(twoOnline, "R5CW12345AB"); err != nil || got.Serial != "R5CW12345AB" {
		t.Fatalf("expected explicit serial selection to succeed, got (%+v, %v)", got, err)
	}
}

func TestParseScreenSize(t *testing.T) {
	out := "Physical size: 1080x2400\nOverride size: 1080x1920\n"
	w, h, err := ParseScreenSize(out)
	if err != nil {
		t.Fatalf("ParseScreenSize: %v", err)
	}
	if w != 1080 || h != 1920 {
		t.Fatalf("got %dx%d, want 1080x1920 (override preferred)", w, h)
	}
	if _, _, err := ParseScreenSize("no dimensions"); err == nil {
		t.Fatal("expected error for malformed wm size output")
	}
}

type captureCmdRunner struct {
	lastName string
	lastArgs []string
}

func (c *captureCmdRunner) Run(_ context.Context, name string, args ...string) ([]byte, error) {
	c.lastName = name
	c.lastArgs = append([]string(nil), args...)
	return nil, nil
}

func TestADBInputTextQuotesAndEncodesSpaces(t *testing.T) {
	rec := &captureCmdRunner{}
	adb := NewADB("adb", "emulator-5554", rec)

	if err := adb.InputText(context.Background(), ""); err == nil {
		t.Fatal("expected error on empty text")
	}
	if err := adb.InputText(context.Background(), "android-e2e-ping 42"); err != nil {
		t.Fatalf("InputText: %v", err)
	}
	joined := strings.Join(rec.lastArgs, " ")
	if !strings.Contains(joined, "input text 'android-e2e-ping%s42'") {
		t.Fatalf("unexpected adb InputText command args: %q", joined)
	}
}

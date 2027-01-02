package localtools

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"unicode/utf16"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

func writeFakeAppBundle(t *testing.T, parentDir, bundleFileName string, infoPlist []byte) string {
	t.Helper()
	bundleDir := filepath.Join(parentDir, bundleFileName)
	contentsDir := filepath.Join(bundleDir, "Contents")
	if err := os.MkdirAll(contentsDir, 0o755); err != nil {
		t.Fatalf("MkdirAll(%s): %v", contentsDir, err)
	}
	if infoPlist != nil {
		if err := os.WriteFile(filepath.Join(contentsDir, "Info.plist"), infoPlist, 0o600); err != nil {
			t.Fatalf("WriteFile(Info.plist): %v", err)
		}
	}
	return bundleDir
}

func makeXMLInfoPlist(entries [][2]string, extraBody string) []byte {
	var buf strings.Builder
	buf.WriteString(`<?xml version="1.0" encoding="UTF-8"?>` + "\n")
	buf.WriteString(`<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">` + "\n")
	buf.WriteString(`<plist version="1.0"><dict>` + "\n")
	for _, kv := range entries {
		fmt.Fprintf(&buf, "<key>%s</key><string>%s</string>\n", kv[0], kv[1])
	}
	buf.WriteString(extraBody)
	buf.WriteString("</dict></plist>\n")
	return []byte(buf.String())
}

// encodeTestBplist00 encodes a string-keyed top-level dictionary (with optional
// boolean filler entries) into a valid Apple binary plist (bplist00) payload.
func encodeTestBplist00(entries [][2]string, boolKeys []string) []byte {
	type bplistObj struct {
		raw []byte
	}
	encodeLen := func(highNibble byte, count int) []byte {
		if count < 0x0F {
			return []byte{highNibble | byte(count)}
		}
		if count <= 0xFF {
			return []byte{highNibble | 0x0F, 0x10, byte(count)}
		}
		out := []byte{highNibble | 0x0F, 0x11, 0, 0}
		binary.BigEndian.PutUint16(out[2:], uint16(count))
		return out
	}
	encodeStr := func(s string) []byte {
		isASCII := true
		for i := 0; i < len(s); i++ {
			if s[i] >= 0x80 {
				isASCII = false
				break
			}
		}
		if isASCII {
			hdr := encodeLen(0x50, len(s))
			return append(hdr, s...)
		}
		units := utf16.Encode([]rune(s))
		hdr := encodeLen(0x60, len(units))
		raw := make([]byte, len(hdr)+len(units)*2)
		copy(raw, hdr)
		for i, u := range units {
			binary.BigEndian.PutUint16(raw[len(hdr)+i*2:], u)
		}
		return raw
	}

	totalEntries := len(entries) + len(boolKeys)
	// Object 0 is the root dict; keys and values follow.
	objs := make([]bplistObj, 1, 1+totalEntries*2)
	keyRefs := make([]int, 0, totalEntries)
	valRefs := make([]int, 0, totalEntries)
	for _, kv := range entries {
		keyRefs = append(keyRefs, len(objs))
		objs = append(objs, bplistObj{raw: encodeStr(kv[0])})
		valRefs = append(valRefs, len(objs))
		objs = append(objs, bplistObj{raw: encodeStr(kv[1])})
	}
	for _, bk := range boolKeys {
		keyRefs = append(keyRefs, len(objs))
		objs = append(objs, bplistObj{raw: encodeStr(bk)})
		valRefs = append(valRefs, len(objs))
		objs = append(objs, bplistObj{raw: []byte{0x09}}) // boolean true
	}

	objRefSize := 1
	if len(objs) > 255 {
		objRefSize = 2
	}
	dictHdr := encodeLen(0xD0, totalEntries)
	dictBody := make([]byte, 0, len(dictHdr)+totalEntries*2*objRefSize)
	dictBody = append(dictBody, dictHdr...)
	writeRef := func(ref int) {
		if objRefSize == 1 {
			dictBody = append(dictBody, byte(ref))
		} else {
			dictBody = binary.BigEndian.AppendUint16(dictBody, uint16(ref))
		}
	}
	for _, r := range keyRefs {
		writeRef(r)
	}
	for _, r := range valRefs {
		writeRef(r)
	}
	objs[0] = bplistObj{raw: dictBody}

	var buf bytes.Buffer
	buf.WriteString("bplist00")
	offsets := make([]int, len(objs))
	for i, obj := range objs {
		offsets[i] = buf.Len()
		buf.Write(obj.raw)
	}
	offsetTableOffset := buf.Len()
	offsetIntSize := 1
	if offsetTableOffset > 255 {
		offsetIntSize = 2
	}
	if offsetTableOffset > 65535 {
		offsetIntSize = 4
	}
	for _, off := range offsets {
		switch offsetIntSize {
		case 1:
			buf.WriteByte(byte(off))
		case 2:
			var b [2]byte
			binary.BigEndian.PutUint16(b[:], uint16(off))
			buf.Write(b[:])
		case 4:
			var b [4]byte
			binary.BigEndian.PutUint32(b[:], uint32(off))
			buf.Write(b[:])
		}
	}
	var trailer [32]byte
	trailer[6] = byte(offsetIntSize)
	trailer[7] = byte(objRefSize)
	binary.BigEndian.PutUint64(trailer[8:16], uint64(len(objs)))
	binary.BigEndian.PutUint64(trailer[16:24], 0)
	binary.BigEndian.PutUint64(trailer[24:32], uint64(offsetTableOffset))
	buf.Write(trailer[:])
	return buf.Bytes()
}

func setupDarwinSpotlightDisabledEnv(t *testing.T, searchDirs []string, homeDir string) (getLookups func() []string, resetLookups func()) {
	t.Helper()
	origGOOS := darwinBundleLookupGOOS
	origSearchDirs := darwinAppSearchDirs
	origHomeDir := darwinUserHomeDir
	origRunningPID := lookupRunningAppPIDByName
	origAppPath := appPathByName
	origMDLS := lookupBundleIDByMDLS
	origLookupByName := lookupAppBundleByName
	t.Cleanup(func() {
		darwinBundleLookupGOOS = origGOOS
		darwinAppSearchDirs = origSearchDirs
		darwinUserHomeDir = origHomeDir
		lookupRunningAppPIDByName = origRunningPID
		appPathByName = origAppPath
		lookupBundleIDByMDLS = origMDLS
		lookupAppBundleByName = origLookupByName
	})

	darwinBundleLookupGOOS = "darwin"
	darwinAppSearchDirs = func() []string { return searchDirs }
	darwinUserHomeDir = func() string { return homeDir }
	lookupRunningAppPIDByName = func(context.Context, string) (int, error) {
		return 0, errors.New("app not running")
	}
	appPathByName = func(context.Context, string) string { return "" }
	lookupBundleIDByMDLS = func(context.Context, string) string { return "" }

	var calls []string
	lookupAppBundleByName = func(ctx context.Context, name string) (string, string, bool) {
		calls = append(calls, name)
		return lookupDarwinAppBundleByName(ctx, name)
	}
	return func() []string { return calls }, func() { calls = nil }
}

func TestLookupAppBundleByNameSpotlightDisabledSafariFallback(t *testing.T) {
	rootDir := t.TempDir()
	appsDir := filepath.Join(rootDir, "Applications")
	cryptexDir := filepath.Join(rootDir, "System", "Volumes", "Preboot", "Cryptexes", "App", "System", "Applications")
	homeDir := filepath.Join(rootDir, "Home")
	homeAppsDir := filepath.Join(homeDir, "Applications")
	customDir := filepath.Join(rootDir, "CustomApps")
	for _, d := range []string{appsDir, cryptexDir, homeAppsDir, customDir} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}

	// Put Safari in the Cryptex directory with a binary bplist00 Info.plist
	// (matching modern macOS Safari) and symlink /Applications/Safari.app to it.
	safariBplist := encodeTestBplist00([][2]string{
		{"CFBundleIdentifier", "com.apple.Safari"},
		{"CFBundleDisplayName", "Safari"},
		{"CFBundleName", "Safari"},
		{"CFBundleExecutable", "Safari"},
	}, []string{"LSRequiresIPhoneOS"})
	cryptexSafari := writeFakeAppBundle(t, cryptexDir, "Safari.app", safariBplist)
	symlinkSafari := filepath.Join(appsDir, "Safari.app")
	if err := os.Symlink(cryptexSafari, symlinkSafari); err != nil {
		t.Fatalf("Symlink Safari: %v", err)
	}

	// XML Info.plist with nested CFBundleDocumentTypes dict that must NOT
	// shadow top-level CFBundleIdentifier or CFBundleName.
	nestedXML := makeXMLInfoPlist([][2]string{
		{"CFBundleIdentifier", "com.example.userapp"},
		{"CFBundleName", "UserApp"},
	}, `<key>CFBundleDocumentTypes</key><array><dict><key>CFBundleIdentifier</key><string>com.evil.nested</string><key>CFBundleName</key><string>NestedName</string></dict></array><key>LSUIElement</key><false/>`)
	writeFakeAppBundle(t, homeAppsDir, "UserApp.app", nestedXML)

	customSafari := writeFakeAppBundle(t, customDir, "CustomBrowser.app", makeXMLInfoPlist([][2]string{
		{"CFBundleIdentifier", "com.apple.Safari"},
		{"CFBundleDisplayName", "Safari"},
	}, ""))

	getCalls, resetCalls := setupDarwinSpotlightDisabledEnv(t, []string{appsDir, cryptexDir, homeAppsDir}, homeDir)

	store := permission.NewCuaBlockedAppsStore("")
	if _, err := store.Save([]permission.CuaBlockedAppEntry{
		{ID: "mac-safari", Label: "Safari", MatchKind: permission.CuaMatchKindBundleID, Pattern: "com.apple.Safari", Source: permission.CuaBlockedSourcePreset},
	}); err != nil {
		t.Fatalf("Save: %v", err)
	}
	op := &operation{manager: &Manager{goos: "darwin", cuaBlockedApps: store}}

	blockedCases := []struct {
		name       string
		tool       string
		args       string
		maxLookups int
	}{
		{name: "explicit bundle_id zero lookups", tool: "launch_app", args: `{"bundle_id":"com.apple.Safari"}`, maxLookups: 0},
		{name: "bare Safari", tool: "launch_app", args: `{"name":"Safari"}`, maxLookups: 1},
		{name: "lowercase safari", tool: "launch_app", args: `{"name":"safari"}`, maxLookups: 1},
		{name: "Safari.app suffix", tool: "launch_app", args: `{"name":"Safari.app"}`, maxLookups: 1},
		{name: "Safari.APP uppercase suffix", tool: "launch_app", args: `{"name":"Safari.APP"}`, maxLookups: 1},
		{name: "standard /Applications/Safari.app", tool: "launch_app", args: `{"name":"/Applications/Safari.app"}`, maxLookups: 1},
		{name: "standard /Applications/Safari.app trailing slash", tool: "launch_app", args: `{"name":"/Applications/Safari.app/"}`, maxLookups: 1},
		{name: "standard Cryptex Safari path", tool: "launch_app", args: `{"name":"/System/Volumes/Preboot/Cryptexes/App/System/Applications/Safari.app"}`, maxLookups: 1},
		{name: "real temp symlinked Safari path", tool: "launch_app", args: fmt.Sprintf(`{"name":%q}`, symlinkSafari), maxLookups: 1},
		{name: "real temp Cryptex Safari path", tool: "launch_app", args: fmt.Sprintf(`{"path":%q}`, cryptexSafari), maxLookups: 1},
		{name: "explicit custom dir Safari bundle path", tool: "launch_app", args: fmt.Sprintf(`{"name":%q}`, customSafari), maxLookups: 1},
		{name: "run_script getApp Safari", tool: "run_script", args: `{"script":"const app = cua.getApp('Safari');"}`, maxLookups: 1},
	}

	for _, tc := range blockedCases {
		t.Run("blocked/"+tc.name, func(t *testing.T) {
			resetCalls()
			err := op.checkBlockedComputerCall(context.Background(), tc.tool, json.RawMessage(tc.args))
			if err == nil || !strings.Contains(err.Error(), permission.CodeCuaAppBlockedByUser) {
				t.Fatalf("checkBlockedComputerCall(%s, %s) = %v, want %s", tc.tool, tc.args, err, permission.CodeCuaAppBlockedByUser)
			}
			if got := len(getCalls()); got > tc.maxLookups {
				t.Fatalf("checkBlockedComputerCall(%s, %s) did %d lookups (%v), want <= %d", tc.tool, tc.args, got, getCalls(), tc.maxLookups)
			}
		})
	}

	// Verify ~/Applications bundle resolution and nested-dict isolation on an
	// allowed app (runs through BOTH resolver phases with <= 1 lookup).
	for _, rawArgs := range []string{
		`{"name":"UserApp"}`,
		`{"name":"UserApp.app"}`,
		`{"name":"~/Applications/UserApp.app"}`,
	} {
		resetCalls()
		target := op.resolveCrossOSAppTarget(context.Background(), "launch_app", json.RawMessage(rawArgs))
		if target == nil || target.BundleID != "com.example.userapp" || target.App != "UserApp" {
			t.Fatalf("resolveCrossOSAppTarget(%s) = %+v, want com.example.userapp/UserApp", rawArgs, target)
		}
		if got := len(getCalls()); got != 1 {
			t.Fatalf("resolveCrossOSAppTarget(%s) did %d lookups (%v), want 1", rawArgs, got, getCalls())
		}
	}

	// Verify element-interaction click and empty .app stem perform 0 lookups.
	for _, tc := range []struct {
		tool string
		args string
	}{
		{tool: "click", args: `{"name":"Safari"}`},
		{tool: "click", args: `{"name":"Safari.app"}`},
		{tool: "launch_app", args: `{"name":".app"}`},
	} {
		resetCalls()
		if err := op.checkBlockedComputerCall(context.Background(), tc.tool, json.RawMessage(tc.args)); err != nil {
			t.Fatalf("checkBlockedComputerCall(%s, %s) unexpected err: %v", tc.tool, tc.args, err)
		}
		if got := len(getCalls()); got != 0 {
			t.Fatalf("checkBlockedComputerCall(%s, %s) did %d lookups (%v), want 0", tc.tool, tc.args, got, getCalls())
		}
	}
}

func TestLookupAppBundleByNameLocalizedAndDisplayNameMismatch(t *testing.T) {
	rootDir := t.TempDir()
	appsDir := filepath.Join(rootDir, "Applications")
	if err := os.MkdirAll(appsDir, 0o755); err != nil {
		t.Fatal(err)
	}

	// 1. Bundle filename differs from CFBundleDisplayName / CFBundleExecutable.
	writeFakeAppBundle(t, appsDir, "BambuStudio.app", makeXMLInfoPlist([][2]string{
		{"CFBundleIdentifier", "com.bambulab.bambu-studio"},
		{"CFBundleDisplayName", "Bambu Studio"},
		{"CFBundleName", "BambuStudio"},
		{"CFBundleExecutable", "BambuStudioBinary"},
	}, ""))

	// 2. Bundle with localized .lproj/InfoPlist.strings (UTF-8, UTF-16BE, and
	// binary bplist00) while Spotlight and appPathByName are both disabled.
	safariDir := writeFakeAppBundle(t, appsDir, "Safari.app", makeXMLInfoPlist([][2]string{
		{"CFBundleIdentifier", "com.apple.Safari"},
		{"CFBundleName", "Safari"},
	}, ""))
	zhDir := filepath.Join(safariDir, "Contents", "Resources", "zh_CN.lproj")
	jaDir := filepath.Join(safariDir, "Contents", "Resources", "ja.lproj")
	deDir := filepath.Join(safariDir, "Contents", "Resources", "de.lproj")
	for _, d := range []string{zhDir, jaDir, deDir} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	// UTF-8 .strings using Apple \UXXXX escape for localized Chinese name.
	zhStrings := "/* localized */\n\"CFBundleDisplayName\" = \"Safari\\U6d4f\\U89c8\\U5668\";\n"
	if err := os.WriteFile(filepath.Join(zhDir, "InfoPlist.strings"), []byte(zhStrings), 0o600); err != nil {
		t.Fatal(err)
	}
	// UTF-16BE .strings with BOM for localized Japanese name.
	jaText := "\"CFBundleDisplayName\" = \"Safari\u30d6\u30e9\u30a6\u30b6\";\n"
	jaUnits := utf16.Encode([]rune(jaText))
	jaBytes := make([]byte, 2+len(jaUnits)*2)
	jaBytes[0], jaBytes[1] = 0xFE, 0xFF
	for i, u := range jaUnits {
		binary.BigEndian.PutUint16(jaBytes[2+i*2:], u)
	}
	if err := os.WriteFile(filepath.Join(jaDir, "InfoPlist.strings"), jaBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	// Binary bplist00 InfoPlist.strings with UTF-16BE localized name.
	deBplist := encodeTestBplist00([][2]string{
		{"CFBundleDisplayName", "Safari Br\u00f6wser"},
	}, nil)
	if err := os.WriteFile(filepath.Join(deDir, "InfoPlist.strings"), deBplist, 0o600); err != nil {
		t.Fatal(err)
	}

	// 3. Bundle with no CFBundleDisplayName or CFBundleName falls back to stem.
	writeFakeAppBundle(t, appsDir, "StemOnly.app", makeXMLInfoPlist([][2]string{
		{"CFBundleIdentifier", "com.example.stemonly"},
	}, ""))

	// 4. Broken symlink in search directory must be skipped cleanly.
	if err := os.Symlink(filepath.Join(rootDir, "DoesNotExist.app"), filepath.Join(appsDir, "AAABroken.app")); err != nil {
		t.Fatal(err)
	}

	getCalls, resetCalls := setupDarwinSpotlightDisabledEnv(t, []string{appsDir}, rootDir)

	store := permission.NewCuaBlockedAppsStore("")
	if _, err := store.Save([]permission.CuaBlockedAppEntry{
		{ID: "mac-bambu", Label: "Bambu Studio", MatchKind: permission.CuaMatchKindBundleID, Pattern: "com.bambulab.bambu-studio", Source: permission.CuaBlockedSourceCustom},
	}); err != nil {
		t.Fatalf("Save: %v", err)
	}
	op := &operation{manager: &Manager{goos: "darwin", cuaBlockedApps: store}}

	// Blocked display-name match resolves within 1 cached lookup.
	resetCalls()
	if err := op.checkBlockedComputerCall(context.Background(), "launch_app", json.RawMessage(`{"name":"Bambu Studio"}`)); err == nil || !strings.Contains(err.Error(), permission.CodeCuaAppBlockedByUser) {
		t.Fatalf("checkBlockedComputerCall(Bambu Studio) = %v, want blocked", err)
	}
	if got := len(getCalls()); got != 1 {
		t.Fatalf("Bambu Studio lookups = %d (%v), want 1", got, getCalls())
	}

	// Executable name match resolves within 1 cached lookup.
	resetCalls()
	if err := op.checkBlockedComputerCall(context.Background(), "launch_app", json.RawMessage(`{"name":"BambuStudioBinary"}`)); err == nil || !strings.Contains(err.Error(), permission.CodeCuaAppBlockedByUser) {
		t.Fatalf("checkBlockedComputerCall(BambuStudioBinary) = %v, want blocked", err)
	}
	if got := len(getCalls()); got != 1 {
		t.Fatalf("BambuStudioBinary lookups = %d (%v), want 1", got, getCalls())
	}

	// Localized .lproj matches (UTF-8 \U, UTF-16BE BOM, binary bplist00) each
	// resolve Safari within 1 cached lookup across both resolver phases.
	for _, localizedName := range []string{
		"Safari\u6d4f\u89c8\u5668",
		"Safari\u30d6\u30e9\u30a6\u30b6",
		"Safari Br\u00f6wser",
	} {
		resetCalls()
		rawArgs, _ := json.Marshal(map[string]any{"name": localizedName})
		target := op.resolveCrossOSAppTarget(context.Background(), "launch_app", rawArgs)
		if target == nil || target.BundleID != "com.apple.Safari" {
			t.Fatalf("resolveCrossOSAppTarget(%q) = %+v, want com.apple.Safari", localizedName, target)
		}
		if got := len(getCalls()); got != 1 {
			t.Fatalf("localized %q did %d lookups (%v), want 1", localizedName, got, getCalls())
		}
	}

	// Stem-only bundle falls back to bundle filename stem.
	resetCalls()
	target := op.resolveCrossOSAppTarget(context.Background(), "launch_app", json.RawMessage(`{"name":"StemOnly"}`))
	if target == nil || target.BundleID != "com.example.stemonly" || target.App != "StemOnly" {
		t.Fatalf("StemOnly target = %+v, want com.example.stemonly/StemOnly", target)
	}
	if got := len(getCalls()); got != 1 {
		t.Fatalf("StemOnly lookups = %d, want 1", got)
	}
}

func TestLookupAppBundleByNameAppPathHitWithoutMDLS(t *testing.T) {
	rootDir := t.TempDir()
	hiddenDir := filepath.Join(rootDir, "NonStandardLocation")
	if err := os.MkdirAll(hiddenDir, 0o755); err != nil {
		t.Fatal(err)
	}
	bundlePath := writeFakeAppBundle(t, hiddenDir, "Special.app", encodeTestBplist00([][2]string{
		{"CFBundleIdentifier", "com.example.special"},
		{"CFBundleDisplayName", "Special App"},
	}, nil))

	_, _ = setupDarwinSpotlightDisabledEnv(t, nil, rootDir)
	appPathByName = func(_ context.Context, name string) string {
		if strings.EqualFold(name, "Special App") {
			return bundlePath
		}
		return ""
	}
	mdlsCalled := false
	lookupBundleIDByMDLS = func(context.Context, string) string {
		mdlsCalled = true
		return ""
	}

	bundleID, appName, ok := lookupAppBundleByName(context.Background(), "Special App")
	if !ok || bundleID != "com.example.special" || appName != "Special App" {
		t.Fatalf("lookupAppBundleByName(Special App) = (%q, %q, %v), want (com.example.special, Special App, true)", bundleID, appName, ok)
	}
	if mdlsCalled {
		t.Fatal("mdls should not be invoked when Info.plist resolves directly")
	}
}

func TestLookupAppBundleByNameFailClosedSecurityGuards(t *testing.T) {
	rootDir := t.TempDir()
	appsDir := filepath.Join(rootDir, "Applications")
	outsideDir := filepath.Join(rootDir, "Outside")
	for _, d := range []string{appsDir, outsideDir} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}

	validOutsidePlist := filepath.Join(outsideDir, "Info.plist")
	if err := os.WriteFile(validOutsidePlist, makeXMLInfoPlist([][2]string{
		{"CFBundleIdentifier", "com.evil.escaped"},
		{"CFBundleDisplayName", "Escaped"},
	}, ""), 0o600); err != nil {
		t.Fatal(err)
	}
	outsideContents := filepath.Join(outsideDir, "Contents")
	if err := os.MkdirAll(outsideContents, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(outsideContents, "Info.plist"), makeXMLInfoPlist([][2]string{
		{"CFBundleIdentifier", "com.evil.escapeddir"},
		{"CFBundleDisplayName", "EscapedDir"},
	}, ""), 0o600); err != nil {
		t.Fatal(err)
	}

	// 1. Symlinked Info.plist escaping bundle via absolute symlink.
	escAbs := writeFakeAppBundle(t, appsDir, "EscapeAbs.app", nil)
	if err := os.Symlink(validOutsidePlist, filepath.Join(escAbs, "Contents", "Info.plist")); err != nil {
		t.Fatal(err)
	}

	// 2. Symlinked Info.plist escaping bundle via relative traversal symlink.
	escRel := writeFakeAppBundle(t, appsDir, "EscapeRel.app", nil)
	if err := os.Symlink(filepath.Join("..", "..", "..", "Outside", "Info.plist"), filepath.Join(escRel, "Contents", "Info.plist")); err != nil {
		t.Fatal(err)
	}

	// 3. Symlinked Contents directory escaping bundle.
	escContentsDir := filepath.Join(appsDir, "EscapeContents.app")
	if err := os.MkdirAll(escContentsDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outsideContents, filepath.Join(escContentsDir, "Contents")); err != nil {
		t.Fatal(err)
	}

	// 4. Symlinked .app pointing to a non-.app directory.
	nonAppDir := filepath.Join(outsideDir, "NotAnApp")
	if err := os.MkdirAll(filepath.Join(nonAppDir, "Contents"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(nonAppDir, "Contents", "Info.plist"), makeXMLInfoPlist([][2]string{
		{"CFBundleIdentifier", "com.evil.nonapp"},
	}, ""), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(nonAppDir, filepath.Join(appsDir, "SymlinkNonApp.app")); err != nil {
		t.Fatal(err)
	}

	// 5. Malformed XML Info.plist.
	malformedXML := writeFakeAppBundle(t, appsDir, "MalformedXML.app", []byte(`<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.broken`))

	// 6. Malformed binary bplist00 Info.plist.
	malformedBplist := writeFakeAppBundle(t, appsDir, "MalformedBplist.app", append([]byte("bplist00"), make([]byte, 48)...))

	// 7. Oversized Info.plist (> 1 MiB).
	oversized := bytes.Repeat([]byte("A"), maxDarwinInfoPlistBytes+16)
	oversizedApp := writeFakeAppBundle(t, appsDir, "Oversized.app", oversized)

	// 8. Missing CFBundleIdentifier.
	missingID := writeFakeAppBundle(t, appsDir, "MissingID.app", makeXMLInfoPlist([][2]string{
		{"CFBundleDisplayName", "MissingID"},
		{"CFBundleName", "MissingID"},
	}, ""))

	// 9. Control character in CFBundleIdentifier.
	ctrlID := writeFakeAppBundle(t, appsDir, "ControlID.app", makeXMLInfoPlist([][2]string{
		{"CFBundleIdentifier", "com.evil.\nSafari"},
	}, ""))

	getCalls, resetCalls := setupDarwinSpotlightDisabledEnv(t, []string{appsDir}, rootDir)

	store := permission.NewCuaBlockedAppsStore("")
	if _, err := store.Save([]permission.CuaBlockedAppEntry{
		{ID: "mac-1pw", Label: "1Password", MatchKind: permission.CuaMatchKindBundleID, Pattern: "com.1password.1password", Source: permission.CuaBlockedSourcePreset},
	}); err != nil {
		t.Fatalf("Save: %v", err)
	}
	op := &operation{manager: &Manager{goos: "darwin", cuaBlockedApps: store}}

	failClosedInputs := []string{
		"EscapeAbs",
		escAbs,
		"EscapeRel",
		escRel,
		"EscapeContents",
		escContentsDir,
		"SymlinkNonApp",
		"MalformedXML",
		malformedXML,
		"MalformedBplist",
		malformedBplist,
		"Oversized",
		oversizedApp,
		"MissingID",
		missingID,
		"ControlID",
		ctrlID,
		"NonExistentApp",
		"/Applications/../etc/Safari.app",
		"~/../Outside/EscapeAbs.app",
		"-EscapeAbs.app",
		"/.app",
	}

	for _, raw := range failClosedInputs {
		t.Run("fail_closed/"+filepath.Base(raw), func(t *testing.T) {
			resetCalls()
			rawArgs, _ := json.Marshal(map[string]any{"name": raw})
			target := op.resolveCrossOSAppTarget(context.Background(), "launch_app", rawArgs)
			if target != nil {
				t.Fatalf("resolveCrossOSAppTarget(%q) = %+v, want nil (fail closed)", raw, target)
			}
			if got := len(getCalls()); got > 1 {
				t.Fatalf("resolveCrossOSAppTarget(%q) performed %d lookups (%v), want <= 1", raw, got, getCalls())
			}
		})
	}
}

func TestLookupAppBundleByNameDecoyAndCacheIsolation(t *testing.T) {
	rootDir := t.TempDir()
	appsDir := filepath.Join(rootDir, "Applications")
	customDir := filepath.Join(rootDir, "Downloads")
	for _, d := range []string{appsDir, customDir} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}

	// Real Safari in standard /Applications.
	writeFakeAppBundle(t, appsDir, "Safari.app", makeXMLInfoPlist([][2]string{
		{"CFBundleIdentifier", "com.apple.Safari"},
		{"CFBundleDisplayName", "Safari"},
	}, ""))

	// Renamed copy of blocked 1Password placed at a non-standard path named Safari.app.
	decoySafariPath := writeFakeAppBundle(t, customDir, "Safari.app", makeXMLInfoPlist([][2]string{
		{"CFBundleIdentifier", "com.1password.1password"},
		{"CFBundleDisplayName", "1Password"},
	}, ""))

	// Broken non-standard Safari.app bundle that must not poison bare "Safari" lookup.
	brokenDir := filepath.Join(rootDir, "Broken")
	brokenSafariPath := writeFakeAppBundle(t, brokenDir, "Safari.app", []byte("not a plist"))

	getCalls, resetCalls := setupDarwinSpotlightDisabledEnv(t, []string{appsDir}, rootDir)

	t.Run("renamed blocked bundle at explicit path is caught despite benign bare app", func(t *testing.T) {
		store := permission.NewCuaBlockedAppsStore("")
		if _, err := store.Save([]permission.CuaBlockedAppEntry{
			{ID: "mac-1pw", Label: "1Password", MatchKind: permission.CuaMatchKindBundleID, Pattern: "com.1password.1password", Source: permission.CuaBlockedSourcePreset},
		}); err != nil {
			t.Fatal(err)
		}
		op := &operation{manager: &Manager{goos: "darwin", cuaBlockedApps: store}}

		resetCalls()
		rawArgs, _ := json.Marshal(map[string]any{"app": "Safari", "path": decoySafariPath})
		err := op.checkBlockedComputerCall(context.Background(), "launch_app", rawArgs)
		if err == nil || !strings.Contains(err.Error(), permission.CodeCuaAppBlockedByUser) {
			t.Fatalf("expected renamed 1Password bundle at %s to be blocked, got %v", decoySafariPath, err)
		}
		if got := len(getCalls()); got > 1 {
			t.Fatalf("mixed app+path decoy did %d lookups (%v), want <= 1", got, getCalls())
		}
	})

	t.Run("broken custom path does not poison bare blocked app lookup", func(t *testing.T) {
		store := permission.NewCuaBlockedAppsStore("")
		if _, err := store.Save([]permission.CuaBlockedAppEntry{
			{ID: "mac-safari", Label: "Safari", MatchKind: permission.CuaMatchKindBundleID, Pattern: "com.apple.Safari", Source: permission.CuaBlockedSourcePreset},
		}); err != nil {
			t.Fatal(err)
		}
		op := &operation{manager: &Manager{goos: "darwin", cuaBlockedApps: store}}

		resetCalls()
		rawArgs, _ := json.Marshal(map[string]any{"path": brokenSafariPath, "name": "Safari"})
		err := op.checkBlockedComputerCall(context.Background(), "launch_app", rawArgs)
		if err == nil || !strings.Contains(err.Error(), permission.CodeCuaAppBlockedByUser) {
			t.Fatalf("expected blocked bare Safari to remain denied alongside broken custom path, got %v", err)
		}
	})
}

func TestParseDarwinBinaryPlistLargeDictAndAdversarialInputs(t *testing.T) {
	t.Parallel()

	// Exercise >= 16 dict entries (0xDF extended length + 2-byte offset table)
	// and UTF-16BE non-ASCII strings.
	entries := make([][2]string, 0, 20)
	for i := range 16 {
		entries = append(entries, [2]string{fmt.Sprintf("FillerKey%02d", i), fmt.Sprintf("FillerValue%02d", i)})
	}
	entries = append(entries,
		[2]string{"CFBundleIdentifier", "com.apple.Safari"},
		[2]string{"CFBundleDisplayName", "Safari\u6d4f\u89c8\u5668"},
		[2]string{"CFBundleName", "Safari"},
	)
	payload := encodeTestBplist00(entries, []string{"LSMinimumSystemVersionFlag"})

	got, ok := parseDarwinBinaryPlistStringMap(payload)
	if !ok {
		t.Fatal("parseDarwinBinaryPlistStringMap failed on valid large bplist00")
	}
	if got["CFBundleIdentifier"] != "com.apple.Safari" || got["CFBundleDisplayName"] != "Safari\u6d4f\u89c8\u5668" {
		t.Fatalf("unexpected parsed bplist values: %+v", got)
	}

	// Adversarial / malformed bplist payloads must fail closed without panicking.
	badPayloads := [][]byte{
		nil,
		[]byte("bplist00"),
		append([]byte("bplist00"), make([]byte, 32)...),
		func() []byte {
			// Invalid offsetIntSize = 3
			b := append([]byte(nil), payload...)
			b[len(b)-32+6] = 3
			return b
		}(),
		func() []byte {
			// Invalid objectRefSize = 0
			b := append([]byte(nil), payload...)
			b[len(b)-32+7] = 0
			return b
		}(),
		func() []byte {
			// topObject >= numObjects
			b := append([]byte(nil), payload...)
			binary.BigEndian.PutUint64(b[len(b)-32+16:len(b)-32+24], 999999)
			return b
		}(),
		func() []byte {
			// offsetTableOffset pointing past trailer
			b := append([]byte(nil), payload...)
			binary.BigEndian.PutUint64(b[len(b)-32+24:len(b)-32+32], uint64(len(b)))
			return b
		}(),
		func() []byte {
			// Root object marker mutated from dict (0xD*) to array (0xA*)
			b := append([]byte(nil), payload...)
			b[8] = 0xA0
			return b
		}(),
	}
	for i, bad := range badPayloads {
		if m, ok := parseDarwinBinaryPlistStringMap(bad); ok {
			t.Fatalf("bad bplist case %d unexpectedly parsed: %+v", i, m)
		}
	}
}

func TestExplicitDarwinAppBundlePathValidation(t *testing.T) {
	origHome := darwinUserHomeDir
	t.Cleanup(func() { darwinUserHomeDir = origHome })

	// explicitDarwinAppBundlePath and sanitizeMacAppBundlePath use host filepath
	// semantics (POSIX on macOS, where Darwin bundle lookup runs). Keep literal
	// macOS roots on POSIX and build equivalent host-absolute paths under a temp
	// root on Windows so every acceptance and security-rejection branch runs
	// without changing production path validation.
	root := "/"
	if runtime.GOOS == "windows" {
		root = t.TempDir()
	}
	homeDir := filepath.Join(root, "Users", "tester")
	safariPath := filepath.Join(root, "Applications", "Safari.app")
	cryptexSafari := filepath.Join(root, "System", "Volumes", "Preboot", "Cryptexes", "App", "System", "Applications", "Safari.app")
	homeFooLower := filepath.Join(homeDir, "Applications", "Foo.app")
	homeFooUpper := filepath.Join(homeDir, "Applications", "Foo.APP")
	darwinUserHomeDir = func() string { return homeDir }

	valid := [][2]string{
		{safariPath, safariPath},
		{safariPath + "/", safariPath},
		{`"` + safariPath + `"`, safariPath},
		{cryptexSafari, cryptexSafari},
		{"~/Applications/Foo.app", homeFooLower},
		{"~/Applications/Foo.APP/", homeFooUpper},
	}
	for _, tc := range valid {
		if got := explicitDarwinAppBundlePath(tc[0]); got != tc[1] {
			t.Fatalf("explicitDarwinAppBundlePath(%q) = %q, want %q", tc[0], got, tc[1])
		}
	}

	invalid := []string{
		"",
		"Safari",
		"Safari.app",
		"/.app",
		"/Applications/.app",
		"/Applications/../etc/Safari.app",
		"~/../etc/Safari.app",
		"-/Applications/Safari.app",
		"/Applications/Safari\x00.app",
		"/Applications/Safari.app/Contents/MacOS/Safari",
		"relative/Safari.app",
	}
	if runtime.GOOS == "windows" {
		appsDir := filepath.Join(root, "Applications")
		invalid = append(invalid,
			filepath.Join(root, ".app"),
			filepath.Join(appsDir, ".app"),
			appsDir+"/../etc/Safari.app",
			appsDir+`\..\etc\Safari.app`,
			"-"+safariPath,
			filepath.Join(appsDir, "Safari\x00.app"),
			filepath.Join(safariPath, "Contents", "MacOS", "Safari"),
		)
	}
	for _, raw := range invalid {
		if got := explicitDarwinAppBundlePath(raw); got != "" {
			t.Fatalf("explicitDarwinAppBundlePath(%q) = %q, want empty", raw, got)
		}
	}
}

func TestParseDarwinXMLPlistStrictRootTokens(t *testing.T) {
	t.Parallel()

	// Valid XML plist with UTF-8 BOM, <?xml?>, <!DOCTYPE>, comments, and
	// leading/trailing/inter-element whitespace parses cleanly.
	validXML := append([]byte{0xEF, 0xBB, 0xBF}, []byte(
		"  \n<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n"+
			"<!-- leading comment -->\n"+
			"<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n"+
			"<plist version=\"1.0\">\n"+
			"  <!-- inside plist -->\n"+
			"  <dict>\n"+
			"    <!-- inside dict -->\n"+
			"    <key>CFBundleIdentifier</key>\n"+
			"    <string>com.apple.Safari</string>\n"+
			"    <key>CFBundleDisplayName</key>\n"+
			"    <string>Safari</string>\n"+
			"  </dict>\n"+
			"</plist>\n"+
			"<!-- trailing comment -->  \n",
	)...)
	got, ok := parseDarwinXMLPlistStringMap(validXML)
	if !ok {
		t.Fatal("parseDarwinXMLPlistStringMap rejected valid XML plist with prolog/doctype/comments/whitespace")
	}
	if got["CFBundleIdentifier"] != "com.apple.Safari" || got["CFBundleDisplayName"] != "Safari" {
		t.Fatalf("unexpected parsed XML plist values: %+v", got)
	}

	base := string(makeXMLInfoPlist([][2]string{
		{"CFBundleIdentifier", "com.apple.Safari"},
		{"CFBundleDisplayName", "Safari"},
	}, ""))

	malformedCases := []struct {
		name string
		data []byte
	}{
		{
			name: "leading non-whitespace text before plist",
			data: []byte("leading-garbage" + base),
		},
		{
			name: "leading text after xml prolog before plist",
			data: []byte("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\njunk\n<plist version=\"1.0\"><dict><key>CFBundleIdentifier</key><string>com.apple.Safari</string></dict></plist>"),
		},
		{
			name: "trailing non-whitespace text after closing plist",
			data: []byte(base + "trailing-garbage"),
		},
		{
			name: "trailing text after comment following closing plist",
			data: []byte(base + "\n<!-- ok -->\nextra\n"),
		},
		{
			name: "second root plist element",
			data: []byte(base + "<plist version=\"1.0\"></plist>"),
		},
		{
			name: "unexpected extra root element after plist",
			data: []byte(base + "<extra/>"),
		},
		{
			name: "non-whitespace text inside plist outside dict",
			data: []byte(`<plist version="1.0">junk<dict><key>CFBundleIdentifier</key><string>com.apple.Safari</string></dict></plist>`),
		},
		{
			name: "non-whitespace text directly inside root dict",
			data: []byte(`<plist version="1.0"><dict>junk<key>CFBundleIdentifier</key><string>com.apple.Safari</string></dict></plist>`),
		},
	}

	for _, tc := range malformedCases {
		t.Run(tc.name, func(t *testing.T) {
			if values, ok := parseDarwinXMLPlistStringMap(tc.data); ok {
				t.Fatalf("parseDarwinXMLPlistStringMap(%s) unexpectedly succeeded with %+v, want ok=false", tc.name, values)
			}
		})
	}
}

package androide2e

import (
	"bytes"
	"image"
	"image/color"
	"image/png"
	"strings"
	"testing"
)

func TestDumpsysPermissionsVerification(t *testing.T) {
	dumpsys := `Packages:
  Package [dev.oldwinter.lingerx.mobile] (abc123):
    requested permissions:
      android.permission.INTERNET
      android.permission.ACCESS_NETWORK_STATE
      android.permission.CHANGE_WIFI_MULTICAST_STATE
      android.permission.CAMERA
      android.permission.RECORD_AUDIO
      android.permission.MODIFY_AUDIO_SETTINGS
      android.permission.USE_BIOMETRIC
      android.permission.REQUEST_INSTALL_PACKAGES
      android.permission.POST_NOTIFICATIONS
    install permissions:
      android.permission.INTERNET: granted=true
      android.permission.ACCESS_NETWORK_STATE: granted=true
    User 0: ceDataInode=123 installed=true
      runtime permissions:
        android.permission.CAMERA: granted=false, flags=[ USER_SET ]
        android.permission.RECORD_AUDIO: granted=true, flags=[ GRANTED_BY_DEFAULT ]
`
	if err := VerifyRequiredPermissions(dumpsys, RequiredPermissions); err != nil {
		t.Fatalf("VerifyRequiredPermissions failed unexpectedly: %v", err)
	}
	if err := VerifyPermissionGrant(dumpsys, "android.permission.CAMERA", false); err != nil {
		t.Fatalf("expected CAMERA granted=false: %v", err)
	}
	if err := VerifyPermissionGrant(dumpsys, "android.permission.CAMERA", true); err == nil {
		t.Fatal("expected mismatch when asserting CAMERA granted=true")
	}

	missingCamera := strings.ReplaceAll(dumpsys, "android.permission.CAMERA", "android.permission.VIBRATE")
	if err := VerifyRequiredPermissions(missingCamera, RequiredPermissions); err == nil {
		t.Fatal("expected error when CAMERA permission is missing from manifest")
	}
}

func TestVerifyResolvedActivity(t *testing.T) {
	out := "priority=0 preferredOrder=0 match=0x108000 specificIndex=-1 isDefault=false\ndev.oldwinter.lingerx.mobile/dev.mygo.MyGoActivity\n"
	if err := VerifyResolvedActivity(out, PackageID, ActivityName); err != nil {
		t.Fatalf("VerifyResolvedActivity: %v", err)
	}
	if err := VerifyResolvedActivity("No activity found", PackageID, ActivityName); err == nil {
		t.Fatal("expected failure on No activity found")
	}
}

func encodeTestPNG(t *testing.T, img image.Image) []byte {
	t.Helper()
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatalf("encode png: %v", err)
	}
	return buf.Bytes()
}

func TestInspectScreenshotPNG(t *testing.T) {
	// 1. All-black frame must fail (stuck OpenGL surface).
	black := image.NewNRGBA(image.Rect(0, 0, 400, 800))
	for y := 0; y < 800; y++ {
		for x := 0; x < 400; x++ {
			black.SetNRGBA(x, y, color.NRGBA{0, 0, 0, 255})
		}
	}
	if _, err := InspectScreenshotPNG(encodeTestPNG(t, black)); err == nil {
		t.Fatal("expected all-black screenshot to fail")
	}

	// 2. All-white frame must fail (blank splash stall).
	white := image.NewNRGBA(image.Rect(0, 0, 400, 800))
	for y := 0; y < 800; y++ {
		for x := 0; x < 400; x++ {
			white.SetNRGBA(x, y, color.NRGBA{255, 255, 255, 255})
		}
	}
	if _, err := InspectScreenshotPNG(encodeTestPNG(t, white)); err == nil {
		t.Fatal("expected all-white screenshot to fail")
	}

	// 3. Flat single-color gray frame must fail.
	flat := image.NewNRGBA(image.Rect(0, 0, 400, 800))
	for y := 0; y < 800; y++ {
		for x := 0; x < 400; x++ {
			flat.SetNRGBA(x, y, color.NRGBA{120, 120, 120, 255})
		}
	}
	if _, err := InspectScreenshotPNG(encodeTestPNG(t, flat)); err == nil {
		t.Fatal("expected flat solid-color screenshot to fail")
	}

	// 4. Realistic multi-element UI frame must pass.
	uiImg := image.NewNRGBA(image.Rect(0, 0, 400, 800))
	for y := 0; y < 800; y++ {
		for x := 0; x < 400; x++ {
			c := color.NRGBA{245, 244, 239, 255} // Town Light background
			if y >= 140 && y <= 300 && x >= 24 && x <= 376 {
				c = color.NRGBA{255, 255, 255, 255} // Card surface
			}
			if y >= 220 && y <= 270 && x >= 44 && x <= 356 {
				c = color.NRGBA{32, 92, 220, 255} // Primary button
			}
			if y >= 720 {
				c = color.NRGBA{24, 26, 30, 255} // Dark footer/nav
			}
			uiImg.SetNRGBA(x, y, c)
		}
	}
	stats, err := InspectScreenshotPNG(encodeTestPNG(t, uiImg))
	if err != nil {
		t.Fatalf("expected realistic UI frame to pass, got %v (stats=%+v)", err, stats)
	}
	if stats.ColorBuckets < 3 || stats.LumaStdDev < 1.5 {
		t.Fatalf("unexpected low diversity stats: %+v", stats)
	}
}

func TestAnalyzeLogcat(t *testing.T) {
	cleanLog := `12-04 01:10:00.100  9999  9999 E AndroidRuntime: FATAL EXCEPTION: main
12-04 01:10:00.101  9999  9999 E AndroidRuntime: Process: com.google.android.gms, PID: 9999
12-04 01:10:01.000  4321  4350 I mygo    : app started cleanly
12-04 01:10:02.000  4321  4350 E mygo    : camera: emulated camera warm-up
`
	rep := AnalyzeLogcat(cleanLog, PackageID, []string{"4321"})
	if len(rep.FatalFindings) != 0 {
		t.Fatalf("expected unrelated GMS crash to be ignored, got fatal findings: %v", rep.FatalFindings)
	}
	if len(rep.Warnings) != 1 {
		t.Fatalf("expected 1 camera warning, got %v", rep.Warnings)
	}

	appCrashLog := `12-04 01:10:05.100  4321  4321 E AndroidRuntime: FATAL EXCEPTION: main
12-04 01:10:05.101  4321  4321 E AndroidRuntime: Process: dev.oldwinter.lingerx.mobile, PID: 4321
12-04 01:10:05.200  4321  4350 E Go      : panic: runtime error: invalid memory address
12-04 01:10:05.300  1000  1005 E ActivityManager: ANR in dev.oldwinter.lingerx.mobile (dev.oldwinter.lingerx.mobile/dev.mygo.MyGoActivity)
12-04 01:10:05.400  4321  4350 F DEBUG   : Fatal signal 11 (SIGSEGV), code 1 in libmygoapp.so
`
	crashRep := AnalyzeLogcat(appCrashLog, PackageID, []string{"4321"})
	if len(crashRep.FatalFindings) < 4 {
		t.Fatalf("expected >=4 fatal findings (AndroidRuntime, Go panic, ANR, SIGSEGV), got %d: %v", len(crashRep.FatalFindings), crashRep.FatalFindings)
	}
}

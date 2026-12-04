package androide2e

import (
	"bytes"
	"fmt"
	"image/png"
	"math"
	"strings"
)

// PackagePermissions holds parsed permission declarations and runtime grants
// extracted from `adb shell dumpsys package <pkg>`.
type PackagePermissions struct {
	Requested []string
	Granted   map[string]bool
}

// ParseDumpsysPermissions extracts requested and runtime/install permission
// states from `adb shell dumpsys package <pkg>`.
func ParseDumpsysPermissions(dumpsys string) PackagePermissions {
	res := PackagePermissions{
		Granted: map[string]bool{},
	}
	seenReq := map[string]bool{}
	section := ""
	for _, rawLine := range strings.Split(dumpsys, "\n") {
		trimmed := strings.TrimSpace(rawLine)
		if trimmed == "" {
			continue
		}
		switch {
		case strings.HasPrefix(trimmed, "requested permissions:"):
			section = "requested"
			continue
		case strings.HasPrefix(trimmed, "install permissions:"):
			section = "install"
			continue
		case strings.HasPrefix(trimmed, "runtime permissions:"):
			section = "runtime"
			continue
		case strings.HasSuffix(trimmed, ":") && !strings.HasPrefix(trimmed, "android.permission."):
			if !strings.Contains(trimmed, "granted=") {
				section = ""
				continue
			}
		}

		switch section {
		case "requested":
			perm := strings.TrimSuffix(trimmed, ":")
			if strings.Contains(perm, ".permission.") && !seenReq[perm] {
				seenReq[perm] = true
				res.Requested = append(res.Requested, perm)
			}
		case "install", "runtime":
			name, rest, ok := strings.Cut(trimmed, ":")
			if !ok {
				continue
			}
			perm := strings.TrimSpace(name)
			if !strings.Contains(perm, ".permission.") {
				continue
			}
			if !seenReq[perm] {
				seenReq[perm] = true
				res.Requested = append(res.Requested, perm)
			}
			if strings.Contains(rest, "granted=true") {
				res.Granted[perm] = true
			} else if strings.Contains(rest, "granted=false") {
				res.Granted[perm] = false
			}
		}
	}
	return res
}

// VerifyRequiredPermissions verifies that every required permission is present
// in `dumpsys package` output.
func VerifyRequiredPermissions(dumpsys string, required []string) error {
	parsed := ParseDumpsysPermissions(dumpsys)
	present := make(map[string]bool, len(parsed.Requested))
	for _, p := range parsed.Requested {
		present[p] = true
	}
	var missing []string
	for _, req := range required {
		if !present[req] {
			missing = append(missing, req)
		}
	}
	if len(missing) > 0 {
		return fmt.Errorf("AndroidManifest missing required permissions: %s", strings.Join(missing, ", "))
	}
	return nil
}

// VerifyPermissionGrant checks that perm has the expected runtime grant state.
func VerifyPermissionGrant(dumpsys, perm string, wantGranted bool) error {
	parsed := ParseDumpsysPermissions(dumpsys)
	got, ok := parsed.Granted[perm]
	if !ok {
		return fmt.Errorf("permission %s grant state not reported in dumpsys package", perm)
	}
	if got != wantGranted {
		return fmt.Errorf("permission %s granted=%v, want %v", perm, got, wantGranted)
	}
	return nil
}

// VerifyResolvedActivity confirms that `cmd package resolve-activity` or
// `pm resolve-activity` resolves to expectedPackage and expectedActivity.
func VerifyResolvedActivity(out, expectedPackage, expectedActivity string) error {
	trimmed := strings.TrimSpace(out)
	if trimmed == "" || strings.Contains(trimmed, "No activity found") {
		return fmt.Errorf("no activity resolved for deep link: %q", trimmed)
	}
	if !strings.Contains(trimmed, expectedPackage) {
		return fmt.Errorf("resolved activity does not belong to %s: %s", expectedPackage, trimmed)
	}
	if expectedActivity != "" && !strings.Contains(trimmed, expectedActivity) {
		return fmt.Errorf("resolved activity does not reference %s: %s", expectedActivity, trimmed)
	}
	return nil
}

// ScreenshotStats summarizes pixel quality metrics for a captured PNG frame.
type ScreenshotStats struct {
	Width         int     `json:"width"`
	Height        int     `json:"height"`
	MeanLuma      float64 `json:"mean_luma"`
	LumaStdDev    float64 `json:"luma_std_dev"`
	BlackFraction float64 `json:"black_fraction"`
	WhiteFraction float64 `json:"white_fraction"`
	ColorBuckets  int     `json:"color_buckets"`
}

// InspectScreenshotPNG validates that pngBytes decodes into a real, non-blank
// rendered UI frame (catching pure-black OpenGL surfaces, blank white stalls,
// and single-color crash frames).
func InspectScreenshotPNG(pngBytes []byte) (ScreenshotStats, error) {
	if len(pngBytes) == 0 {
		return ScreenshotStats{}, fmt.Errorf("empty screenshot payload")
	}
	img, err := png.Decode(bytes.NewReader(pngBytes))
	if err != nil {
		return ScreenshotStats{}, fmt.Errorf("decode screenshot PNG: %w", err)
	}
	b := img.Bounds()
	w, h := b.Dx(), b.Dy()
	if w < 300 || h < 300 {
		return ScreenshotStats{Width: w, Height: h}, fmt.Errorf("screenshot too small: %dx%d (want at least 300x300)", w, h)
	}

	// Sample the main app viewport (skipping top 8% status bar and bottom 8% nav bar).
	yStart := b.Min.Y + h*8/100
	yEnd := b.Max.Y - h*8/100
	xStart := b.Min.X + w*4/100
	xEnd := b.Max.X - w*4/100
	stepX := max(1, (xEnd-xStart)/80)
	stepY := max(1, (yEnd-yStart)/120)

	var (
		count     int
		sumLuma   float64
		sumSqLuma float64
		blackCnt  int
		whiteCnt  int
		buckets   = map[uint16]struct{}{}
	)

	for y := yStart; y < yEnd; y += stepY {
		for x := xStart; x < xEnd; x += stepX {
			r16, g16, b16, _ := img.At(x, y).RGBA()
			r := float64(r16 >> 8)
			g := float64(g16 >> 8)
			bl := float64(b16 >> 8)
			luma := 0.2126*r + 0.7152*g + 0.0722*bl
			sumLuma += luma
			sumSqLuma += luma * luma
			count++
			if r <= 8 && g <= 8 && bl <= 8 {
				blackCnt++
			}
			if r >= 247 && g >= 247 && bl >= 247 {
				whiteCnt++
			}
			// 4-bit per channel quantized RGB bucket (4096 possible buckets).
			key := uint16(((r16 >> 12) << 8) | ((g16 >> 12) << 4) | (b16 >> 12))
			buckets[key] = struct{}{}
		}
	}

	mean := sumLuma / float64(count)
	variance := sumSqLuma/float64(count) - mean*mean
	if variance < 0 {
		variance = 0
	}
	stats := ScreenshotStats{
		Width:         w,
		Height:        h,
		MeanLuma:      mean,
		LumaStdDev:    math.Sqrt(variance),
		BlackFraction: float64(blackCnt) / float64(count),
		WhiteFraction: float64(whiteCnt) / float64(count),
		ColorBuckets:  len(buckets),
	}

	if stats.BlackFraction > 0.985 {
		return stats, fmt.Errorf("screenshot appears all-black (black=%.1f%%, luma=%.1f)", stats.BlackFraction*100, stats.MeanLuma)
	}
	if stats.WhiteFraction > 0.985 {
		return stats, fmt.Errorf("screenshot appears all-white/blank (white=%.1f%%, luma=%.1f)", stats.WhiteFraction*100, stats.MeanLuma)
	}
	if stats.ColorBuckets < 3 || stats.LumaStdDev < 1.5 {
		return stats, fmt.Errorf("screenshot appears flat/unrendered (buckets=%d, luma_stddev=%.2f)", stats.ColorBuckets, stats.LumaStdDev)
	}
	return stats, nil
}

// LogcatReport summarizes app-scoped logcat diagnostics and crash detection.
type LogcatReport struct {
	AppLines      []string `json:"app_lines"`
	FatalFindings []string `json:"fatal_findings"`
	Warnings      []string `json:"warnings"`
}

// AnalyzeLogcat scans `logcat -d -v threadtime` output for crashes, ANRs, Go
// panics, native faults, and TLS pairing errors associated with packageID or
// observed app PIDs, ignoring unrelated Android system noise.
func AnalyzeLogcat(logcat, packageID string, appPIDs []string) LogcatReport {
	pidSet := map[string]bool{}
	for _, p := range appPIDs {
		p = strings.TrimSpace(p)
		if p != "" {
			pidSet[p] = true
		}
	}

	lines := strings.Split(logcat, "\n")
	var rep LogcatReport
	inFatalBlock := false
	fatalBlockMatchesApp := false

	for _, raw := range lines {
		line := strings.TrimRight(raw, "\r")
		if strings.TrimSpace(line) == "" {
			continue
		}
		pid, tag, msg := parseThreadtimeLine(line)

		isAppPID := pid != "" && pidSet[pid]
		mentionsPkg := packageID != "" && strings.Contains(line, packageID)
		isMyGoTag := tag == "mygo" || tag == "Go" || tag == "LingerVoiceMic" || tag == "LingerUpdater"
		isAppLine := isAppPID || mentionsPkg || isMyGoTag

		if isAppLine {
			rep.AppLines = append(rep.AppLines, line)
		}

		// Track AndroidRuntime FATAL EXCEPTION blocks where the Process: line follows.
		if tag == "AndroidRuntime" && strings.Contains(msg, "FATAL EXCEPTION") {
			inFatalBlock = true
			fatalBlockMatchesApp = isAppPID || mentionsPkg
			if fatalBlockMatchesApp {
				rep.FatalFindings = append(rep.FatalFindings, line)
			}
			continue
		}
		if inFatalBlock {
			if tag == "AndroidRuntime" {
				if mentionsPkg || isAppPID {
					if !fatalBlockMatchesApp {
						fatalBlockMatchesApp = true
						rep.FatalFindings = append(rep.FatalFindings, "FATAL EXCEPTION: "+line)
					}
				}
				continue
			}
			inFatalBlock = false
			fatalBlockMatchesApp = false
		}

		// ANR detection scoped to our package.
		if strings.Contains(line, "ANR in "+packageID) {
			rep.FatalFindings = append(rep.FatalFindings, line)
			continue
		}

		// Native crash / tombstone scoped to our package, PID, or libmygoapp.so.
		if (tag == "DEBUG" || tag == "libc") &&
			(isAppPID || mentionsPkg || strings.Contains(line, "libmygoapp.so")) &&
			(strings.Contains(msg, "Fatal signal") || strings.Contains(msg, "SIGSEGV") || strings.Contains(msg, "SIGABRT") || strings.Contains(msg, "backtrace:")) {
			rep.FatalFindings = append(rep.FatalFindings, line)
			continue
		}

		// Go runtime panics and fatal errors emitted under Go / mygo tags.
		if isMyGoTag || isAppPID {
			lowMsg := strings.ToLower(msg)
			if strings.Contains(lowMsg, "panic:") ||
				strings.Contains(lowMsg, "fatal error:") ||
				strings.Contains(lowMsg, "runtime error:") ||
				strings.Contains(lowMsg, "sigsegv") {
				rep.FatalFindings = append(rep.FatalFindings, line)
				continue
			}
			if strings.Contains(lowMsg, "tls spki fingerprint mismatch") ||
				strings.Contains(lowMsg, "verify certificate") {
				rep.FatalFindings = append(rep.FatalFindings, line)
				continue
			}
			if strings.Contains(lowMsg, "camera:") {
				rep.Warnings = append(rep.Warnings, line)
			}
		}
	}
	return rep
}

// parseThreadtimeLine parses "MM-DD HH:MM:SS.mmm  PID  TID LEVEL TAG: message".
func parseThreadtimeLine(line string) (pid, tag, msg string) {
	fields := strings.Fields(line)
	if len(fields) < 6 {
		return "", "", line
	}
	pid = fields[2]
	// Find tag after level token (fields[4]).
	idx := strings.Index(line, " "+fields[4]+" ")
	if idx < 0 {
		return pid, "", line
	}
	rest := strings.TrimSpace(line[idx+len(fields[4])+2:])
	t, m, ok := strings.Cut(rest, ":")
	if !ok {
		return pid, strings.TrimSpace(rest), ""
	}
	return pid, strings.TrimSpace(t), strings.TrimSpace(m)
}

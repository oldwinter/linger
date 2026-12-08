package telemetry

import (
	"encoding/binary"
	"encoding/json"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
	"pgregory.net/rapid"
)

func propExpectedWindowsDiskVolume(diskPath, localModelsBaseDir string) string {
	candidate := strings.TrimSpace(diskPath)
	if candidate == "" {
		candidate = strings.TrimSpace(localModelsBaseDir)
	}
	if len(candidate) >= 2 && ((candidate[0] >= 'a' && candidate[0] <= 'z') || (candidate[0] >= 'A' && candidate[0] <= 'Z')) && candidate[1] == ':' {
		return strings.ToUpper(candidate[:1]) + `:\`
	}
	if strings.HasPrefix(candidate, `\\`) || strings.HasPrefix(candidate, "//") {
		trimmed := strings.ReplaceAll(candidate, "/", `\`)
		parts := strings.Split(strings.TrimPrefix(trimmed, `\\`), `\`)
		if len(parts) >= 2 && parts[0] != "" && parts[1] != "" {
			return `\\` + parts[0] + `\` + parts[1] + `\`
		}
	}
	return `C:\`
}

func propGenWindowsPathCandidate(t *rapid.T, label string) string {
	kind := rapid.IntRange(0, 6).Draw(t, label+"_kind")
	wsLead := rapid.SampledFrom([]string{"", " ", "\t"}).Draw(t, label+"_lead")
	wsTrail := rapid.SampledFrom([]string{"", " ", "\n"}).Draw(t, label+"_trail")
	switch kind {
	case 0:
		return wsLead + wsTrail
	case 1:
		// ASCII drive path with mixed separators.
		drive := rapid.StringMatching(`^[a-zA-Z]$`).Draw(t, label+"_drive")
		sep := rapid.SampledFrom([]string{"", `\`, `/`, `\dir\sub`, `/dir/sub`, `\dir/mixed`}).Draw(t, label+"_sep")
		return wsLead + drive + ":" + sep + wsTrail
	case 2:
		// Valid UNC path with \\ or // prefix and mixed inner separators.
		prefix := rapid.SampledFrom([]string{`\\`, `//`}).Draw(t, label+"_unc_pre")
		host := rapid.StringMatching(`^[a-zA-Z0-9._-]{1,12}$`).Draw(t, label+"_unc_host")
		share := rapid.StringMatching(`^[a-zA-Z0-9._-]{1,12}$`).Draw(t, label+"_unc_share")
		sep1 := rapid.SampledFrom([]string{`\`, `/`}).Draw(t, label+"_unc_s1")
		tail := rapid.SampledFrom([]string{"", `\models`, `/models/gguf`, `\a/b`}).Draw(t, label+"_unc_tail")
		return wsLead + prefix + host + sep1 + share + tail + wsTrail
	case 3:
		// Malformed UNC / mixed prefix paths that must fall back to C:\.
		bad := rapid.SampledFrom([]string{
			`\\`, `//`, `\\host`, `//host/`, `\\\host\share`, `///host/share`, `\/host\share`, `/\host/share`,
		}).Draw(t, label+"_bad_unc")
		return wsLead + bad + wsTrail
	case 4:
		// Relative or POSIX paths or non-ASCII drive letter.
		rel := rapid.SampledFrom([]string{
			"relative/path", `./models`, `/var/lib/models`, `1:\numeric`, "\u00e9:\\nonascii", `:missing`,
		}).Draw(t, label+"_rel")
		return wsLead + rel + wsTrail
	default:
		return rapid.String().Draw(t, label+"_raw")
	}
}

// Covers commit 9fcc94042 (windows-disk-volume-resolution).
func TestPropertyResolveWindowsDiskVolume_9fcc94042(t *testing.T) {
	rapid.Check(t, func(rt *rapid.T) {
		diskPath := propGenWindowsPathCandidate(rt, "disk")
		baseDir1 := propGenWindowsPathCandidate(rt, "base1")
		baseDir2 := propGenWindowsPathCandidate(rt, "base2")

		got1 := ResolveWindowsDiskVolume(diskPath, baseDir1)
		got2 := ResolveWindowsDiskVolume(diskPath, baseDir2)
		want1 := propExpectedWindowsDiskVolume(diskPath, baseDir1)

		if got1 != want1 {
			rt.Fatalf("ResolveWindowsDiskVolume(%q, %q) = %q, want %q", diskPath, baseDir1, got1, want1)
		}
		if !strings.HasSuffix(got1, `\`) {
			rt.Fatalf("result %q does not end with backslash", got1)
		}

		// Non-empty diskPath must completely ignore localModelsBaseDir.
		if strings.TrimSpace(diskPath) != "" && got1 != got2 {
			rt.Fatalf("non-empty diskPath %q depended on baseDir: %q vs %q", diskPath, got1, got2)
		}
		// Empty/whitespace diskPath must delegate to localModelsBaseDir.
		if strings.TrimSpace(diskPath) == "" {
			if fromBase := ResolveWindowsDiskVolume(baseDir1, ""); got1 != fromBase {
				rt.Fatalf("empty diskPath did not fall back to baseDir: %q vs %q", got1, fromBase)
			}
		}

		// Idempotency under repeated application.
		if again := ResolveWindowsDiskVolume(got1, baseDir2); again != got1 {
			rt.Fatalf("not idempotent on diskPath arg: %q -> %q", got1, again)
		}
		if againFallback := ResolveWindowsDiskVolume("", got1); againFallback != got1 {
			rt.Fatalf("not idempotent on baseDir arg: %q -> %q", got1, againFallback)
		}
	})
}

// Covers commit 9fcc94042 (host-architecture-windows-memory-fields).
func TestPropertyHostArchitectureWindowsMemoryFields_9fcc94042(t *testing.T) {
	rapid.Check(t, func(rt *rapid.T) {
		arch := rapid.SampledFrom([]string{"uma", "host", ""}).Draw(rt, "architecture")
		platform := rapid.SampledFrom([]string{"darwin", "linux", "windows", "other"}).Draw(rt, "platform")

		const maxMem = uint64(1 << 46)
		totalRAM := rapid.Uint64Range(0, maxMem).Draw(rt, "total_ram")
		availRAM := rapid.Uint64Range(0, maxMem).Draw(rt, "avail_ram")
		wired := rapid.Uint64Range(0, maxMem).Draw(rt, "wired")
		compressed := rapid.Uint64Range(0, maxMem).Draw(rt, "compressed")
		apps := rapid.Uint64Range(0, maxMem).Draw(rt, "apps")
		weights := rapid.Uint64Range(0, maxMem).Draw(rt, "weights")
		kv := rapid.Uint64Range(0, maxMem).Draw(rt, "kv")
		compute := rapid.Uint64Range(0, maxMem).Draw(rt, "compute")

		raw := rawHostSample{
			Architecture:            arch,
			Platform:                platform,
			Arch:                    "x86_64",
			SystemRAMTotalBytes:     totalRAM,
			SystemRAMAvailableBytes: availRAM,
			OSWiredBytes:            wired,
			CompressedBytes:         compressed,
			ActiveAppsBytes:         apps,
		}

		hw := buildHardwareTelemetry(raw, nil, nil, weights, kv, compute, 0)
		wantNil := platform == "windows" && arch != "uma"

		if (hw.Memory.OsWiredBytes == nil) != wantNil {
			rt.Fatalf("platform=%q arch=%q: OsWiredBytes nil=%v, want %v", platform, arch, hw.Memory.OsWiredBytes == nil, wantNil)
		}
		if (hw.Memory.CompressedBytes == nil) != wantNil {
			rt.Fatalf("platform=%q arch=%q: CompressedBytes nil=%v, want %v", platform, arch, hw.Memory.CompressedBytes == nil, wantNil)
		}
		if hw.Memory.TotalBytes != totalRAM {
			rt.Fatalf("TotalBytes = %d, want %d", hw.Memory.TotalBytes, totalRAM)
		}
		if hw.Memory.UsedBytes > hw.Memory.TotalBytes {
			rt.Fatalf("UsedBytes (%d) > TotalBytes (%d)", hw.Memory.UsedBytes, hw.Memory.TotalBytes)
		}
		if hw.Memory.UsedBytes+hw.Memory.FreeHeadroomBytes != hw.Memory.TotalBytes {
			rt.Fatalf("UsedBytes (%d) + FreeHeadroomBytes (%d) != TotalBytes (%d)",
				hw.Memory.UsedBytes, hw.Memory.FreeHeadroomBytes, hw.Memory.TotalBytes)
		}
		if hw.Memory.SystemRamUsedBytes+hw.Memory.SystemRamAvailableBytes != hw.Memory.SystemRamTotalBytes {
			rt.Fatalf("SystemRamUsed (%d) + SystemRamAvailable (%d) != SystemRamTotal (%d)",
				hw.Memory.SystemRamUsedBytes, hw.Memory.SystemRamAvailableBytes, hw.Memory.SystemRamTotalBytes)
		}
		if wantNil {
			encoded, err := json.Marshal(hw.Memory)
			if err != nil {
				rt.Fatalf("marshal memory: %v", err)
			}
			if strings.Contains(string(encoded), "os_wired_bytes") || strings.Contains(string(encoded), "compressed_bytes") {
				rt.Fatalf("windows non-uma JSON unexpectedly included wired/compressed fields: %s", encoded)
			}
		}
	})
}

func propValidTempLimit(v float64) bool {
	return !math.IsNaN(v) && !math.IsInf(v, 0) && v >= 30 && v <= 125
}

func propGenOptTempField(t *rapid.T, label string, minV, maxV float64) (val float64, present bool, rawLineVal string) {
	mode := rapid.IntRange(0, 3).Draw(t, label+"_mode")
	switch mode {
	case 0:
		return 0, false, ""
	case 1:
		na := rapid.SampledFrom([]string{"N/A", "[N/A]", "[Not Supported]", "n/a", "  "}).Draw(t, label+"_na")
		return 0, false, na
	case 2:
		// Out-of-range or valid value rounded to 1 decimal for lossless string formatting.
		v := math.Round(rapid.Float64Range(minV, maxV).Draw(t, label+"_val")*10) / 10
		unit := rapid.SampledFrom([]string{" C", " C ", ""}).Draw(t, label+"_unit")
		return v, true, strconv.FormatFloat(v, 'f', 1, 64) + unit
	default:
		// Typical valid thermal range [30, 125].
		v := math.Round(rapid.Float64Range(30, 125).Draw(t, label+"_inrange")*10) / 10
		return v, true, strconv.FormatFloat(v, 'f', 1, 64) + " C"
	}
}

// Covers commit ecca72544 (nvidia-smi-temperature-headroom-limit-parser).
func TestPropertyParseNvidiaSMITemperature_ecca72544(t *testing.T) {
	t.Run("arbitrary_text_never_panics_and_output_stays_in_valid_range", func(t *testing.T) {
		rapid.Check(t, func(rt *rapid.T) {
			raw := rapid.String().Draw(rt, "raw")
			val, ok := ParseNvidiaSMITemperature(raw)
			if ok {
				if !propValidTempLimit(val) {
					rt.Fatalf("ParseNvidiaSMITemperature(%q) returned out-of-range (%v, true)", raw, val)
				}
			} else if val != 0 {
				rt.Fatalf("ParseNvidiaSMITemperature(%q) returned non-zero (%v, false)", raw, val)
			}
		})
	})

	t.Run("parseNvidiaCelsius_rejects_na_and_non_finite", func(t *testing.T) {
		rapid.Check(t, func(rt *rapid.T) {
			if rapid.Bool().Draw(rt, "invalid_case") {
				bad := rapid.SampledFrom([]string{
					"", "   ", "N/A", "n/a", "[N/A]", "[Not Supported]", "NaN", "Inf", "+Inf", "-Inf", "abc C",
				}).Draw(rt, "bad")
				if v, ok := parseNvidiaCelsius(bad); ok || v != 0 {
					rt.Fatalf("parseNvidiaCelsius(%q) = (%v, %v), want (0, false)", bad, v, ok)
				}
				return
			}
			v := math.Round(rapid.Float64Range(-50, 200).Draw(rt, "v")*10) / 10
			raw := "  " + strconv.FormatFloat(v, 'f', 1, 64) + rapid.SampledFrom([]string{"", " C", " C extra"}).Draw(rt, "suffix")
			got, ok := parseNvidiaCelsius(raw)
			if !ok || math.Abs(got-v) > 1e-9 {
				rt.Fatalf("parseNvidiaCelsius(%q) = (%v, %v), want (%v, true)", raw, got, ok, v)
			}
		})
	})

	t.Run("enforces_precedence_headroom_reconstruction_and_gpu0_isolation", func(t *testing.T) {
		rapid.Check(t, func(rt *rapid.T) {
			targetV, hasTarget, targetRaw := propGenOptTempField(rt, "target", -20, 200)
			maxOpV, hasMaxOp, maxOpRaw := propGenOptTempField(rt, "maxop", -20, 200)
			slowV, hasSlow, slowRaw := propGenOptTempField(rt, "slow", -20, 200)
			curV, hasCur, curRaw := propGenOptTempField(rt, "cur", 0, 110)
			tLimV, hasTLim, tLimRaw := propGenOptTempField(rt, "tlim", -20, 80)
			maxOpTLimV, hasMaxOpTLim, maxOpTLimRaw := propGenOptTempField(rt, "maxop_tlim", -20, 20)

			var lines []string
			lines = append(lines, "==============NVSMI LOG==============", "GPU 00000000:01:00.0", "    Temperature")
			addIf := func(key, raw string) {
				if raw != "" {
					lines = append(lines, "        "+key+" : "+raw)
				}
			}
			addIf("GPU Target Temperature", targetRaw)
			addIf("GPU Max Operating Temp", maxOpRaw)
			addIf("GPU Slowdown Temp", slowRaw)
			addIf("GPU Current Temp", curRaw)
			addIf("GPU T.Limit Temp", tLimRaw)
			addIf("GPU Max Operating T.Limit Temp", maxOpTLimRaw)

			// Optionally append a second GPU section with conflicting valid values that MUST be ignored.
			if rapid.Bool().Draw(rt, "has_second_gpu") {
				lines = append(lines,
					"GPU 00000000:02:00.0",
					"    Temperature",
					"        GPU Target Temperature : 99 C",
					"        GPU Max Operating Temp : 95 C",
					"        GPU Current Temp : 45 C",
					"        GPU T.Limit Temp : 40 C",
				)
			}

			sep := rapid.SampledFrom([]string{"\n", "\r\n"}).Draw(rt, "eol")
			doc := strings.Join(lines, sep) + sep

			got, gotOK := ParseNvidiaSMITemperature(doc)

			// Exact precedence oracle for GPU 0 only.
			var want float64
			var wantOK bool
			switch {
			case hasTarget && propValidTempLimit(targetV):
				want, wantOK = targetV, true
			case hasMaxOp && propValidTempLimit(maxOpV):
				want, wantOK = maxOpV, true
			case hasSlow && propValidTempLimit(slowV):
				want, wantOK = slowV, true
			case hasCur && hasTLim:
				offset := 0.0
				if hasMaxOpTLim {
					offset = maxOpTLimV
				}
				abs := curV + tLimV - offset
				if propValidTempLimit(abs) {
					want, wantOK = math.Round(abs*10)/10, true
				}
			}

			if gotOK != wantOK || (wantOK && math.Abs(got-want) > 1e-9) {
				rt.Fatalf("ParseNvidiaSMITemperature = (%v, %v), want (%v, %v)\ndoc:\n%s", got, gotOK, want, wantOK, doc)
			}
		})
	})

	t.Run("bare_headroom_without_current_temp_always_fails", func(t *testing.T) {
		rapid.Check(t, func(rt *rapid.T) {
			headroom := math.Round(rapid.Float64Range(30, 125).Draw(rt, "headroom")*10) / 10
			doc := fmt.Sprintf(
				"GPU 00000000:01:00.0\n    Temperature\n        GPU T.Limit Temp : %.1f C\n        GPU Max Operating T.Limit Temp : 0 C\nGPU 00000000:02:00.0\n    Temperature\n        GPU Target Temperature : 83 C\n",
				headroom,
			)
			if v, ok := ParseNvidiaSMITemperature(doc); ok || v != 0 {
				rt.Fatalf("bare headroom %v C returned (%v, %v), want (0, false)", headroom, v, ok)
			}
		})
	})
}

// Covers commit ecca72544 (windows-pagefile-info-binary-decoder).
func TestPropertyParseWindowsPagefileInfo_ecca72544(t *testing.T) {
	t.Run("arbitrary_bytes_and_edge_cases_never_panic", func(t *testing.T) {
		rapid.Check(t, func(rt *rapid.T) {
			buf := rapid.SliceOfN(rapid.Byte(), 0, 256).Draw(rt, "buf")

			// pageSize == 0 must always return (0, 0, false).
			if u, tot, ok := ParseWindowsPagefileInfo(buf, 0); ok || u != 0 || tot != 0 {
				rt.Fatalf("pageSize=0 returned (%d, %d, %v), want (0, 0, false)", u, tot, ok)
			}

			// Empty buffer with pageSize > 0 must return (0, 0, true).
			pageSize := rapid.Uint64Range(1, 65536).Draw(rt, "page_size")
			if u, tot, ok := ParseWindowsPagefileInfo(nil, pageSize); !ok || u != 0 || tot != 0 {
				rt.Fatalf("empty buf returned (%d, %d, %v), want (0, 0, true)", u, tot, ok)
			}

			// Arbitrary buffer with non-overflowing pageSize always terminates and preserves used <= total.
			u, tot, ok := ParseWindowsPagefileInfo(buf, pageSize)
			if ok && u > tot {
				rt.Fatalf("used (%d) > total (%d) on arbitrary buffer", u, tot)
			}
		})
	})

	t.Run("valid_chained_records_and_malformed_offsets", func(t *testing.T) {
		rapid.Check(t, func(rt *rapid.T) {
			pageSize := rapid.SampledFrom([]uint64{512, 4096, 8192, 16384, 65536}).Draw(rt, "page_size")
			count := rapid.IntRange(1, 10).Draw(rt, "count")

			var buf []byte
			var wantUsed, wantTotal uint64
			offsets := make([]int, count)
			for i := range count {
				offsets[i] = len(buf)
				recSize := rapid.IntRange(16, 80).Draw(rt, fmt.Sprintf("rec_size_%d", i))
				totalPages := rapid.Uint32Range(0, 1<<24).Draw(rt, fmt.Sprintf("total_%d", i))
				inUsePages := rapid.Uint32Range(0, 1<<24).Draw(rt, fmt.Sprintf("inuse_%d", i))
				peakPages := rapid.Uint32Range(0, 1<<24).Draw(rt, fmt.Sprintf("peak_%d", i))

				rec := make([]byte, recSize)
				var nextOffset uint32
				if i < count-1 {
					nextOffset = uint32(recSize)
				}
				binary.LittleEndian.PutUint32(rec[0:4], nextOffset)
				binary.LittleEndian.PutUint32(rec[4:8], totalPages)
				binary.LittleEndian.PutUint32(rec[8:12], inUsePages)
				binary.LittleEndian.PutUint32(rec[12:16], peakPages)
				buf = append(buf, rec...)

				wantTotal += uint64(totalPages) * pageSize
				wantUsed += uint64(min(inUsePages, totalPages)) * pageSize
			}

			gotUsed, gotTotal, ok := ParseWindowsPagefileInfo(buf, pageSize)
			if !ok || gotUsed != wantUsed || gotTotal != wantTotal || gotUsed > gotTotal {
				rt.Fatalf("valid chain: got (%d, %d, %v), want (%d, %d, true)", gotUsed, gotTotal, ok, wantUsed, wantTotal)
			}

			// Corrupt the buffer in one of three ways and assert rejection.
			corruptKind := rapid.IntRange(0, 2).Draw(rt, "corrupt_kind")
			bad := append([]byte(nil), buf...)
			switch corruptKind {
			case 0:
				// Truncated single header (< 16 bytes).
				truncLen := rapid.IntRange(1, 15).Draw(rt, "trunc_len")
				bad = bad[:truncLen]
			case 1:
				// Non-zero nextOffset < 16 on first record.
				smallOff := rapid.Uint32Range(1, 15).Draw(rt, "small_off")
				binary.LittleEndian.PutUint32(bad[0:4], smallOff)
			case 2:
				// Out-of-bounds nextOffset on last record (points past len(bad) or right to end leaving < 16 bytes).
				lastOff := offsets[count-1]
				rem := uint32(len(bad) - lastOff)
				oob := rem + rapid.Uint32Range(0, 64).Draw(rt, "oob_extra")
				if oob < 16 {
					oob = 16
				}
				binary.LittleEndian.PutUint32(bad[lastOff:lastOff+4], oob)
			}
			if u, tot, badOK := ParseWindowsPagefileInfo(bad, pageSize); badOK || u != 0 || tot != 0 {
				rt.Fatalf("corrupt kind %d unexpectedly succeeded: (%d, %d, %v)", corruptKind, u, tot, badOK)
			}
		})
	})
}

// Covers commit ecca72544 (windows-logical-processor-info-binary-decoder).
func TestPropertyParseWindowsLogicalProcessorInfoEx_ecca72544(t *testing.T) {
	t.Run("arbitrary_bytes_never_panic_and_enforce_bounds", func(t *testing.T) {
		rapid.Check(t, func(rt *rapid.T) {
			buf := rapid.SliceOfN(rapid.Byte(), 0, 256).Draw(rt, "buf")
			cores, ok := ParseWindowsLogicalProcessorInfoEx(buf)
			if len(buf) < 8 {
				if ok || cores != 0 {
					rt.Fatalf("short buf (len=%d) returned (%d, %v), want (0, false)", len(buf), cores, ok)
				}
				return
			}
			if ok && (cores == 0 || cores > uint64(len(buf)/8)) {
				rt.Fatalf("invalid core count %d for buf len %d", cores, len(buf))
			}
		})
	})

	t.Run("valid_variable_length_records_and_corruptions", func(t *testing.T) {
		rapid.Check(t, func(rt *rapid.T) {
			count := rapid.IntRange(1, 16).Draw(rt, "count")
			var buf []byte
			var wantCores uint64
			offsets := make([]int, count)
			sizes := make([]uint32, count)

			for i := range count {
				offsets[i] = len(buf)
				rel := rapid.SampledFrom([]uint32{0, 0, 1, 2, 3, 4, 99}).Draw(rt, fmt.Sprintf("rel_%d", i))
				sz := rapid.Uint32Range(8, 72).Draw(rt, fmt.Sprintf("size_%d", i))
				sizes[i] = sz
				rec := make([]byte, sz)
				binary.LittleEndian.PutUint32(rec[0:4], rel)
				binary.LittleEndian.PutUint32(rec[4:8], sz)
				buf = append(buf, rec...)
				if rel == 0 {
					wantCores++
				}
			}

			gotCores, gotOK := ParseWindowsLogicalProcessorInfoEx(buf)
			if gotCores != wantCores || gotOK != (wantCores > 0) {
				rt.Fatalf("valid records: got (%d, %v), want (%d, %v)", gotCores, gotOK, wantCores, wantCores > 0)
			}

			// Corruptions must all return (0, false).
			corruptKind := rapid.IntRange(0, 3).Draw(rt, "corrupt_kind")
			bad := append([]byte(nil), buf...)
			switch corruptKind {
			case 0:
				// Record with size < 8.
				idx := rapid.IntRange(0, count-1).Draw(rt, "bad_idx")
				badSize := rapid.Uint32Range(0, 7).Draw(rt, "small_size")
				binary.LittleEndian.PutUint32(bad[offsets[idx]+4:offsets[idx]+8], badSize)
			case 1:
				// Record size extending past len(buf).
				idx := rapid.IntRange(0, count-1).Draw(rt, "oob_idx")
				rem := uint32(len(bad) - offsets[idx])
				extra := rapid.Uint32Range(1, 64).Draw(rt, "oob_extra")
				binary.LittleEndian.PutUint32(bad[offsets[idx]+4:offsets[idx]+8], rem+extra)
			case 2:
				// Trailing truncated bytes (< 8 bytes).
				trail := rapid.IntRange(1, 7).Draw(rt, "trail_len")
				bad = append(bad, make([]byte, trail)...)
			case 3:
				// Truncate inside the last record.
				cut := rapid.IntRange(1, int(sizes[count-1])-1).Draw(rt, "cut")
				bad = bad[:len(bad)-cut]
			}
			if c, ok := ParseWindowsLogicalProcessorInfoEx(bad); ok || c != 0 {
				rt.Fatalf("corrupt kind %d unexpectedly succeeded: (%d, %v)", corruptKind, c, ok)
			}
		})
	})
}

// Covers commit ecca72544 (windows-os-label-and-cpu-brand-normalization).
func TestPropertyWindowsOSLabelAndCPUBrandNormalization_ecca72544(t *testing.T) {
	t.Run("NormalizeWindowsCPUBrand_idempotent_and_whitespace_clean", func(t *testing.T) {
		rapid.Check(t, func(rt *rapid.T) {
			var raw string
			if rapid.Bool().Draw(rt, "structured") {
				n := rapid.IntRange(0, 6).Draw(rt, "tokens")
				var b strings.Builder
				for i := range n {
					ws := rapid.SampledFrom([]string{"", " ", "   ", "\t", "  \t  ", "\r\n"}).Draw(rt, fmt.Sprintf("ws_%d", i))
					tok := rapid.SampledFrom([]string{"AMD", "Ryzen", "5", "7500F", "Intel(R)", "Core(TM)", "i9-14900K", "Processor"}).Draw(rt, fmt.Sprintf("tok_%d", i))
					b.WriteString(ws)
					b.WriteString(tok)
				}
				b.WriteString(rapid.SampledFrom([]string{"", "   ", "\t\n"}).Draw(rt, "end_ws"))
				raw = b.String()
			} else {
				raw = rapid.String().Draw(rt, "raw")
			}

			got := NormalizeWindowsCPUBrand(raw)
			if again := NormalizeWindowsCPUBrand(got); again != got {
				rt.Fatalf("NormalizeWindowsCPUBrand not idempotent: %q -> %q -> %q", raw, got, again)
			}
			if strings.TrimSpace(got) != got {
				rt.Fatalf("NormalizeWindowsCPUBrand left leading/trailing whitespace: %q", got)
			}
			if strings.Contains(got, "  ") || strings.ContainsAny(got, "\t\r\n\f") {
				rt.Fatalf("NormalizeWindowsCPUBrand left uncollapsed whitespace: %q", got)
			}
		})
	})

	t.Run("FormatWindowsOSLabel_build_rewrite_display_dedup_and_suffix", func(t *testing.T) {
		rapid.Check(t, func(rt *rapid.T) {
			productName := rapid.SampledFrom([]string{
				"",
				"   ",
				"Windows 10 Pro",
				"  Windows   10   Home  ",
				"Windows 10 Enterprise 24H2",
				"Windows 11 Pro",
				"Windows 11 Pro 24h2",
				"Windows Server 2025 Standard",
				"Custom Windows Edition",
			}).Draw(rt, "product")
			displayVersion := rapid.SampledFrom([]string{
				"", "  ", "24H2", "24h2", "22H2", " 23H2 ",
			}).Draw(rt, "display")

			buildMode := rapid.IntRange(0, 4).Draw(rt, "build_mode")
			var buildStr string
			switch buildMode {
			case 0:
				buildStr = rapid.SampledFrom([]string{"", "  ", "abc", "22000.1"}).Draw(rt, "non_int_build")
			case 1:
				buildStr = strconv.Itoa(rapid.IntRange(-100, 0).Draw(rt, "nonpos_build"))
			case 2:
				buildStr = strconv.Itoa(rapid.IntRange(1, 21999).Draw(rt, "win10_build"))
			case 3:
				buildStr = strconv.Itoa(rapid.IntRange(22000, 30000).Draw(rt, "win11_build"))
			default:
				buildStr = "  " + strconv.Itoa(rapid.IntRange(19000, 27000).Draw(rt, "padded_build")) + " \n"
			}

			label := FormatWindowsOSLabel(productName, displayVersion, buildStr)
			if label == "" {
				rt.Fatal("FormatWindowsOSLabel returned empty string")
			}

			normProduct := NormalizeWindowsCPUBrand(productName)
			trimmedDisplay := strings.TrimSpace(displayVersion)
			build, buildErr := strconv.Atoi(strings.TrimSpace(buildStr))

			// Check Windows 10 -> Windows 11 rewrite rule.
			expectedBase := normProduct
			if buildErr == nil && build >= 22000 {
				if strings.HasPrefix(expectedBase, "Windows 10") {
					expectedBase = "Windows 11" + strings.TrimPrefix(expectedBase, "Windows 10")
				} else if expectedBase == "" {
					expectedBase = "Windows 11"
				}
			}
			if expectedBase == "" {
				expectedBase = "Windows"
			}
			if !strings.HasPrefix(label, expectedBase) {
				rt.Fatalf("FormatWindowsOSLabel(%q,%q,%q) = %q, want prefix %q", productName, displayVersion, buildStr, label, expectedBase)
			}

			// Check displayVersion deduplication (case-insensitive).
			if trimmedDisplay != "" {
				alreadyInBase := strings.Contains(strings.ToLower(expectedBase), strings.ToLower(trimmedDisplay))
				baseCount := strings.Count(strings.ToLower(expectedBase), strings.ToLower(trimmedDisplay))
				labelCount := strings.Count(strings.ToLower(label), strings.ToLower(trimmedDisplay))
				if alreadyInBase {
					if labelCount != baseCount {
						rt.Fatalf("displayVersion %q duplicated in %q (base=%q)", trimmedDisplay, label, expectedBase)
					}
				} else {
					if !strings.Contains(label, " "+trimmedDisplay) {
						rt.Fatalf("displayVersion %q missing from %q", trimmedDisplay, label)
					}
				}
			}

			// Check " (<build>)" suffix iff build > 0.
			if buildErr == nil && build > 0 {
				wantSuffix := " (" + strconv.Itoa(build) + ")"
				if !strings.HasSuffix(label, wantSuffix) {
					rt.Fatalf("FormatWindowsOSLabel(%q,%q,%q) = %q, want suffix %q", productName, displayVersion, buildStr, label, wantSuffix)
				}
			} else if strings.HasSuffix(label, ")") {
				rt.Fatalf("FormatWindowsOSLabel(%q,%q,%q) = %q unexpectedly added build suffix", productName, displayVersion, buildStr, label)
			}
		})
	})
}

// Covers commit ecca72544 (hardware-telemetry-vram-clamp-and-bandwidth-source).
func TestPropertyHardwareTelemetryVRAMClampAndBandwidthSource_ecca72544(t *testing.T) {
	rapid.Check(t, func(rt *rapid.T) {
		const maxBytes = uint64(1 << 44)
		vramTotal := rapid.Uint64Range(1, maxBytes).Draw(rt, "vram_total")

		var vramUsedPtr *uint64
		if rapid.Bool().Draw(rt, "has_vram_used") {
			u := rapid.Uint64Range(0, vramTotal*2).Draw(rt, "vram_used")
			vramUsedPtr = &u
		}

		loadedWeights := rapid.Uint64Range(0, vramTotal*2).Draw(rt, "weights")
		loadedKV := rapid.Uint64Range(0, vramTotal*2).Draw(rt, "kv")
		loadedCompute := rapid.Uint64Range(0, vramTotal*2).Draw(rt, "compute")

		decodeMode := rapid.IntRange(0, 2).Draw(rt, "decode_mode")
		var liveDecodeTokS float64
		switch decodeMode {
		case 0:
			liveDecodeTokS = 0
		case 1:
			liveDecodeTokS = -rapid.Float64Range(0.1, 50).Draw(rt, "neg_decode")
		case 2:
			liveDecodeTokS = rapid.Float64Range(0.1, 500).Draw(rt, "pos_decode")
		}

		gpuMode := rapid.IntRange(0, 2).Draw(rt, "gpu_mode")
		var chipName, gpuName string
		switch gpuMode {
		case 0:
			gpuName = rapid.SampledFrom([]string{
				"NVIDIA GeForce RTX 4090",
				"NVIDIA GeForce RTX 4060 Ti",
				"NVIDIA H100 80GB HBM3",
				"AMD Radeon RX 7900 XTX",
			}).Draw(rt, "known_gpu")
		case 1:
			chipName = rapid.SampledFrom([]string{
				"Apple M4 Max",
				"Apple M3 Ultra",
				"Apple M6",
			}).Draw(rt, "known_chip")
		default:
			chipName = "Unknown Chip X"
			gpuName = "Mystery Accelerator 9000"
		}

		raw := rawHostSample{
			Architecture:   "discrete",
			Platform:       rapid.SampledFrom([]string{"windows", "linux"}).Draw(rt, "platform"),
			Arch:           "x86_64",
			ChipName:       chipName,
			GPUName:        gpuName,
			VRAMTotalBytes: &vramTotal,
			VRAMUsedBytes:  vramUsedPtr,
		}

		hw := buildHardwareTelemetry(raw, nil, nil, loadedWeights, loadedKV, loadedCompute, liveDecodeTokS)
		mem := hw.Memory

		// Compute exact expected overflow deduction strictly in order:
		// ComputeBufferBytes -> KvCacheBytes -> ModelWeightsBytes.
		expWeights, expKV, expCompute := loadedWeights, loadedKV, loadedCompute
		infSum := loadedWeights + loadedKV + loadedCompute
		if infSum > vramTotal {
			overflow := infSum - vramTotal
			dCompute := min(expCompute, overflow)
			expCompute -= dCompute
			overflow -= dCompute
			dKV := min(expKV, overflow)
			expKV -= dKV
			overflow -= dKV
			dWeights := min(expWeights, overflow)
			expWeights -= dWeights
		}
		if mem.ComputeBufferBytes != expCompute || mem.KvCacheBytes != expKV || mem.ModelWeightsBytes != expWeights {
			rt.Fatalf("clamp mismatch: got (W=%d,KV=%d,C=%d), want (W=%d,KV=%d,C=%d) for vramTotal=%d",
				mem.ModelWeightsBytes, mem.KvCacheBytes, mem.ComputeBufferBytes, expWeights, expKV, expCompute, vramTotal)
		}

		clampedInf := mem.ModelWeightsBytes + mem.KvCacheBytes + mem.ComputeBufferBytes
		if clampedInf > vramTotal {
			rt.Fatalf("clamped inferenceTotal (%d) > vramTotal (%d)", clampedInf, vramTotal)
		}
		if mem.TotalBytes != vramTotal {
			rt.Fatalf("TotalBytes = %d, want %d", mem.TotalBytes, vramTotal)
		}
		if mem.UsedBytes > mem.TotalBytes {
			rt.Fatalf("UsedBytes (%d) > TotalBytes (%d)", mem.UsedBytes, mem.TotalBytes)
		}
		if mem.UsedBytes < clampedInf {
			rt.Fatalf("UsedBytes (%d) < clampedInf (%d)", mem.UsedBytes, clampedInf)
		}
		if mem.ActiveAppsBytes != mem.UsedBytes-clampedInf {
			rt.Fatalf("ActiveAppsBytes = %d, want %d", mem.ActiveAppsBytes, mem.UsedBytes-clampedInf)
		}
		if mem.UsedBytes+mem.FreeHeadroomBytes != mem.TotalBytes {
			rt.Fatalf("UsedBytes (%d) + FreeHeadroomBytes (%d) != TotalBytes (%d)", mem.UsedBytes, mem.FreeHeadroomBytes, mem.TotalBytes)
		}
		if mem.OsWiredBytes != nil || mem.CompressedBytes != nil {
			rt.Fatal("discrete GPU must leave OsWiredBytes and CompressedBytes nil")
		}

		// Bandwidth source invariants.
		peak, knownPeak := TheoreticalBandwidthGBs(chipName, gpuName)
		if !knownPeak {
			if hw.Bandwidth.Source != "unavailable" || hw.Bandwidth.TheoreticalGbS != nil ||
				hw.Bandwidth.EffectiveDecodeGbS != nil || hw.Bandwidth.UtilizationPct != nil {
				rt.Fatalf("unknown GPU bandwidth = %+v, want unavailable", hw.Bandwidth)
			}
			return
		}
		if hw.Bandwidth.TheoreticalGbS == nil || *hw.Bandwidth.TheoreticalGbS != peak {
			rt.Fatalf("TheoreticalGbS = %v, want %v", hw.Bandwidth.TheoreticalGbS, peak)
		}
		if loadedWeights > 0 && liveDecodeTokS > 0 {
			if hw.Bandwidth.Source != "estimated" {
				rt.Fatalf("active decode bandwidth Source = %q, want estimated", hw.Bandwidth.Source)
			}
			if hw.Bandwidth.EffectiveDecodeGbS == nil || *hw.Bandwidth.EffectiveDecodeGbS < 0 {
				rt.Fatalf("active decode EffectiveDecodeGbS = %v, want non-nil >= 0", hw.Bandwidth.EffectiveDecodeGbS)
			}
			if hw.Bandwidth.UtilizationPct == nil || *hw.Bandwidth.UtilizationPct < 0 || *hw.Bandwidth.UtilizationPct > 100 {
				rt.Fatalf("active decode UtilizationPct = %v, want in [0, 100]", hw.Bandwidth.UtilizationPct)
			}
		} else {
			if hw.Bandwidth.Source != "spec" || hw.Bandwidth.EffectiveDecodeGbS != nil || hw.Bandwidth.UtilizationPct != nil {
				rt.Fatalf("idle known-SKU bandwidth = %+v, want source=spec with nil effective/util", hw.Bandwidth)
			}
		}
	})
}

// Covers commit ecca72544 (model-cache-dir-priority-resolution).
func TestPropertyModelCacheDirPriorityResolution_ecca72544(t *testing.T) {
	rapid.Check(t, func(rt *rapid.T) {
		root := t.TempDir()
		basePath := filepath.Join(root, "custom-base")
		statePath := filepath.Join(root, "state")
		siblingModels := filepath.Clean(filepath.Join(statePath, "..", "models"))
		childModels := filepath.Join(statePath, "models")

		// 0 = unset option, 1 = missing path, 2 = regular file, 3 = directory.
		baseKind := rapid.IntRange(0, 3).Draw(rt, "base_kind")
		stateSet := rapid.Bool().Draw(rt, "state_set")
		siblingKind := rapid.IntRange(1, 3).Draw(rt, "sibling_kind")
		childKind := rapid.IntRange(1, 3).Draw(rt, "child_kind")

		setupPath := func(path string, kind int, size int) {
			switch kind {
			case 2: // regular file
				if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
					rt.Fatal(err)
				}
				if err := os.WriteFile(path, make([]byte, size), 0o600); err != nil {
					rt.Fatal(err)
				}
			case 3: // directory with a known regular file inside
				if err := os.MkdirAll(path, 0o755); err != nil {
					rt.Fatal(err)
				}
				if err := os.WriteFile(filepath.Join(path, "weights.gguf"), make([]byte, size), 0o600); err != nil {
					rt.Fatal(err)
				}
			}
		}

		const (
			baseFileSize    = 111
			siblingFileSize = 222
			childFileSize   = 333
		)

		opts := Options{}
		if baseKind != 0 {
			opts.LocalModelsBaseDir = " " + basePath + " "
			setupPath(basePath, baseKind, baseFileSize)
		}
		if stateSet {
			opts.LocalModelsStateDir = " " + statePath + " "
			setupPath(siblingModels, siblingKind, siblingFileSize)
			setupPath(childModels, childKind, childFileSize)
		}

		c := NewCollector(opts)
		gotDir := c.resolveModelCacheDir()

		var wantDir string
		var wantSize uint64
		switch {
		case baseKind == 3:
			wantDir = basePath
			wantSize = baseFileSize
		case stateSet && siblingKind == 3:
			wantDir = siblingModels
			wantSize = siblingFileSize
		case stateSet && childKind == 3:
			wantDir = childModels
			wantSize = childFileSize
		default:
			wantDir = ""
		}

		if gotDir != wantDir {
			rt.Fatalf("resolveModelCacheDir() = %q, want %q (baseKind=%d, stateSet=%v, siblingKind=%d, childKind=%d)",
				gotDir, wantDir, baseKind, stateSet, siblingKind, childKind)
		}

		gotBytes := c.modelCacheBytes(time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC))
		if wantDir == "" {
			if gotBytes != nil {
				rt.Fatalf("modelCacheBytes = %v, want nil when no directory exists", *gotBytes)
			}
		} else {
			if gotBytes == nil || *gotBytes != wantSize {
				rt.Fatalf("modelCacheBytes = %v, want %d for winning dir %q", gotBytes, wantSize, wantDir)
			}
		}
	})
}

// Keep unused wire import clean across tests.
var _ = wire.SystemTelemetryHardware{}

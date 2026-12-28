package localtools

import "testing"

func TestBrowserEnvSetCookieDateParityMatrixR5(t *testing.T) {
	// [R5 P2-1 / P3-1] Shared 1:1 Go <-> Desktop TS HTTP-date parity matrix
	// evaluated against a fixed UTC reference clock (2026-12-27T00:00:00Z) so
	// leap-day and boundary assertions are completely independent of wall clock
	// and local TZ.
	const fixedNowUnix int64 = 1798329600 // 2026-12-27T00:00:00Z

	type dateCase struct {
		name      string
		raw       string
		wantValid bool
		wantExp   float64
	}
	cases := []dateCase{
		// Fractional seconds (truncated toward zero, never rounding up)
		{name: "rfc1123_past_frac_000", raw: "Wed, 21 Oct 2015 07:28:00.000 GMT", wantValid: true, wantExp: 1},
		{name: "ansic_future_frac_50", raw: "Wed Jan  2 15:04:05.50 2030", wantValid: true, wantExp: 1893596645},
		{name: "rfc1123_future_frac_999", raw: "Wed, 21 Oct 2030 07:28:00.999 GMT", wantValid: true, wantExp: 1918798080},
		// Valid RFC 850 (strictly full weekday + hyphenated 2-digit year)
		{name: "rfc850_past", raw: "Wednesday, 21-Oct-15 07:28:00 GMT", wantValid: true, wantExp: 1},
		{name: "rfc850_future_leap2028", raw: "Tuesday, 29-Feb-28 00:00:00 GMT", wantValid: true, wantExp: 1835395200},
		// Valid 4-digit hyphenated Netscape/RFC cookie date
		{name: "hyphen4_past", raw: "Wed, 21-Oct-2015 07:28:00 GMT", wantValid: true, wantExp: 1},
		{name: "hyphen4_future_leap2028", raw: "Tue, 29-Feb-2028 00:00:00 GMT", wantValid: true, wantExp: 1835395200},
		{name: "hyphen4_no_weekday", raw: "21-Oct-2015 07:28:00 GMT", wantValid: true, wantExp: 1},
		// Numeric timezone offsets
		{name: "offset_plus_0800", raw: "Wed, 21 Oct 2030 15:28:00 +0800", wantValid: true, wantExp: 1918798080},
		{name: "offset_minus_0700_past", raw: "Wed, 21 Oct 2015 07:28:00 -0700", wantValid: true, wantExp: 1},
		{name: "offset_invalid_hour_2500", raw: "Wed, 21 Oct 2030 07:28:00 +2500", wantValid: false},
		{name: "offset_invalid_min_0860", raw: "Wed, 21 Oct 2030 07:28:00 +0860", wantValid: false},
		// Hybrid weekday/separator/year-width rejections
		{name: "hybrid_short_wkday_2yr", raw: "Wed, 21-Oct-15 07:28:00 GMT", wantValid: false},
		{name: "hybrid_full_wkday_spaces", raw: "Wednesday, 21 Oct 2015 07:28:00 GMT", wantValid: false},
		{name: "hybrid_short_wkday_spaces_2yr", raw: "Wed, 21 Oct 15 07:28:00 GMT", wantValid: false},
		{name: "hybrid_no_wkday_2yr", raw: "21-Oct-15 07:28:00 GMT", wantValid: false},
		// Single-digit hour & ambiguous named non-GMT/UTC zones
		{name: "single_digit_hour", raw: "Wed, 21 Oct 2015 7:28:00 GMT", wantValid: false},
		{name: "zone_mst_rejected", raw: "Wed, 21 Oct 2015 07:28:00 MST", wantValid: false},
		{name: "zone_pst_rejected", raw: "Wed, 21 Oct 2015 07:28:00 PST", wantValid: false},
		{name: "zone_est_rejected", raw: "Wed, 21 Oct 2015 07:28:00 EST", wantValid: false},
		// Calendar rollovers & out-of-range fields
		{name: "non_leap_2025", raw: "Sat, 29 Feb 2025 00:00:00 GMT", wantValid: false},
		{name: "feb_31_2031", raw: "Mon, 31 Feb 2031 00:00:00 GMT", wantValid: false},
		{name: "apr_31_2030", raw: "Thu, 31 Apr 2030 00:00:00 GMT", wantValid: false},
		{name: "non_leap_century_2100", raw: "Mon, 29 Feb 2100 00:00:00 GMT", wantValid: false},
		{name: "day_00", raw: "Wed, 00 Oct 2030 07:28:00 GMT", wantValid: false},
		{name: "day_32", raw: "Wed, 32 Oct 2030 07:28:00 GMT", wantValid: false},
		{name: "hour_24", raw: "Wed, 21 Oct 2030 24:00:00 GMT", wantValid: false},
		{name: "min_60", raw: "Wed, 21 Oct 2030 00:60:00 GMT", wantValid: false},
		// Valid leap days
		{name: "leap_past_2024", raw: "Thu, 29 Feb 2024 00:00:00 GMT", wantValid: true, wantExp: 1},
		{name: "leap_future_2028", raw: "Tue, 29 Feb 2028 00:00:00 GMT", wantValid: true, wantExp: 1835395200},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			gotExp, gotOK := parseSetCookieDate(tc.raw, fixedNowUnix)
			if gotOK != tc.wantValid || (tc.wantValid && gotExp != tc.wantExp) {
				t.Fatalf("parseSetCookieDate(%q) = (%v, %v), want (%v, %v)", tc.raw, gotExp, gotOK, tc.wantExp, tc.wantValid)
			}
			preview, cookies, err := parseManualCookiesForDomainAt(
				"github.com",
				"Set-Cookie: sid=v; Expires="+tc.raw+"; Path=/",
				fixedNowUnix,
			)
			if err != nil || !preview.CanImport || len(cookies) != 1 {
				t.Fatalf("parseManualCookiesForDomainAt(%q) failed: preview=%+v err=%v", tc.raw, preview, err)
			}
			wantCookieExp := float64(0)
			if tc.wantValid {
				wantCookieExp = tc.wantExp
			}
			if cookies[0].Expires != wantCookieExp {
				t.Fatalf("cookie Expires for %q = %v, want %v", tc.raw, cookies[0].Expires, wantCookieExp)
			}
		})
	}

	// Verify boundary condition: at 2028-02-29T00:00:00Z, Expires == now normalizes to sentinel 1.
	const leap2028Boundary int64 = 1835395200
	if exp, ok := parseSetCookieDate("Tue, 29 Feb 2028 00:00:00 GMT", leap2028Boundary); !ok || exp != expiredCookieUnixTimestamp {
		t.Fatalf("expected Expires==now at 2028-02-29 boundary to normalize to %v, got (%v, %v)", expiredCookieUnixTimestamp, exp, ok)
	}
}

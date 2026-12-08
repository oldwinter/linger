package netaddr

import (
	"errors"
	"fmt"
	"net/http"
	"net/netip"
	"slices"
	"strings"
	"testing"
	"time"

	"pgregory.net/rapid"
)

// Covers commits: 780b7adf7, c8126360c, 3a97db9d0
// Bug classes:
// - secguard-ssrf-ip-and-host-classification
// - secguard-go-ssrf-ip-and-host-classification
// - secguard-go-netaddr-ip-classification-and-policy-filter
// - secguard-go-netaddr-host-syntax-and-http-client-hardening

func genIPv4Addr(t *rapid.T) netip.Addr {
	b := [4]byte{
		rapid.Byte().Draw(t, "b0"),
		rapid.Byte().Draw(t, "b1"),
		rapid.Byte().Draw(t, "b2"),
		rapid.Byte().Draw(t, "b3"),
	}
	return netip.AddrFrom4(b)
}

func genIPv6Addr(t *rapid.T) netip.Addr {
	var b [16]byte
	for i := range b {
		b[i] = rapid.Byte().Draw(t, fmt.Sprintf("v6_%d", i))
	}
	return netip.AddrFrom16(b)
}

func genAddrInPrefix(t *rapid.T, p netip.Prefix) netip.Addr {
	base := p.Masked().Addr()
	bits := p.Bits()
	if base.Is4() {
		raw := base.As4()
		rand4 := [4]byte{
			rapid.Byte().Draw(t, "p4_0"),
			rapid.Byte().Draw(t, "p4_1"),
			rapid.Byte().Draw(t, "p4_2"),
			rapid.Byte().Draw(t, "p4_3"),
		}
		for i := bits; i < 32; i++ {
			byteIdx := i / 8
			bitMask := byte(1 << (7 - (i % 8)))
			if rand4[byteIdx]&bitMask != 0 {
				raw[byteIdx] |= bitMask
			} else {
				raw[byteIdx] &^= bitMask
			}
		}
		return netip.AddrFrom4(raw)
	}
	raw := base.As16()
	for i := bits; i < 128; i++ {
		byteIdx := i / 8
		bitMask := byte(1 << (7 - (i % 8)))
		if rapid.Bool().Draw(t, fmt.Sprintf("p6_%d", i)) {
			raw[byteIdx] |= bitMask
		} else {
			raw[byteIdx] &^= bitMask
		}
	}
	return netip.AddrFrom16(raw)
}

func genDiverseAddr(t *rapid.T) netip.Addr {
	kind := rapid.IntRange(0, 9).Draw(t, "addrKind")
	switch kind {
	case 0:
		return netip.Addr{}
	case 1:
		return genIPv4Addr(t)
	case 2:
		return genIPv6Addr(t)
	case 3:
		v4 := genIPv4Addr(t)
		return netip.AddrFrom16(v4.As16())
	case 4:
		ip := genIPv6Addr(t)
		zone := rapid.StringMatching(`[a-z0-9]{1,6}`).Draw(t, "zone")
		return ip.WithZone(zone)
	case 5:
		p := rapid.SampledFrom(disallowedSpecialPrefixes).Draw(t, "disallowedPrefix")
		return genAddrInPrefix(t, p)
	case 6:
		p := rapid.SampledFrom(nonPublicOnlyPrefixes).Draw(t, "nonPublicPrefix")
		return genAddrInPrefix(t, p)
	case 7:
		return genAddrInPrefix(t, cgnatPrefix)
	case 8:
		specials := []netip.Addr{
			netip.MustParseAddr("127.0.0.1"),
			netip.MustParseAddr("::1"),
			netip.MustParseAddr("::"),
			alibabaIMDSAddr,
			awsIPv6IMDSAddr,
			netip.MustParseAddr("169.254.169.254"),
			netip.MustParseAddr("8.8.8.8"),
			netip.MustParseAddr("1.1.1.1"),
			netip.MustParseAddr("2606:4700:4700::1111"),
			netip.MustParseAddr("10.0.0.1"),
			netip.MustParseAddr("192.168.1.1"),
			netip.MustParseAddr("fc00::1"),
		}
		return rapid.SampledFrom(specials).Draw(t, "special")
	default:
		// Private/loopback/link-local prefixes
		extra := []netip.Prefix{
			netip.MustParsePrefix("10.0.0.0/8"),
			netip.MustParsePrefix("172.16.0.0/12"),
			netip.MustParsePrefix("192.168.0.0/16"),
			netip.MustParsePrefix("127.0.0.0/8"),
			netip.MustParsePrefix("224.0.0.0/4"),
			netip.MustParsePrefix("fc00::/7"),
			netip.MustParsePrefix("fe80::/10"),
			netip.MustParsePrefix("ff00::/8"),
		}
		return genAddrInPrefix(t, rapid.SampledFrom(extra).Draw(t, "extraPrefix"))
	}
}

func TestProperty_IPClassificationDisjointUnmapAndZones_780b7adf7_c8126360c_3a97db9d0(t *testing.T) {
	rapid.Check(t, func(t *rapid.T) {
		a := genDiverseAddr(t)

		disallowed := IsDisallowedMetadataOrSpecial(a)
		priv := IsPrivateIP(a)
		pub := IsPublicIP(a)

		// Pairwise disjointness across all netip.Addr values.
		trueCount := 0
		if disallowed {
			trueCount++
		}
		if priv {
			trueCount++
		}
		if pub {
			trueCount++
		}
		if trueCount > 1 {
			t.Fatalf("classification not pairwise disjoint for %v: disallowed=%v private=%v public=%v", a, disallowed, priv, pub)
		}

		// Invalid or zoned addresses are always disallowed and neither public nor private.
		if !a.IsValid() || a.Zone() != "" {
			if !disallowed || priv || pub {
				t.Fatalf("invalid/zoned addr %v misclassified: disallowed=%v private=%v public=%v", a, disallowed, priv, pub)
			}
			err := CheckAddr(a, PolicyAllowPrivate)
			if a.Zone() != "" && !errors.Is(err, ErrZonedIP) {
				t.Fatalf("expected ErrZonedIP for %v, got %v", a, err)
			}
			if !a.IsValid() && !errors.Is(err, ErrDisallowedIP) {
				t.Fatalf("expected ErrDisallowedIP for invalid addr, got %v", err)
			}
		}

		// IPv4-mapped IPv6 parity with plain IPv4.
		if a.Is4() {
			mapped := netip.AddrFrom16(a.As16())
			if IsDisallowedMetadataOrSpecial(mapped) != disallowed ||
				IsPrivateIP(mapped) != priv ||
				IsPublicIP(mapped) != pub {
				t.Fatalf("mapped IPv6 %v diverged from IPv4 %v", mapped, a)
			}
			for _, pol := range []DialPolicy{PolicyPublicOnly, PolicyAllowPrivate, PolicyPrivateOnly} {
				if !errors.Is(CheckAddr(mapped, pol), CheckAddr(a, pol)) {
					t.Fatalf("CheckAddr mismatch between %v and %v under policy %v", a, mapped, pol)
				}
			}
		}
	})
}

func TestProperty_SpecialPrefixesIMDSAndLoopback_780b7adf7_c8126360c_3a97db9d0(t *testing.T) {
	// ::1 is private and not disallowed; IMDS addresses are disallowed.
	loopback6 := netip.MustParseAddr("::1")
	if IsDisallowedMetadataOrSpecial(loopback6) || !IsPrivateIP(loopback6) || IsPublicIP(loopback6) {
		t.Fatalf("::1 misclassified")
	}
	for _, imds := range []netip.Addr{alibabaIMDSAddr, awsIPv6IMDSAddr, netip.MustParseAddr("169.254.169.254")} {
		if !IsDisallowedMetadataOrSpecial(imds) || IsPrivateIP(imds) || IsPublicIP(imds) {
			t.Fatalf("IMDS addr %v misclassified", imds)
		}
	}

	rapid.Check(t, func(t *rapid.T) {
		// Any address in disallowedSpecialPrefixes other than ::1 must be disallowed.
		p := rapid.SampledFrom(disallowedSpecialPrefixes).Draw(t, "prefix")
		addr := genAddrInPrefix(t, p)
		if addr == loopback6 {
			if IsDisallowedMetadataOrSpecial(addr) || !IsPrivateIP(addr) {
				t.Fatalf("::1 must remain private")
			}
		} else if !IsDisallowedMetadataOrSpecial(addr) || IsPublicIP(addr) || IsPrivateIP(addr) {
			t.Fatalf("addr %v in disallowed prefix %v not disallowed", addr, p)
		}

		// Any address in nonPublicPrefixes must never be classified as public.
		np := rapid.SampledFrom(nonPublicPrefixes).Draw(t, "nonPublicPrefix")
		naddr := genAddrInPrefix(t, np)
		if IsPublicIP(naddr) {
			t.Fatalf("addr %v in non-public prefix %v classified as public", naddr, np)
		}
	})
}

func TestProperty_FilterAddrsAndPreferIPv4_c8126360c_3a97db9d0(t *testing.T) {
	rapid.Check(t, func(t *rapid.T) {
		addrs := rapid.SliceOfN(rapid.Custom(genDiverseAddr), 0, 12).Draw(t, "addrs")

		// PolicyPublicOnly: fails closed if empty or if any single address is non-public.
		pubOut, pubErr := FilterAddrs(addrs, PolicyPublicOnly)
		allPublic := len(addrs) > 0
		for _, a := range addrs {
			if !IsPublicIP(a) {
				allPublic = false
				break
			}
		}
		if allPublic {
			if pubErr != nil {
				t.Fatalf("PolicyPublicOnly unexpectedly failed for all-public %v: %v", addrs, pubErr)
			}
			if len(pubOut) != len(addrs) {
				t.Fatalf("PolicyPublicOnly length mismatch: got %d want %d", len(pubOut), len(addrs))
			}
			for i, got := range pubOut {
				if got != addrs[i].Unmap() {
					t.Fatalf("PolicyPublicOnly did not unmap/preserve order at %d: %v vs %v", i, got, addrs[i])
				}
			}
		} else if pubErr == nil {
			t.Fatalf("PolicyPublicOnly must fail closed on %v", addrs)
		}

		// PolicyAllowPrivate and PolicyPrivateOnly drop disallowed/unpermitted and fail iff none remain.
		for _, pol := range []DialPolicy{PolicyAllowPrivate, PolicyPrivateOnly} {
			var expected []netip.Addr
			for _, a := range addrs {
				if CheckAddr(a, pol) == nil {
					expected = append(expected, a.Unmap())
				}
			}
			out, err := FilterAddrs(addrs, pol)
			if len(expected) == 0 {
				if err == nil {
					t.Fatalf("policy %v unexpectedly succeeded with zero permitted addrs on %v", pol, addrs)
				}
			} else {
				if err != nil {
					t.Fatalf("policy %v unexpectedly failed on %v: %v", pol, addrs, err)
				}
				if !slices.Equal(out, expected) {
					t.Fatalf("policy %v filtered mismatch: got %v want %v", pol, out, expected)
				}
			}
		}

		// PreferIPv4 stably partitions Is4 ahead of !Is4.
		ordered := PreferIPv4(addrs)
		if len(ordered) != len(addrs) {
			t.Fatalf("PreferIPv4 changed length: %d vs %d", len(ordered), len(addrs))
		}
		var v4In, nonV4In, v4Out, nonV4Out []netip.Addr
		seenNonV4 := false
		for _, a := range addrs {
			if a.Is4() {
				v4In = append(v4In, a)
			} else {
				nonV4In = append(nonV4In, a)
			}
		}
		for _, a := range ordered {
			if a.Is4() {
				if seenNonV4 {
					t.Fatalf("PreferIPv4 placed IPv4 %v after non-IPv4 in %v", a, ordered)
				}
				v4Out = append(v4Out, a)
			} else {
				seenNonV4 = true
				nonV4Out = append(nonV4Out, a)
			}
		}
		if !slices.Equal(v4In, v4Out) || !slices.Equal(nonV4In, nonV4Out) {
			t.Fatalf("PreferIPv4 lost or reordered elements: in=%v out=%v", addrs, ordered)
		}
	})
}

func TestProperty_HostNormalizationAndNonCanonicalNumericHosts_780b7adf7_c8126360c_3a97db9d0(t *testing.T) {
	rapid.Check(t, func(t *rapid.T) {
		// NormalizeHost idempotence on hostnames, IP literals, single-bracketed IPv6, mixed case, whitespace, trailing dots.
		core := rapid.OneOf(
			rapid.StringMatching(`[A-Za-z0-9-]{1,12}(\.[A-Za-z0-9-]{1,12}){0,3}`),
			rapid.Custom(func(t *rapid.T) string { return genIPv4Addr(t).String() }),
			rapid.Custom(func(t *rapid.T) string { return genIPv6Addr(t).String() }),
		).Draw(t, "core")
		bracketed := rapid.Bool().Draw(t, "bracketed")
		dots := strings.Repeat(".", rapid.IntRange(0, 4).Draw(t, "dots"))
		leadWS := strings.Repeat(" ", rapid.IntRange(0, 2).Draw(t, "leadWS"))
		trailWS := strings.Repeat("\t", rapid.IntRange(0, 2).Draw(t, "trailWS"))
		raw := core + dots
		if bracketed {
			raw = "[" + raw + "]"
		}
		raw = leadWS + raw + trailWS

		norm1 := NormalizeHost(raw)
		norm2 := NormalizeHost(norm1)
		if norm1 != norm2 {
			t.Fatalf("NormalizeHost not idempotent on %q: %q -> %q", raw, norm1, norm2)
		}
		if strings.HasSuffix(norm1, ".") || strings.HasPrefix(norm1, "[") || strings.HasSuffix(norm1, "]") {
			t.Fatalf("NormalizeHost left trailing dot or brackets on %q -> %q", raw, norm1)
		}
		if norm1 != strings.ToLower(norm1) {
			t.Fatalf("NormalizeHost did not lowercase %q -> %q", raw, norm1)
		}

		// Non-canonical numeric hosts (1..4 decimal/octal/0x-hex parts not accepted by netip.ParseAddr).
		partsCount := rapid.IntRange(1, 4).Draw(t, "partsCount")
		parts := make([]string, partsCount)
		for i := range parts {
			style := rapid.IntRange(0, 3).Draw(t, fmt.Sprintf("style_%d", i))
			switch style {
			case 0:
				parts[i] = fmt.Sprintf("%d", rapid.Uint32().Draw(t, fmt.Sprintf("dec_%d", i)))
			case 1:
				parts[i] = fmt.Sprintf("0%o", rapid.Uint32Range(1, 0777).Draw(t, fmt.Sprintf("oct_%d", i)))
			case 2:
				parts[i] = fmt.Sprintf("0x%x", rapid.Uint32().Draw(t, fmt.Sprintf("hex_%d", i)))
			default:
				parts[i] = fmt.Sprintf("0X%X", rapid.Uint32().Draw(t, fmt.Sprintf("HEX_%d", i)))
			}
		}
		numericHost := strings.Join(parts, ".") + strings.Repeat(".", rapid.IntRange(0, 3).Draw(t, "numDots"))
		normNum := NormalizeHost(numericHost)
		_, parseErr := netip.ParseAddr(normNum)
		if parseErr != nil {
			if !IsNonCanonicalNumericHost(numericHost) {
				t.Fatalf("expected IsNonCanonicalNumericHost(%q) == true", numericHost)
			}
			if err := ValidateHostSyntax(numericHost); !errors.Is(err, ErrNonCanonicalIP) {
				t.Fatalf("expected ErrNonCanonicalIP for %q, got %v", numericHost, err)
			}
			if err := ValidatePublicHostSyntax(numericHost); !errors.Is(err, ErrNonCanonicalIP) {
				t.Fatalf("expected ValidatePublicHostSyntax(%q) == ErrNonCanonicalIP, got %v", numericHost, err)
			}
		} else if IsNonCanonicalNumericHost(numericHost) {
			t.Fatalf("canonical IP %q should not be flagged non-canonical", numericHost)
		}
	})
}

func TestProperty_ValidateHostSyntaxAndPublicStrengthening_780b7adf7_c8126360c_3a97db9d0(t *testing.T) {
	metadataHosts := []string{
		"metadata.google.internal",
		"metadata.goog",
		"instance-data.ec2.internal",
		"metadata.azure.internal",
		"metadata.aws.internal",
	}
	localSuffixes := []string{".localhost", ".local", ".internal", ".home.arpa"}

	rapid.Check(t, func(t *rapid.T) {
		// 1. Metadata hostnames (with arbitrary case and trailing dots) always fail with ErrMetadataHost.
		md := rapid.SampledFrom(metadataHosts).Draw(t, "md")
		if rapid.Bool().Draw(t, "upperMD") {
			md = strings.ToUpper(md)
		}
		md += strings.Repeat(".", rapid.IntRange(0, 3).Draw(t, "mdDots"))
		if !IsMetadataHostname(md) || !IsLocalOrInternalHostname(md) {
			t.Fatalf("metadata host %q not recognized", md)
		}
		if err := ValidateHostSyntax(md); !errors.Is(err, ErrMetadataHost) {
			t.Fatalf("ValidateHostSyntax(%q) = %v, want ErrMetadataHost", md, err)
		}
		if err := ValidatePublicHostSyntax(md); !errors.Is(err, ErrMetadataHost) {
			t.Fatalf("ValidatePublicHostSyntax(%q) = %v, want ErrMetadataHost", md, err)
		}

		// 2. Empty or dot-only hosts fail with ErrEmptyHost.
		emptyHost := strings.Repeat(" ", rapid.IntRange(0, 3).Draw(t, "sp")) +
			strings.Repeat(".", rapid.IntRange(0, 4).Draw(t, "ed"))
		if err := ValidateHostSyntax(emptyHost); !errors.Is(err, ErrEmptyHost) {
			t.Fatalf("ValidateHostSyntax(%q) = %v, want ErrEmptyHost", emptyHost, err)
		}

		// 3. Control/space bytes inside trimmed host fail with ErrInvalidHost.
		ctrl := rapid.SampledFrom([]byte{0x00, 0x01, 0x09, 0x0a, 0x0d, 0x1f, 0x20, 0x7f}).Draw(t, "ctrl")
		ctrlHost := "a" + string([]byte{ctrl}) + "b.example.com"
		if err := ValidateHostSyntax(ctrlHost); !errors.Is(err, ErrInvalidHost) {
			t.Fatalf("ValidateHostSyntax(%q) = %v, want ErrInvalidHost", ctrlHost, err)
		}

		// 4. '%' zones fail with ErrZonedIP.
		zoned := "fe80::1%" + rapid.StringMatching(`[a-z0-9]{1,5}`).Draw(t, "z")
		if err := ValidateHostSyntax(zoned); !errors.Is(err, ErrZonedIP) {
			t.Fatalf("ValidateHostSyntax(%q) = %v, want ErrZonedIP", zoned, err)
		}

		// 5. Local/internal hostnames fail ValidatePublicHostSyntax with ErrNonPublicIP.
		sub := rapid.StringMatching(`[a-z][a-z0-9-]{0,8}`).Draw(t, "sub")
		localHost := sub + rapid.SampledFrom(localSuffixes).Draw(t, "localSuffix") + strings.Repeat(".", rapid.IntRange(0, 2).Draw(t, "ld"))
		if !IsLocalOrInternalHostname(localHost) {
			t.Fatalf("expected IsLocalOrInternalHostname(%q) == true", localHost)
		}
		if err := ValidatePublicHostSyntax(localHost); err == nil {
			t.Fatalf("ValidatePublicHostSyntax(%q) unexpectedly succeeded", localHost)
		}

		// 6. ValidatePublicHostSyntax strictly strengthens ValidateHostSyntax on arbitrary strings.
		anyHost := rapid.String().Draw(t, "anyHost")
		baseErr := ValidateHostSyntax(anyHost)
		pubErr := ValidatePublicHostSyntax(anyHost)
		if baseErr != nil && !errors.Is(pubErr, baseErr) {
			t.Fatalf("ValidatePublicHostSyntax(%q) = %v, expected to preserve ValidateHostSyntax error %v", anyHost, pubErr, baseErr)
		}
	})
}

func TestProperty_NewHTTPClientHardening_3a97db9d0(t *testing.T) {
	rapid.Check(t, func(t *rapid.T) {
		pol := rapid.SampledFrom([]DialPolicy{PolicyPublicOnly, PolicyAllowPrivate, PolicyPrivateOnly}).Draw(t, "policy")
		timeout := time.Duration(rapid.Int64Range(-10, 120).Draw(t, "secs")) * time.Second
		client := NewHTTPClient(ClientOptions{
			Policy:  pol,
			Timeout: timeout,
		})
		tr, ok := client.Transport.(*http.Transport)
		if !ok || tr == nil {
			t.Fatalf("expected *http.Transport, got %T", client.Transport)
		}
		if tr.Proxy != nil {
			t.Fatalf("expected nil Transport.Proxy by default to prevent ambient HTTP(S)_PROXY SSRF bypass")
		}
		if tr.DialContext == nil {
			t.Fatalf("expected SSRF-hardened DialContext")
		}
		req, err := http.NewRequest(http.MethodGet, "https://example.com", nil)
		if err != nil {
			t.Fatalf("NewRequest: %v", err)
		}
		if got := client.CheckRedirect(req, []*http.Request{req}); !errors.Is(got, http.ErrUseLastResponse) {
			t.Fatalf("expected http.ErrUseLastResponse on redirect, got %v", got)
		}
	})
}

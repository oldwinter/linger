package mirror

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/web-installer/internal/manifest"
)

// Mode controls regional mirror selection.
type Mode string

const (
	// ModeAuto checks local region preference and probes declared mirrors for lowest latency.
	ModeAuto Mode = "auto"
	// ModeGlobal prefers primary/global endpoints first with regional mirrors as failover.
	ModeGlobal Mode = "global"
	// ModeCN prefers mainland China mirrors first with global endpoints as failover.
	ModeCN Mode = "cn"
)

const (
	installerRegionSchema = "linger.installer-region/v1"
	legacyRegionSchema    = "simplex.region/v1"
	probeTimeout          = 2500 * time.Millisecond
)

// ParseMode validates a mirror mode flag value.
func ParseMode(raw string) (Mode, error) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "", string(ModeAuto):
		return ModeAuto, nil
	case string(ModeGlobal):
		return ModeGlobal, nil
	case string(ModeCN):
		return ModeCN, nil
	default:
		return "", fmt.Errorf("invalid mirror mode %q: expected auto, global, or cn", raw)
	}
}

type regionRecord struct {
	Schema     string `json:"schema"`
	Region     string `json:"region"`
	ResolvedAt string `json:"resolved_at"`
	Method     string `json:"method"`
}

// ReadSavedRegion reads <lingerHome>/installer/region.json (shared with the
// local computer daemon) and returns "cn", "global", or "" if absent/invalid.
func ReadSavedRegion(lingerHome string) string {
	if strings.TrimSpace(lingerHome) == "" {
		return ""
	}
	for _, rel := range []string{
		filepath.Join("installer", "region.json"),
		filepath.Join("runtime", "region.json"),
	} {
		p := filepath.Join(lingerHome, rel)
		info, err := os.Lstat(p)
		if err != nil || !info.Mode().IsRegular() || info.Size() > 64*1024 {
			continue
		}
		data, err := os.ReadFile(p)
		if err != nil {
			continue
		}
		var rec regionRecord
		if err := json.Unmarshal(data, &rec); err != nil {
			continue
		}
		if rec.Schema != installerRegionSchema && rec.Schema != legacyRegionSchema {
			continue
		}
		if rec.Region == "cn" || rec.Region == "global" {
			return rec.Region
		}
	}
	return ""
}

// IsValidMirrorPrefix validates an optional HTTPS mirror prefix matching
// isValidUpdateMirrorUrl in apps/desktop/src/main/update-manifest.ts.
func IsValidMirrorPrefix(raw string, allowLoopback bool) bool {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return false
	}
	u, err := url.Parse(trimmed)
	if err != nil || !manifest.IsAllowedFeedURL(u, allowLoopback) {
		return false
	}
	if !allowLoopback && manifest.IsRestrictedNetworkHost(u.Hostname()) {
		return false
	}
	return true
}

// ApplyMirrorPrefix rewrites a GitHub URL through an optional mirror prefix
// (`https://mirror.example.com/https://github.com/...`). Non-GitHub URLs and
// invalid prefixes are returned unchanged.
func ApplyMirrorPrefix(targetURL, mirrorPrefix string, allowLoopback bool) string {
	trimmed := strings.TrimSpace(mirrorPrefix)
	if trimmed == "" || !IsValidMirrorPrefix(trimmed, allowLoopback) {
		return targetURL
	}
	u, err := url.Parse(targetURL)
	if err != nil {
		return targetURL
	}
	if !strings.EqualFold(u.Hostname(), "github.com") {
		return targetURL
	}
	if !strings.HasSuffix(trimmed, "/") {
		trimmed += "/"
	}
	return trimmed + u.String()
}

// IsCNHost reports whether a host looks like a mainland China mirror endpoint.
func IsCNHost(rawURL string) bool {
	u, err := url.Parse(rawURL)
	if err != nil {
		return false
	}
	host := strings.ToLower(u.Hostname())
	if strings.HasSuffix(host, ".cn") {
		return true
	}
	for _, token := range []string{
		"cn-",
		"-cn.",
		".cn.",
		"china",
		"ghproxy",
		"gh-proxy",
		"npmmirror",
		"aliyuncs",
		"myqcloud",
		"modelscope",
		"hf-mirror",
	} {
		if strings.Contains(host, token) {
			return true
		}
	}
	return false
}

// CandidateResult records a latency probe outcome for one declared URL.
type CandidateResult struct {
	URL       string
	Host      string
	Reachable bool
	Latency   time.Duration
}

// Selector orders declared primary + mirror URLs based on mirror mode,
// optional user region cache, optional custom mirror prefix, and bounded
// latency probes over declared endpoints only (never hidden beacons).
type Selector struct {
	Mode          Mode
	MirrorPrefix  string
	LingerHome    string
	AllowLoopback bool
	Client        *http.Client
	DisableProbe  bool
}

// OrderCandidates returns a deduplicated, ordered list of candidate URLs to try.
func (s *Selector) OrderCandidates(ctx context.Context, primaryURL string, declaredMirrors []string) []string {
	candidates := buildUniqueCandidates(primaryURL, declaredMirrors, s.MirrorPrefix, s.AllowLoopback)
	if len(candidates) <= 1 {
		return candidates
	}

	effectiveMode := s.Mode
	if effectiveMode == "" {
		effectiveMode = ModeAuto
	}
	if effectiveMode == ModeAuto {
		if saved := ReadSavedRegion(s.LingerHome); saved == "cn" {
			effectiveMode = ModeCN
		} else if saved == "global" {
			effectiveMode = ModeGlobal
		}
	}

	switch effectiveMode {
	case ModeCN:
		return rankByRegion(candidates, true, s.MirrorPrefix)
	case ModeGlobal:
		return rankByRegion(candidates, false, s.MirrorPrefix)
	default:
		if s.DisableProbe {
			return candidates
		}
		return s.probeAndRank(ctx, candidates)
	}
}

func buildUniqueCandidates(primaryURL string, declaredMirrors []string, mirrorPrefix string, allowLoopback bool) []string {
	seen := make(map[string]struct{}, len(declaredMirrors)+2)
	var out []string
	add := func(u string) {
		trimmed := strings.TrimSpace(u)
		if trimmed == "" {
			return
		}
		if _, ok := seen[trimmed]; ok {
			return
		}
		seen[trimmed] = struct{}{}
		out = append(out, trimmed)
	}

	if mirrorPrefix != "" {
		rewritten := ApplyMirrorPrefix(primaryURL, mirrorPrefix, allowLoopback)
		if rewritten != primaryURL {
			add(rewritten)
		}
	}
	add(primaryURL)
	for _, m := range declaredMirrors {
		add(m)
	}
	return out
}

func rankByRegion(candidates []string, preferCN bool, mirrorPrefix string) []string {
	type scored struct {
		url   string
		score int
		idx   int
	}
	prefixClean := strings.TrimRight(strings.TrimSpace(mirrorPrefix), "/")
	items := make([]scored, 0, len(candidates))
	for i, c := range candidates {
		var score int
		isCN := IsCNHost(c) || (prefixClean != "" && strings.HasPrefix(c, prefixClean+"/"))
		if preferCN {
			if isCN {
				score = 0
			} else {
				score = 2
			}
		} else {
			if !isCN {
				score = 0
			} else {
				score = 2
			}
		}
		items = append(items, scored{url: c, score: score, idx: i})
	}
	sort.SliceStable(items, func(i, j int) bool {
		if items[i].score != items[j].score {
			return items[i].score < items[j].score
		}
		return items[i].idx < items[j].idx
	})
	ordered := make([]string, len(items))
	for i, item := range items {
		ordered[i] = item.url
	}
	return ordered
}

func (s *Selector) probeAndRank(ctx context.Context, candidates []string) []string {
	client := s.Client
	if client == nil {
		client = &http.Client{
			Timeout: probeTimeout,
			CheckRedirect: func(req *http.Request, via []*http.Request) error {
				if len(via) >= 5 {
					return http.ErrUseLastResponse
				}
				return validateProbeURL(req.URL, s.AllowLoopback)
			},
		}
	}

	probeCtx, cancel := context.WithTimeout(ctx, probeTimeout)
	defer cancel()

	results := make([]CandidateResult, len(candidates))
	var wg sync.WaitGroup
	for i, raw := range candidates {
		wg.Add(1)
		go func(idx int, target string) {
			defer wg.Done()
			results[idx] = probeOne(probeCtx, client, target, s.AllowLoopback)
		}(i, raw)
	}
	wg.Wait()

	type indexed struct {
		res CandidateResult
		idx int
	}
	ranked := make([]indexed, len(results))
	for i, r := range results {
		ranked[i] = indexed{res: r, idx: i}
	}
	sort.SliceStable(ranked, func(i, j int) bool {
		ri, rj := ranked[i].res, ranked[j].res
		if ri.Reachable != rj.Reachable {
			return ri.Reachable
		}
		if ri.Reachable && ri.Latency != rj.Latency {
			return ri.Latency < rj.Latency
		}
		return ranked[i].idx < ranked[j].idx
	})
	out := make([]string, len(ranked))
	for i, item := range ranked {
		out[i] = item.res.URL
	}
	return out
}

func probeOne(ctx context.Context, client *http.Client, rawURL string, allowLoopback bool) CandidateResult {
	u, err := url.Parse(rawURL)
	if err != nil {
		return CandidateResult{URL: rawURL}
	}
	res := CandidateResult{URL: rawURL, Host: u.Hostname()}
	if err := validateProbeURL(u, allowLoopback); err != nil {
		return res
	}
	start := time.Now()
	req, err := http.NewRequestWithContext(ctx, http.MethodHead, rawURL, nil)
	if err != nil {
		return res
	}
	req.Header.Set("User-Agent", "LingerX-WebInstaller")
	resp, err := client.Do(req)
	if err != nil {
		return res
	}
	_ = resp.Body.Close()
	if resp.StatusCode >= 200 && resp.StatusCode < 400 {
		res.Reachable = true
		res.Latency = time.Since(start)
	}
	return res
}

func validateProbeURL(u *url.URL, allowLoopback bool) error {
	if !manifest.IsAllowedFeedURL(u, allowLoopback) {
		return fmt.Errorf("probe refused disallowed URL %q", u.String())
	}
	if !allowLoopback && manifest.IsRestrictedNetworkHost(u.Hostname()) {
		return fmt.Errorf("probe refused restricted host %q", u.Hostname())
	}
	return nil
}

// ClassifyBoundary classifies a hostname into LingerX's Network Activity
// boundary taxonomy: "local", "lan", or "internet".
func ClassifyBoundary(rawURL string) string {
	u, err := url.Parse(rawURL)
	if err != nil {
		return "unknown"
	}
	host := strings.Trim(strings.ToLower(u.Hostname()), "[]")
	if host == "" {
		return "unknown"
	}
	if manifest.IsLoopbackHost(host) {
		return "local"
	}
	if addr, err := netip.ParseAddr(host); err == nil {
		addr = addr.Unmap()
		if addr.IsLoopback() {
			return "local"
		}
		if addr.IsPrivate() || addr.IsLinkLocalUnicast() {
			return "lan"
		}
		return "internet"
	}
	if ip := net.ParseIP(host); ip != nil && ip.IsLoopback() {
		return "local"
	}
	return "internet"
}

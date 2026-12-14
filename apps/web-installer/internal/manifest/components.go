package manifest

import (
	"errors"
	"fmt"
	"sort"
	"strings"
)

func lookupComponentTarget(targets map[string]ComponentTarget, target string) (ComponentTarget, bool) {
	for _, key := range targetCandidateKeys(target) {
		if ts, ok := targets[key]; ok {
			return ts, true
		}
	}
	if ts, ok := targets["noarch"]; ok {
		return ts, true
	}
	return ComponentTarget{}, false
}

func selectV2Package(packages map[string]PackageV2, target string) (PackageV2, bool) {
	for _, key := range targetCandidateKeys(target) {
		if pkg, ok := packages[key]; ok {
			return pkg, true
		}
	}
	return PackageV2{}, false
}

func selectV3ShellPackage(packages map[string]ShellPackageV3, target string) (ShellPackageV3, bool) {
	for _, key := range targetCandidateKeys(target) {
		if sp, ok := packages[key]; ok {
			return sp, true
		}
	}
	return ShellPackageV3{}, false
}

func synthesizeFromV2(m *ManifestV2, target, feedBase string, allowLoopback bool) ([]ResolvedComponent, error) {
	// Prefer Wave 2A solid *-zst archives when published, then Windows portable
	// archive for atomic extraction, falling back to legacy <target> keys.
	pkg, ok := selectV2Package(m.Packages, target)
	if !ok {
		return nil, &Error{Code: "unsupported_target", Message: fmt.Sprintf("manifest has no package for target %q", target)}
	}
	rawURL := pkg.URL
	if rawURL == "" {
		rawURL = fmt.Sprintf("download/%s%s/%s", ReleaseTagPrefix, m.Version, pkg.File)
	}
	resolvedURL, err := ResolveArtifactURL(feedBase, rawURL, allowLoopback)
	if err != nil {
		return nil, err
	}
	mirrors := make([]string, 0, len(pkg.Mirrors))
	for _, mu := range pkg.Mirrors {
		rm, err := ResolveArtifactURL(feedBase, mu, allowLoopback)
		if err != nil {
			return nil, err
		}
		mirrors = append(mirrors, rm)
	}
	return []ResolvedComponent{
		{
			ID:              "core",
			Label:           "LingerX Core (Simple Mode)",
			Description:     "Complete LingerX desktop application package.",
			Mode:            ModeSimple,
			Required:        true,
			DefaultSelected: true,
			Version:         m.Version,
			Format:          InferFormat(pkg.File),
			URL:             resolvedURL,
			Mirrors:         mirrors,
			SizeBytes:       pkg.Size,
			SHA256:          pkg.SHA256,
			ExtractTo:       ".",
			Target:          target,
		},
	}, nil
}

func synthesizeFromV3(m *AppManifestV3, target, feedBase string, allowLoopback bool) ([]ResolvedComponent, error) {
	var out []ResolvedComponent
	if m.Shell != nil {
		if sp, ok := selectV3ShellPackage(m.Shell.Packages, target); ok {
			resolvedURL, err := ResolveArtifactURL(feedBase, sp.URL, allowLoopback)
			if err != nil {
				return nil, err
			}
			mirrors := make([]string, 0, len(sp.Mirrors))
			for _, mu := range sp.Mirrors {
				rm, err := ResolveArtifactURL(feedBase, mu, allowLoopback)
				if err != nil {
					return nil, err
				}
				mirrors = append(mirrors, rm)
			}
			out = append(out, ResolvedComponent{
				ID:              "core-shell",
				Label:           "LingerX Desktop Shell (Simple Mode)",
				Description:     "Signed desktop shell baseline for " + target + ".",
				Mode:            ModeSimple,
				Required:        true,
				DefaultSelected: true,
				Version:         m.Shell.Version,
				Format:          InferFormat(sp.File),
				URL:             resolvedURL,
				Mirrors:         mirrors,
				SizeBytes:       sp.Size,
				SHA256:          sp.SHA256,
				ExtractTo:       ".",
				Target:          target,
			})
		}
	}

	// Include Schema 3 app bundles seamlessly for full backward compatibility.
	appendBundle := func(id, label, desc, extractTo, tgt string, ref ArtifactRef) error {
		resolvedURL, err := ResolveArtifactURL(feedBase, ref.URL, allowLoopback)
		if err != nil {
			return err
		}
		mirrors := make([]string, 0, len(ref.Mirrors))
		for _, mu := range ref.Mirrors {
			rm, err := ResolveArtifactURL(feedBase, mu, allowLoopback)
			if err != nil {
				return err
			}
			mirrors = append(mirrors, rm)
		}
		out = append(out, ResolvedComponent{
			ID:              id,
			Label:           label,
			Description:     desc,
			Mode:            ModeSimple,
			Required:        true,
			DefaultSelected: true,
			Version:         m.AppVersion,
			Format:          ref.Format,
			URL:             resolvedURL,
			Mirrors:         mirrors,
			SizeBytes:       ref.Size,
			SHA256:          ref.SHA256,
			ExtractTo:       extractTo,
			Target:          tgt,
		})
		return nil
	}

	if err := appendBundle("bundle-web", "LingerX Web UI Bundle", "Platform-independent web application assets.", "bundles/web", "noarch", m.Bundles.Web.Artifact); err != nil {
		return nil, err
	}
	if backendRef, ok := m.Bundles.Backend.Targets[target]; ok {
		if err := appendBundle("bundle-backend", "LingerX Core Backend Bundle", "Local TeamHub, Node Services, and daemon runtime.", "bundles/backend", target, backendRef); err != nil {
			return nil, err
		}
	} else {
		return nil, &Error{Code: "unsupported_target", Message: fmt.Sprintf("schema 3 manifest missing backend bundle for %q", target)}
	}
	if depsRef, ok := m.Bundles.NodeNativeDeps.Targets[target]; ok {
		if err := appendBundle("bundle-node-native-deps", "LingerX Native Dependencies Bundle", "Target-specific native Node modules.", "bundles/node-native-deps", target, depsRef); err != nil {
			return nil, err
		}
	} else {
		return nil, &Error{Code: "unsupported_target", Message: fmt.Sprintf("schema 3 manifest missing node-native-deps bundle for %q", target)}
	}
	return out, nil
}

// SelectComponents filters available components according to install mode and
// optional explicit --components overrides. Required components are always kept.
func SelectComponents(available []ResolvedComponent, mode InstallMode, requestedIDs []string) ([]ResolvedComponent, error) {
	byID := make(map[string]ResolvedComponent, len(available))
	for _, c := range available {
		byID[c.ID] = c
	}
	explicit := make(map[string]bool, len(requestedIDs))
	for _, raw := range requestedIDs {
		id := strings.TrimSpace(raw)
		if id == "" {
			continue
		}
		if _, exists := byID[id]; !exists {
			known := make([]string, 0, len(available))
			for _, c := range available {
				known = append(known, c.ID)
			}
			sort.Strings(known)
			return nil, fmt.Errorf("unknown component %q (available: %s)", id, strings.Join(known, ", "))
		}
		explicit[id] = true
	}

	var selected []ResolvedComponent
	for _, c := range available {
		if c.Required {
			selected = append(selected, c)
			continue
		}
		if len(explicit) > 0 {
			if explicit[c.ID] {
				selected = append(selected, c)
			}
			continue
		}
		switch mode {
		case ModeSimple:
			if c.Mode == ModeSimple && c.DefaultSelected {
				selected = append(selected, c)
			}
		case ModeExpert:
			if c.Mode == ModeSimple || c.Mode == ModeExpert {
				if c.DefaultSelected || c.Mode == ModeExpert {
					selected = append(selected, c)
				}
			}
		}
	}
	if len(selected) == 0 {
		return nil, errors.New("no components selected for installation")
	}
	return selected, nil
}

// InferFormat infers archive/binary format from a filename or URL path.
func InferFormat(raw string) string {
	lower := strings.ToLower(raw)
	if idx := strings.IndexAny(lower, "?#"); idx >= 0 {
		lower = lower[:idx]
	}
	switch {
	case strings.HasSuffix(lower, ".tar.zst"), strings.HasSuffix(lower, ".tzst"):
		return "tar.zst"
	case strings.HasSuffix(lower, ".tar.gz"), strings.HasSuffix(lower, ".tgz"):
		return "tar.gz"
	case strings.HasSuffix(lower, ".zip"):
		return "zip"
	case strings.HasSuffix(lower, ".exe"):
		return "exe"
	default:
		return "tar.gz"
	}
}

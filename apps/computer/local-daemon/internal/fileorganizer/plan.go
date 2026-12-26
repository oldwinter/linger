// Package fileorganizer implements the one-shot, local Desktop organizer.
// A picker grant covers regular files directly in one directory and moves
// into a single child directory. Never traverse a user-supplied path.
package fileorganizer

import (
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"

	"golang.org/x/text/unicode/norm"
)

const (
	maxFiles = 100
	maxBytes = 512 << 20
)

var (
	errChanged  = errors.New("changed")
	errInvalid  = errors.New("invalid")
	errOccupied = errors.New("occupied")
	deviceName  = regexp.MustCompile(`(?i)^(con|prn|aux|nul|com[0-9\x{b9}\x{b2}\x{b3}]|lpt[0-9\x{b9}\x{b2}\x{b3}]) *(\.|$)`)
)

func leaf(s string) bool {
	return utf8.ValidString(s) && s != "" && len(s) <= 255 && !strings.HasPrefix(s, ".") &&
		s == strings.TrimSpace(s) && !strings.HasSuffix(s, ".") && !strings.ContainsAny(s, `/\:*?"<>|`) &&
		!deviceName.MatchString(s) && strings.IndexFunc(s, func(r rune) bool {
		return unicode.IsControl(r) || unicode.In(r, unicode.Cf, unicode.Zl, unicode.Zp)
	}) < 0
}

type rule struct {
	Group   string `json:"group"`
	Folder  string `json:"folder"`
	Prefix  string `json:"prefix"`
	Tidy    bool   `json:"tidy"`
	Enabled bool   `json:"enabled"`
}

var groups = []string{"Images", "Documents", "Media", "Archives", "Other"}

func defaults() []rule {
	rules := make([]rule, 0, len(groups))
	for _, g := range groups {
		rules = append(rules, rule{Group: g, Folder: g, Tidy: true, Enabled: true})
	}
	return rules
}

func validRules(rules []rule) bool {
	if len(rules) != len(groups) {
		return false
	}
	for i, r := range rules {
		if r.Group != groups[i] || !leaf(r.Folder) || len(r.Folder) > 120 || len(r.Prefix) > 80 || !leaf(r.Prefix+"file") {
			return false
		}
	}
	return true
}

func category(s string) int {
	switch strings.ToLower(filepath.Ext(s)) {
	case ".jpg", ".jpeg", ".png", ".gif", ".heic", ".webp", ".svg", ".tiff", ".avif", ".bmp":
		return 0
	case ".pdf", ".txt", ".md", ".doc", ".docx", ".ppt", ".pptx", ".csv", ".xls", ".xlsx", ".rtf", ".pages", ".odt":
		return 1
	case ".mp3", ".wav", ".mp4", ".avi", ".mov", ".flac", ".m4a", ".mkv", ".webm", ".ogg":
		return 2
	case ".zip", ".gz", ".tar", ".7z", ".rar", ".xz", ".bz2":
		return 3
	default:
		return 4
	}
}

type item struct {
	Source string `json:"source"`
	Folder string `json:"folder"`
	Name   string `json:"name"`
	Group  string `json:"group"`
	Stamp  string `json:"stamp"`
	DirID  string `json:"dirId"`
	State  string `json:"state"`
	Issue  string `json:"issue,omitempty"`
}
type plan struct {
	RootID  string `json:"rootId"`
	Rules   []rule `json:"rules"`
	Items   []item `json:"items"`
	Skipped int    `json:"skipped"`
}

// Reject aliases and special files before opening. Hash locally to catch
// same-length edits even if a tool restores the original modification time.
func fingerprint(root *os.Root, name string, limit int64) (string, int64, error) {
	info, err := root.Lstat(name)
	if err != nil || !info.Mode().IsRegular() || info.Size() > limit {
		return "", 0, errChanged
	}
	f, err := root.OpenFile(name, readFlags, 0)
	if err != nil {
		return "", 0, err
	}
	defer f.Close()
	opened, err := f.Stat()
	if err != nil || !os.SameFile(info, opened) || !opened.Mode().IsRegular() {
		return "", 0, errChanged
	}
	id, err := identity(f)
	if err != nil {
		return "", 0, err
	}
	h := sha256.New()
	n, err := io.Copy(h, io.LimitReader(f, info.Size()+1))
	if err != nil {
		return "", 0, err
	}
	after, err := root.Lstat(name)
	if err != nil || !os.SameFile(info, after) || n != info.Size() || after.Size() != n || !after.ModTime().Equal(info.ModTime()) {
		return "", 0, errChanged
	}
	return fmt.Sprintf("%s:%d:%d:%x", id, info.ModTime().UnixNano(), n, h.Sum(nil)), n, nil
}

func directoryID(root *os.Root) (string, error) {
	f, err := root.Open(".")
	if err != nil {
		return "", err
	}
	defer f.Close()
	return identity(f)
}

func child(root *os.Root, name string) (*os.Root, string, error) {
	if !leaf(name) {
		return nil, "", errInvalid
	}
	before, err := root.Lstat(name)
	if err != nil {
		return nil, "", err
	}
	if !before.IsDir() {
		return nil, "", errOccupied
	}
	sub, err := root.OpenRoot(name)
	if err != nil {
		return nil, "", err
	}
	after, err := sub.Stat(".")
	if err != nil || !os.SameFile(before, after) {
		_ = sub.Close()
		return nil, "", errChanged
	}
	id, err := directoryID(sub)
	if err != nil {
		_ = sub.Close()
		return nil, "", err
	}
	return sub, id, nil
}

func available(dir *os.Root, name string) bool {
	_, err := dir.Lstat(name)
	return errors.Is(err, os.ErrNotExist)
}

func key(name string) string { return strings.ToLower(norm.NFC.String(name)) }

func preview(root *os.Root, id string, rules []rule, exclude []string) (*plan, error) {
	return previewWithPolicy(root, id, rules, exclude, detectNamePolicy(root))
}

func previewWithPolicy(root *os.Root, id string, rules []rule, exclude []string, policy namePolicy) (*plan, error) {
	if !validRules(rules) {
		return nil, errInvalid
	}
	p := &plan{RootID: id, Rules: rules, Items: []item{}}
	d, err := root.Open(".")
	if err != nil {
		return nil, err
	}
	defer d.Close()
	names, err := d.Readdirnames(-1)
	if err != nil {
		return nil, err
	}
	slices.Sort(names)
	reserved := map[string]bool{}
	folderNames := map[string]string{}
	remaining := int64(maxBytes)
	for _, name := range names {
		if isInternalArtifactName(name) {
			continue
		}
		if !leaf(name) || len(p.Items) >= maxFiles {
			p.Skipped++
			continue
		}
		stamp, n, err := fingerprint(root, name, remaining)
		if err != nil {
			p.Skipped++
			continue
		}
		remaining -= n
		r := rules[category(name)]
		dst := name
		if r.Tidy {
			dst = strings.Join(strings.Fields(name), "-")
		}
		it := item{Source: name, Stamp: stamp, Folder: r.Folder, Name: r.Prefix + dst, Group: r.Group, State: "pending"}
		if !r.Enabled || slices.Contains(exclude, name) {
			it.State = "excluded"
		} else if !leaf(it.Name) {
			it.Issue = "invalid"
		} else {
			fk := policy.fold(it.Folder)
			k := fk + "/" + policy.fold(it.Name)
			sub, dirID, openErr := child(root, r.Folder)
			if sub != nil {
				it.DirID = dirID
				if !available(sub, it.Name) {
					it.Issue = "occupied"
				}
				_ = sub.Close()
			} else if !errors.Is(openErr, os.ErrNotExist) {
				it.Issue = "occupied"
			}
			if prev, ok := folderNames[fk]; ok && prev != it.Folder {
				it.Issue = "occupied"
			} else if !ok {
				folderNames[fk] = it.Folder
			}
			if reserved[k] {
				it.Issue = "occupied"
			}
			reserved[k] = true
		}
		p.Items = append(p.Items, it)
	}
	return p, nil
}

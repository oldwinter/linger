package fileorganizer

import (
	"errors"
	"io"
	"os"
)

type batch struct {
	ID       string `json:"id"`
	Created  int64  `json:"created"`
	RootID   string `json:"rootId"`
	Creating string `json:"creating,omitempty"`
	Stale    bool   `json:"stale,omitempty"`
	Undoing  bool   `json:"undoing"`
	Items    []item `json:"items"`
}

func issue(err error) string {
	switch {
	case err == nil:
		return ""
	case errors.Is(err, errInvalid):
		return "invalid"
	case errors.Is(err, errChanged):
		return "changed"
	case errors.Is(err, errOccupied), errors.Is(err, os.ErrExist):
		return "occupied"
	default:
		return "failed"
	}
}

func matches(dir *os.Root, name string, it item) bool {
	stamp, _, err := fingerprint(dir, name, maxBytes)
	return err == nil && stamp == it.Stamp
}

// The journal is written on both sides of each atomic rename. If the previous
// process died between writes, only the recorded identity can settle the move.
func reconcile(root *os.Root, it *item) {
	if it.State != "moving" && it.State != "restoring" {
		return
	}
	sub, id, err := child(root, it.Folder)
	if err != nil {
		it.Issue = "changed"
		return
	}
	defer sub.Close()
	if id != it.DirID {
		it.Issue = "changed"
		return
	}
	switch {
	case matches(sub, it.Name, *it):
		it.State = "moved"
	case matches(root, it.Source, *it):
		if it.State == "moving" {
			it.State = "pending"
		} else {
			it.State = "restored"
		}
	default:
		it.Issue = "changed"
		return
	}
	it.Issue = ""
}

func preflight(root *os.Root, it item) error {
	if !leaf(it.Source) || !leaf(it.Folder) || !leaf(it.Name) {
		return errInvalid
	}
	sub, id, err := child(root, it.Folder)
	if sub != nil {
		defer sub.Close()
	}
	if err != nil && !(errors.Is(err, os.ErrNotExist) && it.DirID == "") {
		return errChanged
	}
	if id != it.DirID {
		return errChanged
	}
	if !matches(root, it.Source, it) {
		return errChanged
	}
	if sub != nil && !available(sub, it.Name) {
		return errOccupied
	}
	return nil
}

func move(root *os.Root, it item, undo bool) error {
	sub, id, err := child(root, it.Folder)
	if err != nil {
		return errChanged
	}
	defer sub.Close()
	if id != it.DirID {
		return errChanged
	}
	src, dst, from, to := root, sub, it.Source, it.Name
	if undo {
		src, dst, from, to = sub, root, it.Name, it.Source
	}
	a, err := src.Open(".")
	if err != nil {
		return err
	}
	defer a.Close()
	b, err := dst.Open(".")
	if err != nil {
		return err
	}
	defer b.Close()
	if !matches(src, from, it) {
		return errChanged
	}
	// Check the directory entry again after hashing, then use only pinned
	// parents. Neither the move nor rollback can follow a substituted link.
	entry, err := root.Lstat(it.Folder)
	opened, statErr := sub.Stat(".")
	if err != nil || statErr != nil || !os.SameFile(entry, opened) {
		return errChanged
	}
	if !available(dst, to) {
		return errOccupied
	}
	if err := rename(a, from, b, to); err != nil {
		return err
	}
	return nil
}

func (b *batch) bindDirectory(folder, id string) {
	for i := range b.Items {
		if b.Items[i].Folder == folder {
			b.Items[i].DirID = id
		}
	}
	b.Creating = ""
}

// An interrupted mkdir can leave a directory with no recorded identity.
// Accept only a real, empty child at that exact proposed name.
func (b *batch) recoverDirectory(root *os.Root) error {
	if b.Creating == "" {
		return nil
	}
	sub, id, err := child(root, b.Creating)
	if errors.Is(err, os.ErrNotExist) {
		b.Creating = ""
		return nil
	}
	if err != nil {
		return errChanged
	}
	defer sub.Close()
	f, err := sub.Open(".")
	if err != nil {
		return err
	}
	defer f.Close()
	if _, err = f.Readdirnames(1); !errors.Is(err, io.EOF) {
		return errChanged
	}
	b.bindDirectory(b.Creating, id)
	return nil
}

func (b *batch) apply(root *os.Root, undo bool, save func() error) error {
	if !undo && (b.Undoing || b.Stale) {
		return errInvalid
	}
	if err := validateBatch(b, false); err != nil {
		return err
	}
	for i := range b.Items {
		reconcile(root, &b.Items[i])
	}
	if !undo {
		if err := b.recoverDirectory(root); err != nil {
			return err
		}
		// No partial forward progress when a later item is already stale.
		for i, it := range b.Items {
			if it.State == "moving" {
				return errChanged
			}
			if it.State != "pending" {
				continue
			}
			if err := preflight(root, it); err != nil {
				b.Items[i].Issue = issue(err)
				return err
			}
		}
	} else {
		b.Creating = ""
	}
	b.Undoing = undo
	if err := save(); err != nil {
		return err
	}
	for _, i := range batchIndices(len(b.Items), undo) {
		it := &b.Items[i]
		if undo && it.State != "moved" || !undo && it.State != "pending" {
			continue
		}
		if !undo && it.DirID == "" {
			b.Creating = it.Folder
			if err := save(); err != nil {
				return err
			}
			if err := root.Mkdir(it.Folder, 0o700); err != nil {
				return b.failDirectoryCreate(it, err, save)
			}
			sub, id, err := child(root, it.Folder)
			if err != nil {
				return b.failDirectoryCreate(it, err, save)
			}
			_ = sub.Close()
			b.bindDirectory(it.Folder, id)
		}
		it.Issue = ""
		if undo {
			it.State = "restoring"
		} else {
			it.State = "moving"
		}
		if err := save(); err != nil {
			return err
		}
		err := move(root, *it, undo)
		if err == nil {
			if undo {
				it.State = "restored"
			} else {
				it.State = "moved"
			}
		} else {
			if undo {
				it.State = "moved"
			} else {
				it.State = "pending"
			}
			it.Issue = issue(err)
			if !undo && errors.Is(err, errChanged) {
				b.Stale = true
			}
		}
		if saveErr := save(); saveErr != nil {
			return saveErr
		}
		if err != nil && !undo {
			return err
		}
	}
	return nil
}

package fileorganizer

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"time"

	"github.com/google/uuid"
	statefs "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

type request struct {
	Action   string   `json:"action"`
	Root     string   `json:"root"`
	RootID   string   `json:"rootId"`
	Storage  string   `json:"storage"`
	Rules    []rule   `json:"rules"`
	Exclude  []string `json:"exclude"`
	Plan     *plan    `json:"plan"`
	Expected *batch   `json:"expected"`
	Page     int      `json:"page"`
}
type result struct {
	Code    string  `json:"code,omitempty"`
	Plan    *plan   `json:"plan,omitempty"`
	Batches []batch `json:"batches"`
	More    bool    `json:"more"`
}

var batchName = regexp.MustCompile(`^[0-9]{13}-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

func (r request) execute(root *os.Root, id string, storageRoot, stateRoot *os.Root, res *result) error {
	switch r.Action {
	case "pick", "preview", "save":
		if r.Action == "pick" {
			r.Rules = defaults()
			if err := loadFromRoot(storageRoot, "rules.json", &r.Rules); err != nil && !errors.Is(err, os.ErrNotExist) {
				return err
			}
		}
		p, err := preview(root, id, r.Rules, r.Exclude)
		if err != nil {
			return err
		}
		if r.Action == "save" {
			if err := writeToRoot(storageRoot, "rules.json", r.Rules); err != nil {
				return err
			}
		}
		res.Plan = p
		return nil
	case "history":
		return nil
	case "run", "resume", "undo":
		b := batch{RootID: id}
		if r.Action == "run" {
			if r.Plan == nil || r.Plan.RootID != id || len(r.Plan.Items) > maxFiles {
				return errInvalid
			}
			b.Created = time.Now().UnixMilli()
			b.ID = fmt.Sprintf("%d-%s", b.Created, uuid.NewString())
			for _, it := range r.Plan.Items {
				if it.State == "excluded" {
					continue
				}
				if it.State != "pending" || it.Issue != "" {
					return errInvalid
				}
				b.Items = append(b.Items, it)
			}
			if len(b.Items) == 0 {
				return errInvalid
			}
		} else {
			if r.Expected == nil || !batchName.MatchString(r.Expected.ID) {
				return errInvalid
			}
			if err := readBatch(root, stateRoot, id, r.Expected.ID, &b); err != nil {
				return err
			}
			// A second app instance may have resumed or undone this batch
			// while the native confirmation dialog was open.
			if !reflect.DeepEqual(&b, r.Expected) {
				return errChanged
			}
		}
		save := func() error { return writeToRoot(stateRoot, b.ID, b) }
		err := b.apply(root, r.Action == "undo", save)
		// A failed resume preflight must retire the stale forward plan and
		// clear Creating/CreatingToken so persisted state remains valid.
		// A new preview can still organize the files left at the top level.
		if r.Action == "resume" && errors.Is(err, errChanged) {
			b.retireCreating()
			b.Stale = true
			if saveErr := save(); saveErr != nil {
				return saveErr
			}
		}
		return err
	default:
		return errInvalid
	}
}

func readBatch(root, stateRoot *os.Root, id, name string, b *batch) error {
	if err := loadFromRoot(stateRoot, name, b); err != nil {
		return err
	}
	if b.ID != name || b.RootID != id {
		return errInvalid
	}
	if err := validateBatchWithPolicy(b, true, detectNamePolicy(root)); err != nil {
		return err
	}
	for i := range b.Items {
		reconcile(root, &b.Items[i])
	}
	return nil
}

func dispatch(r request) (result, error) {
	res := result{Batches: []batch{}}
	if !filepath.IsAbs(r.Root) || !filepath.IsAbs(r.Storage) || r.Page < 0 || r.Page > 100000 {
		return res, errInvalid
	}
	canonical, err := filepath.EvalSymlinks(r.Root)
	if err != nil || canonical != r.Root || filepath.Dir(canonical) == canonical {
		return res, errInvalid
	}
	if err := validateStoragePath(canonical, r.Storage); err != nil {
		return res, err
	}
	before, err := os.Lstat(canonical)
	if err != nil || !before.IsDir() {
		return res, errInvalid
	}
	root, err := os.OpenRoot(canonical)
	if err != nil {
		return res, err
	}
	defer root.Close()
	opened, err := root.Stat(".")
	if err != nil || !os.SameFile(opened, before) {
		return res, errChanged
	}
	id, err := directoryID(root)
	if err != nil || (r.Action != "pick" && r.RootID != id) {
		return res, errChanged
	}
	storageRoot, stateRoot, err := openPinnedStorage(canonical, id, r.Storage)
	if err != nil {
		return res, err
	}
	defer storageRoot.Close()
	defer stateRoot.Close()
	lock, held, err := acquireRootLock(stateRoot)
	if err != nil {
		return res, err
	}
	if !held {
		return res, errBusy
	}
	defer statefs.ReleaseLock(lock)
	actionErr := r.execute(root, id, storageRoot, stateRoot, &res)
	names, err := listRootEntries(stateRoot)
	if err != nil {
		if actionErr != nil {
			return res, actionErr
		}
		return res, err
	}
	skip := r.Page * 10
	for _, name := range names {
		if !batchName.MatchString(name) {
			continue
		}
		if skip > 0 {
			skip--
			continue
		}
		if len(res.Batches) == 10 {
			res.More = true
			break
		}
		var b batch
		if err := readBatch(root, stateRoot, id, name, &b); err != nil {
			if actionErr != nil {
				return res, actionErr
			}
			return res, err
		}
		res.Batches = append(res.Batches, b)
	}
	return res, actionErr
}

// Run is a single bounded JSON exchange with the Desktop main process.
// Never include filesystem errors, paths, or file contents in diagnostics.
func Run(in io.Reader, out io.Writer) int {
	var r request
	if err := decodeRequest(in, &r); err != nil {
		return 1
	}
	res, err := dispatch(r)
	res.Code = resultCode(err)
	if json.NewEncoder(out).Encode(res) != nil {
		return 1
	}
	return 0
}

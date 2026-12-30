package localmodels

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"time"
)

type reuseRequest struct {
	Action string `json:"action"`
	ID     string `json:"id,omitempty"`
	Path   string `json:"path,omitempty"`
	Token  string `json:"token,omitempty"`
}

func (h *modelStorageHandler) serveReuse(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeModelStorageError(w, 405, "method_not_allowed", "Only POST is supported.")
		return
	}
	var req reuseRequest
	if !decodeModelStorageJSON(w, r, &req) {
		return
	}
	lib := h.opts.Library
	if lib == nil {
		writeModelStorageError(w, 503, "unavailable", "Local models are unavailable.")
		return
	}
	switch req.Action {
	case "pending":
		writeModelStorageOK(w, reuseView{Pending: lib.visionChoices()})
	case "confirm", "cancel":
		if !lib.resolveVisionChoice(r.Context(), req.Token, req.Action == "confirm") {
			writeModelStorageError(w, 409, "choice_unavailable", "Cannot continue this load safely.")
			return
		}
		writeModelStorageOK(w, reuseView{Pending: lib.visionChoices()})
	case "list", "add", "remove":
		ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
		defer cancel()
		view, err := h.directories(ctx, req)
		if err != nil {
			writeModelStorageError(w, 400, "directory_unavailable", "Cannot read the selected models folder.")
			return
		}
		writeModelStorageOK(w, view)
	default:
		writeModelStorageError(w, 400, "unknown_action", "Unknown local models operation.")
	}
}

// Only this small file under daemon state is writable. Forgetting a directory
// works even when its volume is offline and never opens the removed root.
func (h *modelStorageHandler) directories(ctx context.Context, req reuseRequest) (reuseView, error) {
	stateDir, err := filepath.EvalSymlinks(h.opts.Library.effectiveStateDir())
	if err != nil || !filepath.IsAbs(stateDir) {
		return reuseView{}, os.ErrInvalid
	}
	path := filepath.Join(stateDir, "read-only-model-folders.json")
	h.referencesMu.Lock()
	defer h.referencesMu.Unlock()
	var refs []directoryReference
	if info, err := os.Lstat(path); err == nil {
		if !info.Mode().IsRegular() || info.Size() > 256*1024 {
			return reuseView{}, os.ErrInvalid
		}
		data, err := os.ReadFile(path)
		if err != nil || json.Unmarshal(data, &refs) != nil {
			return reuseView{}, os.ErrInvalid
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return reuseView{}, err
	}
	switch req.Action {
	case "add":
		ref, ok := resolveReference(req.Path, stateDir)
		if !ok {
			return reuseView{}, os.ErrInvalid
		}
		if !slices.ContainsFunc(refs, func(item directoryReference) bool { return item.ID == ref.ID }) {
			if len(refs) >= 32 {
				return reuseView{}, os.ErrInvalid
			}
			refs = append(refs, ref)
		}
	case "remove":
		idx := slices.IndexFunc(refs, func(item directoryReference) bool { return item.ID == req.ID })
		if idx < 0 {
			return reuseView{}, os.ErrInvalid
		}
		refs = slices.Delete(refs, idx, idx+1)
	}
	view, err := h.opts.Library.scanReferences(ctx, refs)
	if err != nil {
		return reuseView{}, err
	}
	if req.Action != "list" {
		data, err := json.Marshal(refs)
		if err != nil || len(data) > 256*1024 {
			return reuseView{}, os.ErrInvalid
		}
		if err := writeFileAtomically(path, data); err != nil {
			return reuseView{}, err
		}
	}
	return view, nil
}

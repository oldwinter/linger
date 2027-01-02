package state

import (
	"context"
	"errors"
	"io"
	"os"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/cache"
)

// AttachmentProgress identifies one attempt within a verified workspace.
type AttachmentProgress struct {
	WorkspaceScope      string `json:"workspace_scope"`
	WorkspaceGeneration uint64 `json:"workspace_generation"`
	DownloadID          uint64 `json:"download_id"`
	DocumentVersionID   string `json:"document_version_id"`
	State               string `json:"state"`
	Downloaded          int64  `json:"downloaded_bytes"`
	Total               int64  `json:"total_bytes"`
	Percent             int    `json:"percent"`
	Resumed             bool   `json:"resumed"`
	CacheHit            bool   `json:"cache_hit"`
	RelativePath        string `json:"relative_path,omitempty"`
	Code                string `json:"code,omitempty"`
}

// AppStore.mu protects registration, progress, reset and publication. Workers
// hold no locks across HTTP, hashing or callbacks into a reentrant native host.
type attachmentDownloads struct {
	dir          string
	unpairing    uint64
	pendingPurge map[string]bool
	nextID       uint64
	jobs         map[string]*attachmentJob
}

type attachmentJob struct {
	metadata api.MessageAttachment
	progress AttachmentProgress
	cancel   context.CancelFunc
	joiners  int
	paused   bool
	canceled bool
}

func (d *attachmentDownloads) purge(scope string) error {
	for _, job := range d.jobs {
		job.cancel()
	}
	d.jobs = nil
	return d.removeScope(scope)
}

func (d *attachmentDownloads) removeScope(scope string) error {
	if cache.PurgeAttachments(d.dir, scope) != nil {
		if d.pendingPurge == nil {
			d.pendingPurge = make(map[string]bool)
		}
		d.pendingPurge[scope] = true
		return errors.New("ATTACHMENT_CACHE_FAILED")
	}
	delete(d.pendingPurge, scope)
	return nil
}

// DownloadAttachment starts or joins one writer for this workspace and version.
// The transfer outlives dispatch but never the session that authorized it.
func (s *AppStore) DownloadAttachment(ctx context.Context, a api.MessageAttachment, emit func(AttachmentProgress)) (AttachmentProgress, error) {
	return s.downloadAttachment(ctx, a, emit, (*cache.AttachmentFiles).Cached)
}

func (s *AppStore) downloadAttachment(ctx context.Context, a api.MessageAttachment, emit func(AttachmentProgress), cached func(*cache.AttachmentFiles, context.Context) (bool, error)) (AttachmentProgress, error) {
	if err := a.ValidateDownload(); err != nil {
		return AttachmentProgress{}, err
	}
	s.mu.Lock()
	session := sessionFor(ctx, s.outboxSessionLocked())
	d := &s.attachments
	if !session.Verified || !session.Online || session.Client == nil || session.Scope == "" ||
		(d.unpairing != 0 && d.unpairing == s.selection) {
		s.mu.Unlock()
		return AttachmentProgress{}, errors.New("NOT_CONNECTED")
	}
	if d.pendingPurge[session.Scope] && d.removeScope(session.Scope) != nil {
		s.mu.Unlock()
		return AttachmentProgress{}, errors.New("ATTACHMENT_CACHE_FAILED")
	}
	if existing := d.jobs[a.DocumentVersionID]; existing != nil {
		if existing.metadata.SizeBytes != a.SizeBytes || existing.metadata.SHA256 != a.SHA256 {
			s.mu.Unlock()
			return AttachmentProgress{}, errors.New("ATTACHMENT_CONFLICT")
		}
		if existing.progress.State != "paused" {
			p := existing.progress
			if p.WorkspaceGeneration != session.Generation {
				s.mu.Unlock()
				return AttachmentProgress{}, errors.New("WORKSPACE_CHANGED")
			}
			existing.joiners++
			s.mu.Unlock()
			return p, nil
		}
	}
	files, err := cache.OpenAttachmentFiles(d.dir, session.Scope, a)
	if err != nil {
		s.mu.Unlock()
		return AttachmentProgress{}, errors.New("ATTACHMENT_CACHE_FAILED")
	}
	if d.jobs == nil {
		d.jobs = make(map[string]*attachmentJob)
	}
	d.nextID++
	run, cancel := context.WithCancel(session.Lifetime)
	job := &attachmentJob{
		metadata: a, cancel: cancel,
		progress: AttachmentProgress{
			WorkspaceScope: session.Scope, WorkspaceGeneration: session.Generation,
			DownloadID: d.nextID, DocumentVersionID: a.DocumentVersionID, Total: a.SizeBytes, State: "queued",
		},
	}
	d.jobs[a.DocumentVersionID] = job
	s.mu.Unlock()

	// Reserve the writer before hashing. A verified hit is returned directly
	// to the caller, and joiners receive the same result via the event.
	hit, err := cached(files, run)
	s.mu.Lock()
	p := job.progress
	if d.jobs[a.DocumentVersionID] != job || !s.sameWorkspaceSessionLocked(session) {
		if d.jobs[a.DocumentVersionID] == job {
			delete(d.jobs, a.DocumentVersionID)
		}
		s.mu.Unlock()
		files.Close()
		cancel()
		return AttachmentProgress{}, errors.New("WORKSPACE_CHANGED")
	}
	if ctx.Err() != nil && job.joiners == 0 {
		delete(d.jobs, a.DocumentVersionID)
		s.mu.Unlock()
		files.Close()
		cancel()
		return AttachmentProgress{}, ctx.Err()
	}
	if hit && run.Err() == nil {
		delete(d.jobs, a.DocumentVersionID)
		s.mu.Unlock()
		defer files.Close()
		cancel()
		p.State, p.Downloaded, p.Percent = "cache_hit", a.SizeBytes, 100
		p.RelativePath, p.CacheHit = files.RelativePath(), true
		emit(p)
		return p, ctx.Err()
	}
	s.bgWG.Go(func() {
		defer cancel()
		defer files.Close()
		run, stop := context.WithTimeout(run, time.Hour)
		defer stop()
		s.runAttachment(run, session, job, files, emit, err)
	})
	s.mu.Unlock()
	return p, ctx.Err()
}

// StopAttachment requests a pause or cancellation. The terminal event follows
// the last write, so a caller can safely resume from that event.
func (s *AppStore) StopAttachment(ctx context.Context, id string, pause bool, emit func(AttachmentProgress)) (AttachmentProgress, error) {
	s.mu.Lock()
	session := sessionFor(ctx, s.outboxSessionLocked())
	job := s.attachments.jobs[id]
	if !session.Verified || job == nil || job.progress.WorkspaceScope != session.Scope {
		s.mu.Unlock()
		return AttachmentProgress{}, errors.New("DOWNLOAD_NOT_FOUND")
	}
	if job.progress.State == "paused" {
		job.progress.WorkspaceGeneration = session.Generation
	} else if job.progress.WorkspaceGeneration != session.Generation {
		s.mu.Unlock()
		return AttachmentProgress{}, errors.New("WORKSPACE_CHANGED")
	}
	p := job.progress
	if pause {
		job.paused = true
		job.cancel()
	} else if p.State != "paused" {
		// Cancel supersedes pause even if the writer is already unwinding.
		job.canceled = true
		job.cancel()
	} else {
		files, err := cache.OpenAttachmentFiles(s.attachments.dir, session.Scope, job.metadata)
		if err == nil {
			err = files.Discard()
			files.Close()
		}
		if err != nil {
			s.mu.Unlock()
			return AttachmentProgress{}, errors.New("ATTACHMENT_CACHE_FAILED")
		}
		delete(s.attachments.jobs, id)
		p.State = "canceled"
	}
	s.mu.Unlock()
	if p.State == "canceled" {
		emit(p)
	}
	return p, nil
}

func (s *AppStore) runAttachment(ctx context.Context, session OutboxSession, job *attachmentJob, files *cache.AttachmentFiles, emit func(AttachmentProgress), err error) {
	a := job.metadata
	update := func(phase string, n int64, resumed bool) {
		s.mu.Lock()
		if ctx.Err() != nil || s.attachments.jobs[a.DocumentVersionID] != job {
			s.mu.Unlock()
			return
		}
		p := &job.progress
		p.State, p.Downloaded, p.Resumed = phase, n, resumed
		if p.Total != 0 {
			p.Percent = int(float64(n) / float64(p.Total) * 100)
		}
		event := *p
		s.mu.Unlock()
		emit(event)
	}
	update("queued", 0, false)
	if err == nil && ctx.Err() == nil {
		err = transferAttachment(ctx, session.Client, a, files, update)
	}
	s.mu.Lock()
	d := &s.attachments
	p := job.progress
	if d.jobs[a.DocumentVersionID] != job {
		s.mu.Unlock()
		p.State = "canceled"
		emit(p)
		return
	}
	delete(d.jobs, a.DocumentVersionID)
	if !s.sameWorkspaceSessionLocked(session) {
		lockedStop := s.biometricLocked && s.connGen == session.connGen && s.workspaceGen == session.Generation+1
		s.mu.Unlock()
		if lockedStop {
			p.State, p.Code = "canceled", "BIOMETRIC_LOCKED"
			emit(p)
		}
		return
	}
	var stopStream context.CancelFunc
	switch {
	case errors.Is(err, api.ErrUnauthorized):
		stopStream = s.revokeSessionLocked(err)
		p.State, p.Code = "failed", "UNAUTHORIZED"
	case errors.Is(err, api.ErrAttachmentForbidden), errors.Is(err, api.ErrAttachmentNotFound):
		_ = d.purge(session.Scope)
		p.State, p.Code = "failed", "FORBIDDEN"
		if errors.Is(err, api.ErrAttachmentNotFound) {
			p.Code = "NOT_FOUND"
		}
	case errors.Is(err, api.ErrAttachmentIntegrity), errors.Is(err, api.ErrAttachmentRange):
		p.State, p.Code = "failed", err.Error()
		if files.Discard() != nil {
			p.Code = "ATTACHMENT_CACHE_FAILED"
		}
	case job.canceled:
		p.State = "canceled"
		if files.Discard() != nil {
			p.State, p.Code = "failed", "ATTACHMENT_CACHE_FAILED"
		}
	case job.paused:
		p.State = "paused"
		job.progress = p
		d.jobs[a.DocumentVersionID] = job
	case ctx.Err() != nil || errors.Is(err, api.ErrAttachmentDownload):
		p.State, p.Code = "failed", "DOWNLOAD_FAILED"
	case err != nil || files.Publish() != nil:
		p.State, p.Code = "failed", "ATTACHMENT_CACHE_FAILED"
	default:
		p.State, p.Downloaded, p.Percent = "completed", a.SizeBytes, 100
		p.RelativePath = files.RelativePath()
	}
	s.mu.Unlock()
	if stopStream != nil {
		stopStream()
	}
	if p.Code == "UNAUTHORIZED" {
		s.notify()
	}
	emit(p)
}

func transferAttachment(ctx context.Context, client *api.Client, a api.MessageAttachment, files *cache.AttachmentFiles, update func(string, int64, bool)) error {
	part, offset, err := files.Partial()
	if err != nil {
		return err
	}
	body, start, err := client.OpenAttachment(ctx, a, offset)
	if errors.Is(err, api.ErrAttachmentRange) && offset > 0 {
		if err = part.Truncate(0); err == nil {
			offset = 0
			body, start, err = client.OpenAttachment(ctx, a, 0)
		}
	}
	if err != nil {
		part.Close()
		return err
	}
	defer body.Close()
	if start != offset {
		err = part.Truncate(0)
	}
	if err == nil {
		err = writeAttachment(ctx, part, body, start, a.SizeBytes, update)
	}
	closeErr := part.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	update("verifying", a.SizeBytes, start > 0)
	return files.VerifyPartial(ctx)
}

func writeAttachment(ctx context.Context, part *os.File, body io.Reader, offset, size int64, update func(string, int64, bool)) error {
	downloaded := offset
	update("downloading", downloaded, offset > 0)
	buf := make([]byte, 64<<10)
	var last time.Time
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		n, err := body.Read(buf)
		if int64(n) > size-downloaded {
			return api.ErrAttachmentIntegrity
		}
		if n > 0 {
			if _, writeErr := part.Write(buf[:n]); writeErr != nil {
				return writeErr
			}
			downloaded += int64(n)
			if downloaded == size || time.Since(last) >= 100*time.Millisecond {
				update("downloading", downloaded, offset > 0)
				last = time.Now()
			}
		}
		if err == io.EOF {
			if downloaded != size {
				return api.ErrAttachmentIntegrity
			}
			return nil
		}
		if err != nil {
			// A dropped transport preserves its prefix. A clean short EOF is corrupt.
			return api.ErrAttachmentDownload
		}
	}
}

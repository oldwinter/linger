package daemon

import (
	"context"
	"encoding/json"
	"maps"
	"path/filepath"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/herdrcore"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/worktree"
)

// Standard herdr-core label keys linking a terminal to its isolated Git worktree.
const (
	herdrCoreLabelWorktree       = "linger.worktree"
	herdrCoreLabelWorktreeID     = "linger.worktree_id"
	herdrCoreLabelWorktreeBranch = "linger.worktree_branch"
	herdrCoreLabelWorktreeRepo   = "linger.worktree_repo"
)

type herdrCoreWorktreeReq struct {
	RepoPath     string            `json:"repo_path"`
	BaseRef      string            `json:"base_ref"`
	Branch       string            `json:"branch"`
	Slug         string            `json:"slug"`
	TaskID       string            `json:"task_id"`
	WorktreeRoot string            `json:"worktree_root"`
	Metadata     map[string]string `json:"metadata"`
}

type worktreeInfoResult struct {
	info   worktree.Info
	labels map[string]string
}

func resolveWorktreeManager(override *worktree.Manager, stateDirectory string) *worktree.Manager {
	if override != nil {
		return override
	}
	trimmed := strings.TrimSpace(stateDirectory)
	if trimmed == "" {
		return nil
	}
	return worktree.NewManager(filepath.Join(trimmed, "worktrees"))
}

func (d *Daemon) worktreeManager() (*worktree.Manager, map[string]any) {
	if d.worktrees != nil {
		return d.worktrees, nil
	}
	return nil, map[string]any{
		"status": "unavailable",
		"detail": "Worktree manager is not configured on this Computer",
	}
}

func (d *Daemon) createWorktreeForLaunch(
	ctx context.Context,
	spec herdrCoreWorktreeReq,
	existingLabels map[string]string,
) (*worktreeInfoResult, map[string]any) {
	mgr, errRes := d.worktreeManager()
	if errRes != nil {
		return nil, errRes
	}
	taskID := strings.TrimSpace(spec.TaskID)
	if taskID == "" && existingLabels != nil {
		taskID = strings.TrimSpace(existingLabels["linger.work_item"])
	}
	info, err := mgr.Create(ctx, worktree.CreateOptions{
		RepoPath:     spec.RepoPath,
		BaseRef:      spec.BaseRef,
		Branch:       spec.Branch,
		Slug:         spec.Slug,
		TaskID:       taskID,
		WorktreeRoot: spec.WorktreeRoot,
		Metadata:     spec.Metadata,
	})
	if err != nil {
		return nil, worktreeErrorResult(err)
	}
	mergedLabels := map[string]string{}
	if len(existingLabels) > 0 {
		maps.Copy(mergedLabels, existingLabels)
	}
	mergedLabels[herdrCoreLabelWorktree] = info.Path
	mergedLabels[herdrCoreLabelWorktreeID] = info.ID
	mergedLabels[herdrCoreLabelWorktreeBranch] = info.Branch
	mergedLabels[herdrCoreLabelWorktreeRepo] = info.RepoPath
	return &worktreeInfoResult{info: info, labels: mergedLabels}, nil
}

func (d *Daemon) rollbackCreatedWorktree(info worktree.Info) {
	if d.worktrees == nil || info.Path == "" {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	_ = d.worktrees.Remove(ctx, worktree.RemoveOptions{
		RepoPath:     info.RepoPath,
		Path:         info.Path,
		Force:        true,
		DeleteBranch: true,
	})
}

func (d *Daemon) bindCreatedWorktree(ctx context.Context, info worktree.Info, terminalAddress string) worktree.Info {
	if d.worktrees == nil || strings.TrimSpace(terminalAddress) == "" {
		return info
	}
	bound, err := d.worktrees.BindTerminal(ctx, info.Path, terminalAddress)
	if err != nil {
		info.TerminalAddress = terminalAddress
		return info
	}
	return bound
}

func (d *Daemon) resolveWorktreeTargetPath(ctx context.Context, rawPath, address string) (string, map[string]any) {
	if trimmed := strings.TrimSpace(rawPath); trimmed != "" {
		return trimmed, nil
	}
	addr := strings.TrimSpace(address)
	if addr == "" {
		return "", map[string]any{
			"status": "invalid_arguments",
			"detail": "path or address is required",
		}
	}
	if strings.Contains(addr, "/") {
		return "", map[string]any{
			"status": "invalid_arguments",
			"detail": "worktree inspection is only supported for local terminals",
		}
	}
	if d.herdrCore != nil {
		term, err := d.herdrCore.TerminalGet(ctx, herdrcore.TerminalGetParams{Terminal: addr})
		if err == nil {
			if wtLabel := strings.TrimSpace(term.Labels[herdrCoreLabelWorktree]); wtLabel != "" {
				return wtLabel, nil
			}
			if term.Foreground != nil && strings.TrimSpace(term.Foreground.Cwd) != "" {
				return strings.TrimSpace(term.Foreground.Cwd), nil
			}
			if strings.TrimSpace(term.Cwd) != "" {
				return strings.TrimSpace(term.Cwd), nil
			}
		}
	}
	if d.worktrees != nil {
		if tracked, ok := d.worktrees.FindByTerminal(addr); ok && tracked.Path != "" {
			return tracked.Path, nil
		}
	}
	return "", map[string]any{
		"status": "not_found",
		"detail": "Could not resolve a local working directory for terminal " + addr,
	}
}

func (d *Daemon) herdrCoreWorktreeCreate(ctx context.Context, arguments json.RawMessage) map[string]any {
	var req struct {
		RepoPath     string            `json:"repo_path"`
		BaseRef      string            `json:"base_ref"`
		Branch       string            `json:"branch"`
		Slug         string            `json:"slug"`
		TaskID       string            `json:"task_id"`
		WorktreeRoot string            `json:"worktree_root"`
		Metadata     map[string]string `json:"metadata"`
		Launch       *struct {
			Argv     []string          `json:"argv"`
			Line     string            `json:"line"`
			Template string            `json:"template"`
			Task     string            `json:"task"`
			Name     string            `json:"name"`
			Keep     bool              `json:"keep"`
			Labels   map[string]string `json:"labels"`
			Parent   string            `json:"parent"`
			RM       bool              `json:"rm"`
			NoNotify bool              `json:"no_notify"`
		} `json:"launch"`
	}
	if !decodes(arguments, &req) {
		return map[string]any{"status": "invalid_arguments", "detail": "Invalid worktree_create arguments"}
	}
	mgr, errRes := d.worktreeManager()
	if errRes != nil {
		return errRes
	}
	if req.Launch != nil {
		if d.herdrCore == nil {
			return map[string]any{"status": herdrcore.AnswerUnavailable, "detail": "herdr-core is not installed on this Computer"}
		}
		wtRes, wtErrRes := d.createWorktreeForLaunch(ctx, herdrCoreWorktreeReq{
			RepoPath:     req.RepoPath,
			BaseRef:      req.BaseRef,
			Branch:       req.Branch,
			Slug:         req.Slug,
			TaskID:       req.TaskID,
			WorktreeRoot: req.WorktreeRoot,
			Metadata:     req.Metadata,
		}, req.Launch.Labels)
		if wtErrRes != nil {
			return wtErrRes
		}

		argv := req.Launch.Argv
		line := req.Launch.Line
		template := strings.TrimSpace(req.Launch.Template)
		if template != "" {
			if len(argv) > 0 || line != "" {
				d.rollbackCreatedWorktree(wtRes.info)
				return map[string]any{"status": "invalid_arguments", "detail": "template cannot be combined with argv or line"}
			}
			argv = []string{template}
			if req.Launch.Task != "" {
				argv = append(argv, req.Launch.Task)
			}
		} else if req.Launch.Task != "" && len(argv) > 0 {
			argv = append(append([]string(nil), argv...), req.Launch.Task)
		}

		wtPath := wtRes.info.Path
		params := herdrcore.TerminalRunParams{
			Argv:     argv,
			Cwd:      &wtPath,
			Keep:     req.Launch.Keep,
			Labels:   wtRes.labels,
			NoNotify: req.Launch.NoNotify,
			RM:       req.Launch.RM,
		}
		if line != "" {
			params.Line = &line
		}
		if name := strings.TrimSpace(req.Launch.Name); name != "" {
			params.Name = &name
		}
		if parent := strings.TrimSpace(req.Launch.Parent); parent != "" {
			params.Parent = &parent
		}
		runRes, err := d.herdrCore.TerminalRun(ctx, params)
		if err != nil {
			d.rollbackCreatedWorktree(wtRes.info)
			return herdrCoreErrorResult(err, true)
		}
		bound := d.bindCreatedWorktree(ctx, wtRes.info, runRes.Terminal.Address)
		return map[string]any{
			"worktree": bound,
			"terminal": serializeHerdrCoreTerminal(runRes.Terminal),
		}
	}

	info, err := mgr.Create(ctx, worktree.CreateOptions{
		RepoPath:     req.RepoPath,
		BaseRef:      req.BaseRef,
		Branch:       req.Branch,
		Slug:         req.Slug,
		TaskID:       req.TaskID,
		WorktreeRoot: req.WorktreeRoot,
		Metadata:     req.Metadata,
	})
	if err != nil {
		return worktreeErrorResult(err)
	}
	return map[string]any{"worktree": info}
}

func (d *Daemon) herdrCoreWorktreeList(ctx context.Context, arguments json.RawMessage) map[string]any {
	var req struct {
		RepoPath string `json:"repo_path"`
		Address  string `json:"address"`
	}
	if len(arguments) > 0 && !decodes(arguments, &req) {
		return map[string]any{"status": "invalid_arguments", "detail": "Invalid worktree_list arguments"}
	}
	mgr, errRes := d.worktreeManager()
	if errRes != nil {
		return errRes
	}
	repoPath := strings.TrimSpace(req.RepoPath)
	if repoPath == "" && strings.TrimSpace(req.Address) != "" {
		resolved, resErr := d.resolveWorktreeTargetPath(ctx, "", req.Address)
		if resErr != nil {
			return resErr
		}
		repoPath = resolved
	}
	items, err := mgr.List(ctx, repoPath)
	if err != nil {
		return worktreeErrorResult(err)
	}
	if items == nil {
		items = []worktree.Info{}
	}
	return map[string]any{"worktrees": items}
}

func (d *Daemon) herdrCoreWorktreeStatus(ctx context.Context, arguments json.RawMessage) map[string]any {
	var req struct {
		Path      string `json:"path"`
		Address   string `json:"address"`
		Terminal  string `json:"terminal"`
		DiffPath  string `json:"diff_path"`
		Staged    bool   `json:"staged"`
		IncludePR *bool  `json:"include_pr"`
	}
	if !decodes(arguments, &req) {
		return map[string]any{"status": "invalid_arguments", "detail": "Invalid worktree_status arguments"}
	}
	mgr, errRes := d.worktreeManager()
	if errRes != nil {
		return errRes
	}
	targetPath, resolveErr := d.resolveWorktreeTargetPath(ctx, req.Path, firstAddress(req.Address, req.Terminal))
	if resolveErr != nil {
		return resolveErr
	}
	includePR := true
	if req.IncludePR != nil {
		includePR = *req.IncludePR
	}
	status, err := mgr.Status(ctx, targetPath, worktree.StatusOptions{
		DiffPath:  req.DiffPath,
		Staged:    req.Staged,
		IncludePR: includePR,
	})
	if err != nil {
		return worktreeErrorResult(err)
	}
	return structToMap(status)
}

func (d *Daemon) herdrCoreWorktreeTree(ctx context.Context, arguments json.RawMessage) map[string]any {
	var req struct {
		Path     string `json:"path"`
		Address  string `json:"address"`
		Terminal string `json:"terminal"`
		RelPath  string `json:"rel_path"`
		Query    string `json:"q"`
	}
	if !decodes(arguments, &req) {
		return map[string]any{"status": "invalid_arguments", "detail": "Invalid worktree_tree arguments"}
	}
	mgr, errRes := d.worktreeManager()
	if errRes != nil {
		return errRes
	}
	targetPath, resolveErr := d.resolveWorktreeTargetPath(ctx, req.Path, firstAddress(req.Address, req.Terminal))
	if resolveErr != nil {
		return resolveErr
	}
	tree, err := mgr.Tree(ctx, targetPath, req.RelPath, req.Query)
	if err != nil {
		return worktreeErrorResult(err)
	}
	return structToMap(tree)
}

func (d *Daemon) herdrCoreWorktreeFile(ctx context.Context, arguments json.RawMessage) map[string]any {
	var req struct {
		Path     string `json:"path"`
		Address  string `json:"address"`
		Terminal string `json:"terminal"`
		RelPath  string `json:"rel_path"`
		MaxBytes int    `json:"max_bytes"`
	}
	if !decodes(arguments, &req) {
		return map[string]any{"status": "invalid_arguments", "detail": "Invalid worktree_file arguments"}
	}
	mgr, errRes := d.worktreeManager()
	if errRes != nil {
		return errRes
	}
	targetPath, resolveErr := d.resolveWorktreeTargetPath(ctx, req.Path, firstAddress(req.Address, req.Terminal))
	if resolveErr != nil {
		return resolveErr
	}
	file, err := mgr.ReadFile(ctx, targetPath, req.RelPath, req.MaxBytes)
	if err != nil {
		return worktreeErrorResult(err)
	}
	return structToMap(file)
}

func (d *Daemon) herdrCoreWorktreeRemove(ctx context.Context, arguments json.RawMessage) map[string]any {
	var req struct {
		RepoPath     string `json:"repo_path"`
		Path         string `json:"path"`
		Address      string `json:"address"`
		Terminal     string `json:"terminal"`
		Force        bool   `json:"force"`
		DeleteBranch bool   `json:"delete_branch"`
	}
	if !decodes(arguments, &req) {
		return map[string]any{"status": "invalid_arguments", "detail": "Invalid worktree_remove arguments"}
	}
	mgr, errRes := d.worktreeManager()
	if errRes != nil {
		return errRes
	}
	targetPath := strings.TrimSpace(req.Path)
	if targetPath == "" {
		resolved, resolveErr := d.resolveWorktreeTargetPath(ctx, "", firstAddress(req.Address, req.Terminal))
		if resolveErr != nil {
			return resolveErr
		}
		targetPath = resolved
	}
	if err := mgr.Remove(ctx, worktree.RemoveOptions{
		RepoPath:     req.RepoPath,
		Path:         targetPath,
		Force:        req.Force,
		DeleteBranch: req.DeleteBranch,
	}); err != nil {
		return worktreeErrorResult(err)
	}
	return map[string]any{
		"removed": true,
		"path":    targetPath,
	}
}

func (d *Daemon) herdrCoreWorktreePrune(ctx context.Context, arguments json.RawMessage) map[string]any {
	var req struct {
		RepoPath string `json:"repo_path"`
	}
	if len(arguments) > 0 && !decodes(arguments, &req) {
		return map[string]any{"status": "invalid_arguments", "detail": "Invalid worktree_prune arguments"}
	}
	mgr, errRes := d.worktreeManager()
	if errRes != nil {
		return errRes
	}
	res, err := mgr.Prune(ctx, req.RepoPath)
	if err != nil {
		return worktreeErrorResult(err)
	}
	return structToMap(res)
}

func worktreeErrorResult(err error) map[string]any {
	code := worktree.ErrorCode(err)
	detail := err.Error()
	switch code {
	case worktree.CodeInvalidPath, worktree.CodeInvalidBranch, worktree.CodeInvalidRef,
		worktree.CodeNotGitRepo, worktree.CodeNotDirectory, worktree.CodeNotFile:
		return map[string]any{"status": "invalid_arguments", "code": code, "detail": detail}
	case worktree.CodeOutsideWorktree, worktree.CodeForbiddenPath, worktree.CodeSensitiveFileBlocked, worktree.CodeMainWorktreeBlocked:
		return map[string]any{"status": "forbidden", "code": code, "detail": detail}
	case worktree.CodeNotFound:
		return map[string]any{"status": "not_found", "code": code, "detail": detail}
	case worktree.CodeWorktreeDirty, worktree.CodeConflict:
		return map[string]any{"status": "conflict", "code": code, "detail": detail}
	default:
		return map[string]any{"status": "error", "code": code, "detail": detail}
	}
}

func structToMap(v any) map[string]any {
	raw, err := json.Marshal(v)
	if err != nil {
		return map[string]any{"status": "error", "detail": err.Error()}
	}
	var out map[string]any
	if err := json.Unmarshal(raw, &out); err != nil {
		return map[string]any{"status": "error", "detail": err.Error()}
	}
	return out
}

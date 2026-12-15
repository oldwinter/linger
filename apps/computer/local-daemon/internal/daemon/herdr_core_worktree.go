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

func (d *Daemon) createWorktreeForLaunch(
	ctx context.Context,
	agentID string,
	spec herdrCoreWorktreeReq,
	existingLabels map[string]string,
) (*worktreeInfoResult, map[string]any) {
	mgr, errRes := d.worktreeManager()
	if errRes != nil {
		return nil, errRes
	}
	if agentID != ownerHerdrCoreAgentID {
		authorizedRepo, authErr := d.authorizeWorktreePathForAgent(ctx, agentID, spec.RepoPath, false)
		if authErr != nil {
			return nil, authErr
		}
		spec.RepoPath = authorizedRepo
		if strings.TrimSpace(spec.WorktreeRoot) != "" {
			authorizedRoot, rootErr := d.authorizeWorktreePathForAgent(ctx, agentID, spec.WorktreeRoot, true)
			if rootErr != nil {
				return nil, rootErr
			}
			spec.WorktreeRoot = authorizedRoot
		}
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

func forbiddenWorktreeResult(detail string) map[string]any {
	return map[string]any{
		"status": "forbidden",
		"code":   worktree.CodeForbiddenPath,
		"detail": detail,
	}
}

func isWithinCanonicalRoot(target, root string) bool {
	rel, err := filepath.Rel(root, target)
	if err != nil {
		return false
	}
	return rel == "." || (rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) && !filepath.IsAbs(rel))
}

func pathWithinAnyRoot(target string, roots []string) bool {
	for _, root := range roots {
		if isWithinCanonicalRoot(target, root) {
			return true
		}
	}
	return false
}

func evalSymlinksExistingOrParent(rawPath string) (string, error) {
	cleaned := filepath.Clean(rawPath)
	if resolved, err := filepath.EvalSymlinks(cleaned); err == nil {
		return filepath.Clean(resolved), nil
	}
	cur := cleaned
	var missing []string
	for {
		parent := filepath.Dir(cur)
		if parent == cur {
			return "", filepath.ErrBadPattern
		}
		missing = append(missing, filepath.Base(cur))
		cur = parent
		if resolved, err := filepath.EvalSymlinks(cur); err == nil {
			out := filepath.Clean(resolved)
			for i := len(missing) - 1; i >= 0; i-- {
				out = filepath.Join(out, missing[i])
			}
			return filepath.Clean(out), nil
		}
	}
}

func (d *Daemon) authorizedWorkspaceGrantRoots(ctx context.Context, agentID string) []string {
	if d == nil || d.assignments == nil || strings.TrimSpace(agentID) == "" {
		return nil
	}
	rows, err := d.assignments.List(ctx)
	if err != nil {
		return nil
	}
	allowedTenants := map[string]struct{}{}
	for _, owner := range d.owners {
		if strings.TrimSpace(owner.TenantID) != "" {
			allowedTenants[owner.TenantID] = struct{}{}
		}
	}
	roots := make([]string, 0, len(rows))
	seen := map[string]struct{}{}
	for _, row := range rows {
		if row.AgentID != agentID || row.State != "ready" || strings.TrimSpace(row.WorkspaceGrantID) == "" {
			continue
		}
		if len(allowedTenants) > 0 {
			if _, ok := allowedTenants[row.TenantID]; !ok {
				continue
			}
		}
		grantRoot, ok := d.lookupWorkspaceGrantRoot(row.TenantID, row.WorkspaceGrantID)
		if !ok {
			continue
		}
		absRoot, err := filepath.Abs(strings.TrimSpace(grantRoot))
		if err != nil {
			continue
		}
		canonicalRoot, err := filepath.EvalSymlinks(filepath.Clean(absRoot))
		if err != nil {
			continue
		}
		canonicalRoot = filepath.Clean(canonicalRoot)
		if _, dup := seen[canonicalRoot]; !dup {
			seen[canonicalRoot] = struct{}{}
			roots = append(roots, canonicalRoot)
		}
	}
	return roots
}

func (d *Daemon) isManagedWorktreeForRoots(ctx context.Context, canonicalTarget string, allowedRoots []string) bool {
	if d == nil || d.worktrees == nil || len(allowedRoots) == 0 {
		return false
	}
	items, err := d.worktrees.List(ctx, "")
	if err != nil {
		return false
	}
	for _, wt := range items {
		wtPath, err := filepath.EvalSymlinks(filepath.Clean(wt.Path))
		if err != nil {
			continue
		}
		if !isWithinCanonicalRoot(canonicalTarget, filepath.Clean(wtPath)) {
			continue
		}
		repoPath, err := filepath.EvalSymlinks(filepath.Clean(wt.RepoPath))
		if err != nil {
			continue
		}
		if pathWithinAnyRoot(filepath.Clean(repoPath), allowedRoots) {
			return true
		}
	}
	return false
}

// authorizeWorktreePathForAgent confines non-owner herdr_core worktree calls to
// paths inside the calling Agent's active WorkspaceGrant roots (or managed
// worktrees created from those granted repositories) after symlink resolution.
func (d *Daemon) authorizeWorktreePathForAgent(ctx context.Context, agentID, rawTarget string, allowNonExistent bool) (string, map[string]any) {
	trimmed := strings.TrimSpace(rawTarget)
	if agentID == ownerHerdrCoreAgentID {
		return trimmed, nil
	}
	if strings.TrimSpace(agentID) == "" || trimmed == "" || strings.ContainsRune(trimmed, 0) || !filepath.IsAbs(trimmed) {
		return "", forbiddenWorktreeResult("Target path is outside this Agent's authorized WorkspaceGrant")
	}
	var (
		canonicalTarget string
		err             error
	)
	if allowNonExistent {
		canonicalTarget, err = evalSymlinksExistingOrParent(trimmed)
	} else {
		canonicalTarget, err = filepath.EvalSymlinks(filepath.Clean(trimmed))
	}
	if err != nil {
		return "", forbiddenWorktreeResult("Target path cannot be resolved within this Agent's authorized WorkspaceGrant")
	}
	canonicalTarget = filepath.Clean(canonicalTarget)
	allowedRoots := d.authorizedWorkspaceGrantRoots(ctx, agentID)
	if len(allowedRoots) == 0 {
		return "", forbiddenWorktreeResult("Agent has no authorized WorkspaceGrant for worktree access")
	}
	if !pathWithinAnyRoot(canonicalTarget, allowedRoots) && !d.isManagedWorktreeForRoots(ctx, canonicalTarget, allowedRoots) {
		return "", forbiddenWorktreeResult("Target path is outside this Agent's authorized WorkspaceGrant")
	}
	if d.herdrCore == nil {
		return "", map[string]any{
			"status": herdrcore.AnswerUnavailable,
			"detail": "herdr-core is not installed on this Computer",
		}
	}
	return canonicalTarget, nil
}

func (d *Daemon) herdrCoreWorktreeCreate(ctx context.Context, agentID string, arguments json.RawMessage) map[string]any {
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
	if agentID != ownerHerdrCoreAgentID {
		authorizedRepo, authErr := d.authorizeWorktreePathForAgent(ctx, agentID, req.RepoPath, false)
		if authErr != nil {
			return authErr
		}
		req.RepoPath = authorizedRepo
		if strings.TrimSpace(req.WorktreeRoot) != "" {
			authorizedRoot, rootErr := d.authorizeWorktreePathForAgent(ctx, agentID, req.WorktreeRoot, true)
			if rootErr != nil {
				return rootErr
			}
			req.WorktreeRoot = authorizedRoot
		}
	}
	if req.Launch != nil {
		if d.herdrCore == nil {
			return map[string]any{"status": herdrcore.AnswerUnavailable, "detail": "herdr-core is not installed on this Computer"}
		}
		wtRes, wtErrRes := d.createWorktreeForLaunch(ctx, agentID, herdrCoreWorktreeReq{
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

func (d *Daemon) herdrCoreWorktreeList(ctx context.Context, agentID string, arguments json.RawMessage) map[string]any {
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
	var allowedRoots []string
	if agentID != ownerHerdrCoreAgentID {
		if repoPath != "" {
			authorizedRepo, authErr := d.authorizeWorktreePathForAgent(ctx, agentID, repoPath, false)
			if authErr != nil {
				return authErr
			}
			repoPath = authorizedRepo
		} else {
			allowedRoots = d.authorizedWorkspaceGrantRoots(ctx, agentID)
			if len(allowedRoots) == 0 {
				return forbiddenWorktreeResult("Agent has no authorized WorkspaceGrant for worktree access")
			}
			if d.herdrCore == nil {
				return map[string]any{"status": herdrcore.AnswerUnavailable, "detail": "herdr-core is not installed on this Computer"}
			}
		}
	}
	items, err := mgr.List(ctx, repoPath)
	if err != nil {
		return worktreeErrorResult(err)
	}
	if agentID != ownerHerdrCoreAgentID && len(allowedRoots) > 0 {
		filtered := make([]worktree.Info, 0, len(items))
		for _, item := range items {
			wtPath, wtErr := filepath.EvalSymlinks(filepath.Clean(item.Path))
			repoCanon, repoErr := filepath.EvalSymlinks(filepath.Clean(item.RepoPath))
			if (wtErr == nil && pathWithinAnyRoot(filepath.Clean(wtPath), allowedRoots)) ||
				(repoErr == nil && pathWithinAnyRoot(filepath.Clean(repoCanon), allowedRoots)) {
				filtered = append(filtered, item)
			}
		}
		items = filtered
	}
	if items == nil {
		items = []worktree.Info{}
	}
	return map[string]any{"worktrees": items}
}

func (d *Daemon) herdrCoreWorktreeStatus(ctx context.Context, agentID string, arguments json.RawMessage) map[string]any {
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
	targetPath, authErr := d.authorizeWorktreePathForAgent(ctx, agentID, targetPath, false)
	if authErr != nil {
		return authErr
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

func (d *Daemon) herdrCoreWorktreeTree(ctx context.Context, agentID string, arguments json.RawMessage) map[string]any {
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
	targetPath, authErr := d.authorizeWorktreePathForAgent(ctx, agentID, targetPath, false)
	if authErr != nil {
		return authErr
	}
	tree, err := mgr.Tree(ctx, targetPath, req.RelPath, req.Query)
	if err != nil {
		return worktreeErrorResult(err)
	}
	return structToMap(tree)
}

func (d *Daemon) herdrCoreWorktreeFile(ctx context.Context, agentID string, arguments json.RawMessage) map[string]any {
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
	targetPath, authErr := d.authorizeWorktreePathForAgent(ctx, agentID, targetPath, false)
	if authErr != nil {
		return authErr
	}
	file, err := mgr.ReadFile(ctx, targetPath, req.RelPath, req.MaxBytes)
	if err != nil {
		return worktreeErrorResult(err)
	}
	return structToMap(file)
}

func (d *Daemon) herdrCoreWorktreeRemove(ctx context.Context, agentID string, arguments json.RawMessage) map[string]any {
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
	if agentID != ownerHerdrCoreAgentID {
		authorizedTarget, authErr := d.authorizeWorktreePathForAgent(ctx, agentID, targetPath, false)
		if authErr != nil {
			return authErr
		}
		targetPath = authorizedTarget
		if strings.TrimSpace(req.RepoPath) != "" {
			authorizedRepo, repoErr := d.authorizeWorktreePathForAgent(ctx, agentID, req.RepoPath, false)
			if repoErr != nil {
				return repoErr
			}
			req.RepoPath = authorizedRepo
		}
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

func (d *Daemon) herdrCoreWorktreePrune(ctx context.Context, agentID string, arguments json.RawMessage) map[string]any {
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
	if agentID != ownerHerdrCoreAgentID {
		authorizedRepo, authErr := d.authorizeWorktreePathForAgent(ctx, agentID, req.RepoPath, false)
		if authErr != nil {
			return authErr
		}
		req.RepoPath = authorizedRepo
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

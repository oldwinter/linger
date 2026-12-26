package native

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

// piResidents keys each Pi process by its session directory: parked, or
// held while its tree is not yet confirmed gone.
var piResidents = newResidentTable[*piProcess]("pi")

// piResidentStore is the Pi resident table as the cross-provider stop
// functions see it.
func piResidentStore() residentStore { return piResidents }

// piShape is what a running Pi process has baked in. Only a process with a
// shape can park.
type piShape struct {
	execPath        string
	cwd             string
	args            string
	env             string
	systemPrompt    string
	skills          string
	settings        string
	projectSettings string
	sandbox         string
	mcp             string
	contextWindow   int
}

// differs names the baked-in fields that keep a parked process from serving
// want. Values are never reported. When checkMCP is false, MCP servers are a
// Run's attachment synchronized on reuse, so they never keep a process from
// serving.
func (s *piShape) differs(want *piShape, checkMCP bool) []string {
	var fields []string
	add := func(differs bool, name string) {
		if differs {
			fields = append(fields, name)
		}
	}
	add(s.execPath != want.execPath, "exec_path")
	add(s.cwd != want.cwd, "cwd")
	add(s.args != want.args, "args")
	add(s.env != want.env, "env")
	add(s.systemPrompt != want.systemPrompt, "system_prompt")
	add(s.skills != want.skills, "skills")
	add(s.settings != want.settings, "settings")
	add(s.projectSettings != want.projectSettings, "project_settings")
	add(s.sandbox != want.sandbox, "sandbox")
	if checkMCP {
		add(s.mcp != want.mcp, "mcp")
	}
	add(s.contextWindow != want.contextWindow, "context_window")
	return fields
}

// piMismatch applies the Pi reuse rules against want for spec. A pre-start
// serves only the session it was spawned for, in the same create or resume
// mode.
func piMismatch(want *piShape, spec RunSpec) func(*piProcess) []string {
	return func(p *piProcess) []string {
		if p.shape == nil {
			return []string{"shape"}
		}
		p.mu.Lock()
		pendingCreate, canSyncMCP := p.pendingCreate, p.canSyncMCP
		p.mu.Unlock()
		prestart := p.res.isPrestart()
		fields := p.shape.differs(want, !canSyncMCP)
		switch {
		case pendingCreate && (prestart || spec.AssignSessionID != ""):
			if spec.AssignSessionID != p.sessionID || spec.ResumeID != "" {
				fields = append(fields, "session")
			}
		case prestart:
			if spec.AssignSessionID != "" || spec.ResumeID != p.sessionID {
				fields = append(fields, "session")
			}
		default:
			if spec.AssignSessionID != "" {
				fields = append(fields, "create_session")
			}
			if spec.ResumeID == "" || spec.ResumeID != p.sessionID {
				fields = append(fields, "session")
			}
		}
		return fields
	}
}

// piShapeFor computes the reuse shape of a launch. args is the launch argv
// without the session flags, with the instruction path as a placeholder.
func piShapeFor(program string, args []string, profile Profile, spec RunSpec, effectiveSystemPrompt, mcpShape string) (*piShape, error) {
	project, err := piFileFingerprint(filepath.Join(spec.Dir, ".pi", "settings.json"))
	if err != nil {
		return nil, err
	}
	prompt := sha256.Sum256([]byte(effectiveSystemPrompt))
	env := childEnvironment(profile.Env)
	return &piShape{
		execPath:        program,
		cwd:             spec.Dir,
		args:            strings.Join(args, "\x00"),
		env:             strings.Join(piShapeEnv(env), "\x00"),
		systemPrompt:    hex.EncodeToString(prompt[:]),
		skills:          profile.ResidentSkillDigest,
		settings:        profile.PiConfigDigest,
		projectSettings: project,
		sandbox:         residentSandboxFingerprint(profile),
		mcp:             mcpShape,
		contextWindow:   spec.ContextWindow,
	}, nil
}

// piShapeEnv drops transient per-Operation variables (temp dirs and lineage
// tags): reused turns inherit the spawning turn's environment.
func piShapeEnv(env []string) []string {
	out := make([]string, 0, len(env))
	for _, entry := range env {
		name, _, _ := strings.Cut(entry, "=")
		switch strings.ToUpper(name) {
		case "TMPDIR", "TMP", "TEMP", "GOTMPDIR", "TMPPREFIX":
			continue
		}
		if process.IsLineageEnvKey(name) {
			continue
		}
		if isResidentDynamicGatewayEnv(name) {
			continue
		}
		out = append(out, entry)
	}
	return out
}

// Gateway capability credentials rotate per operation and must never become a
// resident shape input. A parked process receives only the stable runtime
// shape, while per-operation credentials are owned by the active lease.
func isResidentDynamicGatewayEnv(name string) bool {
	upper := strings.ToUpper(name)
	return upper == "GH_TOKEN" || upper == "GITHUB_TOKEN" || upper == "GITHUB_API_URL" ||
		upper == "GIT_CONFIG_COUNT" || upper == "GIT_CONFIG_PARAMETERS" ||
		upper == "GIT_CONFIG_GLOBAL" || upper == "GIT_CONFIG_SYSTEM" || upper == "GIT_CONFIG_NOSYSTEM" ||
		strings.HasPrefix(upper, "GIT_CONFIG_KEY_") || strings.HasPrefix(upper, "GIT_CONFIG_VALUE_")
}

// piFileFingerprint hashes one file; a missing file hashes as empty.
func piFileFingerprint(path string) (string, error) {
	data, err := os.ReadFile(path)
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return "", fmt.Errorf("Pi project settings could not be read: %w", err)
	}
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:]), nil
}

// StopParkedPiResidentsForManagedDir stops parked Pi resident processes bound
// to agentDir (Linger's managed pi-home/.pi/agent) or launched with a
// localmodels provider endpoint/model so an unloaded local model server port
// is never reused on a subsequent turn. Remote personal Pi residents stay warm.
func StopParkedPiResidentsForManagedDir(agentDir, reason string) (int, error) {
	if reason == "" {
		reason = "local_model_unloaded"
	}
	targetDir := canonicalPiAgentDir(agentDir)
	return piResidents.stopWhere(reason, func(p *piProcess) bool {
		if targetDir != "" && samePiAgentDir(p.agentDir, targetDir) {
			return true
		}
		for providerID := range p.providerEndpoints {
			if piIsLocalModelsProvider(providerID) {
				return true
			}
		}
		return p.shape != nil && piShapeArgsUseLocalModel(p.shape.args)
	}, slog.Default())
}

func canonicalPiAgentDir(dir string) string {
	trimmed := strings.TrimSpace(dir)
	if trimmed == "" {
		return ""
	}
	cleaned := filepath.Clean(trimmed)
	if resolved, err := filepath.EvalSymlinks(cleaned); err == nil {
		cleaned = filepath.Clean(resolved)
	}
	return cleaned
}

func samePiAgentDir(left, right string) bool {
	a, b := canonicalPiAgentDir(left), canonicalPiAgentDir(right)
	if a == "" || b == "" {
		return false
	}
	if runtime.GOOS == "windows" {
		return strings.EqualFold(a, b)
	}
	return a == b
}

func piShapeArgsUseLocalModel(joinedArgs string) bool {
	if joinedArgs == "" {
		return false
	}
	parts := strings.Split(joinedArgs, "\x00")
	for i := 0; i+1 < len(parts); i++ {
		if parts[i] != "--model" {
			continue
		}
		providerID, _, _ := strings.Cut(strings.ToLower(strings.TrimSpace(parts[i+1])), "/")
		if piIsLocalModelsProvider(providerID) {
			return true
		}
	}
	return false
}

//go:build !windows

package control

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// processRecord is one process generation: its start time tells a reused PID
// from the original.
type processRecord struct {
	PID, ParentPID, ProcessGroupID int
	State, StartTime               string
}

func (r processRecord) same(other processRecord) bool {
	return r.PID == other.PID && r.ProcessGroupID == other.ProcessGroupID && r.StartTime == other.StartTime
}

func (r processRecord) terminal() bool {
	return strings.HasPrefix(r.State, "Z") || r.State == "X" || r.State == "x"
}

// processTable is a point-in-time snapshot of visible processes plus any PIDs
// whose kernel metadata could not be read due to permission denials.
type processTable struct {
	processes  []processRecord
	deniedPIDs map[int]struct{}
}

func (t processTable) denied(pid int) bool {
	if pid <= 0 || len(t.deniedPIDs) == 0 {
		return false
	}
	_, ok := t.deniedPIDs[pid]
	return ok
}

// readProcessTable reads every process with the start time format the Daemon
// records for itself.
func readProcessTable(ctx context.Context) (processTable, error) {
	ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	if runtime.GOOS == "linux" {
		return readLinuxProcessTable(ctx)
	}
	if runtime.GOOS == "darwin" {
		records, err := readDarwinProcessTable(ctx)
		if err != nil {
			return processTable{}, err
		}
		return processTable{processes: records}, nil
	}
	command := exec.CommandContext(ctx, "/bin/ps", "-axo", "pid=,ppid=,pgid=,state=,lstart=")
	command.Env = []string{"PATH=" + os.Getenv("PATH"), "LC_ALL=C"}
	output, err := command.Output()
	if err != nil {
		return processTable{}, errors.New("unable to inspect Computer processes")
	}
	var records []processRecord
	for _, line := range strings.Split(string(output), "\n") {
		match := psLine.FindStringSubmatch(line)
		if match == nil {
			continue
		}
		pid, _ := strconv.Atoi(match[1])
		parent, _ := strconv.Atoi(match[2])
		group, _ := strconv.Atoi(match[3])
		if pid > 0 && group > 0 {
			records = append(records, processRecord{PID: pid, ParentPID: parent, ProcessGroupID: group, State: match[4], StartTime: match[5]})
		}
	}
	return processTable{processes: records}, nil
}

var psLine = regexp.MustCompile(`^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$`)

type linuxProcReadStatus int

const (
	linuxProcReadFound linuxProcReadStatus = iota
	linuxProcReadSkipped
	linuxProcReadDenied
)

func readLinuxProcessTable(ctx context.Context) (processTable, error) {
	return readLinuxProcessTableWith(ctx, func() ([]os.DirEntry, error) {
		return os.ReadDir("/proc")
	}, os.ReadFile)
}

func readLinuxProcessTableWith(
	ctx context.Context,
	readProcDir func() ([]os.DirEntry, error),
	readFile func(string) ([]byte, error),
) (processTable, error) {
	if ctx.Err() != nil {
		return processTable{}, errors.New("Computer process inspection timed out")
	}
	entries, err := readProcDir()
	if err != nil {
		return processTable{}, errors.New("unable to inspect Computer processes")
	}
	table := processTable{
		processes: make([]processRecord, 0, len(entries)),
	}
	for _, entry := range entries {
		pid, err := strconv.Atoi(entry.Name())
		if err != nil || pid < 1 {
			continue
		}
		if ctx.Err() != nil {
			return processTable{}, errors.New("Computer process inspection timed out")
		}
		record, status, err := readLinuxProcessWith(pid, readFile)
		if err != nil {
			return processTable{}, err
		}
		switch status {
		case linuxProcReadFound:
			table.processes = append(table.processes, record)
		case linuxProcReadDenied:
			if table.deniedPIDs == nil {
				table.deniedPIDs = map[int]struct{}{}
			}
			table.deniedPIDs[pid] = struct{}{}
		case linuxProcReadSkipped:
		}
	}
	return table, nil
}

func readLinuxProcessWith(pid int, readFile func(string) ([]byte, error)) (processRecord, linuxProcReadStatus, error) {
	encoded, err := readFile("/proc/" + strconv.Itoa(pid) + "/stat")
	if err != nil {
		if errors.Is(err, os.ErrNotExist) || errors.Is(err, syscall.ESRCH) {
			return processRecord{}, linuxProcReadSkipped, nil
		}
		// On Unix, syscall.Errno.Is(os.ErrPermission) matches both EACCES and EPERM.
		// Record denied PIDs separately rather than treating them as vanished so
		// ownership checks can continue past unrelated PIDs while failing closed
		// whenever an expected owner, group leader, or tracked PID is unreadable.
		if errors.Is(err, os.ErrPermission) {
			return processRecord{}, linuxProcReadDenied, nil
		}
		return processRecord{}, linuxProcReadSkipped, errors.New("unable to inspect Computer processes")
	}
	stat := string(encoded)
	closeParenthesis := strings.LastIndexByte(stat, ')')
	if closeParenthesis < 0 {
		// A process that exits mid-read can leave a truncated record.
		return processRecord{}, linuxProcReadSkipped, nil
	}
	fields := strings.Fields(stat[closeParenthesis+1:])
	if len(fields) < 20 {
		return processRecord{}, linuxProcReadSkipped, nil
	}
	parent, parentErr := strconv.Atoi(fields[1])
	group, groupErr := strconv.Atoi(fields[2])
	if parentErr != nil || groupErr != nil || len(fields[0]) != 1 || fields[19] == "" {
		return processRecord{}, linuxProcReadSkipped, errors.New("malformed Computer process record")
	}
	// Kernel threads have no user process group.
	if group == 0 {
		return processRecord{}, linuxProcReadSkipped, nil
	}
	return processRecord{PID: pid, ParentPID: parent, ProcessGroupID: group, State: fields[0], StartTime: fields[19]}, linuxProcReadFound, nil
}

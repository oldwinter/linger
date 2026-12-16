package webaccess

import (
	"context"
	"fmt"
	"os"
	"strconv"
	"strings"
)

func browserPeerArgs(ctx context.Context, client, server, daemon int) []string {
	table, err := os.ReadFile("/proc/net/tcp")
	if err != nil {
		return nil
	}
	src, dst := fmt.Sprintf("0100007F:%04X", client), fmt.Sprintf("0100007F:%04X", server)
	for row := range strings.SplitSeq(string(table), "\n") {
		f := strings.Fields(row)
		if len(f) < 10 || f[1] != src || f[2] != dst || f[3] != "01" || f[9] == "0" {
			continue
		}
		inode := "socket:[" + f[9] + "]"
		// Only inspect descriptors of direct daemon children with an active
		// managed profile, and their Chromium network service descendants.
		tasks, _ := os.ReadDir("/proc/self/task")
		for _, task := range tasks {
			children, _ := os.ReadFile("/proc/self/task/" + task.Name() + "/children")
			for _, child := range strings.Fields(string(children)) {
				if ctx.Err() != nil {
					return nil
				}
				raw, _ := os.ReadFile("/proc/" + child + "/cmdline")
				args := strings.Split(string(raw), "\x00")
				if managedBrowserArgs(args, "http://127.0.0.1:"+strconv.Itoa(server)) && ownsBrowserSocket(ctx, child, inode, 0) {
					return args
				}
			}
		}
		return nil
	}
	return nil
}

func ownsBrowserSocket(ctx context.Context, pid, inode string, depth int) bool {
	if depth > 6 || ctx.Err() != nil {
		return false
	}
	root := "/proc/" + pid
	files, _ := os.ReadDir(root + "/fd")
	for _, file := range files {
		if link, _ := os.Readlink(root + "/fd/" + file.Name()); link == inode {
			return true
		}
	}
	tasks, _ := os.ReadDir(root + "/task")
	for _, task := range tasks {
		children, _ := os.ReadFile(root + "/task/" + task.Name() + "/children")
		for _, child := range strings.Fields(string(children)) {
			if ownsBrowserSocket(ctx, child, inode, depth+1) {
				return true
			}
		}
	}
	return false
}

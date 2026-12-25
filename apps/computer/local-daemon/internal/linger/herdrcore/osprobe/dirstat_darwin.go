//go:build darwin

package osprobe

import (
	"context"
	"encoding/binary"
	"errors"
	"os"
	"path/filepath"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/unix"
)

const (
	attrBitMapCount      = 5
	attrCmnName          = 0x00000001
	attrCmnObjType       = 0x00000008
	attrCmnModTime       = 0x00000400
	attrCmnFileID        = 0x02000000
	attrCmnError         = 0x20000000
	attrCmnReturnedAttrs = 0x80000000
	attrFileDataLength   = 0x00000200
	fsOptNoFollow        = 0x00000001

	vnodeTypeReg  = 1
	vnodeTypeDir  = 2
	vnodeTypeLink = 5

	bulkAttrBufSize = 32 << 10
	maxDirEntries   = 16384
)

type darwinAttrList struct {
	bitmapCount uint16
	reserved    uint16
	commonAttr  uint32
	volAttr     uint32
	dirAttr     uint32
	fileAttr    uint32
	forkAttr    uint32
}

// ReadDirStats enumerates directory entries and metadata in bulk on Darwin via
// getattrlistbulk (zero subprocess forks, avoiding per-file stat syscalls).
// Symlink directories are rejected via O_NOFOLLOW.
func ReadDirStats(ctx context.Context, dir string) ([]DirEntry, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	fd, err := unix.Open(dir, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, err
	}
	defer unix.Close(fd)

	alist := darwinAttrList{
		bitmapCount: attrBitMapCount,
		commonAttr:  attrCmnReturnedAttrs | attrCmnName | attrCmnObjType | attrCmnModTime | attrCmnFileID | attrCmnError,
		fileAttr:    attrFileDataLength,
	}
	buf := make([]byte, bulkAttrBufSize)
	var entries []DirEntry

	for {
		if err := ctx.Err(); err != nil {
			return entries, err
		}
		count, _, errno := unix.Syscall6(
			unix.SYS_GETATTRLISTBULK,
			uintptr(fd),
			uintptr(unsafe.Pointer(&alist)),  //nolint:gosec // G103: Darwin getattrlistbulk kernel ABI requires struct pointer.
			uintptr(unsafe.Pointer(&buf[0])), //nolint:gosec // G103: Darwin getattrlistbulk kernel ABI requires buffer pointer.
			uintptr(len(buf)),
			fsOptNoFollow,
			0,
		)
		if errno != 0 {
			if errno == syscall.ENOTSUP || errno == syscall.EINVAL {
				return readDirStatsPortable(ctx, dir)
			}
			return nil, errno
		}
		n := int(count)
		if n == 0 {
			break
		}
		offset := 0
		for i := range n {
			_ = i
			if offset+4 > len(buf) {
				break
			}
			recLen := int(binary.LittleEndian.Uint32(buf[offset : offset+4]))
			if recLen < 24 || offset+recLen > len(buf) {
				break
			}
			rec := buf[offset : offset+recLen]
			offset += recLen

			if parsed, ok := parseBulkRecord(rec); ok {
				entries = append(entries, parsed)
				if len(entries) >= maxDirEntries {
					return entries, nil
				}
			}
		}
	}
	return entries, nil
}

func parseBulkRecord(rec []byte) (DirEntry, bool) {
	// Layout: uint32 length (0..4), attribute_set_t returned (4..24), fields...
	if len(rec) < 24 {
		return DirEntry{}, false
	}
	retCommon := binary.LittleEndian.Uint32(rec[4:8])
	retFile := binary.LittleEndian.Uint32(rec[16:20])
	pos := 24

	var entry DirEntry
	if retCommon&attrCmnName != 0 {
		if pos+8 > len(rec) {
			return DirEntry{}, false
		}
		relOff := int(int32(binary.LittleEndian.Uint32(rec[pos : pos+4])))
		nameLen := int(binary.LittleEndian.Uint32(rec[pos+4 : pos+8]))
		nameStart := pos + relOff
		if nameStart < 0 || nameLen <= 0 || nameStart+nameLen > len(rec) {
			return DirEntry{}, false
		}
		entry.Name = cStringBytes(rec[nameStart : nameStart+nameLen])
		pos += 8
	}
	if retCommon&attrCmnObjType != 0 {
		if pos+4 > len(rec) {
			return DirEntry{}, false
		}
		objType := binary.LittleEndian.Uint32(rec[pos : pos+4])
		entry.IsReg = objType == vnodeTypeReg
		entry.IsDir = objType == vnodeTypeDir
		entry.IsLink = objType == vnodeTypeLink
		pos += 4
	}
	if retCommon&attrCmnModTime != 0 {
		if pos+16 > len(rec) {
			return DirEntry{}, false
		}
		sec := int64(binary.LittleEndian.Uint64(rec[pos : pos+8]))
		nsec := int64(binary.LittleEndian.Uint64(rec[pos+8 : pos+16]))
		entry.ModTime = time.Unix(sec, nsec)
		pos += 16
	}
	if retCommon&attrCmnFileID != 0 {
		if pos+8 > len(rec) {
			return DirEntry{}, false
		}
		entry.Inode = binary.LittleEndian.Uint64(rec[pos : pos+8])
		pos += 8
	}
	if retCommon&attrCmnError != 0 {
		if pos+4 > len(rec) {
			return DirEntry{}, false
		}
		errCode := binary.LittleEndian.Uint32(rec[pos : pos+4])
		pos += 4
		if errCode != 0 {
			return DirEntry{}, false
		}
	}
	if retFile&attrFileDataLength != 0 {
		if pos+8 > len(rec) {
			return DirEntry{}, false
		}
		entry.Size = int64(binary.LittleEndian.Uint64(rec[pos : pos+8]))
	}
	if entry.Name == "" || entry.Name == "." || entry.Name == ".." {
		return DirEntry{}, false
	}
	return entry, true
}

func readDirStatsPortable(ctx context.Context, dir string) ([]DirEntry, error) {
	info, err := os.Lstat(dir)
	if err != nil {
		return nil, err
	}
	if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return nil, errors.New("directory is not a real directory")
	}
	rawEntries, err := os.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	limit := min(len(rawEntries), maxDirEntries)
	out := make([]DirEntry, 0, limit)
	for i := range limit {
		if err := ctx.Err(); err != nil {
			return out, err
		}
		de := rawEntries[i]
		linfo, err := os.Lstat(filepath.Join(dir, de.Name()))
		if err != nil {
			continue
		}
		mode := linfo.Mode()
		item := DirEntry{
			Name:    de.Name(),
			IsDir:   mode.IsDir(),
			IsReg:   mode.IsRegular(),
			IsLink:  mode&os.ModeSymlink != 0,
			Size:    linfo.Size(),
			ModTime: linfo.ModTime(),
		}
		if st, ok := linfo.Sys().(*syscall.Stat_t); ok {
			item.Inode = st.Ino
		}
		out = append(out, item)
	}
	return out, nil
}

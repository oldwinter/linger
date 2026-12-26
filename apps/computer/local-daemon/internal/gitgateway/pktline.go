package gitgateway

import (
	"bytes"
	"compress/gzip"
	"compress/zlib"
	"crypto/sha1" //nolint:gosec // Git object IDs use SHA-1 by specification.
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"strconv"
	"strings"
)

const (
	// MaxPktLineHeaderBytes bounds the git-receive-pack command header section
	// read before the 0000 flush packet.
	MaxPktLineHeaderBytes = 64 << 10 // 64 KiB
	// DefaultMaxReceivePackBytes bounds the total decompressed git-receive-pack
	// payload inspected in memory before forwarding upstream.
	DefaultMaxReceivePackBytes = 64 << 20 // 64 MiB
	// maxPackTotalDecompressedBytes bounds total zlib-inflated bytes across all
	// objects inside one packfile to neutralize compression-bomb DoS.
	maxPackTotalDecompressedBytes = 128 << 20 // 128 MiB
	// maxCommitObjectBytes bounds one commit or commit-delta object payload.
	maxCommitObjectBytes = 256 << 10 // 256 KiB
	// maxPackCachedBytes bounds total retained commit payloads in memory during
	// packfile ancestry reconstruction.
	maxPackCachedBytes = 16 << 20 // 16 MiB
)

// RefUpdate represents one ref transition line parsed from a git-receive-pack
// pkt-line header.
type RefUpdate struct {
	OldOID   string
	NewOID   string
	RefName  string
	IsCreate bool
	IsDelete bool
}

// ParsedReceivePack holds the parsed ref update commands, verified plain
// receive-pack body, and trailing packfile bytes.
type ParsedReceivePack struct {
	Updates      []RefUpdate
	PackData     []byte
	PlainPayload []byte
	OIDBytes     int // 20 for SHA-1, 32 for SHA-256
}

// InspectReceivePackBody decodes an optional gzip-encoded git-receive-pack
// request body, parses every ref-update pkt-line up to the 0000 flush packet,
// and validates every ref against policy (including packfile commit-ancestry
// verification to detect non-fast-forward force pushes before upstream send).
func InspectReceivePackBody(rawBody []byte, contentEncoding string, policy Policy, readOnlySweep bool, maxBytes int64) (*ParsedReceivePack, error) {
	if maxBytes <= 0 {
		maxBytes = DefaultMaxReceivePackBytes
	}
	payload, err := decodeReceivePackEncoding(rawBody, contentEncoding, maxBytes)
	if err != nil {
		return nil, &PolicyError{Code: "invalid_receive_pack", Message: err.Error()}
	}
	parsed, err := ParseReceivePack(payload)
	if err != nil {
		return nil, &PolicyError{Code: "invalid_receive_pack", Message: err.Error()}
	}
	parsed.PlainPayload = payload
	if len(parsed.Updates) == 0 {
		return nil, &PolicyError{Code: "empty_receive_pack", Message: "git-receive-pack contained no ref updates"}
	}

	var commitParents map[string][]string
	var packParsed bool
	for _, upd := range parsed.Updates {
		isForce := false
		if !upd.IsCreate && !upd.IsDelete && upd.OldOID != upd.NewOID && !policy.AllowForcePush {
			if !packParsed {
				commitParents, err = extractPackCommitParents(parsed.PackData, parsed.OIDBytes)
				if err != nil {
					return nil, &PolicyError{Code: "force_push_check_failed", Message: fmt.Sprintf("unable to verify fast-forward ancestry for %q: %v", upd.RefName, err)}
				}
				packParsed = true
			}
			if !isFastForwardDescendant(commitParents, upd.NewOID, upd.OldOID) {
				isForce = true
			}
		}
		if err := policy.CheckPushRef(upd.RefName, upd.IsDelete, isForce, readOnlySweep); err != nil {
			return nil, err
		}
	}
	return parsed, nil
}

func decodeReceivePackEncoding(raw []byte, contentEncoding string, maxBytes int64) ([]byte, error) {
	enc := strings.ToLower(strings.TrimSpace(contentEncoding))
	switch enc {
	case "", "identity":
		if int64(len(raw)) > maxBytes {
			return nil, errors.New("git-receive-pack payload exceeds maximum allowed size")
		}
		return raw, nil
	case "gzip":
		zr, err := gzip.NewReader(bytes.NewReader(raw))
		if err != nil {
			return nil, errors.New("invalid gzip-encoded git-receive-pack payload")
		}
		defer zr.Close()
		out, err := io.ReadAll(io.LimitReader(zr, maxBytes+1))
		if err != nil {
			return nil, errors.New("failed to decompress gzip git-receive-pack payload")
		}
		if int64(len(out)) > maxBytes {
			return nil, errors.New("decompressed git-receive-pack payload exceeds maximum allowed size")
		}
		return out, nil
	default:
		return nil, fmt.Errorf("unsupported Content-Encoding %q", enc)
	}
}

// ParseReceivePack parses git-receive-pack pkt-line command headers up to the
// 0000 flush packet and returns the parsed RefUpdates and remaining pack bytes.
func ParseReceivePack(data []byte) (*ParsedReceivePack, error) {
	pos := 0
	var updates []RefUpdate
	oidLen := 0

	for {
		if pos > MaxPktLineHeaderBytes {
			return nil, errors.New("pkt-line command header exceeds 64 KiB bound")
		}
		if pos+4 > len(data) {
			return nil, errors.New("truncated pkt-line length prefix")
		}
		lenHex := string(data[pos : pos+4])
		if lenHex == "0000" {
			pos += 4
			break
		}
		pktLen, err := strconv.ParseInt(lenHex, 16, 32)
		if err != nil || pktLen < 4 {
			return nil, fmt.Errorf("invalid pkt-line length %q", lenHex)
		}
		end := pos + int(pktLen)
		if end > len(data) || end > MaxPktLineHeaderBytes+4 {
			return nil, errors.New("pkt-line exceeds payload or header bound")
		}
		line := data[pos+4 : end]
		pos = end

		// Capabilities follow the first NUL byte on the first command line.
		if nul := bytes.IndexByte(line, 0); nul >= 0 {
			line = line[:nul]
		}
		text := strings.TrimSuffix(string(line), "\n")
		fields := strings.Split(text, " ")
		if len(fields) != 3 {
			return nil, errors.New("malformed ref update command line")
		}
		oldOID, newOID, refName := fields[0], fields[1], fields[2]
		if !isHexOID(oldOID) || !isHexOID(newOID) || len(oldOID) != len(newOID) {
			return nil, errors.New("invalid object ID in ref update command")
		}
		if oidLen == 0 {
			oidLen = len(oldOID)
		} else if len(oldOID) != oidLen {
			return nil, errors.New("inconsistent object ID lengths in receive-pack")
		}
		updates = append(updates, RefUpdate{
			OldOID:   strings.ToLower(oldOID),
			NewOID:   strings.ToLower(newOID),
			RefName:  refName,
			IsCreate: isZeroOID(oldOID),
			IsDelete: isZeroOID(newOID),
		})
	}

	oidBytes := 20
	if oidLen == 64 {
		oidBytes = 32
	}
	return &ParsedReceivePack{
		Updates:  updates,
		PackData: data[pos:],
		OIDBytes: oidBytes,
	}, nil
}

func isHexOID(s string) bool {
	if len(s) != 40 && len(s) != 64 {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F')) {
			return false
		}
	}
	return true
}

func isZeroOID(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] != '0' {
			return false
		}
	}
	return len(s) > 0
}

func isFastForwardDescendant(parents map[string][]string, newOID, oldOID string) bool {
	if newOID == oldOID {
		return true
	}
	visited := make(map[string]struct{}, len(parents))
	queue := []string{newOID}
	for len(queue) > 0 {
		curr := queue[0]
		queue = queue[1:]
		if curr == oldOID {
			return true
		}
		if _, seen := visited[curr]; seen {
			continue
		}
		visited[curr] = struct{}{}
		for _, p := range parents[curr] {
			if p == oldOID {
				return true
			}
			if _, seen := visited[p]; !seen {
				queue = append(queue, p)
			}
		}
	}
	return false
}

type packObj struct {
	objType byte
	data    []byte
	oid     string
}

const (
	gitObjCommit   = 1
	gitObjOfsDelta = 6
	gitObjRefDelta = 7
)

// extractPackCommitParents parses commit objects (including OFS_DELTA and
// REF_DELTA commit deltas) from a Git v2/v3 packfile and returns a map of
// commit OID -> parent OIDs.
func extractPackCommitParents(pack []byte, oidBytes int) (map[string][]string, error) {
	return extractPackCommitParentsWithBudgets(pack, oidBytes, maxPackTotalDecompressedBytes, maxCommitObjectBytes, maxPackCachedBytes)
}

func extractPackCommitParentsWithBudgets(pack []byte, oidBytes int, totalBudget, commitCap, cacheCap int64) (map[string][]string, error) {
	if len(pack) == 0 {
		return map[string][]string{}, nil
	}
	if len(pack) < 12+oidBytes || string(pack[:4]) != "PACK" {
		return nil, errors.New("missing or truncated PACK header")
	}
	version := binary.BigEndian.Uint32(pack[4:8])
	if version != 2 && version != 3 {
		return nil, fmt.Errorf("unsupported packfile version %d", version)
	}
	count := binary.BigEndian.Uint32(pack[8:12])
	if count > 200000 {
		return nil, errors.New("packfile object count exceeds inspection limit")
	}

	r := bytes.NewReader(pack)
	if _, err := r.Seek(12, io.SeekStart); err != nil {
		return nil, err
	}

	byOffset := make(map[int64]packObj)
	byOID := make(map[string]packObj)
	parents := make(map[string][]string)
	var totalDecompressed int64
	var cachedBytes int64

	for i := uint32(0); i < count; i++ {
		objOffset := int64(len(pack)) - int64(r.Len())
		b, err := r.ReadByte()
		if err != nil {
			return nil, errors.New("truncated packfile object header")
		}
		objType := (b >> 4) & 0x07
		for (b & 0x80) != 0 {
			b, err = r.ReadByte()
			if err != nil {
				return nil, errors.New("truncated packfile object size")
			}
		}

		var ofsBase int64 = -1
		var refBaseOID string
		switch objType {
		case gitObjOfsDelta:
			b, err = r.ReadByte()
			if err != nil {
				return nil, errors.New("truncated OFS_DELTA offset")
			}
			neg := int64(b & 0x7f)
			for (b & 0x80) != 0 {
				b, err = r.ReadByte()
				if err != nil {
					return nil, errors.New("truncated OFS_DELTA offset")
				}
				neg = ((neg + 1) << 7) | int64(b&0x7f)
			}
			ofsBase = objOffset - neg
		case gitObjRefDelta:
			rawBase := make([]byte, oidBytes)
			if _, err = io.ReadFull(r, rawBase); err != nil {
				return nil, errors.New("truncated REF_DELTA base OID")
			}
			refBaseOID = hex.EncodeToString(rawBase)
		}

		zr, err := zlib.NewReader(r)
		if err != nil {
			return nil, fmt.Errorf("invalid zlib stream at object %d: %w", i, err)
		}
		remainingBudget := totalBudget - totalDecompressed
		if remainingBudget <= 0 {
			_ = zr.Close()
			return nil, errors.New("packfile decompressed size exceeds safety budget")
		}

		var data []byte
		if objType == gitObjCommit || objType == gitObjOfsDelta || objType == gitObjRefDelta {
			readCap := commitCap
			if remainingBudget < readCap {
				readCap = remainingBudget
			}
			data, err = io.ReadAll(io.LimitReader(zr, readCap+1))
			if err != nil {
				_ = zr.Close()
				return nil, fmt.Errorf("read packfile object %d: %w", i, err)
			}
			totalDecompressed += int64(len(data))
			if totalDecompressed > totalBudget {
				_ = zr.Close()
				return nil, errors.New("packfile decompressed size exceeds safety budget")
			}
			if int64(len(data)) > commitCap {
				// Large non-commit delta; drain bounded remainder within global budget.
				leftover := totalBudget - totalDecompressed
				drained, drainErr := io.Copy(io.Discard, io.LimitReader(zr, leftover+1))
				totalDecompressed += drained
				if drainErr != nil {
					_ = zr.Close()
					return nil, fmt.Errorf("drain packfile object %d: %w", i, drainErr)
				}
				if totalDecompressed > totalBudget {
					_ = zr.Close()
					return nil, errors.New("packfile decompressed size exceeds safety budget")
				}
				data = nil
			}
		} else {
			drained, drainErr := io.Copy(io.Discard, io.LimitReader(zr, remainingBudget+1))
			totalDecompressed += drained
			if drainErr != nil {
				_ = zr.Close()
				return nil, fmt.Errorf("decompress packfile object %d: %w", i, drainErr)
			}
			if totalDecompressed > totalBudget {
				_ = zr.Close()
				return nil, errors.New("packfile decompressed size exceeds safety budget")
			}
		}
		closeErr := zr.Close()
		if closeErr != nil {
			return nil, fmt.Errorf("close zlib stream at object %d: %w", i, closeErr)
		}

		cacheCommit := func(offset int64, payload []byte) error {
			if cachedBytes+int64(len(payload)) > cacheCap {
				return errors.New("packfile commit cache budget exceeded")
			}
			oid := hashGitObject("commit", payload, oidBytes)
			obj := packObj{objType: gitObjCommit, data: payload, oid: oid}
			byOffset[offset] = obj
			byOID[oid] = obj
			cachedBytes += int64(len(payload))
			parents[oid] = parseCommitParents(payload)
			return nil
		}

		switch objType {
		case gitObjCommit:
			if data == nil {
				continue
			}
			if err := cacheCommit(objOffset, data); err != nil {
				return nil, err
			}
		case gitObjOfsDelta:
			if base, ok := byOffset[ofsBase]; ok && base.objType == gitObjCommit && data != nil {
				if reconstructed, applyErr := applyGitDelta(base.data, data); applyErr == nil {
					if err := cacheCommit(objOffset, reconstructed); err != nil {
						return nil, err
					}
				}
			}
		case gitObjRefDelta:
			if base, ok := byOID[refBaseOID]; ok && base.objType == gitObjCommit && data != nil {
				if reconstructed, applyErr := applyGitDelta(base.data, data); applyErr == nil {
					if err := cacheCommit(objOffset, reconstructed); err != nil {
						return nil, err
					}
				}
			}
		}
	}
	return parents, nil
}

func hashGitObject(kind string, payload []byte, oidBytes int) string {
	header := fmt.Sprintf("%s %d\x00", kind, len(payload))
	if oidBytes == 32 {
		h := sha256.New()
		_, _ = h.Write([]byte(header))
		_, _ = h.Write(payload)
		return hex.EncodeToString(h.Sum(nil))
	}
	h := sha1.New() //nolint:gosec // Git object IDs use SHA-1 by specification.
	_, _ = h.Write([]byte(header))
	_, _ = h.Write(payload)
	return hex.EncodeToString(h.Sum(nil))
}

func parseCommitParents(commitBody []byte) []string {
	var out []string
	for _, line := range strings.Split(string(commitBody), "\n") {
		if line == "" {
			break // End of commit header block.
		}
		if oid, ok := strings.CutPrefix(line, "parent "); ok {
			oid = strings.TrimSpace(oid)
			if isHexOID(oid) {
				out = append(out, strings.ToLower(oid))
			}
		}
	}
	return out
}

func applyGitDelta(base, delta []byte) ([]byte, error) {
	pos := 0
	readVarint := func() (int, error) {
		var val, shift uint
		for {
			if pos >= len(delta) {
				return 0, errors.New("truncated delta varint")
			}
			b := delta[pos]
			pos++
			val |= uint(b&0x7f) << shift
			if b&0x80 == 0 {
				return int(val), nil
			}
			shift += 7
			if shift > 28 {
				return 0, errors.New("delta varint overflow")
			}
		}
	}
	srcSize, err := readVarint()
	if err != nil || srcSize != len(base) {
		return nil, errors.New("delta base size mismatch")
	}
	dstSize, err := readVarint()
	if err != nil || dstSize < 0 || dstSize > maxCommitObjectBytes {
		return nil, errors.New("delta target size out of bounds")
	}
	out := make([]byte, 0, dstSize)
	for pos < len(delta) {
		op := delta[pos]
		pos++
		if op&0x80 != 0 {
			var cpOff, cpSize int
			if op&0x01 != 0 && pos < len(delta) {
				cpOff |= int(delta[pos])
				pos++
			}
			if op&0x02 != 0 && pos < len(delta) {
				cpOff |= int(delta[pos]) << 8
				pos++
			}
			if op&0x04 != 0 && pos < len(delta) {
				cpOff |= int(delta[pos]) << 16
				pos++
			}
			if op&0x08 != 0 && pos < len(delta) {
				cpOff |= int(delta[pos]) << 24
				pos++
			}
			if op&0x10 != 0 && pos < len(delta) {
				cpSize |= int(delta[pos])
				pos++
			}
			if op&0x20 != 0 && pos < len(delta) {
				cpSize |= int(delta[pos]) << 8
				pos++
			}
			if op&0x40 != 0 && pos < len(delta) {
				cpSize |= int(delta[pos]) << 16
				pos++
			}
			if cpSize == 0 {
				cpSize = 0x10000
			}
			if cpOff < 0 || cpSize < 0 || cpOff+cpSize > len(base) || len(out)+cpSize > dstSize {
				return nil, errors.New("delta copy out of bounds")
			}
			out = append(out, base[cpOff:cpOff+cpSize]...)
		} else if op > 0 {
			n := int(op)
			if pos+n > len(delta) || len(out)+n > dstSize {
				return nil, errors.New("delta insert out of bounds")
			}
			out = append(out, delta[pos:pos+n]...)
			pos += n
		} else {
			return nil, errors.New("reserved delta opcode 0")
		}
	}
	if len(out) != dstSize {
		return nil, errors.New("delta output size mismatch")
	}
	return out, nil
}

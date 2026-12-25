package transcript

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	_ "modernc.org/sqlite"
)

const maxSQLiteShadowCopyBytes int64 = 64 << 20 // 64 MiB safety cap per shadow copy

// shadowCopySQLiteReadOnly copies a source SQLite database (plus optional -wal
// and -shm sidecars) into LingerX's private state directory via OpenRegularUnderRoot
// and atomic writes, guaranteeing ZERO writes to external host agent directories.
func shadowCopySQLiteReadOnly(stateDir, sourceRoot, sourceRel string) (string, error) {
	if stateDir == "" {
		return "", fmt.Errorf("stateDir is required for sqlite shadow copy")
	}
	srcFull := filepath.Join(sourceRoot, sourceRel)
	hash := sha256.Sum256([]byte(filepath.Clean(srcFull)))
	shadowDir := filepath.Join(stateDir, "shadow", hex.EncodeToString(hash[:])[:16])
	if err := os.MkdirAll(shadowDir, 0700); err != nil {
		return "", err
	}
	base := filepath.Base(sourceRel)
	dstDB := filepath.Join(shadowDir, base)

	dbBytes, _, err := ReadRegularBounded(sourceRoot, sourceRel, maxSQLiteShadowCopyBytes)
	if err != nil {
		return "", err
	}
	if err := WriteFileAtomic(dstDB, dbBytes); err != nil {
		return "", err
	}
	for _, suffix := range []string{"-wal", "-shm"} {
		sidecarRel := sourceRel + suffix
		sidecarDst := dstDB + suffix
		if sidecarBytes, _, err := ReadRegularBounded(sourceRoot, sidecarRel, maxSQLiteShadowCopyBytes); err == nil {
			_ = WriteFileAtomic(sidecarDst, sidecarBytes)
		} else {
			_ = os.Remove(sidecarDst)
		}
	}
	return dstDB, nil
}

// readOpenCodeSQLite reads OpenCode v1 or v2 SQLite tables strictly from a
// private shadow copy (never opening or touching ~/.local/share/opencode directly).
func (e *Engine) readOpenCodeSQLite(
	ctx context.Context,
	ref *SessionRef,
	cwd string,
	imageURLBase string,
) (*parserState, int64, error) {
	shadowDB, err := shadowCopySQLiteReadOnly(e.stateDir, ref.RootDir, ref.RelPath)
	if err != nil {
		return nil, 0, err
	}
	db, err := sql.Open("sqlite", "file:"+shadowDB+"?mode=ro&_busy_timeout=1000")
	if err != nil {
		return nil, 0, err
	}
	defer db.Close()

	state := newParserState(AgentOpenCode, ref.SessionID, e.homeDir, e.agyHomeDir, ref.FullPath, e.images, imageURLBase)

	// Detect schema version (v2 uses `session`/`message`/`part`, v1 uses `sessions`/`messages`).
	if tableExists(ctx, db, "part") && tableExists(ctx, db, "message") {
		return readOpenCodeV2(ctx, db, state, ref.SessionID, cwd)
	}
	if tableExists(ctx, db, "messages") {
		return readOpenCodeV1(ctx, db, state, ref.SessionID, cwd)
	}
	return state, 0, nil
}

func readOpenCodeV2(ctx context.Context, db *sql.DB, state *parserState, sessionID, cwd string) (*parserState, int64, error) {
	if sessionID == "" && tableExists(ctx, db, "session") {
		var rowID string
		if cwd != "" {
			_ = db.QueryRowContext(ctx, `SELECT id FROM session WHERE directory = ? ORDER BY time_updated DESC LIMIT 1`, cwd).Scan(&rowID)
		}
		if rowID == "" {
			_ = db.QueryRowContext(ctx, `SELECT id FROM session ORDER BY time_updated DESC LIMIT 1`).Scan(&rowID)
		}
		sessionID = rowID
	}
	state.sessionID = sessionID
	if sessionID == "" {
		return state, 0, nil
	}

	rows, err := db.QueryContext(ctx, `
		SELECT m.id, m.data, p.id, p.data
		FROM message m
		LEFT JOIN part p ON p.message_id = m.id
		WHERE m.session_id = ?
		ORDER BY m.time_created ASC, p.time_created ASC
	`, sessionID)
	if err != nil {
		return state, 0, err
	}
	defer rows.Close()

	var offset int64
	seenMsg := make(map[string]bool)
	for rows.Next() {
		var msgID, msgData string
		var partID, partData sql.NullString
		if err := rows.Scan(&msgID, &msgData, &partID, &partData); err != nil {
			continue
		}
		var mObj jsonObj
		_ = json.Unmarshal([]byte(msgData), &mObj)
		if !seenMsg[msgID] {
			seenMsg[msgID] = true
			if model := firstNonEmptyStr(mObj.str("modelID"), mObj.obj("model").str("modelID")); model != "" {
				state.settings.Model = model
				state.hasSettings = true
			}
			if tokens := mObj.obj("tokens").num("input"); tokens > 0 {
				state.settings.ContextTokens = tokens
				state.hasSettings = true
			}
		}
		if !partData.Valid || partData.String == "" {
			continue
		}
		var pObj jsonObj
		if json.Unmarshal([]byte(partData.String), &pObj) != nil {
			continue
		}
		state.lineOffset = offset
		offset += int64(len(partData.String)) + 1
		state.lineEnd = offset
		state.part = 0

		roleKind := KindAssistant
		if strings.EqualFold(mObj.str("role"), "user") {
			roleKind = KindUser
		}
		switch pObj.str("type") {
		case "text":
			if txt := pObj.str("text"); strings.TrimSpace(txt) != "" {
				state.addItem(Item{Kind: roleKind, Text: txt})
			}
		case "reasoning":
			if txt := pObj.str("text"); strings.TrimSpace(txt) != "" {
				state.addItem(Item{Kind: KindThinking, Text: txt})
			}
		case "tool":
			callID := firstNonEmptyStr(pObj.str("callID"), partID.String)
			toolName := pObj.str("tool")
			st := pObj.obj("state")
			state.addTool("", callID, toolName, st.obj("input"), false)
			status := strings.ToLower(st.str("status"))
			if status == "completed" || status == "error" {
				out := firstNonEmptyStr(st.str("output"), st.str("error"))
				state.completeTool(callID, out, status == "error", st.obj("metadata").str("diff"), nil)
			}
		}
	}
	return state, offset, nil
}

func readOpenCodeV1(ctx context.Context, db *sql.DB, state *parserState, sessionID, cwd string) (*parserState, int64, error) {
	if sessionID == "" && tableExists(ctx, db, "sessions") {
		var rowID string
		if cwd != "" {
			_ = db.QueryRowContext(ctx, `SELECT id FROM sessions WHERE cwd = ? ORDER BY updated_at DESC LIMIT 1`, cwd).Scan(&rowID)
		}
		if rowID == "" {
			_ = db.QueryRowContext(ctx, `SELECT id FROM sessions ORDER BY updated_at DESC LIMIT 1`).Scan(&rowID)
		}
		sessionID = rowID
	}
	state.sessionID = sessionID
	if sessionID == "" {
		return state, 0, nil
	}

	rows, err := db.QueryContext(ctx, `SELECT id, role, parts, model, created_at FROM messages WHERE session_id = ? ORDER BY created_at ASC`, sessionID)
	if err != nil {
		return state, 0, err
	}
	defer rows.Close()

	var offset int64
	for rows.Next() {
		var id, role, partsRaw, model, createdAt sql.NullString
		if err := rows.Scan(&id, &role, &partsRaw, &model, &createdAt); err != nil {
			continue
		}
		if model.Valid && model.String != "" {
			state.settings.Model = model.String
			state.hasSettings = true
		}
		state.lineOffset = offset
		offset += int64(len(partsRaw.String)) + 1
		state.lineEnd = offset
		state.part = 0

		kind := KindAssistant
		if strings.EqualFold(role.String, "user") {
			kind = KindUser
		}
		var parts any
		if json.Unmarshal([]byte(partsRaw.String), &parts) == nil {
			state.parseContentBlocks(kind, createdAt.String, parts)
		} else if strings.TrimSpace(partsRaw.String) != "" {
			state.addItem(Item{Kind: kind, Time: createdAt.String, Text: partsRaw.String})
		}
	}
	return state, offset, nil
}

// readGrokSQLite reads a Grok SQLite database via private read-only shadow copy.
func (e *Engine) readGrokSQLite(
	ctx context.Context,
	ref *SessionRef,
	imageURLBase string,
) (*parserState, int64, error) {
	shadowDB, err := shadowCopySQLiteReadOnly(e.stateDir, ref.RootDir, ref.RelPath)
	if err != nil {
		return nil, 0, err
	}
	db, err := sql.Open("sqlite", "file:"+shadowDB+"?mode=ro&_busy_timeout=1000")
	if err != nil {
		return nil, 0, err
	}
	defer db.Close()

	state := newParserState(AgentGrok, ref.SessionID, e.homeDir, e.agyHomeDir, ref.FullPath, e.images, imageURLBase)
	if !tableExists(ctx, db, "messages") {
		return state, 0, nil
	}
	sessionID := ref.SessionID
	if sessionID == "" && tableExists(ctx, db, "sessions") {
		_ = db.QueryRowContext(ctx, `SELECT id FROM sessions ORDER BY updated_at DESC LIMIT 1`).Scan(&sessionID)
	}
	state.sessionID = sessionID

	var rows *sql.Rows
	if sessionID != "" {
		rows, err = db.QueryContext(ctx, `SELECT role, content, model, created_at FROM messages WHERE session_id = ? ORDER BY rowid ASC`, sessionID)
	} else {
		rows, err = db.QueryContext(ctx, `SELECT role, content, model, created_at FROM messages ORDER BY rowid ASC`)
	}
	if err != nil {
		return state, 0, err
	}
	defer rows.Close()

	var offset int64
	for rows.Next() {
		var role, content, model, createdAt sql.NullString
		if err := rows.Scan(&role, &content, &model, &createdAt); err != nil {
			continue
		}
		if model.Valid && model.String != "" {
			state.settings.Model = model.String
			state.hasSettings = true
		}
		state.lineOffset = offset
		offset += int64(len(content.String)) + 1
		state.lineEnd = offset
		state.part = 0

		rec := jsonObj{
			"role":       role.String,
			"content":    content.String,
			"model":      model.String,
			"created_at": createdAt.String,
		}
		state.parseGrok(rec)
	}
	return state, offset, nil
}

// enrichAgySettingsFromSQLiteProtobuf reads optional Antigravity SQLite
// metadata via a private read-only shadow copy and extracts Protobuf-encoded
// header fields (model, branch, effort) without touching the source DB.
func (e *Engine) enrichAgySettingsFromSQLiteProtobuf(ctx context.Context, sqlitePath, convID string, state *parserState) {
	if sqlitePath == "" || convID == "" || e.stateDir == "" {
		return
	}
	shadowDB, err := shadowCopySQLiteReadOnly(e.stateDir, filepath.Dir(sqlitePath), filepath.Base(sqlitePath))
	if err != nil {
		return
	}
	db, err := sql.Open("sqlite", "file:"+shadowDB+"?mode=ro&_busy_timeout=1000")
	if err != nil {
		return
	}
	defer db.Close()

	var blob []byte
	for _, query := range []string{
		`SELECT metadata FROM conversations WHERE id = ? LIMIT 1`,
		`SELECT value FROM ItemTable WHERE key = ? LIMIT 1`,
	} {
		var candidate []byte
		if err := db.QueryRowContext(ctx, query, convID).Scan(&candidate); err == nil && len(candidate) > 0 {
			blob = candidate
			break
		}
	}
	if len(blob) == 0 {
		return
	}
	fields := decodeProtobufStringFields(blob)
	// Conventional Agy metadata header fields: field 2 = model, field 3 = git_branch, field 4 = effort.
	if state.settings.Model == "" && fields[2] != "" {
		state.settings.Model = fields[2]
		state.hasSettings = true
	}
	if state.settings.GitBranch == "" && fields[3] != "" {
		state.settings.GitBranch = fields[3]
		state.hasSettings = true
	}
	if state.settings.Effort == "" && fields[4] != "" {
		state.settings.Effort = fields[4]
		state.hasSettings = true
	}
}

// decodeProtobufStringFields parses top-level length-delimited (wire type 2)
// UTF-8 string fields from a Protobuf binary message without external proto deps.
func decodeProtobufStringFields(data []byte) map[uint64]string {
	out := make(map[uint64]string)
	pos := 0
	for pos < len(data) {
		tag, n := readVarint(data[pos:])
		if n <= 0 {
			break
		}
		pos += n
		fieldNum := tag >> 3
		wireType := tag & 0x7
		switch wireType {
		case 0: // varint
			_, vn := readVarint(data[pos:])
			if vn <= 0 {
				return out
			}
			pos += vn
		case 1: // 64-bit
			if pos+8 > len(data) {
				return out
			}
			pos += 8
		case 2: // length-delimited
			length, ln := readVarint(data[pos:])
			if ln <= 0 || pos+ln+int(length) > len(data) {
				return out
			}
			pos += ln
			raw := data[pos : pos+int(length)]
			pos += int(length)
			if isPrintableASCIIOrUTF8(raw) {
				out[fieldNum] = strings.TrimSpace(string(raw))
			}
		case 5: // 32-bit
			if pos+4 > len(data) {
				return out
			}
			pos += 4
		default:
			return out
		}
	}
	return out
}

func readVarint(b []byte) (uint64, int) {
	var val uint64
	for i := 0; i < len(b) && i < 10; i++ {
		val |= uint64(b[i]&0x7f) << (7 * i)
		if b[i]&0x80 == 0 {
			return val, i + 1
		}
	}
	return 0, 0
}

func isPrintableASCIIOrUTF8(b []byte) bool {
	if len(b) == 0 || len(b) > 512 {
		return false
	}
	for _, c := range b {
		if c < 0x20 && c != '\t' && c != '\n' {
			return false
		}
	}
	return true
}

func tableExists(ctx context.Context, db *sql.DB, name string) bool {
	var found string
	err := db.QueryRowContext(ctx, `SELECT name FROM sqlite_master WHERE type='table' AND name=?`, name).Scan(&found)
	return err == nil && found == name
}

var _ = strconv.Itoa

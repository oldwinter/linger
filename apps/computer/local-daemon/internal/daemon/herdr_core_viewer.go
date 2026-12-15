package daemon

import (
	"encoding/json"
	"regexp"
	"time"

	"github.com/gorilla/websocket"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/herdrcore"
)

const serviceFeatureHerdrCoreViewer = "herdr_core_viewer_v1"

var viewerColor = regexp.MustCompile("^#[0-9a-fA-F]{6}$")

func (b *herdrCoreAttachBridge) handleCredit(payload []byte) {
	var ack struct {
		Epoch uint64 `json:"epoch"`
		Bytes uint32 `json:"bytes"`
	}
	if json.Unmarshal(payload, &ack) != nil || ack.Bytes == 0 || ack.Epoch == 0 {
		return
	}
	b.mu.Lock()
	sess := b.attach
	if sess == nil || b.creditEpoch != ack.Epoch || uint64(ack.Bytes) > b.outstanding {
		b.mu.Unlock()
		return
	}
	b.outstanding -= uint64(ack.Bytes)
	b.mu.Unlock()
	if err := sess.SendCredit(ack.Bytes); err != nil && !b.isReplaced(sess) {
		b.cancel()
	}
}

func (b *herdrCoreAttachBridge) handleViewerFacts(payload []byte) {
	sess, _ := b.currentAttachAndObserve()
	if sess == nil || !sess.Result.SizeControl {
		return
	}
	var facts herdrcore.ViewerFacts
	if json.Unmarshal(payload, &facts) != nil {
		return
	}
	for _, c := range []*string{facts.FG, facts.BG, facts.Cursor} {
		if c != nil && !viewerColor.MatchString(*c) {
			return
		}
	}
	if cell := facts.Cell; cell != nil && (cell[0] == 0 || cell[1] == 0 || cell[0] > 4096 || cell[1] > 4096) {
		return
	}
	if size := facts.Size; size != nil && (size.Cols == 0 || size.Rows == 0 || size.Cols > herdrCoreMaxCols || size.Rows > herdrCoreMaxRows) {
		return
	}
	if err := sess.SendFacts(facts); err != nil && !b.isReplaced(sess) {
		b.cancel()
	}
}

func (b *herdrCoreAttachBridge) writeGrid(sess *herdrcore.AttachSession, ev herdrcore.AttachEvent) error {
	if !b.acquireWrite() {
		return websocket.ErrCloseSent
	}
	defer b.releaseWrite()
	b.mu.Lock()
	if b.attach != sess {
		b.mu.Unlock()
		return nil
	}
	b.cols, b.rows = ev.Cols, ev.Rows
	b.mu.Unlock()
	msg := map[string]any{"type": "resize", "cols": ev.Cols, "rows": ev.Rows}
	if ev.Kind == herdrcore.FrameSizeControl {
		msg["type"] = "size_control"
		msg["leads"] = ev.Leads
	} else if !b.resizeNotifications || sess.Result.SizeControl {
		return nil
	}
	if err := b.ws.SetWriteDeadline(time.Now().Add(herdrCoreStreamWriteTimeout)); err != nil {
		return err
	}
	return b.ws.WriteJSON(msg)
}

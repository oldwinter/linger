//go:build darwin

package localtools

func (m *Manager) removeComputerUseWindow(op *operation, windowID uint32) {
	if m == nil || op == nil || windowID == 0 {
		return
	}
	m.computerUseMu.Lock()
	defer m.computerUseMu.Unlock()
	windows := m.computerUseWindows[op]
	if windows == nil {
		return
	}
	delete(windows, windowID)
	if len(windows) == 0 {
		delete(m.computerUseWindows, op)
	}
}

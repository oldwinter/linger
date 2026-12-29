import Foundation
import LingerCoreBridge
import LingerDomain

extension LingerAppStore {
    public func selectedTargetComputerId(for roomId: String) -> String? {
        let inMem = targetComputerByRoom[roomId]?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !inMem.isEmpty { return inMem }
        let detailTarget = roomDetailsById[roomId]?.draftTargetComputerId.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !detailTarget.isEmpty { return detailTarget }
        guard currentWorkspace != nil else { return nil }
        let persisted = isolation.scopedDrafts.openQuoteMeta(key: draftStorageKey(for: roomId))?
            .targetComputerId.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return persisted.isEmpty ? nil : persisted
    }

    public func targetComputerProblem(for roomId: String) -> TargetComputerProblem? {
        TargetComputerGuard.evaluateTargetProblem(
            targetComputerId: selectedTargetComputerId(for: roomId),
            computers: targetComputers,
            computersLoaded: targetComputersLoaded,
            serverErrorCode: targetComputerErrorByRoom[roomId]
        )
    }

    public func refreshTargetComputers(forceNetwork: Bool = true) async {
        guard let workspace = currentWorkspace else { return }
        await refreshTargetComputers(forceNetwork: forceNetwork, workspace: workspace)
    }

    func refreshTargetComputers(forceNetwork: Bool = true, workspace: WorkspaceLease) async {
        guard workspace === currentWorkspace else { return }
        if core.demoMode && !diagnostics.isNativeActive {
            targetComputers = TargetComputerGuard.demoDefaultComputers()
            targetComputersLoaded = true
            return
        }
        let resp = await dispatchWorkspace(
            type: "computers.list",
            payload: .object(["refresh": .bool(forceNetwork)]),
            workspace: workspace
        )
        guard workspace === currentWorkspace else { return }
        if resp.ok, let data = resp.data, let list = try? data.decode(TargetComputerListDTO.self) {
            targetComputers = list.computers
            targetComputersLoaded = list.loaded
        } else if core.demoMode && targetComputers.isEmpty {
            targetComputers = TargetComputerGuard.demoDefaultComputers()
            targetComputersLoaded = true
        }
    }

    public func selectTargetComputer(roomId: String, computerId: String?) {
        guard let workspace = currentWorkspace else { return }
        selectTargetComputer(roomId: roomId, computerId: computerId, workspace: workspace)
    }

    func selectTargetComputer(roomId: String, computerId: String?, workspace: WorkspaceLease) {
        guard workspace === currentWorkspace else { return }
        let cleanTarget = computerId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if cleanTarget.isEmpty {
            targetComputerByRoom.removeValue(forKey: roomId)
        } else {
            targetComputerByRoom[roomId] = cleanTarget
        }
        targetComputerErrorByRoom.removeValue(forKey: roomId)
        targetComputerNoticeDismissedByRoom.remove(roomId)

        if var detail = roomDetailsById[roomId] {
            detail.draftTargetComputerId = cleanTarget
            roomDetailsById[roomId] = detail
        }
        persistRoomQuoteMeta(
            roomId: roomId,
            replyTarget: draftReplies[roomId],
            inlineQuotes: inlineQuotesByRoom[roomId] ?? [],
            targetComputerId: cleanTarget
        )
        draftRevision &+= 1

        Task {
            guard workspace === currentWorkspace else { return }
            _ = await dispatchWorkspace(
                type: "rooms.setDraftMeta",
                payload: .object([
                    "room_id": .string(roomId),
                    "target_computer_id": .string(cleanTarget),
                ]),
                workspace: workspace
            )
        }
    }

    public func dismissTargetComputerNotice(roomId: String) {
        targetComputerNoticeDismissedByRoom.insert(roomId)
    }
}

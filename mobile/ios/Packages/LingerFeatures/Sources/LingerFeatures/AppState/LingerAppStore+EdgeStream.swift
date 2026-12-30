import Foundation
import LingerCoreBridge

extension LingerAppStore {
    internal func handleEdgeStreamEvent(_ rawData: JSONValue?) {
        guard let rawData, let dto = try? rawData.decode(EdgeStreamEventDTO.self) else {
            return
        }
        edgeStreamController.handleStreamEvent(dto)
    }
}

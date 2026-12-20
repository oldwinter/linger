import LingerCoreBridge
import LingerDomain
import LingerFeatures
import SwiftUI

@main
struct LingerXApp: App {
    @State private var store = LingerAppStore(
        bridge: CoreBridgeRuntime(),
        launchConfig: LaunchConfiguration.parse()
    )

    var body: some Scene {
        WindowGroup {
            RootShellView(store: store)
                .onOpenURL { url in
                    switch DeepLinkRoutes.resolve(url.absoluteString) {
                    case .approvals:
                        store.activeTab = .live
                    case .room:
                        store.activeTab = .rooms
                    case .pair, .helpers, .helper:
                        store.activeTab = .more
                    case .none:
                        break
                    }
                }
        }
    }
}

import LingerCoreBridge
import LingerDomain
import LingerFeatures
import SwiftUI

@main
struct LingerXApp: App {
    @Environment(\.scenePhase) private var scenePhase

    @State private var store = LingerAppStore(
        bridge: CoreBridgeRuntime(),
        launchConfig: LaunchConfiguration.parse()
    )

    var body: some Scene {
        WindowGroup {
            RootShellView(store: store)
                .onOpenURL { url in
                    store.handleIncomingURL(url)
                }
                .onChange(of: scenePhase) { _, nextPhase in
                    Task {
                        await store.handleScenePhase(nextPhase)
                    }
                }
        }
    }
}

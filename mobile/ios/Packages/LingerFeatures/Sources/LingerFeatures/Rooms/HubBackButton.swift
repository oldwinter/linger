import LingerDesignSystem
import SwiftUI
import UIKit

struct HubBackButton: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(\.townLanguage) private var language
    var onBack: (() -> Void)?
    var labelKey = "chat_back_a11y"
    var drawerOpen = false

    var body: some View {
        Button {
            if let onBack { onBack() } else { dismiss() }
        } label: {
            Image(systemName: "chevron.backward").font(.body.weight(.medium))
                .frame(width: 44, height: 44).contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("hub.back")
        .accessibilityLabel(TownL10n.string(labelKey, language: language))
        .background(PopGestureBridge(drawerOpen: drawerOpen).frame(width: 0, height: 0))
    }
}

/// Keep UIKit's interactive edge transition when a pinned in-content title replaces the bar.
/// Only the visible destination owns the recognizer. The drawer temporarily takes precedence.
private struct PopGestureBridge: UIViewControllerRepresentable {
    let drawerOpen: Bool

    func makeUIViewController(context: Context) -> Controller { Controller() }
    func updateUIViewController(_ controller: Controller, context: Context) {
        controller.drawerOpen = drawerOpen
        controller.updateGesture()
    }

    final class Controller: UIViewController, UIGestureRecognizerDelegate {
        var drawerOpen = false
        private weak var originalDelegate: UIGestureRecognizerDelegate?
        private weak var pop: UIGestureRecognizer?
        private var wasEnabled = false

        override func viewDidAppear(_ animated: Bool) {
            super.viewDidAppear(animated)
            guard let gesture = navigationController?.interactivePopGestureRecognizer else { return }
            guard gesture.delegate !== self else { return }
            pop = gesture
            wasEnabled = gesture.isEnabled
            originalDelegate = gesture.delegate
            gesture.delegate = self
            updateGesture()
        }

        func updateGesture() {
            if pop?.delegate === self { pop?.isEnabled = !drawerOpen }
        }

        func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
            guard let nav = navigationController else { return false }
            return !drawerOpen && nav.viewControllers.count > 1 && nav.transitionCoordinator == nil
        }

        override func viewWillDisappear(_ animated: Bool) {
            super.viewWillDisappear(animated)
            if let pop, pop.delegate === self {
                pop.delegate = originalDelegate
                pop.isEnabled = wasEnabled
            }
            pop = nil
        }
    }
}

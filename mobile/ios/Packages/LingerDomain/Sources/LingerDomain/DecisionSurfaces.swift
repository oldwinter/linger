import Foundation
import LingerCoreBridge

// MARK: - Mail Canvas Detection (1:1 with Android DecisionSurfaces.kt)

public struct MailCanvasInlineRef: Equatable, Hashable, Sendable, Identifiable {
    public var id: String { documentId }
    public let documentId: String
    public let title: String
    public let subtitle: String

    public init(documentId: String, title: String, subtitle: String = "") {
        self.documentId = documentId
        self.title = title
        self.subtitle = subtitle
    }
}

public enum MailCanvasDetector {
    public static func isMailCanvasAttachment(_ att: MessageAttachmentDTO) -> Bool {
        let doc = att.documentId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !doc.isEmpty else { return false }
        let media = att.mediaType.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let name = att.filename.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return media.contains("mail") || name.hasSuffix(".mail.md")
    }

    public static func fromAttachment(_ att: MessageAttachmentDTO) -> MailCanvasInlineRef? {
        guard isMailCanvasAttachment(att) else { return nil }
        let doc = att.documentId.trimmingCharacters(in: .whitespacesAndNewlines)
        let title = att.filename.trimmingCharacters(in: .whitespacesAndNewlines)
        let sub = [att.mediaType.trimmingCharacters(in: .whitespacesAndNewlines), formatAttachmentSize(att.sizeBytes)]
            .filter { !$0.isEmpty }
            .joined(separator: " · ")
        return MailCanvasInlineRef(documentId: doc, title: title.isEmpty ? doc : title, subtitle: sub)
    }

    public static func fromSegment(_ segment: MessageSegmentDTO) -> MailCanvasInlineRef? {
        guard segment.type.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "mail_canvas" else {
            return nil
        }
        let content = segment.content.trimmingCharacters(in: .whitespacesAndNewlines)
        guard content.hasPrefix("{"),
              let data = content.data(using: .utf8),
              let json = try? CoreBridgeCodec.decoder.decode(JSONValue.self, from: data),
              let obj = json.objectValue,
              let docId = obj["document_id"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines),
              !docId.isEmpty
        else { return nil }
        let subject = obj["subject"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let to = obj["to"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return MailCanvasInlineRef(documentId: docId, title: subject.isEmpty ? docId : subject, subtitle: to)
    }
}

// MARK: - Sandboxed html_fragment WebView Policy

/// Pure sandbox rules mirroring Android `HtmlFragmentSandboxPolicy` and Go `webview_policy_test.go`:
/// - Top-level navigation allowed ONLY for empty or `about:blank` (blocks file://, content://,
///   javascript:, data:, linger://, http://, https://).
/// - Subresource loads allowed ONLY for empty, `about:blank`, or inline `data:` URIs.
public enum HtmlFragmentSandboxPolicy {
    public static func allowNavigation(_ url: String?) -> Bool {
        let trimmed = url?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return trimmed.isEmpty || trimmed.lowercased() == "about:blank"
    }

    public static func allowSubresource(_ url: String?) -> Bool {
        let trimmed = url?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if trimmed.isEmpty || trimmed.lowercased() == "about:blank" { return true }
        return trimmed.lowercased().hasPrefix("data:")
    }
}

// MARK: - Jury Verdict Extraction & /jury Slash Parser

public enum JuryConstants {
    public static let scriptMarker = #"<script type="application/json" data-linger-jury-verdict="1">"#
    public static let maxVerdictHtmlBytes = 96 * 1024
    public static let minJurors = 2
    public static let maxJurors = 8
    public static let maxTopicScalars = 500
    public static let defaultLocalModelId = "local-default"
    public static let defaultCloudModelId = "cloud-default"
    public static let builtInPresetIds: [String] = [
        "pragmatic_architect",
        "sharp_pm",
        "paranoid_security",
        "cost_controller",
    ]
}

/// Safely extracts the server-embedded JSON `JuryVerdictCardDTO` (`schema_version == 1`)
/// from a Room `html_fragment` segment without invoking any WebView or script execution.
public func extractJuryVerdictCardFromHtml(_ htmlFragment: String) -> JuryVerdictCardDTO? {
    let utf8Count = htmlFragment.utf8.count
    guard utf8Count > 0, utf8Count <= JuryConstants.maxVerdictHtmlBytes * 2 else { return nil }
    guard let startRange = htmlFragment.range(of: JuryConstants.scriptMarker) else { return nil }
    let payload = htmlFragment[startRange.upperBound...]
    guard let endRange = payload.range(of: "</script>") else { return nil }
    let rawJson = payload[..<endRange.lowerBound].trimmingCharacters(in: .whitespacesAndNewlines)
    guard !rawJson.isEmpty, rawJson.utf8.count <= JuryConstants.maxVerdictHtmlBytes,
          let data = rawJson.data(using: .utf8),
          let card = try? CoreBridgeCodec.decoder.decode(JuryVerdictCardDTO.self, from: data)
    else { return nil }
    guard card.schemaVersion == 1,
          !card.debateId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
          !card.topic.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
          !card.jurors.isEmpty,
          card.jurors.count <= JuryConstants.maxJurors
    else { return nil }
    return card
}

/// Detects `/jury` or `/jury <topic>` slash commands in the chat composer.
public func parseJurySlashTopic(_ text: String) -> (matched: Bool, topic: String) {
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    let lower = trimmed.lowercased()
    if lower == "/jury" { return (true, "") }
    if lower.hasPrefix("/jury ") || lower.hasPrefix("/jury\t") || lower.hasPrefix("/jury\n") {
        let topic = String(trimmed.dropFirst("/jury".count)).trimmingCharacters(in: .whitespacesAndNewlines)
        return (true, topic)
    }
    return (false, "")
}

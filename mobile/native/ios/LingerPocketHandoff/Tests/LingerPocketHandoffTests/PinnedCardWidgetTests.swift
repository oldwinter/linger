import XCTest
@testable import LingerPocketHandoff

final class PinnedCardWidgetTests: XCTestCase {
    func testDecodesGoWidgetSnapshotAndValidatesDeepLinks() throws {
        let json = """
        {
          "schema_version": 1,
          "host_id": "host_studio",
          "host_name": "Studio Mac",
          "generated_at": "2026-12-08T10:00:00Z",
          "total_count": 3,
          "desktop_count": 2,
          "cards": [
            {
              "id": "pw_release",
              "title": "Release Health",
              "headline": "All 12 CI checks green",
              "metrics": [
                { "label": "CI Gates", "value": "12 / 12", "tone": "positive" },
                { "label": "Alerts", "value": "1", "tone": "warning" }
              ],
              "size_preset": "wide",
              "desktop_pinned": true,
              "updated_label": "2m ago",
              "deep_link_uri": "lingerx://widget/pw_release?room_id=room_eng&host_id=host_studio",
              "room_link_uri": "lingerx://room/room_eng?host_id=host_studio"
            },
            {
              "id": "pw_bad",
              "title": "Rejected Link",
              "size_preset": "compact",
              "desktop_pinned": false,
              "deep_link_uri": "https://evil.example/widget/pw_bad"
            }
          ]
        }
        """
        let data = try XCTUnwrap(json.data(using: .utf8))
        let snapshot = try JSONDecoder().decode(PinnedCardWidgetSnapshot.self, from: data)
        XCTAssertEqual(snapshot.schemaVersion, 1)
        XCTAssertEqual(snapshot.totalCount, 3)
        XCTAssertEqual(snapshot.desktopCount, 2)
        XCTAssertEqual(snapshot.cards.count, 2)

        let first = snapshot.cards[0]
        XCTAssertEqual(first.id, "pw_release")
        XCTAssertEqual(first.metrics?.count, 2)
        XCTAssertEqual(first.metrics?[0].tone, .positive)
        XCTAssertEqual(first.metrics?[1].tone, .warning)
        XCTAssertTrue(first.desktopPinned)
        XCTAssertEqual(first.deepLinkURL?.scheme, "lingerx")
        XCTAssertEqual(first.deepLinkURL?.host, "widget")

        let second = snapshot.cards[1]
        XCTAssertNil(second.deepLinkURL, "Non-lingerx schemes must be rejected fail-closed")
    }
}

import XCTest
@testable import RankstasParadise

final class GoogleAiComparisonTests: XCTestCase {
    private func day(_ n: Int, impressions: Double?) -> HistoryReportDay {
        HistoryReportDay(
            date: String(format: "2026-06-%02d", n),
            provisional: false,
            impressions: 1000,
            clicks: 100,
            ctr: 0.1,
            position: 5,
            googleAi: impressions.map { GoogleAiDay(clicks: $0 / 10, impressions: $0) }
        )
    }

    func testNoDayWithGoogleAiMeansNoComparison() {
        let days = (1...6).map { day($0, impressions: nil) }
        XCTAssertNil(GoogleAiComparison(days: days, window: 3))
    }

    func testSumsClicksAndImpressionsOverBothPeriods() {
        let days = (1...6).map { day($0, impressions: Double($0 * 10)) }
        let comparison = GoogleAiComparison(days: days, window: 3)
        XCTAssertEqual(comparison?.current, GoogleAiDay(clicks: 15, impressions: 150))
        XCTAssertEqual(comparison?.previous, GoogleAiDay(clicks: 6, impressions: 60))
        XCTAssertEqual(comparison?.impressions?.delta, 90)
        XCTAssertEqual(comparison?.clicks?.delta, 9)
    }

    func testASeriesThatOnlyJustStartedHasNoPreviousToCompareWith() {
        // Search Console's Google AI figures start mid-series: the earlier period has none,
        // so there is a total but no move.
        let days = (1...3).map { day($0, impressions: nil) } + (4...6).map { day($0, impressions: 20) }
        let comparison = GoogleAiComparison(days: days, window: 3)
        XCTAssertEqual(comparison?.current, GoogleAiDay(clicks: 6, impressions: 60))
        XCTAssertNil(comparison?.previous)
        XCTAssertNil(comparison?.impressions)
        XCTAssertNil(comparison?.clicks)
    }
}

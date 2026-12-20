import XCTest
@testable import RankstasParadise

final class ProjectTrajectoryTests: XCTestCase {
    // MARK: Growth

    func testGrowthRatioIsAgainstThePeriodBefore() {
        XCTAssertEqual(Growth(current: 130, previous: 100).ratio, 0.3)
        XCTAssertEqual(Growth(current: 70, previous: 100).ratio, -0.3)
    }

    func testGrowthHasNoRatioWithoutABase() {
        XCTAssertNil(Growth(current: 12, previous: nil).ratio, "no earlier period stored")
        XCTAssertNil(Growth(current: 12, previous: 0).ratio, "an earlier period of nothing is not a base")
    }

    // MARK: Runs

    func testBucketsSumFromTheEndSoBothRunsShareTheirLastDay() {
        let days = (1...10).map { (Date(timeIntervalSinceReferenceDate: Double($0) * 86_400), Double($0)) }
        let points = ComparisonRun.buckets(days, size: 7)
        // Ten days in sevens from the end: the newest seven, then the three left over.
        XCTAssertEqual(points.map(\.value), [6.0, 49.0])
        XCTAssertEqual(points.last?.date, days.last?.0, "a point is dated by the last day it sums")
    }

    /// The one a hover made unanswerable. A daily point is the day it names: a day with two
    /// clicks is a point at two, and the label over it says two. The run used to be drawn
    /// through a seven-day mean, which put the line at 0.29 under a label reading 2 — both
    /// true, and impossible to read together.
    func testADailyPointIsTheDayItNames() {
        var days = (0..<28).map { (Date(timeIntervalSinceReferenceDate: Double($0) * 86_400), 0.0) }
        days[20].1 = 2
        var before = Array(repeating: 0.0, count: 28)
        before[20] = 5
        let run = ComparisonRun.make(current: days, previous: before, period: .d28)

        XCTAssertEqual(run.current[20].value, 2)
        XCTAssertEqual(run.current[22].value, 0, "and the days after it are nothing, not the tail of a mean")
        XCTAssertEqual(run.previous[20], 5)
        XCTAssertEqual(run.previous.count, run.current.count)
    }

    func testADayIsAPointUpToAMonthAndAWeekBeyond() {
        XCTAssertEqual(ComparisonRun.bucketSize(for: .d7), 1)
        XCTAssertEqual(ComparisonRun.bucketSize(for: .d28), 1)
        XCTAssertEqual(ComparisonRun.bucketSize(for: .m3), 7)
        XCTAssertEqual(ComparisonRun.bucketSize(for: .m6), 7)
    }

    func testAnEarlierTotalIsSpreadEvenlyAndMarked() {
        let days = (0..<4).map { (Date(timeIntervalSinceReferenceDate: Double($0) * 86_400), 10.0) }
        let run = ComparisonRun.make(current: days, previousTotal: 20, period: .d7)
        XCTAssertEqual(run.previous, [5, 5, 5, 5])
        XCTAssertTrue(run.previousIsAverage)
        XCTAssertEqual(ComparisonRun.make(current: [], previousTotal: 20, period: .d7).previous, [], "nothing to spread over")
    }

    // MARK: Plan

    func testTheFunnelCountsKeywordPagesOnly() {
        let targets = [
            target("/a", phase: "LIVE", indexed: "indexed", impressions: 40, clicks: 3, keywords: 1),
            target("/b", phase: "NONE", indexed: "indexed", impressions: 0, clicks: 0, keywords: 1),
            target("/c", phase: "NEW", indexed: nil, impressions: 0, clicks: 0, keywords: 1),
            target("/d", phase: "PAGE", indexed: "indexed", impressions: 90, clicks: 9, keywords: 0),
        ]
        let funnel = PlanFunnel(targets: targets)
        XCTAssertEqual(funnel.planned, 3, "the inventory page aims at nothing")
        XCTAssertEqual(funnel.published, 2)
        XCTAssertEqual(funnel.indexed, 2)
        XCTAssertEqual(funnel.reached, 1)
        XCTAssertEqual(funnel.clicked, 1)
    }

    func testTheIndexedMoveIsAgainstTheReadingAPeriodAgo() {
        let coverage = [
            IndexCoverageDay(date: "2026-08-10", keywordTargets: 10, indexed: 5, notIndexed: 2),
            IndexCoverageDay(date: "2026-08-20", keywordTargets: 10, indexed: 6, notIndexed: 2),
            IndexCoverageDay(date: "2026-09-12", keywordTargets: 10, indexed: 8, notIndexed: 1),
        ]
        // Seven days before the 12th is the 5th of September: the newest reading on or before
        // it is the 20th of August, at 60 percent.
        XCTAssertEqual(ProjectTrajectory.indexedMove(coverage, days: 7) ?? .nan, 20, accuracy: 0.0001)
        XCTAssertNil(ProjectTrajectory.indexedMove(coverage, days: 90), "the series does not reach back a quarter")
        XCTAssertNil(ProjectTrajectory.indexedMove([], days: 7))
    }

    // MARK: Make

    func testASiteWithoutProvidersHasNoVisitsSalesOrPlan() {
        let site = Site(id: "s", name: "S", origin: "https://s.test")
        let days = (1...56).map { HistoryReportDay(date: "2026-07-\(String(format: "%02d", min($0, 31)))", provisional: false, impressions: 10, clicks: 1, ctr: 0.1, position: 5) }
        let project = ProjectTrajectory.make(
            overview: SiteOverview(site: site, dashboard: nil, errorMessage: nil),
            series: days,
            revenue: RevenueReport(generatedAt: "", revenue: nil, windowDays: 28, currency: nil, days: [], current: .zero, previous: .zero, delta: .zero),
            targets: nil,
            coverage: [],
            period: .d28
        )
        XCTAssertEqual(project.clicks.current, 28)
        XCTAssertEqual(project.clicks.previous, 28)
        XCTAssertNil(project.visits, "no day carries visits")
        XCTAssertNil(project.sales, "the report names no provider")
        XCTAssertNil(project.plan, "no registry has landed")
        XCTAssertEqual(project.clicksRun.current.count, 28)
        XCTAssertEqual(project.clicksRun.previous.count, 28)
    }

    // MARK: Google AI

    /// Fourteen days of June, the last seven the period. Each day has 1,000 impressions, and
    /// `googleAi(n)` of them in Google AI, or none when it returns nil.
    private func project(googleAi: (Int) -> Double?) -> ProjectTrajectory {
        let days = (1...14).map { n in
            HistoryReportDay(
                date: String(format: "2026-06-%02d", n),
                provisional: false,
                impressions: 1_000,
                clicks: 100,
                ctr: 0.1,
                position: 5,
                googleAi: googleAi(n).map { GoogleAiDay(clicks: $0 / 10, impressions: $0) }
            )
        }
        return ProjectTrajectory.make(
            overview: SiteOverview(site: Site(id: "s", name: "S", origin: "https://s.test"), dashboard: nil, errorMessage: nil),
            series: days,
            revenue: nil,
            targets: nil,
            coverage: [],
            period: .d7
        )
    }

    func testGoogleAiSumsItsImpressionsOverThePeriodAndThePeriodBefore() {
        let project = self.project { Double($0 * 10) }
        XCTAssertEqual(project.googleAi, Growth(current: 770, previous: 280))
        XCTAssertEqual(project.growth(.googleAi), Growth(current: 770, previous: 280))
        XCTAssertEqual(project.run(.googleAi).current.map(\.value), [80, 90, 100, 110, 120, 130, 140])
        XCTAssertEqual(project.run(.googleAi).previous, [10, 20, 30, 40, 50, 60, 70])
        XCTAssertEqual(project.impressions.current, 7_000, "Google AI is part of the impressions, never added to them")
    }

    func testASiteWithNoGoogleAiDayHasNoGoogleAi() {
        let project = self.project { _ in nil }
        XCTAssertNil(project.googleAi)
        XCTAssertNil(project.growth(.googleAi))
    }

    /// Search Console's Google AI figures start mid-series: the period before has none, so
    /// there is a total but nothing to set it against, and no grey line along zero.
    func testGoogleAiThatOnlyJustStartedHasNoPeriodBefore() {
        let project = self.project { $0 > 7 ? 20 : nil }
        XCTAssertEqual(project.googleAi, Growth(current: 140, previous: nil))
        XCTAssertEqual(project.googleAiRun.current.map(\.value), [20, 20, 20, 20, 20, 20, 20])
        XCTAssertEqual(project.googleAiRun.previous, [])
    }

    private func target(_ path: String, phase: String, indexed: String?, impressions: Double, clicks: Double, keywords: Int) -> RegistryTarget {
        RegistryTarget(
            targetUrl: path,
            phase: phase,
            status: "active",
            window: TidyMetrics(impressions: impressions, clicks: clicks, ctr: 0, position: 10),
            indexed: indexed,
            keywords: (0..<keywords).map { RegistryKeyword(keyword: "k\($0)", cluster: "c", intent: "info") }
        )
    }
}

private extension RevenueTotals {
    static let zero = RevenueTotals(orders: 0, revenue: 0, net: 0)
}

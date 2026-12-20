import SwiftUI

/// The overview: how every project does, read from what is stored.
///
/// The page is built the way a project's dashboard is, and on the same frame: the strip
/// first, under it one chart running the pane's full width, and the projects under that.
/// The strip is also the switch, as on a project's dashboard: each figure with a run of days
/// can be lit, the one the reader lights is the one the chart draws, and the projects below
/// show that same source. Nothing here polls: the Realtime screen is where the sites
/// are watched, and this page is where they are compared.
///
/// The figures come from the same stores a project's dashboard reads, so the two never
/// disagree: the site's daily series once it is loaded, and until then the 28 days the
/// dashboard keeps on disk, which is what makes a warm launch land with numbers. The sales
/// come from the ranking store, loaded here the way a project's tab loads it.
struct OverviewScreen: View {
    let model: OverviewModel
    @Bindable var state: OverviewTabState
    let history: HistoryStore
    let rankings: RankingStore
    let favicons: FaviconStore
    let onOpenSite: (Site.ID) -> Void
    let onRefresh: () -> Void

    @Environment(\.isTabPreview) private var isPreview

    /// Nothing loaded yet and nothing to report: the body itself shows a spinner.
    private var isFirstLoad: Bool {
        model.sites.isEmpty && model.errorMessage == nil
    }

    private var siteIDs: [Site.ID] { model.sites.map(\.id) }

    /// What the loading task is keyed on: the sites, and the period the ranked lists are for.
    private struct LoadKey: Equatable {
        let siteIDs: [Site.ID]
        let period: Period
    }

    private var rows: [SiteGlance] {
        OverviewGlance.rows(overviews: model.overviews, series: history.series, period: state.period)
    }

    private var projects: [ProjectTrajectory] {
        model.overviews.map { overview in
            ProjectTrajectory.make(
                overview: overview,
                series: history.series[overview.id],
                revenue: rankings.revenue[RankingStore.KeywordsKey(siteID: overview.id, period: state.period)],
                targets: rankings.registry[overview.id],
                coverage: rankings.coverage[overview.id] ?? [],
                period: state.period
            )
        }
    }

    var body: some View {
        // The page frame every screen wears — see `PageFrame`.
        PageFrame {
            header
        } content: {
            content
        }
        // The series is what carries the visits and reaches back far enough to compare
        // six months with the six before; the ranked lists carry the sales. Loaded once per
        // session per site, cache first, the way a project's tab loads its own: a fetch, not
        // a poll. The site list and the period are the id, so a site added in Settings is
        // read without a relaunch, and a new period fetches the sales for it.
        .task(id: LoadKey(siteIDs: siteIDs, period: state.period)) {
            guard !isPreview, !siteIDs.isEmpty else { return }
            let period = state.period
            await withTaskGroup(of: Void.self) { group in
                for siteID in siteIDs {
                    group.addTask { await history.load(siteID) }
                    group.addTask { await rankings.load(siteID, period: period) }
                }
            }
        }
    }

    @ViewBuilder
    private var content: some View {
        if isFirstLoad {
            ProgressView("Loading sites…")
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else if let errorMessage = model.errorMessage, model.sites.isEmpty {
            ErrorView(message: errorMessage, retry: onRefresh)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else {
            let projects = projects
            let fleet = FleetTrajectory.make(projects)
            let source = drawn(fleet)
            VStack(alignment: .leading, spacing: 0) {
                FleetStrip(
                    fleet: fleet,
                    comparison: OverviewGlance.total(rows),
                    siteCount: rows.count,
                    drawn: source,
                    source: $state.source
                )
                .column()

                SourceChart(run: fleet.run(source), source: source, currency: fleet.currency)
                    .padding(.top, Page.stripInset)

                ProjectTiles(
                    projects: projects,
                    source: source,
                    icon: { favicons.image(for: $0) },
                    onOpen: onOpenSite
                )
                .column()
                .padding(.top, Page.blockInset)

                footer
                    .column()
                    .padding(.top, 24)
                    .padding(.bottom, Page.columnInset)
            }
            .padding(.top, Page.screenInset)
            .readingColumn()
        }
    }

    /// The source the page draws: the reader's choice, or the clicks when what they chose has
    /// nothing behind it. A fleet with no commerce provider has no sales to draw, and a
    /// choice made while a site had one must not leave the page blank after it is taken away.
    private func drawn(_ fleet: FleetTrajectory) -> OverviewSource {
        fleet.growth(state.source) == nil ? .clicks : state.source
    }

    /// One row, centred, like a project's header: the mark and the name; at the trailing edge
    /// the period, beside the refresh button. No live figure — nothing on this page moves on
    /// its own.
    private var header: some View {
        HStack(spacing: Page.titleSpacing) {
            PageTitle(symbol: ScreenRail.overviewSymbol, title: "Overview")

            Spacer()

            HStack(spacing: Page.controlSpacing) {
                WordSwitch(options: OverviewTabState.periods, selection: $state.period, label: \.label)
                    .accessibilityLabel("Period")
                    .disabled(isPreview)

                RefreshControl(busy: busy, action: onRefresh)
            }
        }
    }

    /// Whether anything on the page is still on its way: the dashboards, any site's series,
    /// or any site's ranked lists.
    private var busy: Bool {
        model.isRefreshing || !history.refreshing.isEmpty || !rankings.loading.isEmpty
    }

    /// What is wrong, when something is. How current the page is belongs to the tab bar,
    /// which says it once for every page — see `Freshness`.
    private var footer: some View {
        HStack {
            if let error = model.errorMessage ?? history.errors.values.first ?? rankings.errors.values.first {
                Text(error)
                    .foregroundStyle(Palette.coral)
                    .lineLimit(1)
            }
            Spacer()
        }
        .font(.callout)
        .foregroundStyle(.secondary)
    }
}

extension OverviewSource {
    /// The one colour this source wears everywhere in the app. The rate has none: it is not a
    /// source of its own but a relation between two, so it is drawn in the foreground colour
    /// rather than borrowing the meaning of blue or amber.
    var color: Color {
        switch self {
        case .clicks: Palette.blue
        case .impressions: Palette.amber
        case .ctr: Palette.text
        case .googleAi: Palette.violet
        case .visits: visitsColor
        case .sales: Palette.mint
        }
    }

    /// The dot that ties a figure in the strip to its line in the chart. A rate has no line of
    /// its own colour, so it has no dot.
    var dot: Color? {
        isRate ? nil : color
    }

    /// Whether the line is drawn over a fill. A count fills: the area under it is the clicks
    /// that were made. A rate does not accumulate — the area under 8% means nothing — so it
    /// is a line alone, which is also what keeps a white line from washing the page grey.
    var fills: Bool { !isRate }
}

// MARK: - Figures

/// How the Overview writes its numbers: whole counts, a rate in percent to one place, a
/// position to one place, and a move with its sign. One place for every cell, so a project's
/// tile and the strip above it say the same thing the same way.
enum GlanceFigure {
    static func count(_ value: Double) -> String {
        value.formatted(.number.precision(.fractionLength(0)))
    }

    static func rate(_ value: Double) -> String {
        value.formatted(.percent.precision(.fractionLength(1)))
    }

    /// A position of zero is no position: no impression put the site anywhere.
    static func position(_ value: Double) -> String {
        value > 0 ? value.formatted(.number.precision(.fractionLength(1))) : "—"
    }

    /// Mint when the move is the good way, coral otherwise. For a position, down is up.
    static func tint(_ delta: Double, lowerIsBetter: Bool = false) -> Color {
        (lowerIsBetter ? delta <= 0 : delta >= 0) ? Palette.mint : Palette.coral
    }

    /// A figure in the units of its source: percent for a rate, money for the sales, a count
    /// for the rest.
    static func figure(_ value: Double, source: OverviewSource, currency: String?) -> String {
        if source.isRate { return rate(value) }
        return source.isMoney ? Money.format(value, currency: currency) : count(value)
    }

    /// A move in the units of its source, with its sign in front. A rate moves in percentage
    /// points: from 8% to 9% is a point, not a ninth.
    static func move(_ growth: Growth, source: OverviewSource, currency: String?) -> String {
        if source.isRate {
            guard let points = Rate.points(growth) else { return "new" }
            return Trend.signed(points, fractionDigits: 1) + "pp"
        }
        guard let previous = growth.previous else { return "new" }
        let moved = growth.current - previous
        return source.isMoney
            ? Money.signed(moved, currency: currency)
            : Trend.signed(moved, fractionDigits: 0)
    }

    /// How a source's move is tinted: mint the good way, coral the other, nothing for a move
    /// too small to call. A rate is judged on its points, a count on its ratio.
    static func tint(_ growth: Growth, source: OverviewSource) -> Color? {
        if source.isRate {
            guard let points = Rate.points(growth) else { return nil }
            if points >= 0.1 { return Palette.mint }
            if points <= -0.1 { return Palette.coral }
            return nil
        }
        return GrowthReading.tint(growth)
    }
}

// MARK: - Reading a growth

/// What the screen says about a growth: the percentage and a colour. The bands are the
/// screen's: ten percent either way is the line between moving and standing still. One
/// colour with one meaning — mint up, coral down, nothing for flat or unknown.
enum GrowthReading {
    static let band = 0.1

    /// "+34%", or "new" for a count that came from nothing, or a dash for nothing at all.
    static func label(_ growth: Growth) -> String {
        if let ratio = growth.ratio { return Trend.signed(ratio * 100, fractionDigits: 0) + "%" }
        return growth.current > 0 ? "new" : "—"
    }

    static func tint(_ growth: Growth) -> Color? {
        guard let ratio = growth.ratio else { return nil }
        if ratio >= band { return Palette.mint }
        if ratio <= -band { return Palette.coral }
        return nil
    }
}

// MARK: - Strip

/// The fleet's numbers in one row, in the metric strip's place, and the page's switch.
///
/// Every figure with a run of days behind it is a `SourceChoice`: lighting one draws it in the
/// chart and on the project tiles. The position and the count of projects have no run that
/// adds up, and stay inert.
private struct FleetStrip: View {
    let fleet: FleetTrajectory
    let comparison: PeriodComparison
    let siteCount: Int
    let drawn: OverviewSource
    @Binding var source: OverviewSource

    var body: some View {
        HStack(alignment: .top, spacing: 0) {
            choice(.clicks)
            gap
            choice(.impressions)
            gap
            choice(.ctr)
            gap
            Metric(
                title: "Position",
                value: GlanceFigure.position(comparison.currentStats.position),
                change: comparison.positionDelta.map { Trend.signed($0, fractionDigits: 1) },
                tint: comparison.positionDelta.map { GlanceFigure.tint($0, lowerIsBetter: true) }
            )
            gap
            choice(.googleAi, absent: "No AI data")
            gap
            Rectangle()
                .fill(Palette.line)
                .frame(width: 1, height: 48)
            gap
            choice(.visits, absent: "No analytics")
            gap
            choice(.sales, absent: "No sales")
            gap
            Metric(title: "Projects", value: String(siteCount))
        }
        .animation(.snappy(duration: 0.2), value: drawn)
    }

    private func choice(_ choice: OverviewSource, absent: String? = nil) -> some View {
        SourceChoice(
            source: choice,
            growth: fleet.growth(choice),
            currency: fleet.currency,
            absent: absent,
            drawn: drawn,
            chosen: $source
        )
    }

    private var gap: some View {
        Spacer(minLength: 24)
    }
}

// MARK: - The projects

/// The projects under the chart, four to a row: each one the chosen source, so the row reads
/// as the chart broken up by project. A tile says no verdict — the percentage is the reading,
/// and a word beside it would only say the percentage again.
///
/// Laid out with stacks rather than a lazy grid, so a still of the page draws them: lazy
/// content in an `ImageRenderer` comes out empty, and the peek shows stills.
private struct ProjectTiles: View {
    let projects: [ProjectTrajectory]
    let source: OverviewSource
    let icon: (Site.ID) -> Image?
    let onOpen: (Site.ID) -> Void

    /// Four across at the column's width leaves a tile wide enough for a name and a figure.
    /// A fleet of two gets two wider tiles rather than two narrow ones and a gap.
    private var perRow: Int { max(1, min(4, projects.count)) }

    private var rows: [[ProjectTrajectory]] {
        stride(from: 0, to: projects.count, by: perRow).map {
            Array(projects[$0..<min($0 + perRow, projects.count)])
        }
    }

    var body: some View {
        VStack(spacing: 12) {
            ForEach(Array(rows.enumerated()), id: \.offset) { _, row in
                HStack(alignment: .top, spacing: 12) {
                    ForEach(row) { project in
                        // A real button, not a tap gesture: a click opens the project, the
                        // surface answers the pointer and the press, and the keyboard and
                        // VoiceOver reach it. It used to open on a double-click alone, which
                        // nothing on the tile announced.
                        Button { onOpen(project.id) } label: {
                            ProjectTile(project: project, source: source, icon: icon(project.id))
                        }
                        .clickableSurface(cornerRadius: 12, givesOnPress: true)
                    }
                    // A short last row keeps the tile width of a full one.
                    if row.count < perRow {
                        ForEach(0..<(perRow - row.count), id: \.self) { _ in
                            Color.clear.frame(maxWidth: .infinity)
                        }
                    }
                }
            }
        }
        .fixedSize(horizontal: false, vertical: true)
    }
}

/// One project, in the chosen source: its mark and name, the growth as a percentage in its
/// colour, the count that percentage came from, and the period against the period before as a
/// spark. A project without the source keeps its tile and says so, so the tiles stand in the
/// same places whichever source is drawn.
private struct ProjectTile: View {
    let project: ProjectTrajectory
    let source: OverviewSource
    let icon: Image?

    var body: some View {
        let growth = project.growth(source)
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Group {
                    if let icon {
                        icon.resizable().interpolation(.high).scaledToFit().clipShape(.rect(cornerRadius: 3))
                    } else {
                        Image(systemName: "globe").foregroundStyle(.secondary)
                    }
                }
                .frame(width: 14, height: 14)
                Text(project.site.name)
                    .font(.subheadline.weight(.semibold))
                    .lineLimit(1)
                if let error = project.errorMessage {
                    Image(systemName: "exclamationmark.triangle")
                        .foregroundStyle(Palette.coral)
                        .help(error)
                }
            }
            .help("Open \(project.site.name)")

            Text(headline(growth))
                .font(.system(size: 20, weight: .medium))
                .monospacedDigit()
                .foregroundStyle(growth.flatMap { GlanceFigure.tint($0, source: source) } ?? .primary)

            Text(line(growth))
                .font(.caption)
                .foregroundStyle(.secondary)
                .lineLimit(1)

            Spark(run: project.run(source), color: source.color, fromZero: !source.isRate, fills: source.fills)
                .frame(height: 30)
                .padding(.top, 2)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(14)
        .cardSurface(cornerRadius: 12)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }

    /// How the project moved: a rate in percentage points, a count as a percentage of what it
    /// was. A rate's percentage would be a percentage of a percentage.
    private func headline(_ growth: Growth?) -> String {
        guard let growth else { return "—" }
        return source.isRate ? GlanceFigure.move(growth, source: source, currency: nil) : GrowthReading.label(growth)
    }

    /// What the figure was measured on, or why there is none.
    private func line(_ growth: Growth?) -> String {
        guard let growth else {
            switch source {
            case .clicks, .impressions: return "No search data"
            case .ctr: return "Nothing shown in search"
            case .googleAi: return "No AI data"
            case .visits: return "No analytics provider"
            case .sales: return "No commerce provider"
            }
        }
        let now = GlanceFigure.figure(growth.current, source: source, currency: project.sales?.currency)
        let unit = source.unit.isEmpty ? "" : " \(source.unit)"
        guard let previous = growth.previous else { return now + unit }
        let was = GlanceFigure.figure(previous, source: source, currency: project.sales?.currency)
        return "\(now)\(unit), was \(was)"
    }
}

/// A run drawn small: the period as a line over a faint fill, the period before as a grey line
/// behind it. No axes and no hover — a spark is a shape, and the figure above it is the
/// number. Drawn as a path rather than with Charts, because a page can hold one per project.
struct Spark: View {
    let run: ComparisonRun
    let color: Color
    /// Whether the shape stands on a floor of zero. A rate wants its own range: a
    /// click-through rate between 8 and 9 percent drawn from nothing is a flat line.
    var fromZero = true
    /// Whether the line is drawn over a fill. See `OverviewSource.fills`.
    var fills = true

    var body: some View {
        GeometryReader { geometry in
            let size = geometry.size
            let now = run.current.map(\.value)
            let was = run.previous
            let top = max((now + was).max() ?? 0, 0.0001)
            let floor = fromZero ? 0 : ((now + was).min() ?? 0)
            ZStack {
                if was.count > 1 {
                    Self.line(was, in: size, top: top, floor: floor)
                        .stroke(Color.secondary.opacity(0.55), style: StrokeStyle(lineWidth: 1, lineJoin: .round))
                }
                if now.count > 1 {
                    if fills {
                        Self.area(now, in: size, top: top, floor: floor)
                            .fill(LinearGradient(colors: [color.opacity(0.18), color.opacity(0.01)], startPoint: .top, endPoint: .bottom))
                    }
                    Self.line(now, in: size, top: top, floor: floor)
                        .stroke(color, style: StrokeStyle(lineWidth: 1.4, lineJoin: .round))
                }
            }
        }
        .accessibilityHidden(true)
    }

    private static func points(_ values: [Double], in size: CGSize, top: Double, floor: Double) -> [CGPoint] {
        let step = values.count > 1 ? size.width / CGFloat(values.count - 1) : size.width
        let span = max(top - floor, 0.0001)
        return values.enumerated().map { index, value in
            CGPoint(
                x: CGFloat(index) * step,
                y: size.height - CGFloat((value - floor) / span) * (size.height - 1) - 0.5
            )
        }
    }

    private static func line(_ values: [Double], in size: CGSize, top: Double, floor: Double) -> Path {
        Path { path in path.addLines(points(values, in: size, top: top, floor: floor)) }
    }

    /// Built point by point: `addLines` starts a subpath of its own, which would close the
    /// fill from the last point straight back to the first and draw a wedge.
    private static func area(_ values: [Double], in size: CGSize, top: Double, floor: Double) -> Path {
        let marks = points(values, in: size, top: top, floor: floor)
        return Path { path in
            guard let first = marks.first, let last = marks.last else { return }
            path.move(to: CGPoint(x: first.x, y: size.height))
            for mark in marks {
                path.addLine(to: mark)
            }
            path.addLine(to: CGPoint(x: last.x, y: size.height))
            path.closeSubpath()
        }
    }
}

#Preview("Overview") {
    OverviewScreen(
        model: .preview,
        state: OverviewTabState(),
        history: HistoryStore(),
        rankings: RankingStore(),
        favicons: FaviconStore(),
        onOpenSite: { _ in },
        onRefresh: {}
    )
    .frame(width: 1100, height: 640)
}

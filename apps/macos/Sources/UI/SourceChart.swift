import Charts
import SwiftUI

// MARK: - A choosable figure

/// One figure of a metric strip that the chart under the strip can be drawn for, on the
/// Overview and on a site's dashboard alike.
///
/// The drawn one carries the headband, the style guide's mark for an active item, and the
/// others keep an empty slot for it so a figure that can be chosen looks choosable before it
/// is. A source with nothing behind it is shown with its reason and cannot be chosen: there
/// would be nothing to draw.
///
/// The band is an overlay and takes no room, so a strip of these stands exactly as tall as one
/// of plain figures — which is what keeps the chart under it on one line across the app.
struct SourceChoice: View {
    let source: OverviewSource
    /// Nil when there is nothing to draw.
    let growth: Growth?
    let currency: String?
    /// Why there is nothing to draw, under the dash.
    var absent: String? = nil
    /// What the chart draws: the choice, or the clicks when the choice has nothing behind it.
    let drawn: OverviewSource
    @Binding var chosen: OverviewSource

    @State private var isPointedAt = false

    var body: some View {
        let isActive = drawn == source
        Button {
            chosen = source
        } label: {
            Metric(
                title: source.label,
                value: growth.map { GlanceFigure.figure($0.current, source: source, currency: currency) } ?? "—",
                // The absolute move, as every other figure in a strip writes it; the
                // percentage belongs to the Overview's project tiles.
                change: growth.map { GlanceFigure.move($0, source: source, currency: currency) },
                tint: growth.flatMap { GlanceFigure.tint($0, source: source) },
                dot: source.dot,
                footnote: growth == nil ? absent : nil
            )
            // The band sits in the room between the strip and the chart.
            .overlay(alignment: .bottomLeading) {
                if growth != nil {
                    Headband()
                        .fill(isActive ? Palette.acid : (isPointedAt ? Palette.acid.opacity(0.5) : Palette.line))
                        .frame(width: 28, height: 3)
                        .offset(y: 9)
                }
            }
        }
        .buttonStyle(.plain)
        .disabled(growth == nil)
        .onHover { isPointedAt = $0 }
        .help(help)
        .accessibilityAddTraits(isActive ? .isSelected : [])
    }

    private var help: String {
        guard growth != nil else { return absent ?? "" }
        // The one figure readers add to the others, so the hover says it is already counted.
        if source == .googleAi {
            return "Draw Google AI in the chart: impressions in AI Overviews and AI Mode, already counted in Impressions"
        }
        return "Draw \(source.label.lowercased()) in the chart"
    }
}

// MARK: - The chart

/// A source's run as the pane's floor: the period as a line over a light fill, the period
/// before as a grey line behind it, one tick under each point, and the baseline as the only
/// rule. Drawn at the pane's full width with its end dates outside the plot, under the strip
/// of the Overview and of a site's dashboard — a chart in a card is an item on the page; a
/// chart without one is the page's ground.
///
/// An earlier run that is a stand-in (one total spread evenly over the days, which is all the
/// sales report keeps) is dashed, so it never reads as measured days.
struct SourceChart: View {
    let run: ComparisonRun
    let source: OverviewSource
    let currency: String?

    @Environment(\.isTabPreview) private var isPreview
    @State private var hovered: Int?

    var body: some View {
        if run.current.count >= 2 {
            VStack(spacing: 6) {
                plot
                    .frame(minHeight: Page.chartHeight.lowerBound, maxHeight: Page.chartHeight.upperBound)
                endLabels
            }
        } else {
            ContentUnavailableView(
                "Not enough data",
                systemImage: "chart.xyaxis.line",
                description: Text("The chart needs at least two days.")
            )
            .frame(minHeight: Page.chartHeight.lowerBound)
        }
    }

    /// The first and last point, at the two ends of the run. Set outside the chart so the plot
    /// can reach the pane's edges while the words keep the column inset.
    private var endLabels: some View {
        HStack {
            Text(run.current.first!.date, format: .dateTime.day().month(.abbreviated))
            Spacer()
            Text(run.current.last!.date, format: .dateTime.day().month(.abbreviated))
        }
        .font(.caption)
        .foregroundStyle(.secondary)
        .padding(.horizontal, Page.columnInset)
    }

    private var plot: some View {
        GeometryReader { geometry in
            let slot = geometry.size.width / CGFloat(max(run.current.count, 1))
            chart
                .contentShape(Rectangle())
                .onContinuousHover { phase in
                    guard !isPreview else { return }
                    switch phase {
                    case .active(let location):
                        hovered = min(max(Int(location.x / slot), 0), run.current.count - 1)
                    case .ended:
                        hovered = nil
                    }
                }
                // Always present and shown by opacity, never inserted: a label that came and
                // went under the pointer would take the hover with it. See `MinuteBars`.
                .overlay(alignment: .topLeading) {
                    let index = min(hovered ?? 0, run.current.count - 1)
                    let centre = slot * (CGFloat(index) + 0.5)
                    label(index)
                        .fixedSize()
                        .alignmentGuide(.leading) { label in
                            -min(max(centre - label.width / 2, Page.columnInset), max(geometry.size.width - label.width - Page.columnInset, 0))
                        }
                        .alignmentGuide(.top) { _ in -8 }
                        .opacity(hovered == nil ? 0 : 1)
                        .allowsHitTesting(false)
                }
        }
        .accessibilityHidden(true)
    }

    /// The point under the pointer: its day, what the line is at, and what the period before
    /// was on the same day. The numbers are the line's own — see `ComparisonRun`.
    private func label(_ index: Int) -> some View {
        HStack(spacing: 6) {
            Text(run.current[index].date.formatted(.dateTime.day().month(.abbreviated)))
                .foregroundStyle(.secondary)
            Text(figure(run.current[index].value))
                .fontWeight(.semibold)
            if index < run.previous.count {
                Text(run.previousIsAverage
                    ? "was \(figure(run.previous[index])) on average"
                    : "was \(figure(run.previous[index]))")
                    .foregroundStyle(.secondary)
            }
        }
        .font(.caption)
        .monospacedDigit()
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background(.regularMaterial, in: .rect(cornerRadius: 6))
        .overlay(RoundedRectangle(cornerRadius: 6).strokeBorder(.separator))
        .shadow(color: .black.opacity(0.25), radius: 6, y: 3)
    }

    /// A value in the label, in the units of its source.
    private func figure(_ value: Double) -> String {
        // The sales run is kept in the currency's major units, as the report's days are.
        source.isMoney
            ? Money.format(value * 100, currency: currency)
            : GlanceFigure.figure(value, source: source, currency: currency)
    }

    private var chart: some View {
        Chart {
            ForEach(Array(run.previous.enumerated()), id: \.offset) { index, value in
                LineMark(x: .value("Point", index), y: .value("Was", value), series: .value("Run", "was"))
                    .foregroundStyle(Color.secondary.opacity(0.6))
                    .lineStyle(StrokeStyle(lineWidth: 1.25, lineJoin: .round, dash: run.previousIsAverage ? [3, 3] : []))
            }
            .interpolationMethod(.monotone)

            ForEach(Array(run.current.enumerated()), id: \.offset) { index, point in
                if source.fills {
                    AreaMark(x: .value("Point", index), y: .value("Now", point.value), series: .value("Run", "now"))
                        .foregroundStyle(
                            LinearGradient(colors: [source.color.opacity(0.16), source.color.opacity(0)], startPoint: .top, endPoint: .bottom)
                        )
                }
                LineMark(x: .value("Point", index), y: .value("Now", point.value), series: .value("Run", "now"))
                    .foregroundStyle(source.color)
                    .lineStyle(StrokeStyle(lineWidth: 1.75, lineJoin: .round))
            }
            .interpolationMethod(.monotone)

            if let hovered, hovered < run.current.count {
                RuleMark(x: .value("Point", hovered))
                    .foregroundStyle(.secondary.opacity(0.6))
                    .lineStyle(StrokeStyle(lineWidth: 1, dash: [3, 3]))
                PointMark(x: .value("Point", hovered), y: .value("Now", run.current[hovered].value))
                    .foregroundStyle(source.color)
                    .symbolSize(70)
            }
        }
        // A rate keeps its own range: a click-through rate that moves between 8 and 9 percent
        // drawn from a floor of nothing is a flat line.
        .chartYScale(domain: .automatic(includesZero: !source.isRate))
        // The baseline is the only horizontal rule: a hairline at zero.
        .chartYAxis {
            AxisMarks(values: [0]) { _ in
                AxisGridLine(stroke: StrokeStyle(lineWidth: 1))
                    .foregroundStyle(Palette.line)
            }
        }
        // One dot under each point. The dates themselves are set outside the plot.
        .chartXAxis {
            AxisMarks(values: Array(0..<max(run.current.count, 1))) { _ in
                AxisTick(centered: false, length: 2, stroke: StrokeStyle(lineWidth: 2, lineCap: .round))
                    .foregroundStyle(Palette.line)
            }
        }
        // Room above the peaks for the label, and none on the sides: the plot is the pane.
        .chartPlotStyle { plot in plot.padding(.top, 8) }
    }
}

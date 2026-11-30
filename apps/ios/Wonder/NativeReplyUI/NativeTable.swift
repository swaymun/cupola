import Foundation
import SwiftUI

/// The reader's theme as a table needs it; the app fills it from its palette
/// (`WonderTheme.table`), the defaults are system colours.
struct NativeTableTheme: Equatable {
    /// The table's background and its pinned first column.
    var surface: Color = .secondary.opacity(0.08)
    var separator: Color = .secondary.opacity(0.35)
    var secondaryText: Color = .secondary
}

/// A table ready to draw: its cells, each column's width in ems and what
/// VoiceOver reads for each row, measured once when the text changes (for
/// a reply when its text changes). Markdown tables draw with `NativeTableView`.
struct NativeTable: Equatable, Sendable {
    struct Column: Equatable, Sendable {
        /// Wide enough for the longest word, and for the longest cell in
        /// three lines (with room for wrapping), within bounds.
        var minimum: Double
        /// The longest cell on one line, within bounds.
        var preferred: Double
    }
    let header: [AttributedString]
    let rows: [[AttributedString]]
    let columns: [Column]
    /// Cells that may run past three lines at the column's narrowest; a tap
    /// shows their whole text.
    let long: [[Bool]]
    /// One line per row with its column names: "Tool: Computer, Today: …".
    let spoken: [String]

    static let minimumWidth = 3.0, minimumCap = 9.0, preferredCap = 18.0
    static let lines = 3

    init(header: [AttributedString], rows: [[AttributedString]]) {
        let width = max(header.count, rows.map(\.count).max() ?? 0)
        func pad(_ row: [AttributedString]) -> [AttributedString] {
            (0..<width).map { $0 < row.count ? row[$0] : AttributedString() }
        }
        self.header = pad(header)
        self.rows = rows.map(pad)
        let names = self.header.map { String($0.characters) }
        let plain = self.rows.map { $0.map { String($0.characters) } }
        let columns = (0..<width).map { col -> Column in
            let cells = [names[col]] + plain.map { $0[col] }
            let word = cells.flatMap { $0.split(whereSeparator: \.isWhitespace) }.map { Self.ems($0) }.max() ?? 0
            let natural = cells.map { Self.ems($0[...]) }.max() ?? 0
            let minimum = min(Self.minimumCap, max(Self.minimumWidth, word + 0.6, natural / Double(Self.lines) * 1.15 + 0.5))
            return Column(minimum: minimum, preferred: min(Self.preferredCap, max(minimum, natural + 0.5)))
        }
        self.columns = columns
        long = plain.map { row in
            row.indices.map { Self.ems(row[$0][...]) > columns[$0].minimum * (Double(Self.lines) - 0.4) }
        }
        spoken = plain.map { row in
            row.indices.compactMap { col in
                row[col].isEmpty ? nil : names[col].isEmpty ? row[col] : names[col] + ": " + row[col]
            }.joined(separator: ", ")
        }
    }

    init(columns: [String], rows: [[String]]) {
        self.init(header: columns.map { AttributedString($0) }, rows: rows.map { $0.map { AttributedString($0) } })
    }

    /// An estimate of the text's width in ems for the system font: no font
    /// lookup, so it runs anywhere and costs one pass over the text.
    static func ems(_ text: Substring) -> Double {
        text.unicodeScalars.reduce(0) { total, scalar in
            switch scalar.value {
            case 0x20: total + 0.28
            case 0x41...0x5A, 0x6D, 0x77: total + 0.74
            case 0x21...0x7E: total + 0.58
            case 0x2E80...: total + 1
            default: total + 0.6
            }
        }
    }

    /// Column widths in points for the space offered: each column's preferred
    /// width when it fits, squeezed toward the minimums when not, and the
    /// minimums (the table then scrolls sideways) when even those don't fit.
    static func widths(_ columns: [Column], em: CGFloat, padding: CGFloat, available: CGFloat?) -> [CGFloat] {
        let minimum = columns.map { CGFloat($0.minimum) * em + padding * 2 }
        let preferred = columns.map { CGFloat($0.preferred) * em + padding * 2 }
        guard let available else { return minimum }
        let low = minimum.reduce(0, +), high = preferred.reduce(0, +)
        if available >= high { return preferred }
        if available <= low || high <= low { return minimum }
        let share = (available - low) / (high - low)
        return zip(minimum, preferred).map { $0 + ($1 - $0) * share }
    }
}

/// A grid with a header row: cells wrap to three lines (a tap on a longer one
/// shows all of it) and, when the columns can't fit, the table scrolls
/// sideways with its first column pinned. Plain stacks only, so it can sit
/// in the conversation's lazy stack.
struct NativeTableView: View {
    let table: NativeTable
    var theme = NativeTableTheme()
    var font: Font = .subheadline
    @ScaledMetric(relativeTo: .subheadline) private var em: CGFloat = 15
    @Environment(\.pixelLength) private var pixel
    static let padding: CGFloat = 8

    var body: some View {
        // The grid when its narrowest columns fit, otherwise the same grid
        // scrolling sideways: decided in one layout pass, so a row never
        // changes height after it appears.
        ViewThatFits(in: .horizontal) {
            grid(pinned: false)
            ScrollView(.horizontal) { grid(pinned: true) }
                .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
                .accessibilityIdentifier("native-table-scroll")
        }
        .background(theme.surface)
        .clipShape(RoundedRectangle(cornerRadius: 8))
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Table, \(table.rows.count) \(table.rows.count == 1 ? "row" : "rows")")
    }

    private func grid(pinned: Bool) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            row(table.header, long: nil, pinned: pinned)
                .accessibilityHidden(true)
            ForEach(table.rows.indices, id: \.self) { index in
                theme.separator.frame(height: pixel)
                row(table.rows[index], long: table.long[index], pinned: pinned)
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel(table.spoken[index])
            }
        }
    }

    /// The first cell comes last so it draws over the cells it is pinned above.
    private func row(_ cells: [AttributedString], long: [Bool]?, pinned: Bool) -> some View {
        NativeTableRowLayout(columns: table.columns, em: em, padding: Self.padding) {
            ForEach(Array(cells.indices.dropFirst()), id: \.self) { col in
                NativeTableCell(text: cells[col], long: long?[col] == true, header: long == nil, theme: theme, font: font)
            }
            if !cells.isEmpty {
                NativeTableCell(text: cells[0], long: long?[0] == true, header: long == nil, theme: theme, font: font)
                    .background(pinned ? theme.surface : .clear)
                    .overlay(alignment: .trailing) { if pinned { theme.separator.frame(width: pixel) } }
                    .visualEffect { content, proxy in
                        content.offset(x: pinned ? max(0, -proxy.frame(in: .scrollView(axis: .horizontal)).minX) : 0)
                    }
            }
        }
    }
}

private struct NativeTableCell: View {
    let text: AttributedString
    let long: Bool
    let header: Bool
    let theme: NativeTableTheme
    let font: Font
    @State private var showsAll = false

    var body: some View {
        if long {
            Button { showsAll = true } label: { label.contentShape(Rectangle()) }
                .buttonStyle(.plain)
                .popover(isPresented: $showsAll) {
                    ScrollView {
                        Text(text).font(font).textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading).padding()
                    }
                    .frame(idealWidth: 320, maxWidth: 420, maxHeight: 420)
                    .presentationCompactAdaptation(.popover)
                    .accessibilityIdentifier("native-table-cell-full")
                }
        } else {
            label.textSelection(.enabled)
        }
    }

    private var label: some View {
        Text(text)
            .font(header ? font.weight(.semibold) : font)
            .foregroundStyle(header ? theme.secondaryText : Color.primary)
            .lineLimit(header ? nil : NativeTable.lines)
            .padding(.horizontal, NativeTableView.padding)
            .padding(.vertical, 6)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }
}

/// One row: every cell gets its column's width (the same in every row, as
/// they share the offered width) and the row's tallest height. The last
/// subview is the first column.
struct NativeTableRowLayout: Layout {
    let columns: [NativeTable.Column]
    let em: CGFloat
    let padding: CGFloat

    private func column(_ index: Int, of count: Int) -> Int { index == count - 1 ? 0 : index + 1 }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let widths = NativeTable.widths(columns, em: em, padding: padding, available: proposal.width)
        guard subviews.count == widths.count else { return .zero }
        let height = subviews.indices.reduce(CGFloat(0)) { tallest, index in
            max(tallest, subviews[index].sizeThatFits(.init(width: widths[column(index, of: subviews.count)], height: nil)).height)
        }
        return CGSize(width: widths.reduce(0, +), height: height)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let widths = NativeTable.widths(columns, em: em, padding: padding, available: bounds.width)
        guard subviews.count == widths.count else { return }
        var starts: [CGFloat] = [], x = bounds.minX
        for width in widths { starts.append(x); x += width }
        for index in subviews.indices {
            let col = column(index, of: subviews.count)
            subviews[index].place(at: CGPoint(x: starts[col], y: bounds.minY), anchor: .topLeading,
                                  proposal: .init(width: widths[col], height: bounds.height))
        }
    }
}

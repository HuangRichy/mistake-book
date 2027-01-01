import ActivityKit
import SwiftUI
import WidgetKit

@main
struct CaptureLiveActivityBundle: WidgetBundle {
    var body: some Widget {
        CaptureLiveActivityWidget()
    }
}

struct CaptureLiveActivityWidget: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: CaptureActivityAttributes.self) { context in
            CaptureLockScreenBannerView(
                attributes: context.attributes,
                state: context.state
            )
            .activityBackgroundTint(Color(.systemBackground).opacity(0.92))
            .activitySystemActionForegroundColor(Color(red: 0.0, green: 0.40, blue: 0.80))
        } dynamicIsland: { context in
            DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    HStack(spacing: 6) {
                        Image(systemName: "doc.viewfinder")
                            .font(.system(size: 16, weight: .semibold))
                            .foregroundStyle(Color(red: 0.23, green: 0.51, blue: 0.96))
                        Text(context.attributes.title)
                            .font(.subheadline.weight(.semibold))
                            .lineLimit(1)
                    }
                }
                DynamicIslandExpandedRegion(.trailing) {
                    Text("\(context.state.completedPages)/\(max(context.state.totalPages, 1))")
                        .font(.subheadline.monospacedDigit().weight(.semibold))
                        .foregroundStyle(.secondary)
                }
                DynamicIslandExpandedRegion(.bottom) {
                    VStack(alignment: .leading, spacing: 6) {
                        ProgressView(value: clampedProgress(context.state.progress))
                            .tint(Color(red: 0.23, green: 0.51, blue: 0.96))
                        HStack {
                            Text(context.state.statusText)
                                .font(.caption)
                                .foregroundStyle(.secondary)
                                .lineLimit(1)
                            Spacer()
                            Text("\(Int((clampedProgress(context.state.progress) * 100).rounded()))%")
                                .font(.caption.monospacedDigit().weight(.medium))
                                .foregroundStyle(.primary)
                        }
                    }
                    .padding(.top, 2)
                }
            } compactLeading: {
                Image(systemName: "doc.viewfinder")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(Color(red: 0.23, green: 0.51, blue: 0.96))
            } compactTrailing: {
                Text("\(context.state.completedPages)/\(max(context.state.totalPages, 1))")
                    .font(.caption2.monospacedDigit().weight(.semibold))
                    .foregroundStyle(.primary)
            } minimal: {
                Gauge(value: clampedProgress(context.state.progress)) {
                    Image(systemName: "doc.viewfinder")
                        .font(.system(size: 10, weight: .semibold))
                }
                .gaugeStyle(.accessoryCircularCapacity)
                .tint(Color(red: 0.23, green: 0.51, blue: 0.96))
            }
        }
    }

    private func clampedProgress(_ value: Double) -> Double {
        min(max(value, 0.0), 1.0)
    }
}

private struct CaptureLockScreenBannerView: View {
    let attributes: CaptureActivityAttributes
    let state: CaptureActivityAttributes.ContentState

    private var clampedProgress: Double {
        min(max(state.progress, 0.0), 1.0)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .center, spacing: 10) {
                ZStack {
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .fill(Color(red: 0.0, green: 0.40, blue: 0.80).opacity(0.12))
                        .frame(width: 34, height: 34)
                    Image(systemName: "doc.viewfinder")
                        .font(.system(size: 16, weight: .semibold))
                        .foregroundStyle(Color(red: 0.0, green: 0.40, blue: 0.80))
                }

                VStack(alignment: .leading, spacing: 2) {
                    Text(attributes.title)
                        .font(.subheadline.weight(.semibold))
                        .lineLimit(1)
                    Text(state.statusText)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }

                Spacer(minLength: 8)

                VStack(alignment: .trailing, spacing: 2) {
                    Text("\(state.completedPages)/\(max(state.totalPages, 1)) 页")
                        .font(.subheadline.monospacedDigit().weight(.semibold))
                    Text("\(Int((clampedProgress * 100).rounded()))%")
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(.secondary)
                }
            }

            ProgressView(value: clampedProgress)
                .tint(Color(red: 0.0, green: 0.40, blue: 0.80))
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 14)
    }
}

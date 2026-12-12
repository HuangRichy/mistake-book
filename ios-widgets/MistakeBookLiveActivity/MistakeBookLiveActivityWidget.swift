import SwiftUI
import WidgetKit
#if canImport(ActivityKit)
import ActivityKit

@available(iOS 16.2, *)
private struct CaptureStatusPresentation {
    let isCompleted: Bool
    let isFailed: Bool
    let isStale: Bool
    let safeTotal: Int
    let safeCompleted: Int
    let progressValue: Double
    let tintColor: Color
    let statusSymbol: String
    let statusBadgeText: String
    let compactProgressText: String
    let lockScreenCountText: String
    let expandedCountText: String

    init(state: CaptureActivityAttributes.ContentState, isStale: Bool = false) {
        let completed = state.status == "completed"
        let failed = state.status == "failed"
        let staleMuted = isStale && !completed
        let total = max(1, state.totalPages)
        let done = min(max(0, state.completedPages), total)

        self.isCompleted = completed
        self.isFailed = failed
        self.isStale = staleMuted
        self.safeTotal = total
        self.safeCompleted = done
        self.progressValue = completed ? 1.0 : Double(done) / Double(total)

        let fallbackBadge: String
        let fallbackCompact: String
        if completed {
            self.tintColor = .green
            self.statusSymbol = "checkmark.circle.fill"
            fallbackBadge = "已完成"
            fallbackCompact = "\(state.recognizedCount)题"
        } else if staleMuted {
            self.tintColor = .secondary
            self.statusSymbol = "clock.badge.exclamationmark"
            fallbackBadge = failed ? "需处理" : "\(done)/\(total) 页"
            fallbackCompact = "\(done)/\(total)"
        } else if failed {
            self.tintColor = .orange
            self.statusSymbol = "exclamationmark.triangle.fill"
            fallbackBadge = "需处理"
            fallbackCompact = "\(done)/\(total)"
        } else {
            self.tintColor = .blue
            self.statusSymbol = "doc.text.viewfinder"
            fallbackBadge = "\(done)/\(total) 页"
            fallbackCompact = "\(done)/\(total)"
        }

        self.statusBadgeText = Self.nonEmpty(state.statusBadgeText) ?? fallbackBadge
        self.compactProgressText = Self.nonEmpty(state.compactProgressText) ?? fallbackCompact
        self.lockScreenCountText = Self.nonEmpty(state.lockScreenCountText) ?? "已识别 \(state.recognizedCount) 题"
        self.expandedCountText = Self.nonEmpty(state.expandedCountText) ?? "已识别 \(state.recognizedCount) 道错题"
    }

    private static func nonEmpty(_ value: String?) -> String? {
        guard let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines),
              !trimmed.isEmpty else {
            return nil
        }
        return trimmed
    }
}

/// 锁屏与刘海屏横幅实时活动卡片（深浅色模式自适应，全机型 iOS 16.2+ 可用）。
@available(iOS 16.2, *)
private struct CaptureLockScreenLiveActivityView: View {
    let context: ActivityViewContext<CaptureActivityAttributes>

    var body: some View {
        let model = CaptureStatusPresentation(state: context.state, isStale: context.isStale)

        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .center, spacing: 8) {
                Image(systemName: model.statusSymbol)
                    .font(.system(size: 16, weight: .semibold))
                    .foregroundStyle(model.tintColor)

                Text(context.attributes.title)
                    .font(.headline)
                    .foregroundStyle(model.isStale ? .secondary : .primary)
                    .lineLimit(1)

                Spacer(minLength: 8)

                HStack(spacing: 4) {
                    if model.isStale {
                        Image(systemName: "clock")
                            .font(.caption2.weight(.semibold))
                    }
                    Text(model.statusBadgeText)
                        .font(.caption.weight(.semibold).monospacedDigit())
                }
                .foregroundStyle(model.tintColor)
                .padding(.horizontal, 8)
                .padding(.vertical, 3)
                .background(model.tintColor.opacity(0.16), in: Capsule())
            }

            ProgressView(value: model.progressValue, total: 1.0)
                .progressViewStyle(.linear)
                .tint(model.tintColor)

            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(context.state.summaryText)
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)

                Spacer(minLength: 8)

                Text(model.lockScreenCountText)
                    .font(.caption.weight(.medium).monospacedDigit())
                    .foregroundStyle(.primary)
                    .lineLimit(1)
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 14)
        .widgetURL(URL(string: "mistakebook://capture"))
    }
}

@available(iOS 16.2, *)
struct MistakeBookLiveActivityWidget: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: CaptureActivityAttributes.self) { context in
            CaptureLockScreenLiveActivityView(context: context)
                .activitySystemActionForegroundColor(.primary)
        } dynamicIsland: { context in
            let model = CaptureStatusPresentation(state: context.state, isStale: context.isStale)
            let captureURL = URL(string: "mistakebook://capture")

            return DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    HStack(spacing: 6) {
                        Image(systemName: model.statusSymbol)
                            .font(.system(size: 16, weight: .semibold))
                            .foregroundStyle(model.tintColor)
                        Text(context.attributes.title)
                            .font(.subheadline.weight(.semibold))
                            .lineLimit(1)
                    }
                    .padding(.leading, 4)
                }

                DynamicIslandExpandedRegion(.trailing) {
                    HStack(spacing: 4) {
                        if model.isStale {
                            Image(systemName: "clock")
                                .font(.caption2.weight(.semibold))
                        }
                        Text(model.statusBadgeText)
                            .font(.caption.weight(.semibold).monospacedDigit())
                    }
                    .foregroundStyle(model.tintColor)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(model.tintColor.opacity(0.18), in: Capsule())
                    .padding(.trailing, 4)
                }

                DynamicIslandExpandedRegion(.bottom) {
                    VStack(alignment: .leading, spacing: 8) {
                        ProgressView(value: model.progressValue, total: 1.0)
                            .progressViewStyle(.linear)
                            .tint(model.tintColor)

                        HStack(alignment: .firstTextBaseline, spacing: 8) {
                            Text(context.state.summaryText)
                                .font(.caption)
                                .foregroundStyle(.secondary)
                                .lineLimit(1)

                            Spacer(minLength: 6)

                            Text(model.expandedCountText)
                                .font(.caption.weight(.semibold).monospacedDigit())
                                .foregroundStyle(.primary)
                                .lineLimit(1)
                        }
                    }
                    .padding(.horizontal, 4)
                    .padding(.top, 2)
                }
            } compactLeading: {
                Image(systemName: "book.pages.fill")
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(model.tintColor)
            } compactTrailing: {
                if model.isCompleted {
                    Image(systemName: "checkmark.circle.fill")
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(.green)
                } else {
                    Text(model.compactProgressText)
                        .font(.caption2.weight(.semibold).monospacedDigit())
                        .foregroundStyle(model.tintColor)
                }
            } minimal: {
                Image(systemName: model.statusSymbol)
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(model.tintColor)
            }
            .widgetURL(captureURL)
            .keylineTint(model.tintColor)
        }
    }
}

@available(iOS 16.2, *)
@main
struct MistakeBookLiveActivityBundle: WidgetBundle {
    var body: some Widget {
        MistakeBookLiveActivityWidget()
    }
}
#endif

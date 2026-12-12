import Foundation
import AVFoundation
import Capacitor

/// iOS 静默后台保活管理器：
/// - 使用 `AVAudioSession.Category.playback` + `.mixWithOthers` 混音模式循环播放极低功耗 1 秒静默 PCM 缓冲，
///   防止批量拍题切后台超过 30 秒被系统挂起 WKWebView 网络请求，同时绝不打断音乐 / 播客播放；
/// - 内置最长 10 分钟（600s）安全看门狗定时器，超时自动释放音频会话防止后台耗电；
/// - 监听 `AVAudioSession.interruptionNotification` 与路由变化，通话或系统中断结束后自动恢复混音保活。
@MainActor
final class BackgroundKeepAliveManager {
    static let shared = BackgroundKeepAliveManager()

    private static let maxAllowedDurationSec: TimeInterval = 600 // 10 分钟硬上限
    private static let defaultDurationSec: TimeInterval = 600

    private var audioPlayer: AVAudioPlayer?
    private var watchdogTask: Task<Void, Never>?
    private var interruptionObserver: NSObjectProtocol?
    private var routeChangeObserver: NSObjectProtocol?
    private var activeReason: String?
    private var isRunning = false
    private var activeCount: Int = 0

    var isActive: Bool {
        isRunning && activeCount > 0
    }

    private init() {}

    /// 生成 10 秒 8 kHz / 16-bit / 单声道全零静默 WAV（约 160 KB，零磁盘 I/O，减少循环边界唤醒）。
    private static func makeSilentWavData() -> Data {
        let sampleRate: UInt32 = 8_000
        let channels: UInt16 = 1
        let bitsPerSample: UInt16 = 16
        let byteRate: UInt32 = sampleRate * UInt32(channels) * UInt32(bitsPerSample / 8)
        let blockAlign: UInt16 = channels * (bitsPerSample / 8)
        let durationSeconds: UInt32 = 10
        let dataSize: UInt32 = byteRate * durationSeconds // 10 seconds of silence
        let riffSize: UInt32 = 36 + dataSize

        var data = Data(capacity: Int(44 + dataSize))
        func appendLE<T: FixedWidthInteger>(_ value: T) {
            var le = value.littleEndian
            withUnsafeBytes(of: &le) { data.append(contentsOf: $0) }
        }

        data.append(contentsOf: "RIFF".utf8)
        appendLE(riffSize)
        data.append(contentsOf: "WAVE".utf8)
        data.append(contentsOf: "fmt ".utf8)
        appendLE(UInt32(16))         // PCM chunk size
        appendLE(UInt16(1))          // AudioFormat = PCM
        appendLE(channels)
        appendLE(sampleRate)
        appendLE(byteRate)
        appendLE(blockAlign)
        appendLE(bitsPerSample)
        data.append(contentsOf: "data".utf8)
        appendLE(dataSize)
        data.append(Data(count: Int(dataSize)))
        return data
    }

    private func configureAudioSession() throws {
        let session = AVAudioSession.sharedInstance()
        try session.setCategory(.playback, mode: .default, options: [.mixWithOthers])
        try session.setActive(true, options: [])
    }

    private func ensureObserversRegistered() {
        let center = NotificationCenter.default
        if interruptionObserver == nil {
            interruptionObserver = center.addObserver(
                forName: AVAudioSession.interruptionNotification,
                object: nil,
                queue: .main
            ) { [weak self] notification in
                let typeRaw = notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt
                let optionsRaw = notification.userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt
                Task { @MainActor [weak self] in
                    self?.handleAudioInterruption(typeRaw: typeRaw, optionsRaw: optionsRaw)
                }
            }
        }
        if routeChangeObserver == nil {
            routeChangeObserver = center.addObserver(
                forName: AVAudioSession.routeChangeNotification,
                object: nil,
                queue: .main
            ) { [weak self] notification in
                let reasonRaw = notification.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt
                Task { @MainActor [weak self] in
                    self?.handleRouteChange(reasonRaw: reasonRaw)
                }
            }
        }
    }

    private func removeObservers() {
        let center = NotificationCenter.default
        if let obs = interruptionObserver {
            center.removeObserver(obs)
            interruptionObserver = nil
        }
        if let obs = routeChangeObserver {
            center.removeObserver(obs)
            routeChangeObserver = nil
        }
    }

    private func handleAudioInterruption(typeRaw: UInt?, optionsRaw: UInt?) {
        guard isRunning, let typeRaw, let type = AVAudioSession.InterruptionType(rawValue: typeRaw) else {
            return
        }
        switch type {
        case .began:
            audioPlayer?.pause()
        case .ended:
            // 仅当系统明确指示应恢复播放时才重新激活静默混音保活
            guard let optionsRaw else { return }
            let options = AVAudioSession.InterruptionOptions(rawValue: optionsRaw)
            if options.contains(.shouldResume) {
                resumePlaybackIfNeeded()
            }
        @unknown default:
            break
        }
    }

    private func handleRouteChange(reasonRaw: UInt?) {
        guard isRunning,
              let reasonRaw,
              let reason = AVAudioSession.RouteChangeReason(rawValue: reasonRaw) else {
            return
        }
        switch reason {
        case .oldDeviceUnavailable, .newDeviceAvailable:
            resumePlaybackIfNeeded()
        default:
            // 绝不在 .categoryChange / .override 等非设备插拔事件中强行重新激活 .playback
            break
        }
    }

    private func resumePlaybackIfNeeded() {
        guard isRunning else { return }
        do {
            try configureAudioSession()
            if let player = audioPlayer, !player.isPlaying {
                player.prepareToPlay()
                player.play()
            }
        } catch {
            // 音频会话激活失败时如实标记停止状态，避免静默保持 isRunning = true
            isRunning = false
        }
    }

    func start(reason: String, maxDurationSec: Double?) -> (active: Bool, maxDurationSec: Int) {
        let clampedSeconds = min(
            Self.maxAllowedDurationSec,
            max(10.0, maxDurationSec ?? Self.defaultDurationSec)
        )
        activeReason = reason

        do {
            try configureAudioSession()
            if audioPlayer == nil {
                let player = try AVAudioPlayer(data: Self.makeSilentWavData(), fileTypeHint: AVFileType.wav.rawValue)
                player.numberOfLoops = -1
                player.volume = 0.0
                player.prepareToPlay()
                audioPlayer = player
            }
            if let player = audioPlayer, !player.isPlaying {
                player.play()
            }
            activeCount += 1
            isRunning = true
            ensureObserversRegistered()

            // 重置安全看门狗定时器（最长 10 分钟），防止异常情况后台持续耗电
            watchdogTask?.cancel()
            let nanos = UInt64(clampedSeconds * 1_000_000_000)
            watchdogTask = Task { @MainActor [weak self] in
                try? await Task.sleep(nanoseconds: nanos)
                guard !Task.isCancelled else { return }
                self?.forceStop()
            }
            return (true, Int(clampedSeconds))
        } catch {
            if activeCount == 0 {
                forceStop()
            } else {
                isRunning = false
            }
            return (false, Int(clampedSeconds))
        }
    }

    func stop() {
        activeCount = max(0, activeCount - 1)
        if activeCount > 0 {
            return
        }
        forceStop()
    }

    func forceStop() {
        activeCount = 0
        watchdogTask?.cancel()
        watchdogTask = nil
        isRunning = false
        activeReason = nil
        removeObservers()

        if let player = audioPlayer {
            player.stop()
            audioPlayer = nil
        }
        try? AVAudioSession.sharedInstance().setActive(false, options: [.notifyOthersOnDeactivation])
    }
}

// MARK: - Capacitor Plugin Methods

extension NativeIOSKitPlugin {
    @objc public func startBackgroundKeepAlive(_ call: CAPPluginCall) {
        let reason = call.getString("reason") ?? "capture"
        let maxDuration = call.getDouble("maxDurationSec")
        Task { @MainActor in
            let result = BackgroundKeepAliveManager.shared.start(
                reason: reason,
                maxDurationSec: maxDuration
            )
            call.resolve([
                "active": result.active,
                "maxDurationSec": result.maxDurationSec
            ])
        }
    }

    @objc public func stopBackgroundKeepAlive(_ call: CAPPluginCall) {
        Task { @MainActor in
            BackgroundKeepAliveManager.shared.stop()
            call.resolve(["active": BackgroundKeepAliveManager.shared.isActive])
        }
    }
}

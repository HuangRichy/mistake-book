import AppKit
import Foundation

enum DesktopUpdaterError: LocalizedError {
    case hdiutilFailed(String)
    case mountPointMissing
    case appBundleNotFound
    case appBundleInvalid(String)
    case replaceFailed(String)

    var errorDescription: String? {
        switch self {
        case .hdiutilFailed(let msg):
            return "挂载更新镜像失败：\(msg)"
        case .mountPointMissing:
            return "无法解析更新镜像的挂载路径。"
        case .appBundleNotFound:
            return "更新镜像中未找到 MistakeBook Setup 应用包（.app）。"
        case .appBundleInvalid(let detail):
            return "更新应用包结构校验失败：\(detail)"
        case .replaceFailed(let detail):
            return "替换当前应用失败（已尝试回滚）：\(detail)"
        }
    }
}

enum DesktopUpdaterOutcome {
    case replacedAndRelaunching
    case openedDmgManually(message: String)
}

enum DesktopUpdaterHelper {
    private static let executableRelativePath = "Contents/MacOS/MistakeBookSetup"
    private static let infoPlistRelativePath = "Contents/Info.plist"

    /// Mounts a verified `.dmg`, checks bundle integrity, and either atomically replaces the
    /// running `.app` (if outside App Translocation on a writable volume) or opens the `.dmg`
    /// in Finder with clear user guidance.
    static func installFromVerifiedDmg(dmgURL: URL) throws -> DesktopUpdaterOutcome {
        let mountPoint = try attachDmg(at: dmgURL)
        var shouldDetachOnExit = true
        defer {
            if shouldDetachOnExit {
                detachDmg(mountPoint: mountPoint)
            }
        }

        let mountedAppURL = try findValidAppBundle(in: mountPoint)
        let currentBundleURL = Bundle.main.bundleURL

        guard canReplaceBundleInPlace(bundleURL: currentBundleURL) else {
            detachDmg(mountPoint: mountPoint)
            shouldDetachOnExit = false
            DispatchQueue.main.async {
                NSWorkspace.shared.open(dmgURL)
            }
            return .openedDmgManually(
                message: "当前应用位于只读磁盘映像、App Translocation 安全隔离目录或非 .app 运行环境中，已为您打开官方 DMG 镜像。请手动将应用拖入「应用程序」文件夹完成升级。"
            )
        }

        try replaceBundleAtomically(currentBundleURL: currentBundleURL, newBundleURL: mountedAppURL)

        detachDmg(mountPoint: mountPoint)
        shouldDetachOnExit = false

        spawnDetachedRelaunch(appPath: currentBundleURL.path)
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) {
            NSApp.terminate(nil)
        }
        return .replacedAndRelaunching
    }

    static func canReplaceBundleInPlace(bundleURL: URL) -> Bool {
        guard bundleURL.pathExtension.lowercased() == "app" else {
            return false
        }
        if bundleURL.path.contains("/AppTranslocation/") {
            return false
        }
        let parentURL = bundleURL.deletingLastPathComponent()
        if let vals = try? parentURL.resourceValues(forKeys: [.volumeIsReadOnlyKey]),
           vals.volumeIsReadOnly == true {
            return false
        }
        let fm = FileManager.default
        return fm.isWritableFile(atPath: parentURL.path) && fm.isWritableFile(atPath: bundleURL.path)
    }

    private static func attachDmg(at dmgURL: URL) throws -> URL {
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: "/usr/bin/hdiutil")
        proc.arguments = ["attach", "-nobrowse", "-readonly", "-plist", dmgURL.path]

        let stdoutPipe = Pipe()
        let stderrPipe = Pipe()
        proc.standardOutput = stdoutPipe
        proc.standardError = stderrPipe

        try proc.run()
        let stdoutData = stdoutPipe.fileHandleForReading.readDataToEndOfFile()
        let stderrData = stderrPipe.fileHandleForReading.readDataToEndOfFile()
        proc.waitUntilExit()

        guard proc.terminationStatus == 0 else {
            let errText = String(data: stderrData, encoding: .utf8)?
                .trimmingCharacters(in: .whitespacesAndNewlines) ?? "exit \(proc.terminationStatus)"
            throw DesktopUpdaterError.hdiutilFailed(errText)
        }

        guard let plist = try PropertyListSerialization.propertyList(
            from: stdoutData,
            options: [],
            format: nil
        ) as? [String: Any],
              let entities = plist["system-entities"] as? [[String: Any]] else {
            throw DesktopUpdaterError.mountPointMissing
        }

        for entity in entities {
            if let mountPath = entity["mount-point"] as? String, !mountPath.isEmpty {
                return URL(fileURLWithPath: mountPath, isDirectory: true)
            }
        }
        throw DesktopUpdaterError.mountPointMissing
    }

    private static func detachDmg(mountPoint: URL) {
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: "/usr/bin/hdiutil")
        proc.arguments = ["detach", mountPoint.path]
        proc.standardOutput = Pipe()
        proc.standardError = Pipe()
        try? proc.run()
        proc.waitUntilExit()

        if proc.terminationStatus != 0 {
            let forceProc = Process()
            forceProc.executableURL = URL(fileURLWithPath: "/usr/bin/hdiutil")
            forceProc.arguments = ["detach", "-force", mountPoint.path]
            forceProc.standardOutput = Pipe()
            forceProc.standardError = Pipe()
            try? forceProc.run()
            forceProc.waitUntilExit()
        }
    }

    private static func findValidAppBundle(in mountPoint: URL) throws -> URL {
        let fm = FileManager.default
        let resolvedMountPath = mountPoint.standardizedFileURL.resolvingSymlinksInPath().path
        let items = try fm.contentsOfDirectory(
            at: mountPoint,
            includingPropertiesForKeys: [.isDirectoryKey, .isSymbolicLinkKey],
            options: [.skipsHiddenFiles]
        )
        guard let appURL = items.first(where: { $0.pathExtension.lowercased() == "app" }) else {
            throw DesktopUpdaterError.appBundleNotFound
        }

        // Reject symlinked .app bundles to prevent DMG traversal / substitution attacks.
        try ensureNotSymlinkAndDirectory(at: appURL, label: "应用包 (.app)")
        let resolvedAppPath = appURL.standardizedFileURL.resolvingSymlinksInPath().path
        let mountPrefix = resolvedMountPath.hasSuffix("/") ? resolvedMountPath : resolvedMountPath + "/"
        guard resolvedAppPath.hasPrefix(mountPrefix) else {
            throw DesktopUpdaterError.appBundleInvalid("应用包路径超出镜像挂载目录")
        }

        let infoPlistURL = appURL.appendingPathComponent(infoPlistRelativePath)
        let executableURL = appURL.appendingPathComponent(executableRelativePath)
        guard fm.fileExists(atPath: infoPlistURL.path) else {
            throw DesktopUpdaterError.appBundleInvalid("缺少 Contents/Info.plist")
        }
        try ensureNotSymlinkFile(at: infoPlistURL, inside: resolvedAppPath, label: "Contents/Info.plist")
        guard fm.fileExists(atPath: executableURL.path) else {
            throw DesktopUpdaterError.appBundleInvalid("缺少 Contents/MacOS/MistakeBookSetup")
        }
        try ensureNotSymlinkFile(at: executableURL, inside: resolvedAppPath, label: "Contents/MacOS/MistakeBookSetup")

        // Verify CFBundleIdentifier matches the running app.
        let expectedBundleID: String = {
            if let currentID = Bundle.main.bundleIdentifier?.trimmingCharacters(in: .whitespacesAndNewlines),
               !currentID.isEmpty {
                return currentID
            }
            return "com.huangrichy.mistakebook.setup"
        }()
        let plistData = try Data(contentsOf: infoPlistURL)
        guard let plist = try PropertyListSerialization.propertyList(
            from: plistData,
            options: [],
            format: nil
        ) as? [String: Any],
              let candidateBundleID = (plist["CFBundleIdentifier"] as? String)?
                  .trimmingCharacters(in: .whitespacesAndNewlines),
              !candidateBundleID.isEmpty else {
            throw DesktopUpdaterError.appBundleInvalid("无法读取 Info.plist 中的 CFBundleIdentifier")
        }
        guard candidateBundleID == expectedBundleID else {
            throw DesktopUpdaterError.appBundleInvalid(
                "应用标识符不匹配（期望 \(expectedBundleID)，实际 \(candidateBundleID)）"
            )
        }

        // Verify bundle structural integrity & signature (compatible with ad-hoc signing; no TeamID requirement).
        try verifyCodesignIntegrity(appURL: appURL)
        return appURL
    }

    private static func ensureNotSymlinkAndDirectory(at url: URL, label: String) throws {
        let attrs = try FileManager.default.attributesOfItem(atPath: url.path)
        let fileType = attrs[.type] as? FileAttributeType
        guard fileType != .typeSymbolicLink else {
            throw DesktopUpdaterError.appBundleInvalid("\(label) 不能是符号链接")
        }
        guard fileType == .typeDirectory else {
            throw DesktopUpdaterError.appBundleInvalid("\(label) 不是有效目录")
        }
    }

    private static func ensureNotSymlinkFile(at url: URL, inside rootPath: String, label: String) throws {
        let attrs = try FileManager.default.attributesOfItem(atPath: url.path)
        let fileType = attrs[.type] as? FileAttributeType
        guard fileType != .typeSymbolicLink else {
            throw DesktopUpdaterError.appBundleInvalid("\(label) 不能是符号链接")
        }
        guard fileType == .typeRegular else {
            throw DesktopUpdaterError.appBundleInvalid("\(label) 不是有效普通文件")
        }
        let resolvedPath = url.standardizedFileURL.resolvingSymlinksInPath().path
        let rootPrefix = rootPath.hasSuffix("/") ? rootPath : rootPath + "/"
        guard resolvedPath.hasPrefix(rootPrefix) else {
            throw DesktopUpdaterError.appBundleInvalid("\(label) 路径超出应用包目录")
        }
    }

    private static func verifyCodesignIntegrity(appURL: URL) throws {
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: "/usr/bin/codesign")
        proc.arguments = ["--verify", "--deep", "--strict", appURL.path]
        let stderrPipe = Pipe()
        proc.standardOutput = Pipe()
        proc.standardError = stderrPipe
        try proc.run()
        let errData = stderrPipe.fileHandleForReading.readDataToEndOfFile()
        proc.waitUntilExit()
        guard proc.terminationStatus == 0 else {
            let errText = String(data: errData, encoding: .utf8)?
                .trimmingCharacters(in: .whitespacesAndNewlines) ?? "codesign exit \(proc.terminationStatus)"
            throw DesktopUpdaterError.appBundleInvalid("签名完整性校验未通过：\(errText)")
        }
    }

    private static func replaceBundleAtomically(currentBundleURL: URL, newBundleURL: URL) throws {
        let fm = FileManager.default
        let parentDir = currentBundleURL.deletingLastPathComponent()
        let token = UUID().uuidString
        let stagingDir = parentDir.appendingPathComponent(".MistakeBookSetup-staging-\(token)", isDirectory: true)
        let stagedAppURL = stagingDir.appendingPathComponent(currentBundleURL.lastPathComponent, isDirectory: true)
        let backupAppURL = parentDir.appendingPathComponent(".MistakeBookSetup-backup-\(token).app", isDirectory: true)

        try fm.createDirectory(at: stagingDir, withIntermediateDirectories: true)
        defer {
            try? fm.removeItem(at: stagingDir)
        }

        // Use ditto to preserve macOS bundle metadata, symlinks, xattrs, and code signatures.
        let copyProc = Process()
        copyProc.executableURL = URL(fileURLWithPath: "/usr/bin/ditto")
        copyProc.arguments = [newBundleURL.path, stagedAppURL.path]
        let copyErrPipe = Pipe()
        copyProc.standardError = copyErrPipe
        try copyProc.run()
        let copyErrData = copyErrPipe.fileHandleForReading.readDataToEndOfFile()
        copyProc.waitUntilExit()
        guard copyProc.terminationStatus == 0 else {
            let errText = String(data: copyErrData, encoding: .utf8)?
                .trimmingCharacters(in: .whitespacesAndNewlines) ?? "ditto failed"
            throw DesktopUpdaterError.replaceFailed(errText)
        }
        try ensureNotSymlinkAndDirectory(at: stagedAppURL, label: "暂存应用包 (.app)")

        do {
            try fm.moveItem(at: currentBundleURL, to: backupAppURL)
        } catch {
            throw DesktopUpdaterError.replaceFailed("备份当前应用失败：\(error.localizedDescription)")
        }

        do {
            try fm.moveItem(at: stagedAppURL, to: currentBundleURL)
            try? fm.removeItem(at: backupAppURL)
        } catch {
            // Roll back to the original bundle on swap failure.
            if fm.fileExists(atPath: backupAppURL.path), !fm.fileExists(atPath: currentBundleURL.path) {
                try? fm.moveItem(at: backupAppURL, to: currentBundleURL)
            }
            throw DesktopUpdaterError.replaceFailed("写入新版本失败：\(error.localizedDescription)")
        }
    }

    private static func spawnDetachedRelaunch(appPath: String) {
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: "/bin/sh")
        proc.arguments = ["-c", "sleep 0.6; open -n \"$1\"", "_", appPath]
        proc.standardInput = FileHandle.nullDevice
        proc.standardOutput = FileHandle.nullDevice
        proc.standardError = FileHandle.nullDevice
        try? proc.run()
    }
}

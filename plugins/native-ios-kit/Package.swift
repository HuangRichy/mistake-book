// swift-tools-version: 5.9
import Foundation
import PackageDescription

let packageDir = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
let signerXCFrameworkRelativePath = "ios/Frameworks/MistakeBookSigner.xcframework"
let hasSignerXCFramework = FileManager.default.fileExists(
    atPath: packageDir.appendingPathComponent(signerXCFrameworkRelativePath).path
)

var pluginDependencies: [Target.Dependency] = [
    .product(name: "Capacitor", package: "capacitor-swift-pm"),
    .product(name: "Cordova", package: "capacitor-swift-pm")
]

var pluginLinkerSettings: [LinkerSetting] = [
    .linkedFramework("Security"),
    .linkedFramework("AVFoundation"),
    .linkedFramework("UserNotifications"),
    .linkedFramework("UniformTypeIdentifiers"),
    .linkedFramework("PhotosUI")
]

var packageTargets: [Target] = []

if hasSignerXCFramework {
    packageTargets.append(
        .binaryTarget(
            name: "MistakeBookSigner",
            path: signerXCFrameworkRelativePath
        )
    )
    pluginDependencies.append("MistakeBookSigner")
    pluginLinkerSettings.append(contentsOf: [
        .linkedFramework("CoreFoundation"),
        .linkedLibrary("resolv")
    ])
}

var pluginSwiftSettings: [SwiftSetting] = []
if ProcessInfo.processInfo.environment["REQUIRE_RUST_SIGNER"] == "1" {
    pluginSwiftSettings.append(.define("REQUIRE_RUST_SIGNER"))
}

packageTargets.append(
    .target(
        name: "NativeIOSKitPlugin",
        dependencies: pluginDependencies,
        path: "ios/Sources/NativeIOSKitPlugin",
        swiftSettings: pluginSwiftSettings.isEmpty ? nil : pluginSwiftSettings,
        linkerSettings: pluginLinkerSettings
    )
)

let package = Package(
    name: "NativeIosKit",
    platforms: [.iOS(.v15)],
    products: [
        .library(
            name: "NativeIosKit",
            targets: ["NativeIOSKitPlugin"])
    ],
    dependencies: [
        .package(url: "https://github.com/ionic-team/capacitor-swift-pm.git", from: "8.0.0")
    ],
    targets: packageTargets
)

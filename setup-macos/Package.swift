// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "MistakeBookSetup",
    platforms: [
        .macOS(.v13)
    ],
    products: [
        .executable(name: "MistakeBookSetup", targets: ["MistakeBookSetup"])
    ],
    targets: [
        .target(
            name: "CSetupCore",
            path: "Sources/CSetupCore",
            publicHeadersPath: "include",
            linkerSettings: [
                .linkedLibrary("setup_core")
            ]
        ),
        .executableTarget(
            name: "MistakeBookSetup",
            dependencies: ["CSetupCore"],
            path: "Sources/MistakeBookSetup",
            linkerSettings: [
                .unsafeFlags([
                    "-L", "lib",
                    "-Xlinker", "-rpath", "-Xlinker", "@executable_path/../Frameworks",
                    "-Xlinker", "-rpath", "-Xlinker", "@loader_path/../Frameworks"
                ])
            ]
        )
    ]
)

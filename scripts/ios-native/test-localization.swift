import Foundation

@main
struct LocalizationResolutionTestRunner {
    static func main() {
        let cases: [(candidates: [String], expected: String)] = [
            (["zh-Hans-CN"], "zh-Hans"),
            (["zh-Hans-US"], "zh-Hans"),
            (["zh-Hans"], "zh-Hans"),
            (["zh-CN"], "zh-Hans"),
            (["zh-SG"], "zh-Hans"),
            (["zh-Hans-TW"], "zh-Hans"),
            (["zh-Hans-CN@calendar=gregorian"], "zh-Hans"),
            (["zh_Hans_CN"], "zh-Hans"),
            (["zh-Hant-HK"], "zh-HK"),
            (["zh-HK"], "zh-HK"),
            (["zh-MO"], "zh-HK"),
            (["zh-Hant-MO"], "zh-HK"),
            (["yue-Hant-HK"], "zh-HK"),
            (["zh-Hant-TW"], "zh-Hant"),
            (["zh-Hant"], "zh-Hant"),
            (["zh-TW"], "zh-Hant"),
            (["en-US"], "en"),
            (["ja-JP"], "en"),
            (["ja-JP", "zh-Hans-JP"], "zh-Hans"),
            (["fr-FR", "en-GB"], "en"),
            ([], "en")
        ]

        var failed = false
        for (candidates, expected) in cases {
            let actual = AppLocalization.resolveSystemLanguage(from: candidates)
            if actual != expected {
                fputs("FAIL: resolveSystemLanguage(\(candidates)) == \(actual), expected \(expected)\n", stderr)
                failed = true
            } else {
                print("PASS: \(candidates) -> \(actual)")
            }
        }

        // Verify case-exact .lproj/Localizable.strings directories in any directory arguments passed on CLI.
        let fm = FileManager.default
        let resourceDirs = Array(CommandLine.arguments.dropFirst())
        let expectedLocales = Set(cases.map(\.expected)).union(AppLocalization.supportedCodes)
        for dir in resourceDirs {
            let entries = (try? fm.contentsOfDirectory(atPath: dir)) ?? []
            for loc in expectedLocales.sorted() {
                let exactFolder = "\(loc).lproj"
                if !entries.contains(exactFolder) {
                    fputs("FAIL: \(dir) missing case-exact folder \(exactFolder) (found: \(entries.filter { $0.hasSuffix(".lproj") }.sorted()))\n", stderr)
                    failed = true
                    continue
                }
                let stringsPath = (dir as NSString).appendingPathComponent("\(exactFolder)/Localizable.strings")
                if !fm.fileExists(atPath: stringsPath) {
                    fputs("FAIL: missing \(stringsPath)\n", stderr)
                    failed = true
                } else {
                    print("PASS: verified case-exact \(stringsPath)")
                }
            }
        }

        if failed {
            exit(1)
        }
        print("ALL \(cases.count) LOCALIZATION RESOLUTION ASSERTIONS PASSED!")
    }
}

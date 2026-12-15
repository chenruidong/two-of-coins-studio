import Foundation

// A single translation catalog serves the web editor and native menus/dialogs.
enum StudioLanguage {
    static var current: String {
        if let value = UserDefaults.standard.string(forKey: "studio.uiLanguage"), ["en", "zh"].contains(value) { return value }
        return Locale.preferredLanguages.first?.hasPrefix("zh") == true ? "zh" : "en"
    }
    static var appName: String { current == "zh" ? "两块钱编辑室" : "Two Of Coins Studio" }
    static func set(_ value: String) throws {
        guard ["en", "zh"].contains(value) else { throw NSError(domain: "StudioLanguage", code: 1, userInfo: [NSLocalizedDescriptionKey: "Unsupported interface language."]) }
        UserDefaults.standard.set(value, forKey: "studio.uiLanguage")
    }
    private static let translations: [String: String] = {
        let candidates = [Bundle.main.resourceURL?.appendingPathComponent("web/zh.json"),
                          URL(fileURLWithPath: FileManager.default.currentDirectoryPath).appendingPathComponent("Resources/web/zh.json")].compactMap { $0 }
        for url in candidates {
            if let data = try? Data(contentsOf: url), let value = try? JSONSerialization.jsonObject(with: data) as? [String: String] { return value }
        }
        return [:]
    }()
    private struct Pattern { let regex: NSRegularExpression; let names: [String]; let value: String }
    private static let patterns: [Pattern] = {
        let token = try! NSRegularExpression(pattern: "\\{(\\w+)\\}")
        return translations.filter { $0.key.contains("{") }.sorted {
            let aLit = $0.key.replacingOccurrences(of: "\\{\\w+\\}", with: "", options: .regularExpression).count
            let bLit = $1.key.replacingOccurrences(of: "\\{\\w+\\}", with: "", options: .regularExpression).count
            return aLit != bLit ? aLit > bLit : $0.key < $1.key
        }.compactMap { key, value in
            let ns = key as NSString, matches = token.matches(in: key, range: NSRange(location: 0, length: ns.length))
            var expression = "^", offset = 0, names: [String] = []
            for match in matches {
                expression += NSRegularExpression.escapedPattern(for: ns.substring(with: NSRange(location: offset, length: match.range.location - offset))) + "(.*?)"
                names.append(ns.substring(with: match.range(at: 1))); offset = match.range.location + match.range.length
            }
            expression += NSRegularExpression.escapedPattern(for: ns.substring(from: offset)) + "$"
            guard let regex = try? NSRegularExpression(pattern: expression, options: [.dotMatchesLineSeparators]) else { return nil }
            return Pattern(regex: regex, names: names, value: value)
        }
    }()
    static func text(_ source: String) -> String {
        guard current == "zh" else { return source }
        if let value = translations[source] { return value }
        let ns = source as NSString
        for pattern in patterns {
            guard let match = pattern.regex.firstMatch(in: source, range: NSRange(location: 0, length: ns.length)) else { continue }
            var value = pattern.value
            for (index, name) in pattern.names.enumerated() {
                value = value.replacingOccurrences(of: "{\(name)}", with: ns.substring(with: match.range(at: index + 1)))
            }
            return value
        }
        return source
    }
}

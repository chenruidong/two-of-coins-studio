import Foundation

@main struct StudioLanguageTests {
    static func main() throws {
        let before = UserDefaults.standard.string(forKey: "studio.uiLanguage")
        defer { if let before { UserDefaults.standard.set(before, forKey: "studio.uiLanguage") } else { UserDefaults.standard.removeObject(forKey: "studio.uiLanguage") } }
        try StudioLanguage.set("zh")
        assert(StudioLanguage.appName == "两块钱编辑室")
        assert(StudioLanguage.text("Save Project…") == "保存项目…")
        assert(StudioLanguage.text("Made with ❤️ by Ruidong Chen\nfor Two of Coins Podcast") == "作者：陈睿东 (Mon1st)\n两块钱播客")
        assert(StudioLanguage.text("Downloading Tiny…") == "正在下载 Tiny…")
        assert(StudioLanguage.text("Transcribing locally… 45%") == "正在本机转录… 45%")
        assert(UserDefaults.standard.string(forKey: "studio.uiLanguage") == "zh")
        try StudioLanguage.set("en")
        assert(StudioLanguage.appName == "Two Of Coins Studio")
        assert(StudioLanguage.text("Save Project…") == "Save Project…")
        assert(StudioLanguage.text("Made with ❤️ by Ruidong Chen\nfor Two of Coins Podcast") == "Made with ❤️ by Ruidong Chen\nfor Two of Coins Podcast")
        var rejected = false
        do { try StudioLanguage.set("bad") } catch { rejected = true }
        assert(rejected && StudioLanguage.current == "en")
        print("PASS: native names, menus, parameterized messages, saved preference and language validation.")
    }
}

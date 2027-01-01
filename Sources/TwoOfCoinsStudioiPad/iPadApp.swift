import UIKit

@main
final class StudioiPadAppDelegate: UIResponder, UIApplicationDelegate {
    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
    ) -> Bool {
        CloudSyncManager.warmDeviceNameOnMainThread()
        return true
    }

    func application(
        _ application: UIApplication,
        configurationForConnecting connectingSceneSession: UISceneSession,
        options: UIScene.ConnectionOptions
    ) -> UISceneConfiguration {
        let config = UISceneConfiguration(name: "Default Configuration", sessionRole: connectingSceneSession.role)
        config.delegateClass = StudioiPadSceneDelegate.self
        return config
    }
}

final class StudioiPadSceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?
    private weak var rootController: StudioiPadViewController?

    func scene(
        _ scene: UIScene,
        willConnectTo session: UISceneSession,
        options connectionOptions: UIScene.ConnectionOptions
    ) {
        guard let windowScene = scene as? UIWindowScene else { return }
        CloudSyncManager.warmDeviceNameOnMainThread()
        let window = UIWindow(windowScene: windowScene)
        if UIDevice.current.userInterfaceIdiom == .phone {
            window.rootViewController = iPhoneCompanionViewController()
        } else {
            let controller = StudioiPadViewController()
            if let firstURL = connectionOptions.urlContexts.first?.url {
                controller.enqueueExternalURL(firstURL)
            }
            window.rootViewController = controller
            self.rootController = controller
        }
        window.backgroundColor = UIColor(red: 0.125, green: 0.133, blue: 0.141, alpha: 1)
        window.makeKeyAndVisible()
        self.window = window
    }

    func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
        guard let url = URLContexts.first?.url else { return }
        rootController?.handleExternalURL(url)
    }

    func sceneDidBecomeActive(_ scene: UIScene) {
        rootController?.handleSceneDidBecomeActive()
    }

    func sceneWillResignActive(_ scene: UIScene) {
        rootController?.handleSceneWillResignActive()
    }

    func sceneDidEnterBackground(_ scene: UIScene) {
        rootController?.handleSceneDidEnterBackground()
    }
}

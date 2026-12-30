import CoreLocation
import SwiftRs
import Tauri
import UIKit
import UserNotifications
import WebKit

struct DatedReminder: Decodable {
  let key: String
  /// ms since 1970
  let at: Double
  let title: String
  let body: String
  let rel: String
}

struct PlaceReminder: Decodable {
  let key: String
  let lat: Double
  let lon: Double
  let radius: Double
  let title: String
  let body: String
  let rel: String
}

class PlanArgs: Decodable {
  let dated: [DatedReminder]
  let places: [PlaceReminder]
}

class RequestArgs: Decodable {
  let kind: String
}

/// Hands the reminders over to iOS: the system watches the clock and the regions
/// (UNLocationNotificationTrigger needs only the "while using" permission) and
/// shows the notification while ListStar is not running.
class RemindersPlugin: Plugin, CLLocationManagerDelegate, UNUserNotificationCenterDelegate {
  /// iOS keeps at most 64 waiting notifications and 20 regions of an app.
  private static let maxPlaces = 20
  private static let maxDated = 44

  private let locationManager = CLLocationManager()
  private var permissionRequests: [Invoke] = []
  private var positionRequests: [Invoke] = []
  /// List of the tapped notification, until the UI asks for it.
  private var opened = ""

  override init() {
    super.init()
    locationManager.delegate = self
    // set before the launch is finished, so the tap that starts the app arrives too
    UNUserNotificationCenter.current().delegate = self
  }

  // MARK: commands

  @objc public func takeOpened(_ invoke: Invoke) {
    DispatchQueue.main.async {
      let rel = self.opened
      self.opened = ""
      invoke.resolve(["rel": rel])
    }
  }

  @objc public func apply(_ invoke: Invoke) throws {
    let plan = try invoke.parseArgs(PlanArgs.self)
    let center = UNUserNotificationCenter.current()
    center.removeAllPendingNotificationRequests()

    let now = Date()
    let dated = plan.dated
      .filter { $0.at / 1000 > now.timeIntervalSince1970 }
      .sorted { $0.at < $1.at }
      .prefix(Self.maxDated)
    for r in dated {
      let when = Calendar.current.dateComponents(
        [.year, .month, .day, .hour, .minute], from: Date(timeIntervalSince1970: r.at / 1000))
      let trigger = UNCalendarNotificationTrigger(dateMatching: when, repeats: false)
      add(center, key: r.key, title: r.title, body: r.body, rel: r.rel, trigger: trigger)
    }
    if locationState() == "granted" {
      for r in plan.places.prefix(Self.maxPlaces) {
        let region = CLCircularRegion(
          center: CLLocationCoordinate2D(latitude: r.lat, longitude: r.lon), radius: r.radius,
          identifier: r.key)
        region.notifyOnEntry = true
        region.notifyOnExit = false
        let trigger = UNLocationNotificationTrigger(region: region, repeats: true)
        add(center, key: r.key, title: r.title, body: r.body, rel: r.rel, trigger: trigger)
      }
    }
    invoke.resolve(["error": ""])
  }

  private func add(
    _ center: UNUserNotificationCenter, key: String, title: String, body: String, rel: String,
    trigger: UNNotificationTrigger
  ) {
    let content = UNMutableNotificationContent()
    content.title = title
    content.body = body
    content.sound = .default
    content.userInfo = ["rel": rel]
    center.add(UNNotificationRequest(identifier: key, content: content, trigger: trigger)) { error in
      if let error = error { Logger.error(error) }
    }
  }

  private func locationState() -> String {
    switch locationManager.authorizationStatus {
    case .notDetermined: return "prompt"
    case .authorizedAlways, .authorizedWhenInUse: return "granted"
    default: return "denied"
    }
  }

  @objc public func status(_ invoke: Invoke) {
    UNUserNotificationCenter.current().getNotificationSettings { settings in
      let notifications: String
      switch settings.authorizationStatus {
      case .notDetermined: notifications = "prompt"
      case .denied: notifications = "denied"
      default: notifications = "granted"
      }
      let services = CLLocationManager.locationServicesEnabled()
      DispatchQueue.main.async {
        let location = self.locationState()
        // no separate background permission is needed here
        invoke.resolve([
          "notifications": notifications, "location": location, "background": location,
          "services": services,
        ])
      }
    }
  }

  @objc public func request(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(RequestArgs.self)
    if args.kind == "notifications" {
      UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge]) { _, _ in
        self.status(invoke)
      }
      return
    }
    DispatchQueue.main.async {
      if self.locationManager.authorizationStatus == .notDetermined {
        self.permissionRequests.append(invoke)
        self.locationManager.requestWhenInUseAuthorization()
      } else {
        self.status(invoke)
      }
    }
  }

  @objc public func position(_ invoke: Invoke) {
    DispatchQueue.main.async {
      guard self.locationState() == "granted" else {
        invoke.reject("location: not allowed")
        return
      }
      self.positionRequests.append(invoke)
      self.locationManager.desiredAccuracy = kCLLocationAccuracyNearestTenMeters
      self.locationManager.requestLocation()
    }
  }

  @objc public func openSettings(_ invoke: Invoke) {
    DispatchQueue.main.async {
      if let url = URL(string: UIApplication.openSettingsURLString) {
        UIApplication.shared.open(url)
      }
      invoke.resolve()
    }
  }

  // MARK: location

  public func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
    guard manager.authorizationStatus != .notDetermined else { return }
    let requests = permissionRequests
    permissionRequests.removeAll()
    for r in requests { status(r) }
  }

  public func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
    guard let l = locations.last else { return }
    let requests = positionRequests
    positionRequests.removeAll()
    for r in requests {
      r.resolve(["lat": l.coordinate.latitude, "lon": l.coordinate.longitude, "accuracy": l.horizontalAccuracy])
    }
  }

  public func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {
    let requests = positionRequests
    positionRequests.removeAll()
    for r in requests { r.reject(error.localizedDescription) }
  }

  // MARK: notifications

  public func userNotificationCenter(
    _ center: UNUserNotificationCenter, willPresent notification: UNNotification,
    withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
  ) {
    completionHandler([.banner, .list, .sound])
  }

  public func userNotificationCenter(
    _ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
    withCompletionHandler completionHandler: @escaping () -> Void
  ) {
    let rel = response.notification.request.content.userInfo["rel"] as? String ?? ""
    DispatchQueue.main.async {
      self.opened = rel
      completionHandler()
    }
  }
}

@_cdecl("init_plugin_reminders")
public func initPlugin() -> Plugin {
  return RemindersPlugin()
}

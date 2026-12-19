import Foundation

// Pure decision logic for leaving and returning to Wi-Fi. No scanning, probing or
// joining here, so every case can be tested without a radio.

/// The physical Wi-Fi link and the route internet traffic takes, read separately:
/// a VPN replaces the route (utun…) while the Wi-Fi link and its router stay the same.
struct WiFiPath: Equatable, Sendable {
    let associated: Bool
    let router: String?   // the Wi-Fi interface's own router, not the VPN's
    let route: String?    // interface the internet route uses (en0, utun6, …)

    var wifiAddresses: Set<String> = []
    var nextHop: String? = nil
    var channel: Int? = nil
    var vpnServiceActive = false

    // An enabled split-tunnel service need not own the route to a given IP.
    static func activeVPN(in listing: String, status: Int32 = 0) -> Bool? {
        guard status == 0, !listing.isEmpty else { return nil }
        return listing.split(separator: "\n").contains { row in
            let line = row.trimmingCharacters(in: .whitespaces)
            return ["* (Connected)", "* (Connecting)", "* (Disconnecting)"].contains { line.hasPrefix($0) }
        }
    }

    /// Recognize the usual iOS tethering subnet. Read from the Wi-Fi router, so a VPN
    /// running over the phone still counts as being on the phone.
    var isPhone: Bool { associated && router?.hasPrefix("172.20.10.") == true }

    // A named candidate might be the failed link itself. This does not apply
    // when leaving the phone or when there is no association to retry.
    var networkName: String? = nil  // local only; part of the path equality checks
    var canTrySavedWiFi: Bool {
        !associated || isPhone || networkName?.isEmpty == false
    }

    var viaTunnel: Bool {
        guard let route else { return false }
        return ["utun", "ipsec", "ppp", "tun", "tap"].contains { route.hasPrefix($0) }
    }

    func canVerifyTrial(source: String?) -> Bool {
        guard associated, !isPhone, let source, !source.isEmpty else { return false }
        return wifiAddresses.contains(source)
    }

    var protectedByTunnel: Bool { associated && (viaTunnel || vpnServiceActive) }

    func mayDial(on latest: WiFiPath?, online: Bool, replacingPhone: Bool = false) -> Bool {
        (!online || (replacingPhone && isPhone)) && !protectedByTunnel && self == latest
    }

    /// `summary`: `ipconfig getsummary <wifi>`. `route`: `route -n get <address>`.
    /// An SSID line (value redacted without Location access) appears only while associated.
    static func parse(summary: String, route: String) -> WiFiPath {
        func field(_ text: String, _ key: String) -> String? {
            for line in text.split(separator: "\n") {
                let t = line.trimmingCharacters(in: .whitespaces)
                if t.hasPrefix(key + " :") || t.hasPrefix(key + ":") {
                    let v = t.dropFirst(key.count).drop { $0 == " " || $0 == ":" }
                    return v.isEmpty ? nil : String(v)
                }
            }
            return nil
        }
        return WiFiPath(associated: field(summary, "SSID") != nil,
                        router: field(summary, "Router"),
                        route: field(route, "interface"), nextHop: field(route, "gateway"))
    }
}

/// Outage evidence belongs to one route. Never send probes outside a VPN.
/// When Wi-Fi stays associated, failures on a tunnel cannot establish that the
/// physical link failed. A confirmed lost link still permits ordinary failover.
struct OutageGate {
    private(set) var failures = 0
    private var path: WiFiPath?
    var due: Bool { failures >= (path?.associated == false ? 2 : 4) }

    mutating func observe(before: WiFiPath?, after: WiFiPath?, online: Bool) {
        defer { path = after }
        guard !online, let after, before == after, !after.protectedByTunnel else {
            failures = 0
            return
        }
        failures = path == after ? failures + 1 : 1
    }
}

func discoveryCount(_ count: Int, incomplete: Bool) -> String {
    "Saved networks found: \(count)" + (incomplete ? " (partial search)" : "")
}

/// Both permissions are required. A blocked search is not an empty scan.
func discoveryBlock(servicesEnabled: Bool, authorized: Bool) -> String? {
    guard servicesEnabled else { return "Location Services is off. Maxbar can’t read Wi-Fi names" }
    guard authorized else { return "Maxbar needs Location access to read Wi-Fi names" }
    return nil
}

/// Channel and signal strength are shared by unrelated networks. Only the
/// association itself can identify which network to hold back after an outage.
func currentWiFiName(onPhone: Bool, associatedName: String?) -> String? {
    guard !onPhone, let associatedName, !associatedName.isEmpty else { return nil }
    return associatedName
}

/// An anonymous access point is not evidence that a specific saved network is nearby.
struct WiFiDiscovery {
    private(set) var seen: Set<String>
    let unnamed: Int
    private var unnamedDirected = false
    var hasUnnamed: Bool { unnamed > 0 || unnamedDirected }
    func namesUnavailable(matches: [String]) -> Bool {
        matches.isEmpty && hasUnnamed
    }

    // RED STUB: accepts and ignores the join-target inputs main does not have.
    private(set) var targets: [String: ScanHit] = [:]
    init(names: [String?]?, saved: [String] = [], scan: [ScanHit] = []) {
        let named = (names ?? []).compactMap { $0 }.filter { !$0.isEmpty }
        seen = Set(named)
        unnamed = (names?.count ?? 0) - named.count
    }
    mutating func remember(_ hit: ScanHit, as name: String) {}

    mutating func recordDirected(_ name: String?, requested: String) -> Bool {
        guard let name, !name.isEmpty else { unnamedDirected = true; return false }
        guard name == requested else { return false }
        seen.insert(name)
        return true
    }
}

/// The saved list, never a broadcast name, determines what can be joined.
func rememberedMatches(saved: [String], seen: Set<String>, preferred: String? = nil) -> [String] {
    var matches = saved.filter { seen.contains($0) }
    if let preferred, let index = matches.firstIndex(of: preferred), index != 0 {
        let first = matches.remove(at: index)
        matches.insert(first, at: 0)
    }
    return matches
}

// RED STUB (today's behaviour from main): one join attempt, 10 min bench for every
// failure, no join targets. Exists only so the new checks can be shown failing.
let kWiFiCooldownSeconds = 600.0
let kWiFiCooldownMaxSeconds = 7200.0
let kWiFiRefusedCooldownSeconds = 45.0
let kJoinRetryPauseSeconds = 4.0
struct JoinOutcome: Equatable, Sendable {
    let error: String?
    let tries: Int
    var superseded = false
    var transient: Bool { error.map(isTransientJoinError) ?? false }
}
func isTransientJoinError(_ text: String) -> Bool { false }
func joinRetryingTransient(attempts: Int = 3, attempt: () -> String?, pause: () -> Void,
                           stillWanted: () -> Bool) -> JoinOutcome {
    JoinOutcome(error: attempt(), tries: 1)
}
extension WiFiPath {
    func mayRetryJoin(on latest: WiFiPath?) -> Bool { false }
}
func benchSeconds(failures: Int, transientJoin: Bool) -> TimeInterval {
    min(kWiFiCooldownSeconds * pow(2, Double(failures - 1)), kWiFiCooldownMaxSeconds)
}
struct ScanHit: Equatable, Sendable {
    let name: String?
    let rssi: Int
    let index: Int
}

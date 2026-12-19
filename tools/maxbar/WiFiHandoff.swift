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
    /// Join targets by saved name: the strongest scanned result per saved name
    /// (index into the scan), or nothing when the name was only looked up.
    private(set) var targets: [String: ScanHit] = [:]
    var hasUnnamed: Bool { unnamed > 0 || unnamedDirected }
    func namesUnavailable(matches: [String]) -> Bool {
        matches.isEmpty && hasUnnamed
    }

    init(names: [String?]?, saved: [String] = [], scan: [ScanHit] = []) {
        let named = (names ?? []).compactMap { $0 }.filter { !$0.isEmpty }
        seen = Set(named)
        unnamed = (names?.count ?? 0) - named.count
        for hit in scan where hit.name.map(saved.contains) == true { keep(hit, as: hit.name ?? "") }
    }

    /// A directed scan confirmed this network is the saved name it was asked for.
    /// A full-scan hit stands: it carries a real signal reading.
    mutating func remember(_ hit: ScanHit, as name: String) {
        guard targets[name] == nil else { return }
        targets[name] = hit
    }

    private mutating func keep(_ hit: ScanHit, as name: String) {
        if let kept = targets[name], kept.rssi >= hit.rssi { return }
        targets[name] = hit
    }

    mutating func recordDirected(_ name: String?, requested: String) -> Bool {
        guard let name, !name.isEmpty else { unnamedDirected = true; return false }
        guard name == requested else { return false }
        seen.insert(name)
        return true
    }
}

/// One network a scan returned, in the form the pure logic can compare. `index`
/// points at the scan result the join uses (CoreWLAN joins by the scanned object).
struct ScanHit: Equatable, Sendable {
    let name: String?
    let rssi: Int
    let index: Int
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


let kWiFiCooldownSeconds = 600.0        // a Wi-Fi with no internet sits out 10 min, doubling
let kWiFiCooldownMaxSeconds = 7200.0    // per repeat failure, capped at 2 h (car Wi-Fi etc.)
/// How long a saved network sits out after macOS refused to join it for now.
/// Under one look-back interval (kPollSeconds * kHotspotLookbackChecks ≈ 60 s), so the
/// next look finds it eligible instead of "cooling down".
let kWiFiRefusedCooldownSeconds = 45.0
let kJoinRetryPauseSeconds = 4.0        // between tries of one join (phone or saved Wi-Fi)

/// CoreWLAN error codes for which waiting a few seconds and asking again is
/// reasonable. networksetup prints them as "Error: <code> ... tmpErr".
enum CWJoinError: Int {
    case invalidParameter = -3900   // a scan result the daemon no longer holds; a fresh scan fixes it
    case timeout = -3905            // the association did not finish in time
}

/// networksetup's wording when macOS can't take a join yet: the network dropped out
/// of the scan cache, or the Wi-Fi daemon answered with one of the codes above.
/// Joins report errors as "Error: <code>" (see joinErrorText), by either route.
/// The phone join keeps its own rule (transientPhoneJoinError), unchanged.
func isTransientJoinError(_ text: String) -> Bool {
    if text.contains("Could not find network") { return true }
    guard let range = text.range(of: "Error: -") else { return false }
    let digits = text[range.upperBound...].prefix { $0.isNumber }
    return Int("-" + digits).flatMap(CWJoinError.init(rawValue:)) != nil
}

/// The phone join's rule, as it has always been: only these two answers are retried.
func transientPhoneJoinError(_ text: String) -> Bool {
    text.contains("Could not find network") || text.contains("-3900")
}

/// One error text for both join routes, so the retry logic and the log read the same.
func joinErrorText(_ code: Int, _ message: String) -> String {
    "Error: \(code)  \(message)"
}

/// One join, tried again after a pause when macOS refused it for a transient reason.
/// `error` nil = joined; `tries` counts calls to `attempt`.
struct JoinOutcome: Equatable, Sendable {
    let error: String?
    let tries: Int
    /// The join was stopped because the Mac moved to another link before the next try.
    var superseded = false
    var transient: Bool { error.map(isTransientJoinError) ?? false }
}

/// `stillWanted` is asked after each pause: false stops before the next try, so a
/// newer choice (a manual join, another network) is never overridden.
func joinRetryingTransient(attempts: Int = 3, attempt: () -> String?, pause: () -> Void,
                           stillWanted: () -> Bool) -> JoinOutcome {
    var error: String?
    var tries = 0
    while tries < attempts {
        tries += 1
        error = attempt()
        guard let err = error, isTransientJoinError(err), tries < attempts else { break }
        // Asked before and after the pause: a manual join must not wait out a pause first.
        guard stillWanted() else { return JoinOutcome(error: err, tries: tries, superseded: true) }
        pause()
        guard stillWanted() else { return JoinOutcome(error: err, tries: tries, superseded: true) }
    }
    return JoinOutcome(error: error, tries: tries)
}

extension WiFiPath {
    /// Between tries: carry on from the link the search started on, or from no link
    /// (a failed join can drop it). Any other link is a newer choice; leave it alone.
    func mayRetryJoin(on latest: WiFiPath?) -> Bool {
        guard let latest else { return false }
        return latest == self || !latest.associated
    }
}

/// How long a saved network sits out after it failed. Refused for now (transient
/// join error): under one look-back interval, so the next look tries again. Joined
/// without internet, or refused for any other reason: 10 min. Either doubles per
/// repeat, capped at 2 h.
func benchSeconds(failures: Int, transientJoin: Bool) -> TimeInterval {
    let base = transientJoin ? kWiFiRefusedCooldownSeconds : kWiFiCooldownSeconds
    return min(base * pow(2, Double(max(failures, 1) - 1)), kWiFiCooldownMaxSeconds)
}

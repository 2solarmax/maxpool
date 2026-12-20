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

    init(names: [String?]?) {
        let named = (names ?? []).compactMap { $0 }.filter { !$0.isEmpty }
        seen = Set(named)
        unnamed = (names?.count ?? 0) - named.count
    }

    mutating func recordDirected(_ name: String?, requested: String) -> Bool {
        guard let name, !name.isEmpty else { unnamedDirected = true; return false }
        guard name == requested else { return false }
        seen.insert(name)
        return true
    }
}

/// How a saved network authenticates, reduced to what decides whether an access point
/// with its name may be it (CWNetworkProfile.security, mapped in Maxbar.swift).
enum SavedWiFiAuth: Equatable, Sendable {
    case open       // no password
    case owe        // Enhanced Open: encrypted, no password
    case secured    // any password or enterprise type
    case unknown    // could not be read
}

/// What a scanned access point offers (CWNetwork.supportsSecurity, read in Maxbar.swift).
struct OfferedWiFiAuth: Equatable, Sendable {
    var open = false
    var owe = false
    var secured = false   // any password or enterprise type
}

/// Whether a scanned access point may be the saved network of the same name, judged by
/// security: a saved network is known by its name and its kind of protection, and an
/// access point that offers a weaker kind is a different network however strong its
/// signal. An open twin of a saved secured network must never be joined automatically
/// (with no password asked for, nothing else would stop it). The type need not match
/// exactly: macOS stores a WPA2/WPA3 network under one type while its access points
/// list several, and a secured access point still needs the saved password, which an
/// impostor does not have. Unknown: not trusted. A rejected access point is not joined
/// directly; the try goes on by name, where macOS applies its own saved-profile rules.
func accessPointMatchesSaved(_ saved: SavedWiFiAuth, offers: OfferedWiFiAuth) -> Bool {
    switch saved {
    case .unknown: return false
    case .open: return offers.open && !offers.secured
    case .owe: return offers.owe
    case .secured: return offers.secured && !offers.open && !offers.owe
    }
}

/// Whether the Wi-Fi link the Mac is on now may count as the saved network of that name:
/// the same rule as for an access point, applied to the security the link uses. A link
/// with the name but weaker security (an open look-alike macOS joined) is not Maxbar's
/// join, so it never starts a trial or clears a bench for the saved network.
func currentLinkMatchesSaved(_ saved: SavedWiFiAuth, linkSecurity: OfferedWiFiAuth) -> Bool {
    accessPointMatchesSaved(saved, offers: linkSecurity)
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


let kPollSeconds = 15.0                 // watchdog timer
let kHotspotLookbackChecks = 4          // on the phone: look for remembered Wi-Fi every ~60s
let kWiFiCooldownSeconds = 600.0        // a Wi-Fi with no internet sits out 10 min, doubling
let kWiFiCooldownMaxSeconds = 7200.0    // per repeat failure, capped at 2 h (car Wi-Fi etc.)
/// How long a saved network sits out after macOS refused to join it for now: at most
/// the gap between two looks while on the phone, so the next look finds the network
/// eligible instead of "cooling down". The looks fall kHotspotLookbackChecks polls
/// apart and the cooldown is dropped at the start of a poll, so the gap to respect
/// is one poll less. Pinned by a check against those two constants.
let kWiFiRefusedCooldownSeconds = 45.0
let kJoinRetryPauseSeconds = 4.0        // between tries of one join (phone or saved Wi-Fi)

/// CoreWLAN error codes a saved-network join treats specially.
/// networksetup prints them as "Error: <code> ... tmpErr".
enum CWJoinError: Int {
    /// The Wi-Fi daemon no longer holds the scan result it was handed. A fresh scan
    /// and another try fix it; resending the same object would not.
    case invalidParameter = -3900
    /// The association was still running when the caller gave up: it may complete by
    /// itself, so the link is watched instead of being judged failed.
    case timeout = -3905
}

/// The separator between the two answers when the direct route failed and the same
/// try went on by name (joinWiFi in Maxbar.swift).
let kByNameAnswer = " | by name: "

/// The answer that decides what happens next: the last route's. When the direct route
/// failed and the try went on by name, that answer is the verdict; the direct one is
/// kept in the full text only for the log. Split at the first separator: the direct
/// part never holds one, while networksetup's answer holds the network's name, which can.
func joinVerdict(_ text: String) -> Substring {
    guard let range = text.range(of: kByNameAnswer) else { return Substring(text) }
    return text[range.upperBound...]
}

/// The code of an answer's error line: "Error: <code>" at the start of a line, taken
/// from the last such line, with the digits read to the first other character. nil
/// when there is none.
/// - A line must start with it: a saved network's name is part of networksetup's
///   text ("Failed to join network <name>."), and a name that happens to contain
///   "Error: -3905" must not read as an error code.
/// - The last one: networksetup prints its code on the line after the name, so a
///   name that holds a line break and an "Error:" line still comes before the real one.
func joinErrorCode<S: StringProtocol>(_ text: S) -> Int? {
    var found: Int?
    for line in text.split(separator: "\n", omittingEmptySubsequences: false) {
        guard line.hasPrefix("Error: -") else { continue }
        let digits = String(line.dropFirst("Error: -".count).prefix { $0.isNumber })
        if let code = Int("-" + digits), !digits.isEmpty { found = code }
    }
    return found
}

/// networksetup's answer when the network is not in its scan cache.
let kJoinNotFound = "Could not find network"

/// A saved-network join is worth another try when macOS answered "invalid
/// parameter" (each retry rescans and joins a fresh result) or networksetup could
/// not find the network in its cache. A timeout (-3905) is not retried: the
/// association may still be completing, and another join would cut across it.
/// Only the last route's answer counts (joinVerdict).
func isTransientJoinError(_ text: String) -> Bool {
    let text = joinVerdict(text)
    if joinErrorCode(text) == CWJoinError.invalidParameter.rawValue { return true }
    // networksetup's whole answer is then "Could not find network <name>.". Its other
    // answers start "Failed to join network <name>.", and a name can hold the phrase,
    // so only the start of the answer counts.
    return text.hasPrefix(kJoinNotFound)
}

/// The phone join's rule, as it has always been: only these two answers are retried.
func transientPhoneJoinError(_ text: String) -> Bool {
    text.contains("Could not find network") || text.contains("-3900")
}

/// One error text for both join routes, so the retry logic and the log read the same.
/// Always one line: joinErrorCode reads the code from the start of a line.
func joinErrorText(_ code: Int, _ message: String) -> String {
    "Error: \(code)  " + message.split(separator: "\n", omittingEmptySubsequences: false).joined(separator: " ")
}

/// CoreWLAN answered that the association timed out (-3905), so the switch may still
/// complete and the join goes to the trial instead of being judged failed. A direct
/// timeout never goes on by name, so the answer that carries it is the direct one.
/// networksetup killed at its own limit ("join timed out") is not this: the code
/// keeps its old handling.
func timedOutJoin(_ text: String) -> Bool {
    joinErrorCode(joinVerdict(text)) == CWJoinError.timeout.rawValue
}

/// One join, tried again after a pause when macOS refused it for a transient reason.
/// `error` nil = joined; `tries` counts calls to `attempt`.
struct JoinOutcome: Equatable, Sendable {
    let error: String?
    let tries: Int
    var transient: Bool { error.map(isTransientJoinError) ?? false }
}

/// Why a join was not tried again. `.joined` means the Mac ended up on the target
/// by another route (macOS finishing a slow association, or its own auto-join).
enum JoinStop: Equatable, Sendable {
    case joined
    case notWanted          // cancelled, or the user's selection changed
    case movedAway          // the Mac is on a different associated link
    case linkUnreadable     // the link could not be read just now
}

/// `attempt` is called up to `attempts` times. After a transient refusal, and only
/// while more tries remain, `stillWanted` is asked before and after the pause: any
/// answer but nil stops the join, so a newer choice (a manual join, another network)
/// is never overridden and never waits out a pause first.
func joinRetryingTransient(attempts: Int = 3, attempt: () -> String?, pause: () -> Void,
                           stillWanted: () -> JoinStop?) -> (outcome: JoinOutcome, stop: JoinStop?) {
    var error: String?
    var tries = 0
    while tries < attempts {
        tries += 1
        error = attempt()
        guard let err = error, isTransientJoinError(err), tries < attempts else { break }
        if let stop = stillWanted() { return (JoinOutcome(error: err, tries: tries), stop) }
        pause()
        if let stop = stillWanted() { return (JoinOutcome(error: err, tries: tries), stop) }
    }
    return (JoinOutcome(error: error, tries: tries), nil)
}

extension WiFiPath {
    /// Whether a join started on this link may be tried again, given the link now.
    /// nil = carry on: same link, or no link (a failed join can drop it). Any other
    /// associated link is a newer choice. An unreadable link is its own answer and is
    /// never read as "moved".
    func retryStop(on latest: WiFiPath?) -> JoinStop? {
        guard let latest else { return .linkUnreadable }
        if self == latest || !latest.associated { return nil }
        return .movedAway
    }
}

/// How long a saved network sits out after it failed. Refused for now (transient
/// join error): at most one look gap, so the next look tries again. Joined without
/// internet, or refused for any other reason: 10 min. Either doubles per repeat,
/// capped at 2 h.
func benchSeconds(failures: Int, transientJoin: Bool) -> TimeInterval {
    let base = transientJoin ? kWiFiRefusedCooldownSeconds : kWiFiCooldownSeconds
    return min(base * pow(2, Double(max(failures, 1) - 1)), kWiFiCooldownMaxSeconds)
}

/// The pause length for the log, in the unit that reads right: minutes from two
/// minutes up, seconds below (a 45 s pause must not print as "0 min").
func benchDurationText(_ secs: TimeInterval) -> String {
    secs >= 120 ? "\(Int(secs / 60)) min" : "\(Int(secs)) s"
}

/// How a saved network last failed. The two kinds keep separate counts because
/// they mean different things: refusals are macOS being busy and must not lengthen
/// the bench of a network that later joins but has no internet, and a run of
/// refusals must not erase the backoff such a network has built up.
enum WiFiBenchKind: String, Sendable {
    case refused      // macOS refused the join for now
    case failed       // joined but no internet, or refused for any other reason
}

/// The bench state of every saved network: when each may be tried again and how
/// often each kind has repeated. A pass resets both counts of its network; neither
/// count touches the other.
struct WiFiBenches: Sendable {
    private(set) var until: [String: Date] = [:]
    private var failures: [WiFiBenchKind: [String: Int]] = [:]

    /// The date a benched network becomes eligible, nil when it is not benched or
    /// its bench has run out by `now`.
    func benched(_ ssid: String, now: Date) -> Date? {
        until[ssid].flatMap { $0 > now ? $0 : nil }
    }

    /// The networks still sitting out a bench at `now`: only those whose bench has
    /// not run out, whether or not the expiry sweep has removed the rest.
    func benchedNames(now: Date) -> Set<String> {
        Set(until.filter { $0.value > now }.keys)
    }

    /// How long a network sits out when it fails now, and the new repeat count.
    func pause(_ ssid: String, kind: WiFiBenchKind) -> (seconds: TimeInterval, repeats: Int) {
        let n = (failures[kind]?[ssid] ?? 0) + 1
        return (benchSeconds(failures: n, transientJoin: kind == .refused), n)
    }

    mutating func bench(_ ssid: String, kind: WiFiBenchKind, now: Date) -> TimeInterval {
        let (seconds, n) = pause(ssid, kind: kind)
        failures[kind, default: [:]][ssid] = n
        until[ssid] = now + seconds
        return seconds
    }

    /// A join went through: refusals start over. A no-internet count stands until the
    /// network passes its trial.
    mutating func forgetRefusals(_ ssid: String) {
        failures[.refused]?[ssid] = nil
    }

    /// End a bench early and forget both counts (the network works again, or the
    /// lid opened).
    mutating func clear(_ ssid: String) {
        until[ssid] = nil
        failures[.refused]?[ssid] = nil
        failures[.failed]?[ssid] = nil
    }

    /// Forget every expired bench; counts stay, so a network that keeps failing
    /// after a bench runs out still backs off.
    mutating func expire(now: Date) {
        until = until.filter { $0.value > now }
    }

    /// The repeat count of one kind, for checks.
    func repeats(_ ssid: String, kind: WiFiBenchKind) -> Int {
        failures[kind]?[ssid] ?? 0
    }
}

/// What the poll should do with a Wi-Fi it has just joined, or is still switching to.
enum TrialVerdict: Equatable, Sendable {
    case watching       // keep watching; nothing to decide yet
    case passed         // internet over the Wi-Fi: it is trusted
    case refused        // a timed-out join never reached the Wi-Fi: it was refused for now
    case fellToPhone    // after a join that went through, a phone answers instead of the Wi-Fi
    case noInternet     // the Wi-Fi was reached and the trial ran out with no internet
}

/// Decide about a Wi-Fi under trial: joined by Maxbar, or a join that timed out and may
/// still complete. `reached` says whether the Mac is on the Wi-Fi now.
/// - A timed-out join gets the whole trial before any verdict but a pass: until then the
///   association may still be finishing, on any link the Mac is on meanwhile.
/// - A timed-out join that did not reach the Wi-Fi is a refusal wherever the Mac is
///   (still on the phone it started from, or with no link at all): short pause, the
///   network was never joined, so it is not "no internet".
/// - A join that went through and ends on a phone means the Wi-Fi led back to the phone.
func trialDecision(reached: Bool, online: Bool, elapsed: TimeInterval, trialSeconds: TimeInterval,
                   fromTimeout: Bool) -> TrialVerdict {
    if online && reached { return .passed }
    if fromTimeout && elapsed < trialSeconds { return .watching }
    if !reached { return fromTimeout ? .refused : .fellToPhone }
    return elapsed >= trialSeconds ? .noInternet : .watching
}

/// Whether the Mac is on the Wi-Fi under trial. After a join that went through, being off
/// the phone is enough (as before: the name can be unreadable). After a join that timed
/// out, the Mac must be associated to that very network with the saved kind of security
/// (`onSavedNetwork`): any other link, an open look-alike with the name, or no link means
/// the switch has not happened.
func trialReached(fromTimeout: Bool, onPhone: Bool, associated: Bool, currentName: String?, target: String,
                  onSavedNetwork: Bool) -> Bool {
    guard fromTimeout else { return !onPhone }
    return associated && !onPhone && currentName == target && onSavedNetwork
}

/// A poll that could not judge anything (route changed during the probe, VPN holding)
/// restarts the trial clock of a Wi-Fi whose link is still worth judging: one Maxbar
/// did join. A timed-out join that has not reached the Wi-Fi has no such link, and
/// pushing its clock forward would defer its verdict for as long as those polls last.
func trialClockMayRestart(fromTimeout: Bool) -> Bool { !fromTimeout }

/// Tries per look at one saved network: three while macOS has not refused it yet, one
/// once it has. A refused try can knock the Mac off the phone (on the Mac this was
/// measured on, 1 of 7 failed joins from the phone was followed by lost internet within
/// 90 s), so repeated looks at a network macOS keeps refusing must not each make three.
func joinTries(priorRefusals: Int) -> Int {
    priorRefusals == 0 ? 3 : 1
}

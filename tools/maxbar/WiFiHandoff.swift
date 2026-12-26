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
    var phoneName: String? = nil   // a phone link's own name (networkName stays nil there, so no phone is benched)

    /// Equal links: the phone's own name is left out, so a name read that flickers on a phone
    /// link never discards a poll or resets an outage count; only the trial reads it.
    static func == (a: WiFiPath, b: WiFiPath) -> Bool {
        a.associated == b.associated && a.router == b.router && a.route == b.route
            && a.wifiAddresses == b.wifiAddresses && a.nextHop == b.nextHop && a.channel == b.channel
            && a.vpnServiceActive == b.vpnServiceActive && a.networkName == b.networkName
    }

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
        guard !protectedByTunnel, self == latest else { return false }
        // Polls tolerate a missing phone name, but replacing an online phone needs positive identity.
        if replacingPhone { return isPhone && phoneName != nil && phoneName == latest?.phoneName }
        return !online && phoneName == latest?.phoneName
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

/// One web check, read from curl's output: the page, then the HTTP status, then the address
/// the request left from (missing when it never connected).
struct WebCheck: Equatable, Sendable {
    let passed: Bool     // the expected page
    let answered: Bool   // a page, the expected one or not
    let localAddress: String?

    /// `expecting`: text the page must contain; nil for a check that must answer 204, no content.
    init(exit: Int32, output: String, expecting: String?) {
        var lines = output.components(separatedBy: "\n")
        func isStatus(_ line: String?) -> Bool { line.map { $0.count == 3 && Int($0) != nil } ?? false }
        localAddress = isStatus(lines.last) ? nil : lines.popLast()
        let status = isStatus(lines.last) ? lines.removeLast() : "000"
        answered = status != "000"
        passed = exit == 0 && (expecting.map { lines.joined(separator: "\n").contains($0) } ?? (status == "204"))
    }
}

/// Results handed from background work to one waiting reader. Every access holds the lock.
private final class Finished<T: Sendable>: @unchecked Sendable {
    private let lock = NSLock(), ready = DispatchSemaphore(value: 0)
    private var items: [T] = []
    func add(_ item: T) { lock.withLock { items.append(item) }; ready.signal() }
    func next() -> T { ready.wait(); return lock.withLock { items.removeFirst() } }
}

/// Run all of `work` at once and return the results in the order they finish, up to the first
/// that satisfies `enough`. The rest finish on their own.
func race<T: Sendable>(_ work: [@Sendable () -> T], until enough: (T) -> Bool) -> [T] {
    let finished = Finished<T>()
    for job in work { DispatchQueue.global(qos: .userInitiated).async { finished.add(job()) } }
    var results: [T] = []
    for _ in work {
        results.append(finished.next())
        if enough(results[results.count - 1]) { break }
    }
    return results
}

/// curl options for each way a page is asked for: the ordinary way and, when the Mac's own route
/// is this Wi-Fi with no tunnel, also tied to the Wi-Fi port. Never under a VPN, or when that
/// cannot be told: a tied request would leave outside it.
func probeWays(path: WiFiPath?, wifiDevice: String) -> [[String]] {
    guard let path, path.associated, !path.protectedByTunnel, path.route == wifiDevice else { return [[]] }
    return [[], ["--interface", "if!" + wifiDevice]]
}

/// Outage evidence belongs to one route. Never send probes outside a VPN.
/// When Wi-Fi stays associated, failures on a tunnel cannot establish that the
/// physical link failed. A confirmed lost link still permits ordinary failover.
struct OutageGate {
    private(set) var failures = 0
    private var unanswered = 0   // those of them that were not `slow`
    private var path: WiFiPath?
    var due: Bool {
        func checks(slow: Bool) -> Int { outageChecks(associated: path?.associated, onPhone: path?.isPhone, slow: slow) }
        return unanswered >= checks(slow: false) || failures >= checks(slow: true)
    }

    mutating func observe(before: WiFiPath?, after: WiFiPath?, online: Bool, slow: Bool = false) {
        defer { path = after }
        guard !online, let after, before == after, !after.protectedByTunnel else {
            failures = 0; unanswered = 0
            return
        }
        if path != after { failures = 0; unanswered = 0 }
        failures += 1
        if !slow { unanswered += 1 }
    }
}

/// Failed checks before Maxbar acts on an outage (OutageGate.due). No link: two. The phone: four,
/// as before. A Wi-Fi that stays connected: eight (twice what it was: 2 to 4 min, as a failing
/// check itself takes up to 13 s); on 2026-12-21 four moved the Mac from a home Wi-Fi to a phone
/// that had no internet either. `slow` checks, where the internet still answered a ping, do not
/// count towards the eight, only towards 24 in all (6 to 12 min): a loaded Mac keeps its Wi-Fi,
/// and a Wi-Fi that really serves no pages is still left.
func outageChecks(associated: Bool?, onPhone: Bool?, slow: Bool = false) -> Int {
    guard associated == true else { return 2 }
    if onPhone == true { return 4 }
    return slow ? 24 : 8
}

/// The Mac went from a phone with no internet to a Wi-Fi: that phone is not dialed from it
/// before `until`, 10 minutes later (phoneHeldOff).
struct PhoneHold: Equatable, Sendable {
    /// That Wi-Fi, and any a search joined since. All of them: a join that timed out may leave
    /// the Mac where it was.
    private(set) var wifis: Set<String>
    let until: Date

    init(wifi: String, since: Date) {
        wifis = [wifi]
        until = since.addingTimeInterval(kWiFiCooldownSeconds)
    }

    mutating func follow(to wifi: String) { wifis.insert(wifi) }
}

/// Whether a search from this link may try a saved Wi-Fi that is paused only for having no
/// internet: the Mac is on the configured phone, proven by its own name (a phone link's name is
/// read only with Location access, and path equality ignores it), with no internet of its own
/// that anyone chose. The caller also requires that Maxbar dialed it from a failed Wi-Fi and that it
/// has not worked since. Never for a phone chosen by hand, with Auto-join off, or while a manual
/// join runs: that phone stays until the user leaves it.
func deadPhoneRetry(path: WiFiPath?, hotspot: String,
                    handJoined: Bool = false, autoJoin: Bool = true, manualJoining: Bool = false) -> Bool {
    guard autoJoin, !manualJoining, !handJoined, let path, path.isPhone,
          !hotspot.isEmpty, path.phoneName == hotspot else { return false }
    return true
}

extension WiFiBenches {
    /// Whether a paused `ssid` may be tried now from a phone with no internet: its pause is for
    /// having no internet, and the phone is no better. A pause for any other reason (macOS
    /// refused or failed the join, or it led to another network) is waited out.
    func retryableFromDeadPhone(_ ssid: String, now: Date) -> Bool {
        benched(ssid, now: now) != nil && (heldUntil[ssid] ?? .distantPast) <= now
    }
}

/// Whether the phone stays undialed from the Wi-Fi Maxbar went back to: on that Wi-Fi only
/// (proven by name), while it has no internet, until the hold ends. The phone had no internet
/// either, so the Mac does not move between two dead links; after that the phone is tried again.
func phoneHeldOff(_ hold: PhoneHold?, online: Bool, path: WiFiPath?, now: Date) -> Bool {
    guard let hold, hold.until > now, !online, let path, !path.isPhone,
          let name = path.networkName, hold.wifis.contains(name) else { return false }
    return true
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

/// Set both names of an associated path from the interface's name: the network name off the
/// phone (nil on it, so no phone is benched), and the phone's own name on a phone link (only
/// the trial reads it, to tell the configured hotspot from another phone). wifiPath() calls this.
func applyLinkNames(_ path: inout WiFiPath, associatedName: String?) {
    path.networkName = currentWiFiName(onPhone: path.isPhone, associatedName: associatedName)
    path.phoneName = path.isPhone && associatedName?.isEmpty == false ? associatedName : nil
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

/// Every security type CoreWLAN knows (CoreWLANTypes.h, CWSecurity), as plain values so
/// the mappings below can be checked without a radio. Read from a saved profile or a
/// scan result in Maxbar.swift.
enum WiFiSecurityKind: Equatable, Sendable, CaseIterable {
    case open                    // kCWSecurityNone
    case wep                     // kCWSecurityWEP
    case wpaPersonal             // kCWSecurityWPAPersonal
    case wpaPersonalMixed        // kCWSecurityWPAPersonalMixed
    case wpa2Personal            // kCWSecurityWPA2Personal
    case personal                // kCWSecurityPersonal (any WPA/WPA2/WPA3 Personal)
    case dynamicWEP              // kCWSecurityDynamicWEP
    case wpaEnterprise           // kCWSecurityWPAEnterprise
    case wpaEnterpriseMixed      // kCWSecurityWPAEnterpriseMixed
    case wpa2Enterprise          // kCWSecurityWPA2Enterprise
    case enterprise              // kCWSecurityEnterprise (any WPA/WPA2/WPA3 Enterprise)
    case wpa3Personal            // kCWSecurityWPA3Personal
    case wpa3Enterprise          // kCWSecurityWPA3Enterprise
    case wpa3Transition          // kCWSecurityWPA3Transition (WPA3/WPA2 Personal)
    case owe                     // kCWSecurityOWE (Enhanced Open)
    case oweTransition           // kCWSecurityOWETransition
    case unknown                 // kCWSecurityUnknown
}

/// How a saved network authenticates, reduced to what decides whether an access point
/// with its name may be it.
enum SavedWiFiAuth: Equatable, Sendable {
    case open       // no password
    case owe        // Enhanced Open: encrypted, no password
    case secured    // any password or enterprise type
    case unknown    // could not be read
}

/// The saved kind of a network that has several saved profiles with its name (macOS can
/// keep, say, an open one from a café and a secured one from home): the strictest wins,
/// unknown first, then secured, Enhanced Open, open. A weaker profile never lets an open
/// twin of the secured network be joined directly or count as that network. nil when there
/// is no profile with the name.
func strictestSavedAuth(_ kinds: [SavedWiFiAuth]) -> SavedWiFiAuth? {
    for kind in [SavedWiFiAuth.unknown, .secured, .owe, .open] where kinds.contains(kind) { return kind }
    return nil
}

/// What a scanned access point offers (which security types it supports).
struct OfferedWiFiAuth: Equatable, Sendable {
    var open = false
    var owe = false
    var secured = false   // any password or enterprise type
}

/// The kind of security a saved network was saved with. Unknown is not trusted.
func savedWiFiAuth(_ security: WiFiSecurityKind) -> SavedWiFiAuth {
    switch security {
    case .open: return .open
    case .owe, .oweTransition: return .owe
    case .unknown: return .unknown
    case .wep, .wpaPersonal, .wpaPersonalMixed, .wpa2Personal, .personal, .dynamicWEP,
         .wpaEnterprise, .wpaEnterpriseMixed, .wpa2Enterprise, .enterprise,
         .wpa3Personal, .wpa3Enterprise, .wpa3Transition: return .secured
    }
}

/// What a scanned access point offers, in the form the rule compares.
func offeredWiFiAuth(supports: (WiFiSecurityKind) -> Bool) -> OfferedWiFiAuth {
    OfferedWiFiAuth(open: supports(.open),
                    owe: supports(.owe) || supports(.oweTransition),
                    secured: [.wep, .wpaPersonal, .wpaPersonalMixed, .wpa2Personal, .personal, .dynamicWEP,
                              .wpaEnterprise, .wpaEnterpriseMixed, .wpa2Enterprise, .enterprise,
                              .wpa3Personal, .wpa3Enterprise, .wpa3Transition].contains { supports($0) })
}

/// What the link the Mac is on uses, in the form the rule compares. One type only: the
/// link runs with one, and an unknown type offers nothing.
func linkWiFiAuth(_ security: WiFiSecurityKind) -> OfferedWiFiAuth {
    offeredWiFiAuth { $0 == security }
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

/// Whether a network's bench may be lifted because the Mac is online on it. Only when
/// the probe went out over the Wi-Fi itself (not through a VPN), nothing is under
/// trial, and the link is that very saved network (name and saved security: a
/// look-alike macOS joined by itself must not reset the saved network's backoff).
func benchMayReset(onlineOverWiFi: Bool, name: String?, isSavedNetwork: Bool, underTrial: Bool) -> Bool {
    onlineOverWiFi && !underTrial && name != nil && isSavedNetwork
}

/// What to do right before a join route is sent to macOS.
enum JoinGate: Equatable, Sendable {
    case go
    case stop(JoinStop)   // send nothing more, for this reason: cancelled or excluded meanwhile
                          // (.notWanted), or the link changed or could not be read
    case alreadyJoined    // the Mac is on the target already (verified): send nothing

    /// nil permits submission. Observing the target after a refusal does not establish who joined it.
    func stoppedAnswer(after direct: String?) -> JoinAnswer? {
        switch self {
        case .go: return nil
        case .stop(let reason): return JoinAnswer(direct, stop: reason)
        case .alreadyJoined: return JoinAnswer(direct, stop: direct == nil ? .alreadyOn : .joined)
        }
    }
}

/// Read the user's live choice right before each join route (after a rescan, and before
/// the by-name fallback): a join is never sent over a newer choice. The reason travels
/// with the stop, so a refusal the direct route already got is still benched when the
/// link changes before the by-name route, and only an exclusion is logged as one.
func joinGate(cancelled: Bool, excluded: Bool, recovered: Bool = false, onTarget: Bool, linkStop: JoinStop?) -> JoinGate {
    if cancelled || excluded { return .stop(.notWanted) }
    if onTarget { return .alreadyJoined }
    if recovered { return .stop(.recovered) }
    if let linkStop { return .stop(linkStop) }
    return .go
}

/// What one join try answered: the join error (nil when it went through or nothing was
/// sent) and, when the gate stopped it, why. A stop is never retried.
struct JoinAnswer: Equatable, Sendable {
    var error: String?
    var stop: JoinStop?
    init(_ error: String?, stop: JoinStop? = nil) { self.error = error; self.stop = stop }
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
/// How long a saved network sits out after macOS refused to join it for now: one poll
/// less than a look gap, dated from the start of the look that was refused, so the next
/// look finds it eligible again (the common case is one transient refusal). The looks
/// fall kHotspotLookbackChecks polls apart. Pinned at 45 s by a check.
let kWiFiRefusedCooldownSeconds = Double(kHotspotLookbackChecks - 1) * kPollSeconds
/// Repeat refusals back off by four (45 s, 3, 12 and 48 min, capped at 2 h): a refused try
/// can knock the Mac off the phone, so a network macOS keeps refusing must not be tried at
/// every look. That gives 6 tries in the first hour (3 on the first look), where a factor
/// of two would give 9. Pinned by the tries-per-hour check.
let kWiFiRefusedBackoffFactor = 4.0
let kJoinRetryPauseSeconds = 4.0        // between tries of one join (phone or saved Wi-Fi)

/// CoreWLAN error codes a saved-network join treats specially.
/// networksetup prints them as "Error: <code> ... tmpErr".
/// Measured 2026-12-19 on macOS 27.3: `networksetup -setairportnetwork` printed
/// -3900 for every automatic saved-network join (11 of 12), whatever the scan state.
enum CWJoinError: Int {
    /// CoreWLAN kCWInvalidParameterErr (SDK CoreWLANTypes.h:122). On the by-name route
    /// it is the refusal measured above; on the direct route its cause is not yet
    /// measured. Either way the try is worth another attempt with a fresh scan.
    case invalidParameter = -3900
    /// CoreWLAN kCWTimeoutErr (SDK CoreWLANTypes.h:127): the association was still
    /// running when the caller gave up. It may complete by itself, so the link is
    /// watched instead of being judged failed.
    case timeout = -3905
}

/// The separator between the two answers when the direct route failed and the same
/// try went on by name (joinWiFi in Maxbar.swift).
/// Joins the direct answer to the by-name answer. It holds a NUL, which no command output
/// (and so no network name networksetup prints) can contain, so a name never looks like it.
let kByNameAnswer = "\u{0} | by name: "

/// A join answer as the log shows it (the separator without its NUL).
func joinAnswerForLog(_ text: String) -> String { text.replacingOccurrences(of: "\u{0}", with: "") }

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
/// `tries` counts submitted tries. A stop can carry a prior refusal or no answer at all.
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
    case alreadyOn          // the Mac was on the target before anything was sent: not Maxbar's join
    case recovered          // an outage search: internet came back on the current link
}

/// `attempt` is called up to `attempts` times. After a transient refusal, and only
/// while more tries remain, `stillWanted` is asked before and after the pause: any
/// answer but nil stops the join, so a newer choice (a manual join, another network)
/// is never overridden and never waits out a pause first.
func joinRetryingTransient(attempts: Int = 3, attempt: () -> JoinAnswer, pause: () -> Void,
                           stillWanted: () -> JoinStop?) -> (outcome: JoinOutcome, stop: JoinStop?) {
    var error: String?
    var tries = 0
    while tries < attempts {
        tries += 1
        let answer = attempt()
        // Stopped before anything was sent this time: the previous try's answer stands. On the
        // target already after a try was sent: macOS finished that try late (or it was picked
        // meanwhile), so it is a late success, not "nothing sent".
        if let stop = answer.stop, answer.error == nil {
            let late = stop == .alreadyOn && tries > 1
            return (JoinOutcome(error: error, tries: tries - 1), late ? .joined : stop)
        }
        error = answer.error
        if let stop = answer.stop { return (JoinOutcome(error: error, tries: tries), stop) }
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
        if (self == latest && phoneName == latest.phoneName) || !latest.associated { return nil }
        return .movedAway
    }
}

/// How long a saved network sits out after it failed. Refused for now (transient
/// join error): 45 s, so the next look tries again, then four times longer per repeat.
/// Joined without internet, or refused for any other reason: 10 min, doubling per
/// repeat. Both are capped at 2 h.
func benchSeconds(failures: Int, transientJoin: Bool) -> TimeInterval {
    let base = transientJoin ? kWiFiRefusedCooldownSeconds : kWiFiCooldownSeconds
    let factor = transientJoin ? kWiFiRefusedBackoffFactor : 2
    return min(base * pow(factor, Double(max(failures, 1) - 1)), kWiFiCooldownMaxSeconds)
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
    private var heldUntil: [String: Date] = [:]   // end of the last pause that was not for having no internet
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

    /// A no-internet failure (10 min and up) never shortens a pause still running. A refusal
    /// does start its own short pause in place of a longer one: macOS refusing the join is
    /// the latest news, and a Wi-Fi that stays refused backs off on its own (45 s, 3, 12 min).
    /// `noInternet`: the Wi-Fi was joined and had none (retryableFromDeadPhone).
    mutating func bench(_ ssid: String, kind: WiFiBenchKind, now: Date, noInternet: Bool = false) -> TimeInterval {
        let (seconds, n) = pause(ssid, kind: kind)
        failures[kind, default: [:]][ssid] = n
        let end = now + seconds
        let running = until[ssid].flatMap { $0 > now ? $0 : nil }
        if kind == .refused {
            until[ssid] = end                      // macOS just refused: its short pause replaces the old one
        } else {
            until[ssid] = max(running ?? end, end)   // having no internet never shortens a running pause
        }
        if !noInternet { heldUntil[ssid] = end }
        return until[ssid]!.timeIntervalSince(now)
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
        heldUntil[ssid] = nil
        failures[.refused]?[ssid] = nil
        failures[.failed]?[ssid] = nil
    }

    /// Forget every expired bench; counts stay, so a network that keeps failing
    /// after a bench runs out still backs off.
    mutating func expire(now: Date) {
        until = until.filter { $0.value > now }
    }

    /// The repeat count of one kind. The controller reads the refusal count to choose
    /// one try per look or three (joinTries).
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
    case leftTarget     // the join went through, then the Mac sat on another network with no internet: it did not hold
    case inconclusive   // another network answers: not a verdict on the target, no bench, no dial
}

/// Decide about a Wi-Fi under trial: joined by Maxbar, or a join that timed out and may
/// still complete. `link` is where the Mac is now (trialLink); `elapsed` counts from the
/// start of the internet trial. `reached`: a timed-out join has been seen on the target.
/// A join that went through (or a timed-out one that reached the target) is judged as a
/// join; a timed-out one that never reached it gets the whole trial before any verdict
/// but a pass (the association may still be finishing), then is a refusal wherever the
/// Mac is: it was never joined, so it is not "no internet".
/// - On the target: internet passes; none for the whole trial fails it.
/// - On a phone after a join: the Wi-Fi led back to the phone.
/// - On another network: one that answers is not a verdict on the target; one with no
///   internet for the whole trial means the target did not hold (benched, nothing dialed).
func trialDecision(link: TrialLink, online: Bool, elapsed: TimeInterval, trialSeconds: TimeInterval,
                   fromTimeout: Bool, reached: Bool) -> TrialVerdict {
    let ranOut = elapsed >= trialSeconds
    let wentThrough = !fromTimeout || reached
    switch link {
    case .target:
        return online ? .passed : (ranOut ? .noInternet : .watching)
    case .phone:
        return wentThrough ? .fellToPhone : (ranOut ? .refused : .watching)
    case .none:
        return ranOut ? (wentThrough ? .noInternet : .refused) : .watching
    case .otherLink:
        if online && wentThrough { return .inconclusive }
        return ranOut ? (wentThrough ? .leftTarget : .refused) : .watching
    }
}

/// Where the Mac is while a Wi-Fi join is under trial.
enum TrialLink: Equatable, Sendable {
    case none                    // no Wi-Fi link
    case phone                   // a phone hotspot
    case target                  // the Wi-Fi under trial, proven (its name and, after a timeout, its saved security)
    case otherLink               // associated, off the phone, but not proven to be the target
}

/// Classify the link for a Wi-Fi under trial.
/// - On a phone hotspot: `.phone`.
/// - After a join that went through: no link yet counts as the target (the switch may still
///   be settling, as before this change). An associated link counts only when it is proven
///   to be the target by name and saved security; an unreadable name, another name, or the
///   target's name without its saved security is another network.
/// - After a join that timed out: only the target itself counts, proven by its name and
///   saved security (`onSavedNetwork`). No link is `.none`; anything else, an unreadable
///   name included, is another link.
func trialLink(fromTimeout: Bool, onPhone: Bool, associated: Bool, currentName: String?, target: String,
               onSavedNetwork: Bool) -> TrialLink {
    if onPhone { return .phone }
    if !fromTimeout {
        guard associated else { return .target }
        guard let currentName else { return .otherLink }
        return currentName == target && onSavedNetwork ? .target : .otherLink
    }
    if !associated { return .none }
    let provenTarget = currentName == target && onSavedNetwork   // a timed-out join counts only on the proven target
    return provenTarget ? .target : .otherLink
}

/// Whether the Mac is on the Wi-Fi under trial (trialLink).
func trialReached(link: TrialLink) -> Bool { link == .target }

/// A poll that could not judge anything (route changed during the probe, VPN holding)
/// restarts the trial clock of a Wi-Fi whose link is still worth judging: one Maxbar
/// did join. A timed-out join that has not reached the Wi-Fi has no such link, and
/// pushing its clock forward would defer its verdict for as long as those polls last.
/// (The first poll that finds the Mac on the target starts a timed-out join's internet
/// trial; the controller does that when it sees the target.)
/// A timed-out join that has reached the target is judged as a join, so its clock restarts too.
func trialClockMayRestart(fromTimeout: Bool, reached: Bool = false) -> Bool { !fromTimeout || reached }

/// How long a timed-out join may stay pending in all, counting polls that could not judge
/// it (route changed during the probe, VPN holding): twice its trial.
func timeoutTrialDeadline(trialSeconds: TimeInterval) -> TimeInterval { 2 * trialSeconds }

/// Whether a timed-out trial may stay pending on a poll that could not judge it. It is
/// not pushed forward for ever: past `timeoutTrialDeadline` since it began it is retired.
/// Retiring it is inconclusive: the network is not benched (it was never shown to fail)
/// and nothing is dialed.
func timeoutTrialMayStayPending(elapsed: TimeInterval, trialSeconds: TimeInterval) -> Bool {
    elapsed < timeoutTrialDeadline(trialSeconds: trialSeconds)
}

/// Whether a poll that could not judge a timed-out trial retires it. Only one that never
/// reached the target: once the Mac has been on it, the trial is judged as a join (its clock
/// restarts on polls that cannot judge, as an ordinary join's does), and a target with no
/// internet is benched rather than dropped.
func timedOutTrialRetires(reached: Bool, sinceBegan: TimeInterval, trialSeconds: TimeInterval) -> Bool {
    !reached && !timeoutTrialMayStayPending(elapsed: sinceBegan, trialSeconds: trialSeconds)
}

/// Whether "back to the phone" may dial, after Maxbar left the phone for a saved Wi-Fi
/// and that did not work. Only with no link, or on that very saved network, proven by name
/// and saved security (onSavedNetwork): any other link, an unreadable or look-alike one
/// included, may be someone's choice, and the ordinary outage rules decide there.
func returnToPhoneMayDial(associated: Bool, onLeftFor: Bool) -> Bool {
    !associated || onLeftFor
}

/// Whether a phone-subnet link during a trial is a phone this trial owns: the configured
/// hotspot, or the target itself (a saved "Wi-Fi" that is someone's iPhone). Another phone,
/// or one whose name cannot be read, may have been picked by someone: it is another link,
/// never a reason to dial the configured phone.
func trialPhoneLink(onPhone: Bool, currentName: String?, target: String, hotspot: String) -> Bool {
    onPhone && (currentName == target || currentName == hotspot)
}

/// The name trialPhoneLink judges a phone link by: the phone's own name, read separately
/// because the path's networkName is nil on every phone link.
func trialPhoneName(_ path: WiFiPath) -> String? { path.isPhone ? path.phoneName : nil }

/// The controller's question during a trial: is this link the trial's own phone?
func trialOwnPhone(_ path: WiFiPath, target: String, hotspot: String) -> Bool {
    trialPhoneLink(onPhone: path.isPhone, currentName: trialPhoneName(path), target: target, hotspot: hotspot)
}

/// The way back to the phone Maxbar owes after leaving it. `leftFor` is set only when
/// Maxbar's own join reached that saved network and it had no internet: the Mac may then
/// dial from that very network (proven). Otherwise only from no link.
struct ReturnToPhone: Equatable, Sendable {
    let leftFor: String?
}

/// The way back owed when a join Maxbar made from the phone ends with no internet. It may
/// dial from the network itself only when the Mac was proven on it (name and saved security);
/// a trial judged on "no link yet" proves nothing, so then only from no link.
func noInternetReturn(provenTarget: Bool, ssid: String) -> ReturnToPhone {
    ReturnToPhone(leftFor: provenTarget ? ssid : nil)
}

/// Whether a join whose last try failed is a late success because the Mac is on the target
/// now. Not after a timeout: the association may still be Maxbar's own and finishing, so it
/// keeps its own trial (which records when it first sees the target, and owns the way back).
func lateSuccessAfterFailure(error: String?, onTarget: Bool) -> Bool {
    guard let error, !timedOutJoin(error) else { return false }
    return onTarget
}

/// Whether a trial that went through and found the Mac on another phone hotspot with internet
/// still benches its target: the target did not hold (macOS moved the Mac off it), and without a
/// bench the next look would join it again about once a minute. Nothing is dialed over that phone.
func benchOnOtherPhone(onPhoneSubnet: Bool, ownPhone: Bool, wentThrough: Bool) -> Bool {
    onPhoneSubnet && !ownPhone && wentThrough
}

/// Whether the Mac may dial from the network a trial ended on: the Mac proven on it, and the
/// join Maxbar's own (it answered success, or timed out). A late success after a refusal may
/// be someone's pick of that network, so it never owns the way back from it.
func returnFromTrialNetwork(provenTarget: Bool, ownJoin: Bool) -> Bool { provenTarget && ownJoin }

/// Whether the outage bench applies to the network the Mac is on. It is skipped only for a
/// confirmed look-alike: the saved security and the link's security are both known and do
/// not match. Anything uncertain is benched, as before, so an offline network is not
/// retried at once after the move to the phone.
func outageBenchApplies(saved: SavedWiFiAuth?, linkSecurity: WiFiSecurityKind) -> Bool {
    guard let saved, saved != .unknown, linkSecurity != .unknown else { return true }
    return currentLinkMatchesSaved(saved, linkSecurity: linkWiFiAuth(linkSecurity))
}

/// Candidate names in priority order, each once: a name listed twice would otherwise be
/// tried again in the same look, past its own bench and the per-look bound.
func uniqueInOrder(_ names: [String]) -> [String] {
    var seen = Set<String>()
    return names.filter { seen.insert($0).inserted }
}

/// Tries per look at one saved network: three while macOS has not refused it yet, one
/// once it has. A refused try can knock the Mac off the phone (on the Mac this was
/// measured on, 1 of 7 failed joins from the phone was followed by lost internet within
/// 90 s), so repeated looks at a network macOS keeps refusing must not each make three.
func joinTries(priorRefusals: Int) -> Int {
    priorRefusals == 0 ? 3 : 1
}

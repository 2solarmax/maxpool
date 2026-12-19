import Foundation

nonisolated(unsafe) var failures = 0
func check(_ ok: Bool, _ name: String) {
    print(ok ? "PASS \(name)" : "FAIL \(name)")
    if !ok { failures += 1 }
}
// Every suite created here is removed at the end so local runs leave no plists in
// ~/Library/Preferences.
nonisolated(unsafe) var suites: [String] = []
func freshDefaults() -> UserDefaults {
    let suite = "maxbar-test-\(UUID().uuidString)"
    suites.append(suite)
    return UserDefaults(suiteName: suite)!
}
func freshStore() -> WiFiExclusionStore { WiFiExclusionStore(defaults: freshDefaults()) }

let car = "SyntheticCar-Net", home = "SyntheticHome-Net", phone = "SyntheticPhone"

// persistence across a fresh store object on the same defaults
do {
    let d = freshDefaults()
    let a = WiFiExclusionStore(defaults: d)
    _ = a.add(car)
    let b = WiFiExclusionStore(defaults: d)
    check(b.list() == [car], "persists across store instances")
}
// manual add of a name that is in no scan result and not remembered
do {
    let s = freshStore()
    check(s.add("  Not In Range Anywhere  ") == .added("Not In Range Anywhere"), "manual add trims and stores")
    check(s.contains("not in range anywhere"), "match ignores case")
    check(s.add("NOT IN RANGE ANYWHERE") == .alreadyExcluded("NOT IN RANGE ANYWHERE"), "duplicate by case rejected")
    check(s.list().count == 1, "no duplicate stored")
}
// validation
do {
    let s = freshStore()
    check(s.add("   ") == .invalid, "blank rejected")
    check(s.add(String(repeating: "x", count: 33)) == .invalid, "over 32 bytes rejected")
    check(s.add(phone, hotspot: phone) == .isHotspot, "hotspot cannot be excluded")
    check(s.list().isEmpty, "rejected names not stored")
    // 32-byte boundary: exactly 32 bytes is valid, 33 is not
    check(s.add(String(repeating: "x", count: 32)) == .added(String(repeating: "x", count: 32)), "exactly 32 bytes accepted")
    // multibyte: 16 x "é" is 16 characters but 32 bytes (ok); 17 is 17 characters but 34 bytes (rejected)
    check(s.add(String(repeating: "é", count: 16)) == .added(String(repeating: "é", count: 16)), "16 two-byte chars (32 bytes) accepted")
    check(s.add(String(repeating: "é", count: 17)) == .invalid, "17 two-byte chars (34 bytes) rejected though under 32 characters")
    // hotspot match is case-insensitive and trimmed
    let h = freshStore()
    check(h.add("  SYNTHETICPHONE ", hotspot: phone) == .isHotspot, "hotspot matched regardless of case and spaces")
    check(h.list().isEmpty, "hotspot-named entry not stored")
    check(h.add(car, hotspot: phone) == .added(car), "non-hotspot name still added when a hotspot is set")
}
// accents are different letters: excluding one network must not block its lookalike
do {
    let s = freshStore()
    _ = s.add("Café-Guest")
    check(s.contains("CAFÉ-GUEST"), "accented name matches by case")
    check(!s.contains("Cafe-Guest"), "unaccented lookalike is a different network")
    let r = eligibleWiFiCandidates(inRange: ["Cafe-Guest", "Café-Guest"], current: nil, cooldown: [], excluded: s.list())
    check(r == ["Cafe-Guest"], "only the exactly named accented network is held back")
}
// stored list: query trimming and corrupt entries
do {
    let s = freshStore()
    _ = s.add(car)
    check(s.contains("  \(car)\n"), "contains trims the query")
    check(s.remove("  \(car.lowercased()) "), "remove trims the query")
    check(s.list().isEmpty, "list empty after trimmed remove")
    let d = freshDefaults()
    d.set(["   ", String(repeating: "x", count: 33), " Good ", ""], forKey: kPrefsExcludedWiFi)
    check(WiFiExclusionStore(defaults: d).list() == ["Good"], "list drops blank and over-long stored entries, trims the rest")
    let empty = WiFiExclusionStore(defaults: freshDefaults())
    check(empty.list().isEmpty && !empty.contains(car), "nothing stored: empty list, contains false")
}
// damaged preference data: bad elements are dropped one by one, never the whole list
do {
    let d = freshDefaults()
    d.set([car, 42, ["nested"], Data([1, 2]), true, "  Keep Me ", "   "] as [Any], forKey: kPrefsExcludedWiFi)
    let s = WiFiExclusionStore(defaults: d)
    check(s.list() == [car, "Keep Me"], "non-string and blank elements dropped, valid strings kept")
    check(s.read().dropped == 5, "dropped entries are counted")
    check(s.contains(car.lowercased()) && s.contains("keep me"), "valid names still match beside damaged ones")
    let r = eligibleWiFiCandidates(inRange: [car, home], current: nil, cooldown: [], excluded: s.list())
    check(r == [home], "a damaged element does not make an excluded network joinable")
    check(s.add(home) == .added(home), "add works on damaged data")
    check(s.list() == [car, "Keep Me", home], "add keeps the valid names and discards only the damaged elements")
    check(s.read().dropped == 0, "nothing left damaged after a save")
    let notList = freshDefaults()
    notList.set("not a list", forKey: kPrefsExcludedWiFi)
    let n = WiFiExclusionStore(defaults: notList)
    check(n.list().isEmpty && n.read().dropped == 1 && !n.contains(car), "a stored value that is not a list reads as empty and reported")
    check(n.add(car) == .added(car) && n.list() == [car], "add recovers from a non-list value")
    let none = WiFiExclusionStore(defaults: freshDefaults()).read()
    check(none.names.isEmpty && none.dropped == 0, "nothing stored is not damage")
}
// size cap
do {
    let s = freshStore()
    var allAdded = true
    for i in 0..<kMaxExcludedNetworks where s.add("Net-\(i)") != .added("Net-\(i)") { allAdded = false }
    check(allAdded && s.list().count == kMaxExcludedNetworks, "list fills up to the cap")
    check(s.add("One-Too-Many") == .listFull, "add beyond the cap is refused")
    check(s.list().count == kMaxExcludedNetworks && !s.contains("One-Too-Many"), "refused name not stored")
    check(s.add("NET-0") == .alreadyExcluded("NET-0"), "duplicate at the cap is a duplicate, not a full-list error")
    check(s.remove("Net-1") && s.add("One-Too-Many") == .added("One-Too-Many"), "removal frees a slot")
    // a list already over the cap (older or damaged data) is still honoured in full
    let over = freshDefaults()
    over.set((0..<(kMaxExcludedNetworks + 5)).map { "Over-\($0)" }, forKey: kPrefsExcludedWiFi)
    let o = WiFiExclusionStore(defaults: over)
    check(o.list().count == kMaxExcludedNetworks + 5 && o.contains("over-\(kMaxExcludedNetworks + 4)"), "an oversized stored list is never truncated on read")
}
// menu labels: control and bidirectional characters are written out, stored value untouched
do {
    check(displaySSID("Café-Guest 🚗") == "Café-Guest 🚗", "ordinary names, accents and emoji unchanged")
    check(displaySSID("Net\u{202E}evil") == "Net\\u{202E}evil", "right-to-left override escaped")
    check(displaySSID("a\nb\tc") == "a\\u{A}b\\u{9}c", "newline and tab escaped")
    check(displaySSID("x\u{2066}y\u{2069}\u{200F}") == "x\\u{2066}y\\u{2069}\\u{200F}", "bidi isolates and marks escaped")
    check(displaySSID("l\u{2028}p\u{2029}") == "l\\u{2028}p\\u{2029}", "line and paragraph separators escaped")
    let s = freshStore()
    let odd = "Net\u{202E}evil"
    check(s.add(odd) == .added(odd) && s.list() == [odd], "stored value keeps the raw characters")
    check(s.contains(odd) && s.remove(odd) && s.list().isEmpty, "matching and removal use the stored value")
}
// removal
do {
    let s = freshStore()
    _ = s.add(car)
    check(s.remove("syntheticcar-net"), "remove ignores case")
    check(!s.remove(car), "remove of absent returns false")
    check(s.list().isEmpty, "list empty after remove")
}
// selection: synthetic car + normal network
do {
    let r = eligibleWiFiCandidates(inRange: [car, home], current: nil, cooldown: [], excluded: [car])
    check(r == [home], "car excluded, normal network selected")
    let none = eligibleWiFiCandidates(inRange: [car], current: nil, cooldown: [], excluded: [car])
    check(none.isEmpty, "only the car in range: no eligible candidate")
    let upper = eligibleWiFiCandidates(inRange: [car, home], current: nil, cooldown: [], excluded: [car.uppercased()])
    check(upper == [home], "exclusion matches regardless of case")
    let order = eligibleWiFiCandidates(inRange: [home, car, "Other"], current: nil, cooldown: [], excluded: [car])
    check(order == [home, "Other"], "best-first order preserved")
    let backup = eligibleWiFiCandidates(inRange: [home, car, "Other"], current: home, cooldown: [], excluded: [car])
    check(backup == ["Other"], "backup pick skips current and excluded")
    let cool = eligibleWiFiCandidates(inRange: [home, car, "Other"], current: nil, cooldown: ["Other"], excluded: [car])
    check(cool == [home], "cooldown still applies alongside exclusions")
    let allBlocked = eligibleWiFiCandidates(inRange: [car, home], current: nil, cooldown: [home], excluded: [car])
    check(allBlocked.isEmpty, "excluded plus cooled down: nothing eligible")
    let notExcluded = eligibleWiFiCandidates(inRange: [car, home], current: nil, cooldown: [], excluded: [])
    check(notExcluded == [car, home], "empty exclusion list changes nothing")
    // cooldown and current-network matches are exact, as before the list existed
    let exactCool = eligibleWiFiCandidates(inRange: ["Other"], current: nil, cooldown: ["other"], excluded: [])
    check(exactCool == ["Other"], "cooldown match stays exact (not case-folded)")
    let exactCurrent = eligibleWiFiCandidates(inRange: ["Other"], current: "OTHER", cooldown: [], excluded: [])
    check(exactCurrent == ["Other"], "current-network match stays exact (not case-folded)")
    // the held-back log line and the real filter use one predicate
    let inRange = [home, car, "Other", "Café"]
    let excl = [car.uppercased(), "café"]
    let held = excludedInRange(inRange: inRange, excluded: excl)
    check(held == [car, "Café"], "held-back list matches by the same fold as the filter")
    let kept = eligibleWiFiCandidates(inRange: inRange, current: nil, cooldown: [], excluded: excl)
    check(Set(kept).isDisjoint(with: held) && kept.count + held.count == inRange.count,
          "every in-range network is either eligible or held back, never both")
    // the pre-join re-check (store.contains) agrees with the filter
    let s = freshStore()
    for n in excl { _ = s.add(n) }
    check(inRange.allSatisfy { s.contains($0) == held.contains($0) }, "store.contains agrees with the filter")
}
// Return to Wi-Fi: names heard in the full scan, in saved order (seen 2026-12-16: the
// scan heard a saved network while every by-name lookup came back empty).
do {
    let found = rememberedMatches(saved: [car, home, "Missing"], seen: [home, "Unknown", car])
    check(found == [car, home], "saved networks heard in the scan, in saved order")
    check(rememberedMatches(saved: [home], seen: ["Unknown"]).isEmpty, "never picks a network that is not saved")
    check(rememberedMatches(saved: [home], seen: []).isEmpty, "nothing heard, nothing found")
    check(eligibleWiFiCandidates(inRange: found, current: nil, cooldown: [], excluded: [car]) == [home],
          "exclusions still apply to scan matches")
}
// Never turn a withheld name into a join or a claim that nothing is nearby.
do {
    check(discoveryCount(1, incomplete: true) == "Saved networks found: 1 (partial search)", "label partial matches")
    check(discoveryCount(0, incomplete: false) == "Saved networks found: 0", "complete lookup can confirm zero")
    let disabled = discoveryBlock(servicesEnabled: false, authorized: false)
    check(disabled?.contains("Location Services is off") == true, "explain the system-wide setting first")
    check(discoveryBlock(servicesEnabled: false, authorized: true) == disabled, "a stale grant cannot enable discovery")
    check(discoveryBlock(servicesEnabled: true, authorized: false)?.contains("Maxbar needs") == true, "app permission is separate")
    check(discoveryBlock(servicesEnabled: true, authorized: true) == nil, "both grants allow scanning")
    let anonymous: [String?] = [nil, "", nil, nil, nil, nil]
    let blocked = WiFiDiscovery(names: anonymous)
    check(blocked.namesUnavailable(matches: []), "all unnamed is not a negative result")
    check(blocked.seen.isEmpty, "anonymous access points are never candidates")
    check(!WiFiDiscovery(names: []).namesUnavailable(matches: []), "empty radio scan is distinct from hidden names")
    check(!WiFiDiscovery(names: nil).namesUnavailable(matches: []), "failed scan is not evidence that names were withheld")
    var mixed = WiFiDiscovery(names: [nil, home, "", home, "Unknown"])
    check(!mixed.namesUnavailable(matches: [home]) && mixed.seen == [home, "Unknown"], "keep named hits in a partial scan")
    check(!mixed.recordDirected(nil, requested: car), "anonymous directed hit cannot prove a saved name")
    check(!mixed.recordDirected("", requested: car), "reject empty directed names")
    check(!mixed.recordDirected(home, requested: car), "ignore unrelated directed hit")
    check(rememberedMatches(saved: [car, home], seen: mixed.seen) == [home], "no guessed saved matches")
    check(mixed.recordDirected(car, requested: car), "accept exact directed match")
    check(rememberedMatches(saved: [car, home], seen: mixed.seen) == [car, home], "keep full and directed results")
    let unknownCurrent = currentWiFiName(onPhone: false, associatedName: nil)
    let alternative = rememberedMatches(saved: [home], seen: WiFiDiscovery(names: [nil, home]).seen)
    check(unknownCurrent == nil && alternative == [home], "do not misidentify a same-channel neighbor as current")
    var connected = WiFiPath(associated: true, router: "192.0.2.1", route: "en0", channel: 44)
    check(!connected.canTrySavedWiFi, "a confirmed candidate might be the unknown failed link")
    connected.networkName = ""
    check(!connected.canTrySavedWiFi, "an empty current name cannot rule out a self-join")
    connected.networkName = car
    check(connected.canTrySavedWiFi, "identified failed link permits alternatives")
    var changed = connected
    changed.networkName = home
    check(connected != changed && !connected.mayDial(on: changed, online: false), "a different name on the same route cancels handoff")
    changed.networkName = nil
    check(connected != changed, "losing access to a known name invalidates the search")
    check(WiFiPath(associated: false, router: nil, route: nil).canTrySavedWiFi, "true link loss permits recovery")
    check(WiFiPath(associated: true, router: "172.20.10.1", route: "utun2").canTrySavedWiFi, "phone return needs no current name")
    check(currentWiFiName(onPhone: false, associatedName: home) == home, "known current network can be held back")
    check(currentWiFiName(onPhone: false, associatedName: "") == nil, "empty association name is unknown")
    check(currentWiFiName(onPhone: true, associatedName: phone) == nil, "never bench the hotspot as failed Wi-Fi")
    var directedOnly = WiFiDiscovery(names: [])
    check(!directedOnly.recordDirected(nil, requested: home) && directedOnly.namesUnavailable(matches: []), "anonymous directed-only result is not an empty scan")
    var unrelated = WiFiDiscovery(names: ["Other"])
    check(!unrelated.namesUnavailable(matches: []), "a named nonmatch is a valid negative result")
    check(!unrelated.recordDirected(nil, requested: home) && unrelated.namesUnavailable(matches: []),
          "unrelated named hits cannot hide an unresolved saved lookup")
    check(unrelated.recordDirected(car, requested: car) && !unrelated.namesUnavailable(matches: [car]),
          "an unresolved lookup never blocks a confirmed match")
    var hidden = blocked
    check(hidden.recordDirected(home, requested: home) && !hidden.namesUnavailable(matches: [home]), "a named directed result resolves an anonymous full scan")
}
// Reading the Wi-Fi link and the internet route apart (real ipconfig/route shapes).
do {
    let summary = "<dictionary> {\n  BSSID : <redacted>\n  InterfaceType : WiFi\n  Router : 192.0.2.1\n  SSID : <redacted>\n}"
    let p = WiFiPath.parse(summary: summary, route: "   route to: 1.1.1.1\n  gateway: 10.8.0.1\n  interface: utun6\n")
    check(p == WiFiPath(associated: true, router: "192.0.2.1", route: "utun6", nextHop: "10.8.0.1"), "parses link, Wi-Fi router and VPN route")
    check(p.viaTunnel && !p.isPhone, "VPN over home Wi-Fi is not the phone")
    let off = WiFiPath.parse(summary: "<dictionary> {\n  BSSID : <redacted>\n  InterfaceType : WiFi\n}", route: "")
    check(!off.associated && off.router == nil && off.route == nil, "BSSID alone is not associated")
    let phoneVPN = WiFiPath(associated: true, router: "172.20.10.1", route: "utun2")
    check(phoneVPN.isPhone, "VPN over the phone is still the phone")
    check(!WiFiPath(associated: true, router: "172.20.100.1", route: "en0").isPhone, "a similar address is not tethering")
    check(!WiFiPath(associated: false, router: "172.20.10.1", route: "en0").isPhone, "a stale router without a link is not the phone")
}
// A connected link, a tunnel taking the route, then a teardown mid-check.
do {
    let wifi = WiFiPath(associated: true, router: "192.0.2.1", route: "en0")
    let vpn = WiFiPath(associated: true, router: "192.0.2.1", route: "utun6")
    let lost = WiFiPath(associated: false, router: nil, route: nil)
    var g = OutageGate()
    for _ in 0..<8 { g.observe(before: vpn, after: vpn, online: false) }
    check(!g.due && g.failures == 0, "tunnel failure is not Wi-Fi loss")
    g.observe(before: vpn, after: wifi, online: false)
    check(g.failures == 0, "discard check spanning tunnel teardown")
    for _ in 0..<3 { g.observe(before: wifi, after: wifi, online: false) }
    check(!g.due, "three failures on the new route are not enough while associated")
    g.observe(before: wifi, after: wifi, online: false)
    check(g.due, "lasting ordinary Wi-Fi outage still reaches the phone")
    g.observe(before: wifi, after: wifi, online: true)
    check(!g.due && g.failures == 0, "recovery clears the clock")
    g.observe(before: lost, after: lost, online: false)
    check(!g.due, "one disconnected poll is insufficient")
    g.observe(before: lost, after: lost, online: false)
    check(g.due, "physical link loss: due after two checks")
    g.observe(before: nil, after: nil, online: false)
    check(!g.due && g.failures == 0, "unreadable path is not a disconnection")
    check(!wifi.mayDial(on: vpn, online: false), "cancel if VPN starts during scan or wake")
    check(!vpn.mayDial(on: wifi, online: false), "cancel if VPN ends during scan or wake")
    check(!wifi.mayDial(on: wifi, online: true), "cancel after recovery")
    check(wifi.mayDial(on: wifi, online: false), "unchanged outage can proceed")
    let tether = WiFiPath(associated: true, router: "172.20.10.1", route: "en0")
    check(tether.mayDial(on: tether, online: true, replacingPhone: true), "stable phone can be replaced")
    check(!tether.mayDial(on: vpn, online: true, replacingPhone: true), "phone replacement also checks the route after wake")
    var split = wifi
    split.vpnServiceActive = WiFiPath.activeVPN(in: "* (Connected) id VPN (example)") == true
    check(split.protectedByTunnel && !split.viaTunnel, "connected split VPN protects physical Wi-Fi")
    check(WiFiPath.activeVPN(in: "* (Disconnected) id VPN (example)") == false, "an idle VPN profile does not block handoff")
    check(WiFiPath.activeVPN(in: "* (Connecting) id VPN (example)") == true, "protect tunnel setup")
    check(!wifi.mayDial(on: split, online: false), "cancel pending dial when a split VPN starts")
    check(WiFiPath.activeVPN(in: "", status: 1) == nil, "failed VPN read is not an inactive VPN")
    check(WiFiPath.activeVPN(in: "partial", status: 9) == nil, "discard partial VPN status on timeout")
    check(WiFiPath.activeVPN(in: "") == nil, "empty service output is unknown")
    var alternate = wifi
    alternate.nextHop = "192.0.2.9"
    check(!wifi.mayDial(on: alternate, online: false), "changed route on the same interface cancels a dial")
    var trial = wifi
    trial.wifiAddresses = ["192.0.2.42", "2001:db8::42"]
    check(trial.canVerifyTrial(source: "2001:db8::42"), "an IPv6 Wi-Fi probe verifies the trial")
    check(!trial.canVerifyTrial(source: "2001:db8::10"), "reject unrelated IPv6 sources")
    check(!trial.canVerifyTrial(source: "198.51.100.1"), "an Ethernet probe cannot certify Wi-Fi even with a Wi-Fi default")
    check(!trial.canVerifyTrial(source: nil), "unknown source does not certify Wi-Fi")
    check(trial.canVerifyTrial(source: "192.0.2.42"), "probe from Wi-Fi can verify its trial")
    let lostVPN = WiFiPath(associated: false, router: nil, route: "utun1")
    for _ in 0..<2 { g.observe(before: lostVPN, after: lostVPN, online: false) }
    check(g.due, "stale tunnel does not mask a lost physical link")
    let moved = WiFiPath(associated: true, router: wifi.router, route: wifi.route, channel: 44)
    g.observe(before: moved, after: moved, online: false)
    check(g.failures == 1, "new link gets its own outage clock")
    check(rememberedMatches(saved: [car, home], seen: [home, car], preferred: home) == [home, car], "local preference wins")
    check(rememberedMatches(saved: [car], seen: [home, car], preferred: home) == [car], "priority cannot add unsaved networks")
}
// saved-network join: macOS's temporary refusals are retried, not benched for 10 min
do {
    let tmpErr = "Failed to join network \(home).\nError: -3900  The operation couldn’t be completed. tmpErr"
    let notFound = "Could not find network \(home)."
    check(isTransientJoinError(tmpErr), "-3900 tmpErr is a temporary refusal")
    check(isTransientJoinError(notFound), "network not found right after a scan is temporary")
    check(!isTransientJoinError("join timed out (exit 9)"), "a timed-out join is not retried")
    let cwTimeout = "Error: -3905  The operation couldn’t be completed."
    check(isTransientJoinError(cwTimeout), "a CoreWLAN join timeout is retried too")
    check(isTransientJoinError("Error: -3900  The operation couldn’t be completed."), "a CoreWLAN invalid-parameter error is retried")
    check(!isTransientJoinError("Error: -3909  Association denied"), "an association refused by the network is not retried")
    check(!isTransientJoinError("Error: -1  launch failed"), "an unknown negative code is not retried")
    check(!isTransientJoinError("Error: 3900  no minus sign"), "the minus sign is part of the code")
    check(!isTransientJoinError("Wi-Fi interface unavailable"), "a missing interface is not retried")
    check(joinErrorText(-3905, "timed out") == "Error: -3905  timed out", "both join routes format errors alike")
    check(transientPhoneJoinError(tmpErr) && transientPhoneJoinError(notFound), "the phone join still retries its two answers")
    check(!transientPhoneJoinError(cwTimeout), "the phone join's rule is unchanged: a timeout is not retried there")

    // `wanted` is read each time, so a test can flip it while the join is paused.
    // `asked` records, for each time the choice was consulted, whether a pause had
    // already happened. A refusal is checked before its pause and again after it.
    func run(_ results: [String?], wanted: @escaping () -> Bool = { true }) -> (JoinOutcome, pauses: Int, calls: Int, asked: [Bool]) {
        var queue = results, pauses = 0, calls = 0, asked: [Bool] = []
        let out = joinRetryingTransient(attempt: { calls += 1; return queue.removeFirst() },
                                        pause: { pauses += 1 },
                                        stillWanted: { asked.append(pauses > 0); return wanted() })
        return (out, pauses, calls, asked)
    }
    let second = run([tmpErr, nil])
    check(second.0 == JoinOutcome(error: nil, tries: 2) && second.pauses == 1, "a -3900 refusal is retried and the second try joins")
    let third = run([notFound, tmpErr, nil])
    check(third.0 == JoinOutcome(error: nil, tries: 3) && third.pauses == 2, "up to three tries for temporary refusals")
    let never = run([tmpErr, tmpErr, tmpErr, nil])
    check(never.0.error == tmpErr && never.0.tries == 3 && never.calls == 3 && never.pauses == 2 && !never.0.superseded,
          "gives up after three temporary refusals, with no pause after the last")
    check(never.0.transient && never.3 == [false, true, false, true], "each refusal asks the choice before and after its pause")
    check(second.3 == [false, true], "one refusal asks the choice before and after its pause")
    let hard = run(["join timed out (exit 9)", nil])
    check(hard.0.tries == 1 && hard.pauses == 0 && !hard.0.transient && hard.3.isEmpty, "other failures are not retried and never ask the choice")
    let first = run([nil])
    check(first.0 == JoinOutcome(error: nil, tries: 1) && first.pauses == 0 && first.3.isEmpty, "a first-try join needs no pause and no choice")
    let stopped = run([tmpErr, nil], wanted: { false })
    check(stopped.0.superseded && stopped.0.tries == 1 && stopped.calls == 1 && stopped.0.error == tmpErr && stopped.pauses == 0,
          "a join no longer wanted stops before the pause and is reported as superseded, not failed")
    // Wanted before the pause, not wanted after it: the Mac moved to another link meanwhile.
    var askCount = 0
    let moved = run([tmpErr, nil], wanted: { askCount += 1; return askCount == 1 })
    check(moved.0.superseded && moved.pauses == 1 && moved.calls == 1, "a retry stopped by a newer link during the pause is superseded")
    // Wanted throughout, but the queue would allow a 4th try: never taken.
    var asks = 0
    let bounded = run([tmpErr, tmpErr, nil], wanted: { asks += 1; return true })
    check(bounded.0.tries == 3 && bounded.0.error == nil && asks == 4, "three tries total, however often the choice is wanted")

    let phoneLink = WiFiPath(associated: true, router: "172.20.10.1", route: "en0")
    let dropped = WiFiPath(associated: false, router: nil, route: nil)
    let otherWiFi = WiFiPath(associated: true, router: "192.0.2.1", route: "en0")
    check(phoneLink.mayRetryJoin(on: phoneLink), "retry while still on the link the search started from")
    check(phoneLink.mayRetryJoin(on: dropped), "retry when the failed join dropped the link")
    check(!phoneLink.mayRetryJoin(on: otherWiFi), "never retry over a network someone else joined")
    check(!phoneLink.mayRetryJoin(on: nil), "no retry when the link cannot be read")

    // The short bench must end before the next look (poll x look-back count), or that
    // look still reads "cooling down" and the real wait doubles.
    let lookInterval = 15.0 * 4
    check(kWiFiRefusedCooldownSeconds < lookInterval, "a refused join's pause ends before the next look")
    check(benchSeconds(failures: 1, transientJoin: true) == kWiFiRefusedCooldownSeconds, "a refused join sits out the short pause")
    check(benchSeconds(failures: 2, transientJoin: true) == kWiFiRefusedCooldownSeconds * 2, "repeat refusals back off")
    check(benchSeconds(failures: 20, transientJoin: true) == 7200, "the refusal backoff keeps the 2 h cap")
    check(benchSeconds(failures: 1, transientJoin: false) == 600, "no internet still sits out 10 min")
    check(benchSeconds(failures: 2, transientJoin: false) == 1200, "no internet still doubles")
    check(benchSeconds(failures: 0, transientJoin: false) == 600, "a zero count is treated as the first failure")

    // Join targets: CoreWLAN joins by the scanned object; a name alone falls back to
    // networksetup. The strongest hit per saved name is kept; unsaved names never are.
    func hit(_ name: String?, _ rssi: Int, _ index: Int) -> ScanHit { ScanHit(name: name, rssi: rssi, index: index) }
    let saved = [home, car]
    let full = WiFiDiscovery(names: nil, saved: saved, scan: [hit(home, -50, 0), hit(home, -70, 1), hit(car, -60, 2), hit("Not Saved", -10, 3)])
    check(full.seen == [home, car, "Not Saved"], "all named networks are seen")
    check(full.targets == [home: hit(home, -50, 0), car: hit(car, -60, 2)], "the strongest hit of each saved network is the join target")
    check(full.targets["Not Saved"] == nil, "a network nobody saved gets no join target")
    let unnamedHit = WiFiDiscovery(names: nil, saved: saved, scan: [hit(nil, -40, 0), hit("", -41, 1)])
    check(unnamedHit.seen.isEmpty && unnamedHit.unnamed == 0 && unnamedHit.targets.isEmpty, "scan-only hits carry no unnamed count and no targets")
    let noScan = WiFiDiscovery(names: [home], saved: saved)
    check(noScan.seen == [home] && noScan.targets.isEmpty, "a name-only result has no join target")
    var directed = noScan
    directed.remember(hit(car, -65, 9), as: car)
    check(directed.targets[car] == hit(car, -65, 9), "a directed scan hit becomes the join target")
    directed.remember(hit(home, -90, 8), as: home)
    check(directed.targets[home] == nil, "a directed hit for a name a full scan already saw is not needed")
    var unsavedDirected = noScan
    unsavedDirected.remember(hit("Not Saved", -30, 5), as: "Not Saved")
    check(unsavedDirected.targets["Not Saved"] != nil, "the caller only asks for saved names; the store keeps what it is given")
    let tied = WiFiDiscovery(names: nil, saved: saved, scan: [hit(home, -60, 0), hit(home, -60, 1)])
    check(tied.targets[home] == hit(home, -60, 0), "equal signal keeps the first hit")
    let emptySaved = WiFiDiscovery(names: nil, saved: [], scan: [hit(home, -50, 0)])
    check(emptySaved.targets.isEmpty, "no saved networks: no join targets")
}
for suite in suites { UserDefaults.standard.removePersistentDomain(forName: suite) }
print(failures == 0 ? "ALL PASS" : "\(failures) FAILED")
exit(failures == 0 ? 0 : 1)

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
// What curl printed: the page, the status, the address the request left from.
do {
    let apple = WebCheck(exit: 0, output: "<BODY>Success</BODY>\n200\n192.0.2.4", expecting: "Success")
    check(apple.passed && apple.localAddress == "192.0.2.4", "the expected page passes, with the address it came over")
    let google = WebCheck(exit: 0, output: "204\n192.0.2.4", expecting: nil)
    check(google.passed && google.localAddress == "192.0.2.4", "an empty 204 passes")
    let login = WebCheck(exit: 0, output: "<html>Log in\n200\n192.0.2.4", expecting: "Success")
    check(!login.passed && login.answered, "a login page is an answer, not a pass")
    let redirect = WebCheck(exit: 0, output: "302\n192.0.2.4", expecting: nil)
    check(!redirect.passed && redirect.answered, "a redirect to a login page is an answer, not a pass")
    let timeout = WebCheck(exit: 28, output: "000", expecting: "Success")
    check(!timeout.passed && !timeout.answered && timeout.localAddress == nil, "a timeout is no answer")
    let silent = WebCheck(exit: 28, output: "000\n192.0.2.4", expecting: nil)
    check(!silent.passed && !silent.answered, "a connection that never sent a page is no answer")
    check(!WebCheck(exit: -1, output: "launch failed: x", expecting: "Success").answered, "a check that could not run is no answer")
    check(!WebCheck(exit: 9, output: "", expecting: nil).passed, "a killed check does not pass")
}
// The two sites are asked together and the first good answer decides.
do {
    let began = Date()
    let first = race([{ @Sendable in Thread.sleep(forTimeInterval: 5); return 1 }, { @Sendable in 2 }], until: { $0 == 2 })
    check(first == [2] && Date().timeIntervalSince(began) < 4, "a good answer does not wait for the slow site")
    check(race([{ @Sendable in 1 }, { @Sendable in 3 }], until: { $0 == 2 }).sorted() == [1, 3], "with no good answer every result is in")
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
    // A Wi-Fi that stays connected gets eight failed checks (each check can take up to
    // 13 s, so 2 to 4 min): the 2026-12-21 switch to the phone came after four.
    for _ in 0..<7 { g.observe(before: wifi, after: wifi, online: false) }
    check(!g.due, "seven failures on the new route are not enough while associated")
    g.observe(before: wifi, after: wifi, online: false)
    check(g.due, "lasting ordinary Wi-Fi outage still reaches the phone")
    g.observe(before: wifi, after: wifi, online: true)
    check(!g.due && g.failures == 0, "recovery clears the clock")
    for _ in 0..<23 { g.observe(before: wifi, after: wifi, online: false, slow: true) }
    check(!g.due, "pages time out but pings are answered: the Wi-Fi is kept past eight checks")
    g.observe(before: wifi, after: wifi, online: false, slow: true)
    check(g.due, "a Wi-Fi that serves no page for 24 checks is left all the same")
    g = OutageGate()
    for _ in 0..<9 { g.observe(before: wifi, after: wifi, online: false, slow: true) }
    g.observe(before: wifi, after: wifi, online: false)
    check(!g.due, "one lost ping among slow checks does not end the wait")
    for _ in 0..<6 { g.observe(before: wifi, after: wifi, online: false); g.observe(before: wifi, after: wifi, online: false, slow: true) }
    check(!g.due, "seven unanswered checks are not enough")
    g.observe(before: wifi, after: wifi, online: false)
    check(g.due && g.failures == 23, "eight unanswered checks are, whatever came between")
    var phoneGate = OutageGate()
    var onPhone = WiFiPath(associated: true, router: "172.20.10.1", route: "en0")
    for _ in 0..<3 { phoneGate.observe(before: onPhone, after: onPhone, online: false) }
    check(!phoneGate.due, "four failed checks still decide on the phone")
    var slowPhone = OutageGate()
    for _ in 0..<4 { slowPhone.observe(before: onPhone, after: onPhone, online: false, slow: true) }
    check(slowPhone.due, "a slow phone still gets its Wi-Fi search after four")
    phoneGate.observe(before: onPhone, after: onPhone, online: false)
    check(phoneGate.due, "the phone keeps its old four-check rule")
    // A phone with no internet: a saved Wi-Fi paused only for having no internet is tried again.
    var ownPhone = onPhone
    applyLinkNames(&ownPhone, associatedName: phone)
    var strangerPhone = onPhone
    applyLinkNames(&strangerPhone, associatedName: car)
    var atHome = WiFiPath(associated: true, router: "192.0.2.1", route: "en0")
    applyLinkNames(&atHome, associatedName: home)
    check(deadPhoneRetry(path: ownPhone, hotspot: phone), "the configured phone, with no internet, gets its Wi-Fi tried again")
    check(!deadPhoneRetry(path: nil, hotspot: phone), "an unreadable link: ordinary rules")
    var namedLikePhone = atHome
    namedLikePhone.phoneName = phone
    check(!deadPhoneRetry(path: namedLikePhone, hotspot: phone), "a link off the phone subnet is not the phone, whatever name it carries")
    check(!deadPhoneRetry(path: strangerPhone, hotspot: phone), "another phone is someone's choice: ordinary rules")
    check(!deadPhoneRetry(path: onPhone, hotspot: phone), "a phone whose name cannot be read is not proven to be the configured one")
    check(!deadPhoneRetry(path: atHome, hotspot: phone) && !deadPhoneRetry(path: WiFiPath(associated: false, router: nil, route: nil), hotspot: phone),
          "off the phone: ordinary rules")
    check(!deadPhoneRetry(path: ownPhone, hotspot: ""), "no hotspot name: ordinary rules")
    check(!deadPhoneRetry(path: ownPhone, hotspot: phone, handJoined: true) && !deadPhoneRetry(path: ownPhone, hotspot: phone, autoJoin: false)
          && !deadPhoneRetry(path: ownPhone, hotspot: phone, manualJoining: true),
          "a hand-chosen phone, Auto-join off or a manual join in progress: ordinary rules")
    do {
        let start = Date(timeIntervalSince1970: 1_800_000_000)
        var b = WiFiBenches()
        b.bench(home, kind: .failed, now: start, noInternet: true)
        check(b.retryableFromDeadPhone(home, now: start.addingTimeInterval(1)), "a Wi-Fi paused for having no internet is tried again from a dead phone")
        check(!b.retryableFromDeadPhone(home, now: start.addingTimeInterval(600)), "not once its pause has run out: nothing to lift")
        check(!b.retryableFromDeadPhone(car, now: start), "a Wi-Fi with no pause is nothing special")
        b.bench(home, kind: .refused, now: start.addingTimeInterval(60))
        check(!b.retryableFromDeadPhone(home, now: start.addingTimeInterval(60 + 44)), "a Wi-Fi macOS just refused waits its short pause")
        b.bench(home, kind: .failed, now: start.addingTimeInterval(60), noInternet: true)
        check(!b.retryableFromDeadPhone(home, now: start.addingTimeInterval(60 + 44)),
              "a no-internet failure behind a running refusal does not lift that refusal")
        check(b.benched(home, now: start.addingTimeInterval(1259)) != nil && b.benched(home, now: start.addingTimeInterval(1260)) == nil,
              "and that second no-internet failure still backs off for 20 min")
        b.bench(car, kind: .failed, now: start)
        check(!b.retryableFromDeadPhone(car, now: start.addingTimeInterval(1)), "a Wi-Fi whose join failed for another reason waits its pause")
    }
    // The hold: back on a Wi-Fi from a dead phone, the phone is not dialed from it for 10 minutes.
    let returned = Date(timeIntervalSince1970: 1_800_000_000), soon = returned.addingTimeInterval(30)
    let hold = PhoneHold(wifi: home, since: returned)
    var elsewhere = atHome
    applyLinkNames(&elsewhere, associatedName: car)
    check(hold.until == returned.addingTimeInterval(600), "the hold lasts 10 minutes from the return")
    check(phoneHeldOff(hold, online: false, path: atHome, now: soon),
          "back on the Wi-Fi it went to, a dead link does not send the Mac to the phone again")
    check(!phoneHeldOff(hold, online: false, path: atHome, now: hold.until), "the hold ends at its 10 minutes")
    check(!phoneHeldOff(hold, online: true, path: atHome, now: soon), "internet over the Wi-Fi itself ends the hold")
    check(!phoneHeldOff(hold, online: false, path: elsewhere, now: soon), "on another network the ordinary outage rules apply")
    check(!phoneHeldOff(hold, online: false, path: ownPhone, now: soon), "on the phone the hold does not apply")
    check(!phoneHeldOff(nil, online: false, path: atHome, now: soon), "no hold recorded: ordinary rules")
    var followed = hold
    followed.follow(to: car)
    check(phoneHeldOff(followed, online: false, path: elsewhere, now: soon) && phoneHeldOff(followed, online: false, path: atHome, now: soon),
          "a hold that followed a join covers both the new Wi-Fi and the one it left")
    check(followed.until == hold.until, "following a join does not extend the hold")
    check(!phoneHeldOff(hold, online: false, path: nil, now: soon), "an unreadable link holds nothing")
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
    var tether = WiFiPath(associated: true, router: "172.20.10.1", route: "en0")
    let unidentified = tether
    applyLinkNames(&tether, associatedName: phone)
    var switched = tether
    applyLinkNames(&switched, associatedName: car)
    check(tether == switched && !tether.mayDial(on: switched, online: true, replacingPhone: true),
          "a changed phone name during wake cancels replacement even on an identical route")
    check(!tether.mayDial(on: unidentified, online: true, replacingPhone: true) &&
          !unidentified.mayDial(on: unidentified, online: true, replacingPhone: true),
          "a lost or missing phone identity cannot authorize replacement")
    check(tether.retryStop(on: switched) == .movedAway && !tether.mayDial(on: switched, online: false),
          "a different phone on the same route stops retries and ordinary dials")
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
    let cwTimeout = "Error: -3905  The operation couldn’t be completed. (CoreWLAN error -3905.)"
    check(isTransientJoinError(tmpErr), "-3900 tmpErr is a temporary refusal")
    check(isTransientJoinError(notFound), "network not found right after a scan is temporary")
    check(isTransientJoinError("Error: -3900  The operation couldn’t be completed."), "a CoreWLAN invalid-parameter error is retried")
    check(!isTransientJoinError(cwTimeout), "a join timeout is not retried: the association may still complete")
    check(!isTransientJoinError("join timed out (exit 9)"), "a timed-out command is not retried")
    check(!isTransientJoinError("Error: -3909  Association denied"), "an association refused by the network is not retried")
    check(!isTransientJoinError("Error: -1  launch failed"), "an unknown negative code is not retried")
    check(!isTransientJoinError("Error: -39000  wrong length"), "a longer code is not the same code")
    check(!isTransientJoinError("Error: 3900  no minus sign"), "the minus sign is part of the code")
    check(!isTransientJoinError("Wi-Fi interface unavailable"), "a missing interface is not retried")
    check(joinErrorText(-3905, "timed out") == "Error: -3905  timed out", "both join routes format errors alike")
    check(joinErrorText(-3901, "two\nlines") == "Error: -3901  two lines", "a direct error is one line, so a later split cannot be fooled by it")
    check(joinErrorCode("Error: -3900  x") == -3900 && joinErrorCode("no code") == nil, "the error code is read from an error line")
    // A saved network's name is part of networksetup's answer, after "Failed to join
    // network ". The real code is on the next line and must be the one that decides.
    let oddName = "Failed to join network Error: -3905 net.\nError: -3900  The operation couldn’t be completed. tmpErr"
    check(joinErrorCode(oddName) == -3900 && isTransientJoinError(oddName) && !timedOutJoin(oddName),
          "a network name that contains an error code does not decide: the real error line does")
    let oddName2 = "Failed to join network Could not find network box.\nError: -3909  Association denied"
    check(!isTransientJoinError(oddName2), "a network name that contains \"Could not find network\" does not make a denial a refusal")
    check(isTransientJoinError("Could not find network " + home + ".") && isTransientJoinError(kJoinNotFound), "the not-found answer is still a refusal")
    let oddName3 = "Failed to join network Error: -3905 a.\nError: -3909  Association denied"
    check(!timedOutJoin(oddName3) && !isTransientJoinError(oddName3), "a name with a timeout-looking line does not send a denial to the trial")
    check(joinErrorCode("Error: -  x") == nil, "a code needs digits")
    // Text before "Error: -" on a line is never read as the code, even when it holds digits
    // where a code would sit (8 characters in, the length of "Error: -").
    check(joinErrorCode("Network 3905 then Error: -1") == nil && joinErrorCode("Network 3900 Error: -3909") == nil,
          "an error code counts only at the start of a line")
    check(joinErrorCode("Error: -  x") == nil, "a code needs digits")
    check(transientPhoneJoinError(tmpErr) && transientPhoneJoinError(notFound), "the phone join still retries its two answers")
    check(!transientPhoneJoinError(cwTimeout), "the phone join's rule is unchanged: a timeout is not retried there")

    // When the direct route is refused, the same try falls back to networksetup and
    // the answer carries both. The by-name answer decides what happens next.
    let bothRefused = "Error: -3900  The operation couldn’t be completed." + kByNameAnswer + tmpErr
    check(isTransientJoinError(bothRefused), "a refusal by both routes is retried")
    check(!timedOutJoin(bothRefused), "a refusal by both routes is not a timeout")
    let directRefusedNameTimedOut = "Error: -3900  refused" + kByNameAnswer + "join timed out (exit 15)"
    check(!isTransientJoinError(directRefusedNameTimedOut) && !timedOutJoin(directRefusedNameTimedOut),
          "after a direct refusal, a by-name timeout keeps networksetup's own handling")
    let directRefusedNameDenied = "Error: -3900  refused" + kByNameAnswer + "Failed to join network \(home).\nError: -3909  denied"
    check(!isTransientJoinError(directRefusedNameDenied), "after a direct refusal, a by-name denial is not retried")
    check(joinVerdict(bothRefused) == Substring(tmpErr), "the verdict is the by-name answer")
    // Split at the FIRST separator: the direct part never holds one, while the name in
    // networksetup's answer can. Splitting at the last one would judge "Error: -3909  denied"
    // without its network line, which changes nothing here, but with a name that ends in
    // a code-like line it would judge the name.
    let nameHoldsSeparator = "Error: -3900  refused" + kByNameAnswer + "Failed to join network a" + kByNameAnswer + "b.\nError: -3909  denied"
    check(joinVerdict(nameHoldsSeparator) == Substring("Failed to join network a" + kByNameAnswer + "b.\nError: -3909  denied"),
          "the verdict starts at the first separator, so a name holding one is still part of the by-name answer")
    check(!isTransientJoinError(nameHoldsSeparator) && !timedOutJoin(nameHoldsSeparator),
          "a network name that contains the separator does not change the verdict")
    check(joinVerdict(cwTimeout) == Substring(cwTimeout), "a single answer is its own verdict")
    check(timedOutJoin(cwTimeout), "a CoreWLAN timeout is recognised")
    check(!timedOutJoin(tmpErr) && !timedOutJoin(notFound), "a refusal is not a timeout")
    check(!timedOutJoin("join timed out (exit 9)"), "networksetup killed at its limit keeps its old handling")
    check(!timedOutJoin("Error: -3909  Association denied"), "a denial is not a timeout")
    check(!timedOutJoin("Error: -39050  wrong length"), "a longer code is not the timeout code")

    // `answers` is read each time the choice is consulted. `asked` records the pause
    // count at each of those moments: a refusal asks before its pause (same count as
    // the previous ask) and again after it (count + 1).
    func run(_ results: [String?], answers: [JoinStop?] = []) -> (JoinOutcome, JoinStop?, pauses: Int, calls: Int, asked: [Int]) {
        var queue = results, pauses = 0, calls = 0, asked: [Int] = [], next = answers.makeIterator()
        let (outcome, stop) = joinRetryingTransient(
            attempt: { calls += 1; return JoinAnswer(queue.removeFirst()) },
            pause: { pauses += 1 },
            stillWanted: { asked.append(pauses); return next.next() ?? nil })
        return (outcome, stop, pauses, calls, asked)
    }
    let second = run([tmpErr, nil])
    check(second.0 == JoinOutcome(error: nil, tries: 2) && second.1 == nil && second.pauses == 1, "a -3900 refusal is retried and the second try joins")
    check(second.4 == [0, 1], "one refusal asks the choice before and after its pause")
    let third = run([notFound, tmpErr, nil])
    check(third.0 == JoinOutcome(error: nil, tries: 3) && third.pauses == 2, "up to three tries for temporary refusals")
    let never = run([tmpErr, tmpErr, tmpErr, nil])
    check(never.0.error == tmpErr && never.0.tries == 3 && never.calls == 3 && never.pauses == 2 && never.1 == nil,
          "gives up after three temporary refusals, with no pause after the last")
    check(never.0.transient && never.4 == [0, 1, 1, 2], "each refusal asks the choice before and after its pause")
    let hard = run(["join timed out (exit 9)", nil])
    check(hard.0.tries == 1 && hard.pauses == 0 && !hard.0.transient && hard.4.isEmpty, "other failures are not retried and never ask the choice")
    let first = run([nil])
    check(first.0 == JoinOutcome(error: nil, tries: 1) && first.pauses == 0 && first.4.isEmpty, "a first-try join needs no pause and no choice")

    // Not wanted before the pause: stop at once, name the reason, never pause.
    let stopped = run([tmpErr, nil], answers: [.notWanted])
    check(stopped.1 == .notWanted && stopped.0.tries == 1 && stopped.calls == 1 && stopped.0.error == tmpErr && stopped.pauses == 0,
          "a join no longer wanted stops before the pause, with its reason")
    // Wanted before the pause, the Mac elsewhere after it.
    let moved = run([tmpErr, nil], answers: [nil, .movedAway])
    check(moved.1 == .movedAway && moved.pauses == 1 && moved.calls == 1 && moved.0.error == tmpErr, "a retry stopped by a newer link during the pause names that reason")
    // Wanted throughout, but the queue would allow a 4th try: never taken.
    let bounded = run([tmpErr, tmpErr, nil])
    check(bounded.0.tries == 3 && bounded.0.error == nil && bounded.4 == [0, 1, 1, 2], "three tries total, however often the choice is wanted")
    // The reason is reported for the stop only; an exhausted retry reports none.
    let unreadable = run([notFound, nil], answers: [.linkUnreadable])
    check(unreadable.1 == .linkUnreadable && unreadable.pauses == 0, "an unreadable link is its own stop reason")
    let joinedLate = run([tmpErr, nil], answers: [.joined])
    check(joinedLate.1 == .joined && joinedLate.calls == 1, "a join that went through by another route is reported as joined")

    // Whether a join started on a link may be tried again, given the link now.
    let phoneLink = WiFiPath(associated: true, router: "172.20.10.1", route: "en0")
    let dropped = WiFiPath(associated: false, router: nil, route: nil)
    let otherWiFi = WiFiPath(associated: true, router: "192.0.2.1", route: "en0")
    check(phoneLink.retryStop(on: phoneLink) == nil, "retry while still on the link the search started from")
    check(phoneLink.retryStop(on: dropped) == nil, "retry when the failed join dropped the link")
    check(phoneLink.retryStop(on: otherWiFi) == .movedAway, "never retry over a network someone else joined")
    check(phoneLink.retryStop(on: nil) == .linkUnreadable, "an unreadable link is not read as a move")
    var backOnPhone = phoneLink
    backOnPhone.wifiAddresses = ["172.20.10.3"]
    check(phoneLink.retryStop(on: backOnPhone) == .movedAway, "a changed address on the same link counts as a change")

    // The short bench must end before the next look, or that look still reads
    // "cooling down" and the real wait doubles. Pinned against the real constants.
    // One look gap: the minimum a pause needs so the look after the refusal finds the
    // network eligible again (the common case is one transient refusal).
    // The derivation from the poll constants is the intent; the literals are the pin.
    let lookGap = Double(kHotspotLookbackChecks) * kPollSeconds
    check(kWiFiRefusedCooldownSeconds == 45 && lookGap == 60,
          "a refused join's pause ends before the next look")
    check(kPollSeconds == 15 && kHotspotLookbackChecks == 4, "the poll and look-back cadence the pause is sized for")
    check(benchSeconds(failures: 1, transientJoin: true) == kWiFiRefusedCooldownSeconds, "a refused join sits out the short pause")
    check(benchSeconds(failures: 2, transientJoin: true) == kWiFiRefusedCooldownSeconds * kWiFiRefusedBackoffFactor, "repeat refusals back off")
    check(benchSeconds(failures: 20, transientJoin: true) == 7200, "the refusal backoff keeps the 2 h cap")
    check(benchSeconds(failures: 1, transientJoin: false) == 600, "no internet still sits out 10 min")
    check(benchSeconds(failures: 2, transientJoin: false) == 1200, "no internet still doubles")
    check(benchSeconds(failures: 0, transientJoin: false) == 600, "a zero count is treated as the first failure")
    do {
        // A no-internet failure never shortens a pause still running. A refusal starts its own
        // short pause in place of a longer one, so a Wi-Fi that stays refused backs off alone.
        let start = Date(timeIntervalSince1970: 1_800_000_000)
        var b = WiFiBenches()
        b.bench(home, kind: .failed, now: start)
        b.bench(home, kind: .failed, now: start.addingTimeInterval(60))
        check(b.benched(home, now: start.addingTimeInterval(1259)) != nil && b.benched(home, now: start.addingTimeInterval(1260)) == nil,
              "a repeat no-internet failure while paused does not shorten the pause")
        check(b.repeats(home, kind: .failed) == 2 && b.repeats(home, kind: .refused) == 0, "both counts are kept")
        // The case that tells "never shorten" apart: a no-internet failure while a refusal's 45 s
        // pause is running is worth its own 10 min, not the seconds left on that refusal.
        b.bench(car, kind: .refused, now: start)            // 45 s
        b.bench(car, kind: .failed, now: start.addingTimeInterval(30))   // 10 min, past the refusal
        check(b.benched(car, now: start.addingTimeInterval(629)) != nil && b.benched(car, now: start.addingTimeInterval(630)) == nil,
              "a no-internet failure during a refusal pause keeps its own 10 min")
        // Here the refusal's pause is the longer one: a second refusal is worth 3 min.
        b.clear(car)
        b.bench(car, kind: .refused, now: start)
        b.bench(car, kind: .refused, now: start.addingTimeInterval(60))   // 3 min, to 240
        b.bench(car, kind: .failed, now: start.addingTimeInterval(90))    // 10 min, to 690
        check(b.benched(car, now: start.addingTimeInterval(689)) != nil && b.benched(car, now: start.addingTimeInterval(690)) == nil,
              "a repeat no-internet failure while paused does not shorten the pause")
        b.bench(phone, kind: .failed, now: start)           // 10 min
        b.bench(phone, kind: .failed, now: start.addingTimeInterval(60))   // 20 min
        b.bench(phone, kind: .failed, now: start.addingTimeInterval(700))  // 40 min, to 3100
        check(b.benched(phone, now: start.addingTimeInterval(3099)) != nil && b.benched(phone, now: start.addingTimeInterval(3100)) == nil,
              "a longer new pause replaces the shorter one still running")
        b.bench(home, kind: .refused, now: start.addingTimeInterval(120))
        check(b.benched(home, now: start.addingTimeInterval(164)) != nil && b.benched(home, now: start.addingTimeInterval(165)) == nil,
              "a refusal starts its short pause in place of a longer one")
        check(b.repeats(home, kind: .refused) == 1 && b.repeats(home, kind: .failed) == 2, "a refusal does not touch the no-internet count")
        b.bench("SyntheticCafe-Net", kind: .refused, now: start)
        check(b.benched("SyntheticCafe-Net", now: start.addingTimeInterval(44)) != nil && b.benched("SyntheticCafe-Net", now: start.addingTimeInterval(45)) == nil,
              "a first refusal still sits out its short pause")
        b.clear("SyntheticCafe-Net")
        check(b.benched("SyntheticCafe-Net", now: start) == nil && b.repeats("SyntheticCafe-Net", kind: .refused) == 0, "a cleared Wi-Fi has no pause and no count")
    }
    check(benchDurationText(45) == "45 s" && benchDurationText(90) == "90 s", "a short pause is logged in seconds, never as 0 min")
    check(benchDurationText(600) == "10 min" && benchDurationText(7200) == "120 min", "a long pause is logged in minutes")

    // Tries per look: three until macOS has refused this network, then one per look.
    check(joinTries(priorRefusals: 0) == 3, "a network macOS has not refused gets three tries in one look")
    check(joinTries(priorRefusals: 1) == 1 && joinTries(priorRefusals: 5) == 1, "a network macOS has refused gets one try per look")

    // The bench state the controller keeps. Its logic lives here, where the checks and the
    // CI mutants can reach it (a controller-only counter was once left unwritten).
    let t0 = Date(timeIntervalSince1970: 1_700_000_000)
    var benches = WiFiBenches()
    check(benches.benched(home, now: t0) == nil, "a network never benched is eligible")
    // Six no-internet failures in a row, each after the last bench ran out: 10, 20, 40, 80, 120, 120 min.
    var now = t0
    let expected: [TimeInterval] = [600, 1200, 2400, 4800, 7200, 7200]
    var pauses: [TimeInterval] = []
    for _ in expected {
        check(benches.benched(home, now: now) == nil, "the next failure comes after the last bench ran out")
        pauses.append(benches.bench(home, kind: .failed, now: now))
        now = benches.benched(home, now: now)! + 1
    }
    check(pauses == expected, "repeat no-internet failures double the pause up to 2 h")
    check(benches.repeats(home, kind: .failed) == 6 && benches.repeats(home, kind: .refused) == 0, "no-internet failures are counted, refusals are not")
    // Refusals on another network: the short pause, doubling.
    var refusals: [TimeInterval] = []
    now = t0
    for _ in 1...3 {
        refusals.append(benches.bench(car, kind: .refused, now: now))
        now = benches.benched(car, now: now)! + 1
    }
    check(refusals == [45, 180, 720], "repeat refusals back off four times each")
    // The two kinds do not touch each other's counts.
    _ = benches.bench(home, kind: .refused, now: now)
    check(benches.repeats(home, kind: .refused) == 1 && benches.repeats(home, kind: .failed) == 6, "a refusal does not touch the no-internet count")
    check(benches.pause(home, kind: .failed).seconds == 7200 && benches.pause(home, kind: .failed).repeats == 7, "the no-internet backoff survives a run of refusals")
    now = benches.benched(home, now: now)! + 1
    _ = benches.bench(home, kind: .failed, now: now)
    check(benches.repeats(home, kind: .failed) == 7 && benches.repeats(home, kind: .refused) == 1, "a no-internet failure does not touch the refusal count")
    // A joined network starts its refusals over; its no-internet count stands until it passes its trial.
    benches.forgetRefusals(home)
    check(benches.repeats(home, kind: .refused) == 0 && benches.repeats(home, kind: .failed) == 7, "a join starts the refusals over and keeps the no-internet count")
    check(benches.pause(home, kind: .refused).seconds == kWiFiRefusedCooldownSeconds, "the next refusal after a join is the first again")
    // A passed trial (or a lid open) ends the bench and forgets both counts.
    benches.clear(home)
    check(benches.benched(home, now: t0) == nil && benches.repeats(home, kind: .failed) == 0 && benches.repeats(home, kind: .refused) == 0, "a passed trial ends the bench and forgets both counts")
    check(benches.pause(home, kind: .failed).seconds == 600 && benches.pause(home, kind: .refused).seconds == kWiFiRefusedCooldownSeconds, "after a pass both kinds start at their first pause")
    // Other networks are not touched by clearing one.
    check(benches.repeats(car, kind: .refused) == 3, "clearing one network leaves the others")
    // An expired bench is forgotten; its count stays, so the next failure still backs off.
    benches.expire(now: now.addingTimeInterval(3600))
    check(benches.until.isEmpty && benches.repeats(car, kind: .refused) == 3 && benches.pause(car, kind: .refused).seconds == kWiFiRefusedCooldownSeconds * 64, "an expired bench is forgotten but its count stands")
    // Tries per hour for a network macOS keeps refusing: 3 on the first look, then one per
    // eligible look (the bench is dated from the start of the refused look).
    // Clock and looks from the base time, independent of the bench object's own dates.
    var refusedBenches = WiFiBenches(); var tries = 0.0; var nextLook = t0
    while nextLook < t0 + 3600 {
        if refusedBenches.benched(home, now: nextLook) == nil {
            tries += Double(joinTries(priorRefusals: refusedBenches.repeats(home, kind: .refused)))
            _ = refusedBenches.bench(home, kind: .refused, now: nextLook)
        }
        nextLook = nextLook.addingTimeInterval(lookGap)
    }
    check(tries == 6, "a network macOS keeps refusing gets 6 tries in the first hour, not 9")

    // A bench that has run out no longer blocks the network, even before the sweep removes it.
    var live = WiFiBenches()
    _ = live.bench(home, kind: .refused, now: t0)
    check(live.benchedNames(now: t0) == [home], "a running bench blocks the network")
    check(live.benchedNames(now: t0.addingTimeInterval(kWiFiRefusedCooldownSeconds)).isEmpty,
          "an expired bench no longer blocks the network, even before the sweep")

    // The trial decision for a Wi-Fi Maxbar just joined, and for a join that timed out.
    let trial = 45.0
    func decide(link: TrialLink, online: Bool, elapsed: Double, fromTimeout: Bool, reached: Bool = false) -> TrialVerdict {
        trialDecision(link: link, online: online, elapsed: elapsed, trialSeconds: trial, fromTimeout: fromTimeout, reached: reached)
    }
    check(decide(link: .target, online: true, elapsed: 1, fromTimeout: false) == .passed, "internet over the Wi-Fi passes the trial at once")
    check(decide(link: .phone, online: true, elapsed: 1, fromTimeout: false) == .fellToPhone, "a phone link right after a join means the Wi-Fi led back to the phone")
    check(decide(link: .target, online: false, elapsed: trial - 1, fromTimeout: false) == .watching, "no internet yet: keep watching")
    check(decide(link: .target, online: false, elapsed: trial, fromTimeout: false) == .noInternet, "no internet when the trial runs out: the Wi-Fi failed")
    // A timed-out join: the Mac can still be on the phone, or between links, while the switch finishes.
    check(decide(link: .phone, online: true, elapsed: trial - 1, fromTimeout: true) == .watching, "still on the phone right after a timed-out join is not a verdict")
    check(decide(link: .phone, online: true, elapsed: trial, fromTimeout: true) == .refused, "still on the phone when the trial runs out means the join was refused")
    check(decide(link: .none, online: false, elapsed: trial, fromTimeout: true) == .refused, "a timed-out join that never reached the Wi-Fi is a refusal, not \"no internet\"")
    check(decide(link: .target, online: true, elapsed: 1, fromTimeout: true) == .passed, "a timed-out join that reaches the Wi-Fi with internet passes at once")
    check(decide(link: .target, online: false, elapsed: trial, fromTimeout: true) == .noInternet, "a timed-out join that reaches a Wi-Fi with no internet fails the trial")
    check(decide(link: .target, online: false, elapsed: trial - 1, fromTimeout: true) == .watching, "a timed-out join on the Wi-Fi with no internet yet still waits")
    check(decide(link: .phone, online: true, elapsed: trial, fromTimeout: false) == .fellToPhone, "an ordinary join that ends on the phone is a fall back to the phone")

    // Where the Mac is during a trial, and whether that counts as the Wi-Fi under trial.
    func link(fromTimeout: Bool, onPhone: Bool = false, associated: Bool = true, name: String?, saved: Bool = true) -> TrialLink {
        trialLink(fromTimeout: fromTimeout, onPhone: onPhone, associated: associated, currentName: name, target: home, onSavedNetwork: saved)
    }
    check(link(fromTimeout: false, name: nil) == .otherLink && !trialReached(link: .otherLink),
          "after a join that went through, an associated link whose name cannot be read is not proven to be the target")
    check(link(fromTimeout: false, associated: false, name: nil) == .target && decide(link: .target, online: false, elapsed: 1, fromTimeout: false) == .watching,
          "after a join that went through, no link yet is not a fall back to the phone: the trial waits, as before")
    check(link(fromTimeout: false, name: car) == .otherLink, "after a join that went through, a different readable network is not the target")
    check(decide(link: .otherLink, online: true, elapsed: 1, fromTimeout: false) == .inconclusive, "another network that answers is never a pass for the target")
    check(link(fromTimeout: false, name: home, saved: false) == .otherLink, "a look-alike with the target's name is not the target after a join that went through either")
    check(link(fromTimeout: false, onPhone: true, name: nil) == .phone && !trialReached(link: .phone), "on the phone is never the Wi-Fi")
    check(link(fromTimeout: true, name: home) == .target, "a timed-out join is reached when the Mac is on that network with its saved security")
    check(link(fromTimeout: true, name: car) == .otherLink && !trialReached(link: .otherLink), "a timed-out join that ends on another network did not reach the target")
    check(link(fromTimeout: true, associated: false, name: nil) == .none, "a timed-out join with no link did not reach the target")
    check(link(fromTimeout: true, name: nil) == .otherLink && !trialReached(link: .otherLink), "an unreadable name does not prove a timed-out join reached the target")
    check(link(fromTimeout: true, name: home, saved: false) == .otherLink, "a timed-out join that ends on an open look-alike with the name did not reach the target")
    check(decide(link: .otherLink, online: true, elapsed: trial, fromTimeout: true) == .refused, "a timed-out join that ends on another network is a refusal")
    check(decide(link: .phone, online: false, elapsed: trial, fromTimeout: true) == .refused, "on the phone with no internet after a timed-out join: still a refusal, no re-dial")

    // A join that went through, then another network with no internet: the target did not hold.
    check(decide(link: .otherLink, online: false, elapsed: trial - 1, fromTimeout: false) == .watching,
          "after a join that went through, another network with no internet yet is watched, not dropped")
    check(decide(link: .otherLink, online: false, elapsed: trial, fromTimeout: false) == .leftTarget,
          "a join that went through, then another network with no internet: the target did not hold")
    check(decide(link: .otherLink, online: false, elapsed: trial, fromTimeout: true, reached: true) == .leftTarget,
          "a timed-out join that reached the target and then left it is judged as a join, not a refusal")
    check(decide(link: .phone, online: true, elapsed: 1, fromTimeout: true, reached: true) == .fellToPhone,
          "a timed-out join that reached the target and then fell to the phone is a fall back to the phone")
    check(decide(link: .none, online: false, elapsed: trial, fromTimeout: true, reached: true) == .noInternet,
          "a timed-out join that reached the target and lost the link with no internet failed its trial")
    check(decide(link: .none, online: false, elapsed: trial - 1, fromTimeout: true, reached: true) == .watching,
          "a reached target with no link yet is still watched")

    // A poll that cannot judge retires only a timed-out trial that never reached the target.
    check(timedOutTrialRetires(reached: false, sinceBegan: 90, trialSeconds: trial), "an unreached timed-out trial is retired at its deadline")
    check(!timedOutTrialRetires(reached: false, sinceBegan: 89, trialSeconds: trial), "an unreached timed-out trial waits until its deadline")
    check(!timedOutTrialRetires(reached: true, sinceBegan: 600, trialSeconds: trial),
          "a timed-out join that reached the target is judged, not retired, past the deadline")

    // A timed-out trial does not stay pending for ever on polls that could not judge it.
    check(timeoutTrialDeadline(trialSeconds: trial) == 90, "a timed-out trial's deadline is twice its trial")
    check(timeoutTrialMayStayPending(elapsed: 89, trialSeconds: trial) && !timeoutTrialMayStayPending(elapsed: 90, trialSeconds: trial),
          "past its deadline a timed-out trial is retired on a poll that could not judge it")

    // A saved network is known by name and kind of security: an impostor with its name
    // that offers less is not joined directly. Every pairing of saved kind and offered kinds.
    let secured = OfferedWiFiAuth(secured: true)
    let openAP = OfferedWiFiAuth(open: true)
    let oweAP = OfferedWiFiAuth(owe: true)
    let mixedAP = OfferedWiFiAuth(open: true, secured: true)
    check(accessPointMatchesSaved(.secured, offers: secured), "a secured access point may be a saved secured network")
    check(!accessPointMatchesSaved(.secured, offers: openAP), "an open access point with a saved secured network's name is not joined")
    check(!accessPointMatchesSaved(.secured, offers: oweAP), "an Enhanced Open access point is not a saved secured network")
    check(!accessPointMatchesSaved(.secured, offers: mixedAP), "an access point that also offers open access is not a saved secured network")
    check(!accessPointMatchesSaved(.secured, offers: OfferedWiFiAuth()), "an access point that reports no security type is not trusted")
    check(accessPointMatchesSaved(.open, offers: openAP) && !accessPointMatchesSaved(.open, offers: secured), "a saved open network matches only an open access point")
    check(!accessPointMatchesSaved(.open, offers: mixedAP), "a saved open network does not match an access point that also offers security")
    check(accessPointMatchesSaved(.owe, offers: oweAP) && !accessPointMatchesSaved(.owe, offers: openAP), "a saved Enhanced Open network matches only an Enhanced Open access point")
    check(!accessPointMatchesSaved(.unknown, offers: secured) && !accessPointMatchesSaved(.unknown, offers: openAP), "a saved network whose security is unknown is never joined directly")
    // The link the Mac is on counts as the saved network only with the saved kind of security.
    check(currentLinkMatchesSaved(.secured, linkSecurity: OfferedWiFiAuth(secured: true)), "a secured link may be the saved secured network")
    check(!currentLinkMatchesSaved(.secured, linkSecurity: OfferedWiFiAuth(open: true)), "an open link with a saved secured network's name is not that network")
    check(!currentLinkMatchesSaved(.unknown, linkSecurity: OfferedWiFiAuth(secured: true)), "a link to a network whose saved security is unknown is not trusted as joined")

    // Every security type CoreWLAN knows maps to exactly one kind; nothing falls through by default.
    let securedKinds: [WiFiSecurityKind] = [.wep, .wpaPersonal, .wpaPersonalMixed, .wpa2Personal, .personal, .dynamicWEP,
                                            .wpaEnterprise, .wpaEnterpriseMixed, .wpa2Enterprise, .enterprise,
                                            .wpa3Personal, .wpa3Enterprise, .wpa3Transition]
    check(WiFiSecurityKind.allCases.count == 17, "every CoreWLAN security type is listed")
    check(securedKinds.allSatisfy { savedWiFiAuth($0) == .secured }, "every password and enterprise type is a saved secured network")
    check(savedWiFiAuth(.open) == .open && savedWiFiAuth(.owe) == .owe && savedWiFiAuth(.oweTransition) == .owe, "open and Enhanced Open map to their own kinds")
    check(savedWiFiAuth(.unknown) == .unknown, "an unknown saved type is not trusted")
    // What an access point offers, given the types it says it supports.
    check(offeredWiFiAuth { _ in false } == OfferedWiFiAuth(), "an access point supporting nothing offers nothing")
    check(offeredWiFiAuth { $0 == .wpa3Transition } == OfferedWiFiAuth(secured: true), "a WPA3 transition access point offers secured")
    check(offeredWiFiAuth { $0 == .oweTransition } == OfferedWiFiAuth(owe: true), "an OWE transition access point offers Enhanced Open")
    check(securedKinds.allSatisfy { kind in offeredWiFiAuth { $0 == kind } == OfferedWiFiAuth(secured: true) }, "every password and enterprise type is reported as secured when offered")
    check(offeredWiFiAuth { $0 == .open } == OfferedWiFiAuth(open: true), "an open access point offers open")
    let wpa3AP = offeredWiFiAuth { [WiFiSecurityKind.wpa3Transition, .wpa2Personal, .open].contains($0) }
    check(wpa3AP == OfferedWiFiAuth(open: true, owe: false, secured: true) && !accessPointMatchesSaved(.secured, offers: wpa3AP),
          "an access point offering WPA2, WPA3 and open at once is not a saved secured network")
    // A link runs with one type.
    check(linkWiFiAuth(.wpa2Personal) == OfferedWiFiAuth(secured: true) && linkWiFiAuth(.open) == OfferedWiFiAuth(open: true),
          "a link's security is read as the one type it uses")
    check(linkWiFiAuth(.owe) == OfferedWiFiAuth(owe: true) && linkWiFiAuth(.unknown) == OfferedWiFiAuth(), "Enhanced Open and unknown links")
    check(WiFiSecurityKind.allCases.filter { linkWiFiAuth($0) != OfferedWiFiAuth() }.count == 16, "a link with a known type offers exactly that type")

    // A bench is lifted only for the real saved network, with a probe that went out over the Wi-Fi.
    check(benchMayReset(onlineOverWiFi: true, name: home, isSavedNetwork: true, underTrial: false), "online over the saved Wi-Fi itself lifts its bench")
    check(!benchMayReset(onlineOverWiFi: true, name: home, isSavedNetwork: false, underTrial: false), "online over a look-alike with the name does not lift the saved network's bench")
    check(!benchMayReset(onlineOverWiFi: false, name: home, isSavedNetwork: true, underTrial: false), "a probe that did not go out over the Wi-Fi lifts no bench")
    check(!benchMayReset(onlineOverWiFi: true, name: nil, isSavedNetwork: true, underTrial: false), "no network name lifts no bench")
    check(!benchMayReset(onlineOverWiFi: true, name: home, isSavedNetwork: true, underTrial: true), "nothing under trial has its bench lifted")

    // A discarded poll never restarts a timed-out trial's clock, except the poll that first finds the target.
    check(trialClockMayRestart(fromTimeout: false), "a discarded poll restarts the trial of a join that went through")
    check(!trialClockMayRestart(fromTimeout: true), "a timed-out join's trial clock is not pushed forward")
    check(trialClockMayRestart(fromTimeout: true, reached: true), "a timed-out join that reached the target restarts its clock like any join")

    // Right before each join route: the user's live choice decides.
    check(joinGate(cancelled: false, excluded: false, onTarget: false, linkStop: nil) == .go, "nothing changed: the join goes ahead")
    check(joinGate(cancelled: true, excluded: false, onTarget: false, linkStop: nil) == .stop(.notWanted), "a cancelled join sends nothing")
    check(joinGate(cancelled: false, excluded: true, onTarget: false, linkStop: nil) == .stop(.notWanted), "a network excluded meanwhile is not joined")
    check(joinGate(cancelled: false, excluded: false, onTarget: false, linkStop: .movedAway) == .stop(.movedAway),
          "no join is sent over a network someone else picked, and the stop says the link changed")
    check(joinGate(cancelled: false, excluded: false, onTarget: false, linkStop: .linkUnreadable) == .stop(.linkUnreadable),
          "no join is sent while the link cannot be read, and the stop says so")
    check(joinGate(cancelled: false, excluded: false, onTarget: true, linkStop: .movedAway) == .alreadyJoined, "already on the target: nothing more is sent")

    // A stopped attempt is not retried, and it keeps the refusal macOS already gave.
    func stoppedRun(_ answer: JoinAnswer) -> (JoinOutcome, JoinStop?, calls: Int, pauses: Int) {
        var calls = 0, pauses = 0
        let (outcome, stop) = joinRetryingTransient(attempt: { calls += 1; return answer }, pause: { pauses += 1 }, stillWanted: { nil })
        return (outcome, stop, calls, pauses)
    }
    let cancelled = stoppedRun(JoinAnswer(nil, stop: .notWanted))
    check(cancelled.1 == .notWanted && cancelled.0.error == nil && cancelled.0.tries == 0 && cancelled.calls == 1 && cancelled.pauses == 0,
          "a join cancelled after its rescan stops at once and is never retried")
    let movedAfterDirect = stoppedRun(JoinAnswer(tmpErr, stop: .movedAway))
    check(movedAfterDirect.1 == .movedAway && movedAfterDirect.0.error == tmpErr && movedAfterDirect.0.transient
          && movedAfterDirect.calls == 1 && movedAfterDirect.pauses == 0,
          "a link change after a refused direct try keeps the refusal, so the network is benched")

    // A phone-subnet link is the trial's only when it is the configured hotspot, the target, or unnamed.
    check(trialPhoneLink(onPhone: true, currentName: phone, target: home, hotspot: phone), "the configured hotspot is a phone link")
    check(trialPhoneLink(onPhone: true, currentName: home, target: home, hotspot: phone), "a target that is someone's iPhone is a phone link")
    check(!trialPhoneLink(onPhone: true, currentName: nil, target: home, hotspot: phone), "an unnamed phone link is not proven to be the trial's phone")
    check(!trialPhoneLink(onPhone: true, currentName: car, target: home, hotspot: phone),
          "another phone picked by hand is another link, never a reason to dial the configured phone")
    check(!trialPhoneLink(onPhone: false, currentName: phone, target: home, hotspot: phone), "off the phone subnet is not a phone link")

    // The controller's phone name reaches the classifier: the path's own name is nil on a phone link.
    var otherPhone = WiFiPath(associated: true, router: "172.20.10.1", route: "en0")
    otherPhone.phoneName = car
    check(trialPhoneName(otherPhone) == car && !trialPhoneLink(onPhone: otherPhone.isPhone, currentName: trialPhoneName(otherPhone), target: home, hotspot: phone),
          "another phone's own name reaches the classifier, so it is another link")
    var plainWiFi = WiFiPath(associated: true, router: "192.0.2.1", route: "en0")
    plainWiFi.phoneName = car
    check(trialPhoneName(plainWiFi) == nil, "a name is a phone name only on a phone link")

    // The names wifiPath() sets, through the function it calls.
    var builtPhone = WiFiPath(associated: true, router: "172.20.10.1", route: "en0")
    applyLinkNames(&builtPhone, associatedName: car)
    check(builtPhone.networkName == nil && builtPhone.phoneName == car && !trialOwnPhone(builtPhone, target: home, hotspot: phone),
          "a phone link built as wifiPath() builds it carries its own name, so another phone is another link")
    var builtWiFi = WiFiPath(associated: true, router: "192.0.2.1", route: "en0")
    applyLinkNames(&builtWiFi, associatedName: home)
    check(builtWiFi.networkName == home && builtWiFi.phoneName == nil, "a plain link carries its network name and no phone name")
    var ownBuilt = WiFiPath(associated: true, router: "172.20.10.1", route: "en0")
    applyLinkNames(&ownBuilt, associatedName: phone)
    check(trialOwnPhone(ownBuilt, target: home, hotspot: phone), "the configured hotspot, built as wifiPath() builds it, is the trial's phone")
    var renamed = builtPhone; renamed.phoneName = nil
    check(renamed == builtPhone, "a phone's own name never makes two readings of one link unequal")

    // A join that ends with no internet owes the way back from its network only when the Mac was proven on it.
    check(noInternetReturn(provenTarget: true, ssid: home) == ReturnToPhone(leftFor: home), "proven on the network: the way back may start from it")
    check(noInternetReturn(provenTarget: false, ssid: home) == ReturnToPhone(leftFor: nil),
          "judged on no link yet: the way back starts only from no link")

    // Compose both gates with the real retry loop, including a refusal before fallback.
    let observedGate = joinGate(cancelled: false, excluded: false, recovered: true, onTarget: true, linkStop: .movedAway)
    let afterDirect = stoppedRun(observedGate.stoppedAnswer(after: tmpErr)!)
    check(afterDirect.1 == .joined && afterDirect.0.error == tmpErr && afterDirect.0.tries == 1 && afterDirect.calls == 1,
          "a target observed before fallback preserves the direct refusal and is not an owned join")
    check(JoinGate.go.stoppedAnswer(after: tmpErr) == nil && JoinGate.stop(.recovered).stoppedAnswer(after: tmpErr) == JoinAnswer(tmpErr, stop: .recovered),
          "only a permitted fallback is sent and recovery keeps the last response")

    // Another phone hotspot after a join that went through benches the target; the trial's own phone, or a join never through, does not.
    check(benchOnOtherPhone(onPhoneSubnet: true, ownPhone: false, wentThrough: true), "a join that ends on another phone hotspot benches its target")
    check(!benchOnOtherPhone(onPhoneSubnet: true, ownPhone: true, wentThrough: true) && !benchOnOtherPhone(onPhoneSubnet: false, ownPhone: false, wentThrough: true)
          && !benchOnOtherPhone(onPhoneSubnet: true, ownPhone: false, wentThrough: false),
          "only another phone after a join that went through benches the target")

    // The last look after a failed try: a refusal on the target is a late success; a timeout keeps its own trial.
    check(lateSuccessAfterFailure(error: tmpErr, onTarget: true) && !lateSuccessAfterFailure(error: tmpErr, onTarget: false),
          "a refusal followed by the Mac on the target is a late success")
    check(!lateSuccessAfterFailure(error: cwTimeout, onTarget: true) && !lateSuccessAfterFailure(error: nil, onTarget: true),
          "a timed-out join seen on the target keeps its own trial and the way back")

    // Already on the target after a sent try: a late success, with the refusal kept.
    var lateAnswers = [JoinAnswer(tmpErr), JoinAnswer(nil, stop: .alreadyOn)].makeIterator()
    let (lateOutcome, lateStop) = joinRetryingTransient(attempt: { lateAnswers.next()! }, pause: {}, stillWanted: { nil })
    check(lateStop == .joined && lateOutcome.error == tmpErr && lateOutcome.tries == 1,
          "on the target after a sent try is a late success, not a join that was never sent")

    // An outage search stops when internet comes back on the current link.
    check(joinGate(cancelled: false, excluded: false, recovered: true, onTarget: false, linkStop: nil) == .stop(.recovered),
          "an outage search sends nothing more once the current link works again")

    // The way back from the network a trial ended on: proven there, and Maxbar's own join.
    check(returnFromTrialNetwork(provenTarget: true, ownJoin: true), "Maxbar's own join, proven: the way back may start from that network")
    check(!returnFromTrialNetwork(provenTarget: true, ownJoin: false),
          "a late success after a refusal may be someone's pick: no way back from that network")
    check(!returnFromTrialNetwork(provenTarget: false, ownJoin: true), "an unproven link never owns the way back")

    // Already on the target before anything was sent: not Maxbar's join, no try counted.
    let alreadyOn = stoppedRun(observedGate.stoppedAnswer(after: nil)!)
    check(alreadyOn.1 == .alreadyOn && alreadyOn.0.tries == 0 && alreadyOn.0.error == nil, "a join that finds the Mac already on the network sends and counts nothing")

    // The outage bench is skipped only for a confirmed look-alike.
    check(outageBenchApplies(saved: .secured, linkSecurity: .wpa2Personal), "the saved network itself is benched at an outage")
    check(!outageBenchApplies(saved: .secured, linkSecurity: .open), "a confirmed open look-alike does not bench the saved network")
    check(outageBenchApplies(saved: nil, linkSecurity: .wpa2Personal) && outageBenchApplies(saved: .unknown, linkSecurity: .open)
          && outageBenchApplies(saved: .secured, linkSecurity: .unknown),
          "an offline network whose security cannot be compared is benched, so it is not retried at once after the move to the phone")

    // Each candidate name once per look, in priority order.
    check(uniqueInOrder([home, car, home, car]) == [home, car], "a name listed twice is tried once per look")

    // A by-name answer alone is never split at a separator-like text inside a network name.
    check(isTransientJoinError("Could not find network a | by name: b."),
          "a not-found answer whose network name looks like the route separator is still a refusal")
    check(joinAnswerForLog("Error: -3900  refused" + kByNameAnswer + "x") == "Error: -3900  refused | by name: x", "the log shows the separator without its NUL")

    // Back to the phone only from no link or the very Wi-Fi Maxbar left it for.
    check(returnToPhoneMayDial(associated: false, onLeftFor: false), "with no link after leaving the phone, go back to it")
    check(returnToPhoneMayDial(associated: true, onLeftFor: true), "on the proven Wi-Fi we left the phone for, with no internet, go back")
    check(!returnToPhoneMayDial(associated: true, onLeftFor: false),
          "the phone is not re-dialed over a network someone picked after a failed join (another, unreadable or look-alike link)")

    // A refusal is kept when the next try is stopped before anything is sent.
    var answers = [JoinAnswer(tmpErr), JoinAnswer(nil, stop: .movedAway)].makeIterator()
    var rescanPauses = 0
    let (rescanOutcome, rescanStop) = joinRetryingTransient(attempt: { answers.next()! }, pause: { rescanPauses += 1 }, stillWanted: { nil })
    check(rescanStop == .movedAway && rescanOutcome.error == tmpErr && rescanOutcome.tries == 1 && rescanPauses == 1,
          "a refusal is kept when the next try is stopped by a link change during its rescan")

    // Several saved profiles with one name: the strictest kind wins.
    check(strictestSavedAuth([.open, .secured]) == .secured && strictestSavedAuth([.secured, .open]) == .secured,
          "a saved open profile with a secured network's name never weakens it, in either order")
    check(strictestSavedAuth([.open, .owe]) == .owe && strictestSavedAuth([.open]) == .open && strictestSavedAuth([]) == nil,
          "one kind is that kind; no profile is no kind")
    check(strictestSavedAuth([.secured, .unknown]) == .unknown, "an unreadable profile with the name makes the kind unknown")
}

// Ways a page may be asked for: a second, Wi-Fi-tied request only on a plain Wi-Fi route.
let wifi = WiFiPath(associated: true, router: "192.0.2.1", route: "en0", channel: 44)
check(probeWays(path: wifi, wifiDevice: "en0") == [[], ["--interface", "if!en0"]], "on plain Wi-Fi a page is also asked for through the Wi-Fi port")
check(probeWays(path: WiFiPath(associated: true, router: "192.0.2.1", route: "utun6", channel: 44), wifiDevice: "en0") == [[]], "under a route tunnel no page leaves the Wi-Fi port")
var vpn = wifi; vpn.vpnServiceActive = true
check(probeWays(path: vpn, wifiDevice: "en0") == [[]], "with a VPN service active no page leaves the Wi-Fi port")
check(probeWays(path: WiFiPath(associated: false, router: nil, route: nil), wifiDevice: "en0") == [[]], "with no link a page is asked for once")
check(probeWays(path: nil, wifiDevice: "en0") == [[]], "an unreadable link gets the ordinary request only")
check(probeWays(path: WiFiPath(associated: true, router: "192.0.2.1", route: "en7", channel: 44), wifiDevice: "en0") == [[]], "a route on another interface is not second-guessed")
for suite in suites { UserDefaults.standard.removePersistentDomain(forName: suite) }
print(failures == 0 ? "ALL PASS" : "\(failures) FAILED")
exit(failures == 0 ? 0 : 1)

"""Replay the watchdog with synthetic links only. Run with python3 test_watchdog.py.

Compile the production poll/search/dial methods without the app entry point, AppKit,
CoreWLAN or any system command. Replace time and the exclusion store, not decisions.
The scripted radio changes only at an awaited operation; cases run serially.
"""
import os
from pathlib import Path
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parent


def section(src, start, end):
    assert src.count(start) == src.count(end) == 1, (start, end)
    return src[src.index(start):src.index(end)]


def controller(src):
    constants = section(src, 'let kWiFiTrialSeconds =', '// kPollSeconds and')
    fields = section(src, '    private var awake =', '    private let location =')
    tasks = section(src, '    private var automaticWiFi:', '    @objc private func joinNow()')
    methods = section(src, '    private func retireOvertimedTrial()', '    private func renderMenu() {')
    assert 'func poll() async' in methods and 'func dialPhone(' in methods
    methods = methods.replace('Date()', 'radio.now').replace('WiFiExclusionStore()', 'Exclusions()')
    return (constants + section(src, 'struct WiFiSurvey:', 'let kSurveyBudgetSeconds =')
            + section(src, 'enum DialResult:', 'func dialHotspot(ssid:')
            + '@MainActor final class Watchdog {\n' + fields + tasks + '''
    var hotspot = phone, autoJoin = true, canReadWiFiNames = true
    var discoveryProblem: String?
    func renderMenu() {}
    func choosePhone() { handJoined = true }
    func busy() { manualJoining = true }
    func turnAutoJoinOff() { autoJoin = false; forgetPhoneFallback() }
    func lidOpened() { forgivePhoneFallback(); lookForWiFiNow = true }
    func cooling(_ name: String) -> Bool { benches.benched(name, now: radio.now) != nil }
    func tick(_ count: Int = 1) async {
        for _ in 0..<count { radio.now += kPollSeconds; await poll() }
    }
''' + methods + '}\n')


FAKES = r'''
import Foundation
let home = "Test Wi-Fi", phone = "Test Phone", other = "Other Wi-Fi"
final class Radio: @unchecked Sendable {
    var now = Date(timeIntervalSince1970: 1800000000)
    var name: String? = home, online = false, vpn = false, awake = true
    var visible = [home], excluded: [String] = [], requests: [String] = []
    var onScan: (@Sendable () -> Void)?
    var onRescan: (@Sendable () -> Void)?
    var worksOn: String?   // the one network with internet
    var connected: Bool { online || (name != nil && name == worksOn) }
    var acceptPhone = true, acceptWiFi = true, searches = 0
    var slow = false, neverLands: String?
    var refuseWiFi = false, lidOpenedDuringDial = false, noAddress = false, events: [String] = []
}
nonisolated(unsafe) var radio = Radio()
nonisolated(unsafe) var duringSearch: (@MainActor () -> Void)?
nonisolated(unsafe) var dialHook: (@MainActor () -> Void)?
func log(_ message: String) { radio.events.append("\(Int(radio.now.timeIntervalSince(Date(timeIntervalSince1970: 1800000000))))s \(message)") }
func wifiPath() -> WiFiPath? {
    let router = radio.name == phone || radio.name == "Other phone" ? "172.20.10.1" : "192.0.2.1"
    var p = WiFiPath(associated: radio.name != nil, router: radio.name == nil || radio.noAddress ? nil : router,
                     route: radio.vpn ? "utun1" : "en0", wifiAddresses: ["192.0.2.4"])
    applyLinkNames(&p, associatedName: radio.name)
    return p
}
func sleepDisabled() -> Bool? { radio.awake }
func internetReachable() -> Bool { radio.connected }
func internetProbe() -> (online: Bool, localAddress: String?, slow: Bool) { (radio.connected, "192.0.2.4", !radio.connected && radio.slow) }
func surveyKnownWiFi(authorized: Bool) -> WiFiSurvey {
    radio.onScan?()
    radio.searches += 1
    if let hook = duringSearch { MainActor.assumeIsolated { hook() } }
    return authorized ? WiFiSurvey(inRange: radio.visible, detail: "synthetic") : .unavailable("disabled")
}
func onSavedNetwork(_ name: String) -> Bool { wifiPath()?.networkName == name }
func outageBenchApplies(_ name: String) -> Bool { onSavedNetwork(name) }
func rescanWiFi(named name: String) -> String? { radio.onRescan?(); return name }
func joinWiFi(network: String?, name: String, route: inout String, gate: () -> JoinGate) -> JoinAnswer {
    if let stop = gate().stoppedAnswer(after: nil) { return stop }
    radio.requests.append(name); route = "fake"
    guard radio.acceptWiFi else { return JoinAnswer("refused") }
    if radio.refuseWiFi { return JoinAnswer("Error: -3900  The operation couldn't be completed. (invalid parameter)") }
    if name == radio.neverLands { return JoinAnswer("Error: -3905  The operation couldn't be completed.") }
    radio.name = name
    return JoinAnswer(nil)
}
func dialHotspot(ssid: String, restoreRadio: Bool, outagePath: WiFiPath?, replacingPhone: Bool,
                 returnFor: ReturnToPhone?) -> DialResult {
    radio.requests.append(ssid)
    if radio.lidOpenedDuringDial { DispatchQueue.main.sync { MainActor.assumeIsolated { dialHook?() } } }
    guard radio.acceptPhone else { return .failed("refused") }
    radio.name = ssid
    return .joined
}
// Runs the "off main" work on the main actor, in order: the scripted radio has one timeline.
@MainActor func offMain<T: Sendable>(_ work: @escaping @Sendable () -> T) async -> T { work() }
func wifiRadioOn() -> Bool { false }
func setWifiRadio(_ value: Bool) { fatalError("unexpected radio cycle") }
struct Exclusions {
    func read() -> ExclusionRead { ExclusionRead(names: radio.excluded, dropped: 0) }
    func contains(_ name: String) -> Bool { radio.excluded.contains(name) }
}
'''

CASES = r'''
setvbuf(stdout, nil, _IOLBF, 0)
var failures = 0
@MainActor func check(_ condition: Bool, _ label: String) {
    print(condition ? "PASS" : "FAIL", label, radio.requests)
    if !condition { failures += 1 }
}
@MainActor func start(_ count: Int = 0) async -> Watchdog {
    radio = Radio()
    duringSearch = nil
    dialHook = nil
    let c = Watchdog()
    await c.tick(count)
    return c
}
let c = await start(4)
check(radio.requests.isEmpty, "four linked failures do not switch to the phone")
radio.online = true
await c.tick()
radio.online = false
await c.tick(7)
check(radio.requests.isEmpty, "recovery restarts the linked wait")
await c.tick()
check(radio.requests == [phone] && c.cooling(home), "a persistent outage tries the configured phone")
await c.tick()
check(radio.requests == [phone] && radio.name == phone, "one offline phone check does not move the Mac yet")
await c.tick()
check(radio.requests == [phone, home] && radio.name == home, "a second offline phone check sends the Mac back to the Wi-Fi it left")
check(radio.requests == [phone, home], "the Wi-Fi's own trial runs first")
await c.tick(30)
check(radio.requests == [phone, home] && radio.name == home, "a still-dead Wi-Fi does not send the Mac back to the dead phone")
radio.online = true
await c.tick()
radio.online = false
await c.tick(8)
check(radio.requests == [phone, home, phone], "verified recovery ends the phone hold")
let d = await start(8)
let searchesBefore = radio.searches
await d.tick(5)   // dial, two dead-phone checks, back on the Wi-Fi, its trial begins
check(radio.requests == [phone, home], "the Mac is back on the Wi-Fi it left")
await d.tick(30)  // 450 s: inside the hold, which runs 10 minutes from the return
check(radio.requests == [phone, home], "no redial within 10 minutes of the return")
check(radio.searches - searchesBefore <= 12, "a hold searches after a full wait, not every poll")
await d.tick(16)
check(radio.requests == [phone, home, phone, home] && radio.name == home,
      "after the hold the phone is tried once more, and a still-dead phone sends the Mac back again")
let p = await start(8)
radio.online = true
await p.tick(2)
radio.online = false
await p.tick(3)
check(radio.requests == [phone], "a phone that had internet gets no early return: four checks, not two")
await p.tick(8)
check(radio.requests.allSatisfy { $0 == phone }, "a gap on a phone that worked does not send the Mac to a Wi-Fi known to be dead")
let ps = await start(8)
radio.online = true
await ps.tick(2)
radio.awake = false; radio.online = false
await ps.tick(6)
radio.online = true
await ps.tick(4)
check(radio.requests == [phone] && radio.name == phone, "in normal-sleep mode too: the Mac is still on the phone when it works again")
let q = await start(8)
duringSearch = { q.turnAutoJoinOff(); duringSearch = nil }
await q.tick(2)   // the dial, then the early look (its search turns Auto-join off)
check(radio.requests == [phone], "turning Auto-join off during the search is respected")
q.autoJoin = true
await q.tick(6)
check(!radio.requests.contains(home), "and with Auto-join back on, the Wi-Fi waits its ordinary pause")
let r = await start(8)
radio.visible = []
await r.tick(8)
check(radio.requests.filter { $0 == phone }.count == 2, "with the Wi-Fi out of range the dead phone is still redialed")
// Only Maxbar's own first dial earns the early look; a redial of the dead phone does not.
let firstRedialSearches = radio.searches
await r.tick(2)
check(radio.searches == firstRedialSearches, "a redial of the dead phone does not earn another early look")
radio.visible = [home]
radio.refuseWiFi = true
await r.tick(40)
let homes = radio.requests.filter { $0 == home }.count
check(homes >= 3 && homes <= 13, "a Wi-Fi refused again and again backs off: three tries, then one per growing pause")
let s = await start(9)
duringSearch = { s.lidOpened(); duringSearch = nil }
await s.tick(4)
await s.tick(8)
check(Array(radio.requests.prefix(3)) == [phone, home, phone], "a choice made during the search drops the hold it would set")
for scenario in ["manual", "joining", "off", "location", "excluded", "vpn", "working", "recovered", "switched", "excluded late", "route changed"] {
    let x = await start(8)
    switch scenario {
    case "manual": x.choosePhone()
    case "joining": x.busy()
    case "off": x.autoJoin = false
    case "location": x.canReadWiFiNames = false
    case "excluded": radio.excluded = [home.lowercased()]
    case "vpn": radio.vpn = true
    case "working": radio.online = true
    case "recovered": radio.onRescan = { radio.online = true }
    case "switched": radio.onScan = { radio.name = "Other phone" }
    case "excluded late": radio.onRescan = { radio.excluded = [home] }
    default: radio.onRescan = { radio.vpn = true }
    }
    await x.tick(2)
    check(radio.requests == [phone] && x.cooling(home), "no override: " + scenario)
}
let e = await start(8)
radio.visible = [other, home]
await e.tick(5)
check(radio.requests.prefix(2) == [phone, other], "the best saved Wi-Fi in range is tried in its usual order")
let f = await start(8)
radio.visible = []
await f.tick(2)
radio.visible = [home]
await f.tick(4)
check(radio.requests == [phone, home], "a Wi-Fi not heard at one search is tried at the next")
let g = await start(8)
radio.refuseWiFi = true
await g.tick(4)
check(radio.requests == [phone, home, home, home], "a refused Wi-Fi gets the three tries of a first search")
check(g.cooling(home), "a refused Wi-Fi pauses 45 s before the next try")
radio.refuseWiFi = false
await g.tick(6)   // one pause of 45 s, then the next search
check(radio.name == home, "a brief refusal does not strand the Mac on the dead phone")
await g.tick(12)
check(radio.name == home && radio.requests.filter { $0 == phone }.count == 1, "the phone is held off once the Mac is back on the Wi-Fi")
// Many dead rounds make the Wi-Fi's own pause long; from a dead phone it is still tried
// within minutes. A Wi-Fi macOS keeps refusing backs off (45 s, 3, 12 min), as anywhere else.
let v = await start(8)
radio.visible = []
await v.tick(40)
radio.visible = [home]
radio.refuseWiFi = true
await v.tick(12)
let refusedTries = radio.requests.filter { $0 == home }.count
radio.refuseWiFi = false
await v.tick(8)
check(refusedTries >= 3 && refusedTries <= 7 && radio.name == home,
      "after a long outage the Wi-Fi is tried again within minutes, and holds once it joins")
let v2 = await start(8)
radio.visible = []
await v2.tick(40)
radio.visible = [home]
radio.refuseWiFi = true
await v2.tick(60)
check(radio.requests.filter { $0 == home }.count <= 13, "a Wi-Fi refused again and again backs off from a dead phone too")
let w = await start(8)
radio.noAddress = true
await w.tick(2)   // two polls with the hotspot associated but no address yet
radio.noAddress = false
await w.tick(2)   // the early look, before the ordinary fourth check
check(radio.requests.prefix(2) == [phone, home], "a phone link with no address yet keeps the retry")
let x = await start(8)
radio.name = nil
await x.tick(3)   // no link: redialed at the second check, then one dead-phone check
await x.tick()    // the early look
check(radio.requests.prefix(3) == [phone, phone, home], "a dropped phone link keeps the retry")
let y = await start(10)
radio.name = nil
await y.tick(3)
check(radio.name == phone && radio.requests.prefix(3) == [phone, home, phone], "a Wi-Fi that drops during its return sends the Mac back to the phone")
check(radio.requests.count == 3, "and the drop itself is not answered by another join")
await y.tick(4)
check(radio.name == home, "and from the dead phone the Wi-Fi is tried again")
let z = await start(8)
await z.tick(1)
radio.name = other
await z.tick(1)
check(radio.requests == [phone], "a network picked by hand meanwhile is left alone")
radio.name = phone
await z.tick(2)   // the second check, where the early look would have been
check(radio.requests == [phone], "another network picked meanwhile ends the early return")
await z.tick(2)   // the fourth check: the ordinary look
check(radio.requests == [phone], "and the phone picked after it follows the ordinary rules")
let u = await start(7)
radio.lidOpenedDuringDial = true
dialHook = { u.lidOpened() }
await u.tick()
radio.lidOpenedDuringDial = false
await u.tick()
check(radio.requests == [phone, home], "a lid opened during the dial gets its look at the next check")
let l = await start()
radio.name = phone
await l.tick()
check(radio.requests.isEmpty, "one failed check on a phone moves nothing")
l.lidOpened()
await l.tick()
check(radio.requests == [home], "opening the lid on a dead phone looks for Wi-Fi at the next check")
let m = await start(7)
radio.name = phone
await m.tick(3)
check(radio.requests.isEmpty, "a phone reached after Wi-Fi failures gets its own four checks")
await m.tick()
check(radio.requests == [home], "and then the ordinary search runs")
let n = await start(8)
radio.visible = []
await n.tick(44)   // 11 minutes away from the Wi-Fi
radio.visible = [home]
await n.tick(5)
let dialsAtReturn = radio.requests.filter { $0 == phone }.count
await n.tick(25)
check(radio.name == home && radio.requests.filter { $0 == phone }.count == dialsAtReturn,
      "a late return gets the full 10 minutes too")
let o = await start(8)
radio.acceptWiFi = false
await o.tick(20)
check(radio.requests.filter { $0 == home }.count == 1, "a join that fails outright waits its pause, dead phone or not")
let j = await start(10)
radio.visible = [home, other]
radio.worksOn = other
await j.tick(8)
check(radio.requests == [phone, home, other] && radio.name == other, "during the hold a working saved Wi-Fi is still found")
let k = await start(10)
radio.visible = [home, other]
await k.tick(30)
check(radio.requests == [phone, home, other], "the hold follows the Mac onto another dead Wi-Fi")
let nl = await start(10)
radio.visible = [home, other]
radio.neverLands = other
await nl.tick(34)
check(radio.requests.contains(other) && radio.requests.filter { $0 == phone }.count == 1,
      "a join that times out and never lands does not end the hold")
let pw = await start(10)
await pw.tick(4)
radio.name = phone; radio.online = true
await pw.tick()
radio.name = home; radio.online = false
await pw.tick(10)
check(radio.requests.filter { $0 == phone }.count == 2, "a phone seen working again is no longer held off")
let ld = await start(10)
await ld.tick(4)
let beforeLid = radio.requests.filter { $0 == phone }.count
duringSearch = { ld.lidOpened(); duringSearch = nil }
await ld.tick(8)
check(beforeLid == 1 && radio.requests.filter { $0 == phone }.count == 2, "a lid opened during a held search ends the hold at once")
let sl = await start()
radio.slow = true
await sl.tick(23)
check(radio.requests.isEmpty && !sl.cooling(home), "a slow Mac keeps its Wi-Fi: pages time out, pings are answered")
await sl.tick()
check(radio.requests == [phone], "a Wi-Fi that serves no page for 24 checks is left")
let sq = await start()
radio.slow = true
await sq.tick(12)
radio.slow = false
await sq.tick(7)
check(radio.requests.isEmpty, "a lost ping or two does not move a slow Mac")
await sq.tick()
check(radio.requests == [phone], "when pings stop too, the ordinary eight checks decide")
let sd = await start(10)
await sd.tick(4)
radio.name = nil; radio.visible = []; radio.acceptPhone = false
await sd.tick(2)
let dialsInDrop = radio.requests.filter { $0 == phone }.count
radio.name = home; radio.acceptPhone = true
await sd.tick(12)
check(dialsInDrop == 2 && radio.requests.filter { $0 == phone }.count == 2, "a short link drop does not end the hold")

let mp = await start(10)
await mp.tick(5)
radio.name = phone
await mp.tick(6)
check(radio.requests == [phone, home] && radio.name == phone, "a phone picked by hand after the return is not swapped for the dead Wi-Fi")
let le = await start(10)
await le.tick(41)
let beforeExpiryDrop = radio.requests
radio.name = nil
await le.tick(5)
check(beforeExpiryDrop == [phone, home] && radio.requests == [phone, home, phone, home],
      "a link lost just after the hold ran out still gets the Mac back from the dead phone")
let h = await start()
radio.name = nil; radio.visible = []
await h.tick(2)
check(radio.requests == [phone], "loss of association still takes two polls")
let i = await start()
radio.name = phone; radio.online = true
await i.tick(4)
radio.online = false
await i.tick(3)
check(radio.requests == [home, phone], "a failed trial from a working phone still returns to it")
exit(failures == 0 ? 0 : 1)
'''

if __name__ == '__main__':
    with tempfile.TemporaryDirectory() as tmp:
        main = Path(tmp) / 'main.swift'
        main.write_text(FAKES + controller((ROOT / 'Maxbar.swift').read_text()) + CASES)
        exe = Path(tmp) / 'watchdog'
        subprocess.run(['swiftc', '-swift-version', '6', '-module-cache-path', os.environ.get('TMPDIR', tmp) + '/watchdog-cache',
                        ROOT / 'WiFiExclusions.swift', ROOT / 'WiFiHandoff.swift', main, '-o', exe], check=True)
        raise SystemExit(subprocess.run([exe]).returncode)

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
    func lidOpened() { forgetPhoneFallback() }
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
    var acceptPhone = true, acceptWiFi = true, searches = 0
    var refuseWiFi = false, lidOpenedDuringDial = false
}
nonisolated(unsafe) var radio = Radio()
nonisolated(unsafe) var duringSearch: (@MainActor () -> Void)?
nonisolated(unsafe) var dialHook: (@MainActor () -> Void)?
func log(_ message: String) {}
func wifiPath() -> WiFiPath? {
    let router = radio.name == phone || radio.name == "Other phone" ? "172.20.10.1" : "192.0.2.1"
    var p = WiFiPath(associated: radio.name != nil, router: radio.name == nil ? nil : router,
                     route: radio.vpn ? "utun1" : "en0", wifiAddresses: ["192.0.2.4"])
    applyLinkNames(&p, associatedName: radio.name)
    return p
}
func sleepDisabled() -> Bool? { radio.awake }
func internetReachable() -> Bool { radio.online }
func internetProbe() -> (online: Bool, localAddress: String?) { (radio.online, "192.0.2.4") }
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
check(radio.requests == [phone] && c.cooling(home), "persistent outage tries the configured phone")
await c.tick()
check(radio.requests == [phone] && radio.name == phone, "one offline phone check does not move the Mac yet")
await c.tick()
check(radio.requests == [phone, home] && radio.name == home, "a second offline phone check returns to the Wi-Fi it left")
await c.tick(15)
check(radio.requests == [phone, home] && radio.name == home, "a failed return trial cannot bounce back to the dead phone")
radio.online = true
await c.tick()
radio.online = false
await c.tick(7)
check(radio.requests == [phone, home], "verified recovery restarts the full wait")
await c.tick()
check(radio.requests == [phone, home, phone], "verified recovery ends the phone hold")
let d = await start(8)
let searchesBefore = radio.searches
await d.tick(39)
check(radio.requests == [phone, home], "no redial before the deadline that stood at the dial")
check(radio.searches - searchesBefore <= 8, "a hold searches after a full wait, not every poll")
await d.tick(9)
check(radio.requests == [phone, home, phone, home] && radio.name == home,
      "after the hold the phone is tried once more, and a still-dead phone sends the Mac back again")
let p = await start(8)
radio.online = true
await p.tick(2)
radio.online = false
await p.tick(3)
check(radio.requests == [phone], "a phone that had internet owes no way back")
let q = await start(9)
duringSearch = { q.turnAutoJoinOff(); duringSearch = nil }
await q.tick()
q.autoJoin = true
await q.tick(2)
check(radio.requests == [phone], "turning Auto-join off during the way back ends it")
let r = await start(8)
radio.visible = []
let searchesAtDial = radio.searches
await r.tick(8)
check(radio.requests.filter { $0 == phone }.count == 2, "with the Wi-Fi out of range the dead phone is still redialed")
check(radio.searches - searchesAtDial <= 8, "on a dead phone one poll runs one search")
radio.visible = [home]
radio.refuseWiFi = true
await r.tick(40)
let homes = radio.requests.filter { $0 == home }.count
check(homes >= 3 && homes <= 3 * 2 + 1, "with the way back refused again and again, the Wi-Fi is tried on the ordinary backoff only")
let s = await start(9)
duringSearch = { s.lidOpened(); duringSearch = nil }
await s.tick(4)
await s.tick(8)
check(Array(radio.requests.prefix(3)) == [phone, home, phone], "a choice made during the way back drops the hold it would set")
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
await e.tick(2)
check(radio.requests == [phone, home], "source first even when another Wi-Fi has priority")
let f = await start(8)
radio.visible = []
await f.tick(2)
radio.visible = [home]
await f.tick(3)
check(radio.requests == [phone, home], "a scan miss does not consume the return")
let g = await start(8)
radio.refuseWiFi = true
await g.tick(2)
check(radio.requests == [phone, home, home, home], "a refused way back gets the three tries of a first search")
await g.tick(20)
check(radio.requests.filter { $0 == home }.count == 3 && g.cooling(home) && radio.name == phone,
      "a refused way back keeps the long pause: the Mac is not bounced back to that Wi-Fi")
let u = await start(7)
radio.lidOpenedDuringDial = true
dialHook = { u.lidOpened() }
await u.tick()
radio.lidOpenedDuringDial = false
await u.tick(3)
check(radio.requests == [phone], "a lid opened during the dial leaves the ordinary rules in charge")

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

import Foundation

nonisolated(unsafe) var failures = 0
func check(_ ok: Bool, _ name: String) {
    print(ok ? "PASS \(name)" : "FAIL \(name)")
    if !ok { failures += 1 }
}

let speaker = "SyntheticSpeaker", headphones = "SyntheticHeadphones"

/// A Mac with synthetic outputs: uid -> muted.
struct Mac {
    var sound: [String: Bool] = [speaker: false]
    var stuck: Set<String> = []   // refuses
    var late: Set<String> = []    // obeys, but reads back the old value at first
    var saved: Set<String> = [], savedFirst = true
    var night = NightMute()
    var calls = 0

    mutating func step(night isNight: Bool, locked: Bool = false) {
        var now = sound, sent = 0, owed = saved, savedFirst = savedFirst
        let stuck = stuck, late = late
        _ = night.step(night: isNight, locked: locked,
                       outputs: sound.keys.sorted().map { SoundOutput(uid: $0, muted: sound[$0]!) },
                       save: { owed = $0 }) { uid, muted in
            sent += 1
            if muted, !owed.contains(uid) { savedFirst = false }
            guard !stuck.contains(uid) else { return false }
            now[uid] = muted
            return !late.contains(uid)
        }
        sound = now
        saved = owed
        self.savedFirst = savedFirst
        calls += sent
    }
}

// hours
do {
    let h = NightHours(from: 22 * 60, until: 8 * 60)!
    check(NightHours.standard == h, "the hours start as 22:00 to 08:00")
    check(!h.contains(21 * 60 + 59) && h.contains(22 * 60), "night starts on the minute")
    check(h.contains(0) && h.contains(7 * 60 + 59) && !h.contains(8 * 60), "night runs past midnight and ends on the minute")
    let nap = NightHours(from: 13 * 60, until: 15 * 60)!
    check(!nap.contains(12 * 60) && nap.contains(14 * 60) && !nap.contains(15 * 60) && !nap.contains(0), "hours within one day work")
    check(NightHours(from: 60, until: 60) == nil && NightHours(from: -1, until: 60) == nil && NightHours(from: 60, until: 1440) == nil,
          "equal or impossible times are refused")

    // Local time: one instant is night in one time zone and day in another.
    let instant = Date(timeIntervalSince1970: 1_799_971_200 + 20 * 3600)   // 20:00 UTC
    var utc = Calendar(identifier: .gregorian), ahead = Calendar(identifier: .gregorian)
    utc.timeZone = TimeZone(secondsFromGMT: 0)!
    ahead.timeZone = TimeZone(secondsFromGMT: 2 * 3600)!
    check(minuteOfDay(instant, calendar: utc) == 20 * 60 && !h.contains(instant, calendar: utc) && h.contains(instant, calendar: ahead),
          "the hours follow the Mac's time zone")
}
// saved hours
do {
    let suite = "maxbar-night-\(UUID().uuidString)"
    let d = UserDefaults(suiteName: suite)!
    check(NightHours(defaults: d) == .standard, "nothing saved gives the standard hours")
    NightHours(from: 23 * 60 + 30, until: 0)!.save(to: d)
    check(NightHours(defaults: d) == NightHours(from: 23 * 60 + 30, until: 0), "saved hours are read back, midnight included")
    d.set(9999, forKey: kPrefsNightMuteFrom)
    check(NightHours(defaults: d) == .standard, "a damaged time falls back to the standard hours")
    d.removePersistentDomain(forName: suite)
}
// an ordinary night
do {
    var mac = Mac()
    mac.step(night: false)
    check(mac.sound[speaker] == false && mac.calls == 0, "nothing is touched by day")
    mac.step(night: true)
    check(mac.sound[speaker] == true, "sound is muted at night")
    mac.step(night: true); mac.step(night: true)
    check(mac.calls == 1, "a muted output is left alone for the rest of the night")
    mac.step(night: false)
    check(mac.sound[speaker] == false && mac.night.owed.isEmpty, "sound comes back in the morning")
}
// muted by hand before the night
do {
    var mac = Mac()
    mac.sound[speaker] = true
    mac.step(night: true); mac.step(night: false)
    check(mac.sound[speaker] == true && mac.calls == 0, "sound muted by hand before the night stays muted in the morning")
    mac.step(night: true)
    mac.sound[speaker] = false
    mac.step(night: true)
    check(mac.sound[speaker] == false, "sound muted before the night and turned on during it stays on")
}
// turned back on by hand
do {
    var mac = Mac()
    mac.step(night: true)
    mac.sound[speaker] = false
    mac.step(night: true); mac.step(night: true)
    check(mac.sound[speaker] == false, "sound turned back on at night stays on")
    mac.step(night: true, locked: true)
    check(mac.sound[speaker] == true, "locking the screen mutes it again")
    mac.sound[speaker] = false
    mac.step(night: true, locked: true)
    check(mac.sound[speaker] == false, "a screen that stays locked does not mute it again")
    mac.sound[speaker] = true
    mac.step(night: false)
    check(mac.sound[speaker] == true, "sound taken over by hand and then muted by hand is not restored")
    mac.sound[speaker] = false
    mac.step(night: true)
    check(mac.sound[speaker] == true, "the next night mutes again")
}
// the usual evening: muted, locked, unlocked, turned back on
do {
    var mac = Mac()
    mac.step(night: true)
    mac.step(night: true, locked: true)
    mac.step(night: true)
    mac.sound[speaker] = false
    mac.step(night: true); mac.step(night: true)
    check(mac.sound[speaker] == false, "after a lock and unlock, the first unmute by hand holds")
}
// outputs that come and go
do {
    var mac = Mac()
    mac.step(night: true)
    mac.sound[headphones] = false
    mac.step(night: true); mac.step(night: true)
    check(mac.sound[headphones] == false, "headphones connected while the Mac is in use keep their sound")
    mac.step(night: true, locked: true)
    check(mac.sound[headphones] == true, "they are muted when the screen is locked")
    mac.sound["SyntheticMonitor"] = false
    mac.step(night: true, locked: true)
    check(mac.sound["SyntheticMonitor"] == true, "an output that appears while the screen is locked is muted")
    mac.sound["SyntheticMonitor"] = nil
    mac.step(night: true)
    mac.sound["SyntheticMonitor"] = false
    mac.step(night: true)
    check(mac.sound["SyntheticMonitor"] == true, "a muted output that drops out and returns with sound is muted again")
    mac.sound["SyntheticMonitor"] = nil
    mac.sound[headphones] = nil
    mac.step(night: false)
    check(mac.sound[speaker] == false && mac.night.owed == [headphones, "SyntheticMonitor"], "an output missing in the morning is remembered")
    mac.sound[headphones] = true
    mac.step(night: false)
    check(mac.sound[headphones] == false && mac.night.owed == ["SyntheticMonitor"], "it comes back when it is connected again")
}
// Maxbar restarted during the night
do {
    var mac = Mac()
    mac.step(night: true)
    mac.night = NightMute(owed: mac.night.owed)
    mac.step(night: true); mac.step(night: false)
    check(mac.sound[speaker] == false, "a restart during the night still brings sound back")
}
// an output that refuses
do {
    var mac = Mac()
    mac.stuck = [speaker]
    mac.step(night: true)
    check(mac.sound[speaker] == false, "a refused mute changes nothing")
    mac.stuck = []
    mac.step(night: true)
    check(mac.sound[speaker] == true, "a failed mute is tried again")
    mac.stuck = [speaker]
    mac.step(night: false)
    mac.stuck = []
    mac.step(night: false)
    check(mac.sound[speaker] == false, "a failed unmute is tried again")
}
// an output that obeys late
do {
    var mac = Mac()
    mac.late = [speaker]
    mac.step(night: true); mac.step(night: true)
    check(mac.calls == 1, "a mute that shows up late is not sent twice")
    mac.step(night: false); mac.step(night: false)
    check(mac.sound[speaker] == false && mac.night.owed.isEmpty, "a mute that shows up late is still undone in the morning")
    check(mac.savedFirst && mac.saved.contains(speaker), "what Maxbar must restore is saved before it is muted")
}
// Reading the real outputs must work without changing them.
do {
    let (outputs, unmutable) = soundOutputs()
    print("real outputs: \(outputs.count) can be muted, \(unmutable.count) cannot")
    check(Set(outputs.map(\.uid)).count == outputs.count && !outputs.contains { $0.uid.isEmpty }, "real outputs are listed once each")
    check(!setSoundOutput("no-such-output-\(UUID().uuidString)", muted: true), "an unknown output reports failure")
}
print(failures == 0 ? "ALL PASS" : "\(failures) FAILED")
exit(failures == 0 ? 0 : 1)

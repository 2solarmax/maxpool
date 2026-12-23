// Night mute: mute the Mac's sound outputs between two times of day, then restore them.
import CoreAudio
import Foundation

let kPrefsNightMute = "nightMute"
let kPrefsNightMuteFrom = "nightMuteFrom"      // minutes after midnight, local time
let kPrefsNightMuteUntil = "nightMuteUntil"
let kPrefsNightMuteOwed = "nightMuteOwed"      // outputs Maxbar muted and has yet to unmute

struct NightHours: Equatable, Sendable {
    static let standard = NightHours(from: 22 * 60, until: 8 * 60)!
    let from: Int, until: Int

    init?(from: Int, until: Int) {
        let day = 0..<(24 * 60)
        guard day.contains(from), day.contains(until), from != until else { return nil }
        self.from = from
        self.until = until
    }

    /// The saved hours; a missing or damaged value falls back to 22:00 to 08:00.
    init(defaults: UserDefaults) {
        let from = defaults.object(forKey: kPrefsNightMuteFrom) as? Int
        let until = defaults.object(forKey: kPrefsNightMuteUntil) as? Int
        self = NightHours(from: from ?? Self.standard.from, until: until ?? Self.standard.until) ?? .standard
    }

    func save(to defaults: UserDefaults) {
        defaults.set(from, forKey: kPrefsNightMuteFrom)
        defaults.set(until, forKey: kPrefsNightMuteUntil)
    }

    func contains(_ minute: Int) -> Bool {
        from < until ? minute >= from && minute < until : minute >= from || minute < until
    }

    func contains(_ date: Date, calendar: Calendar = .autoupdatingCurrent) -> Bool {
        contains(minuteOfDay(date, calendar: calendar))
    }
}

func minuteOfDay(_ date: Date, calendar: Calendar = .autoupdatingCurrent) -> Int {
    let c = calendar.dateComponents([.hour, .minute], from: date)
    return (c.hour ?? 0) * 60 + (c.minute ?? 0)
}

struct SoundOutput: Equatable, Sendable {
    let uid: String
    let muted: Bool
}

/// Which outputs to mute or unmute now. Each output is muted once a night, so sound turned
/// back on by hand stays on; locking the screen mutes it again. In the morning only the
/// outputs Maxbar muted come back: one muted by hand stays muted.
struct NightMute: Equatable, Sendable {
    private(set) var owed: Set<String>
    private var done: Set<String> = []
    private var wasLocked = false

    init(owed: Set<String> = []) { self.owed = owed }

    /// `set` mutes (true) or unmutes (false) one output and says whether it worked; a
    /// failed one is tried again on the next step.
    mutating func step(night: Bool, locked: Bool, outputs: [SoundOutput],
                       set: (String, Bool) -> Bool) -> (muted: Int, unmuted: Int, failed: Int) {
        var muted = 0, unmuted = 0, failed = 0
        if !night || (locked && !wasLocked) { done = [] }
        wasLocked = locked
        for output in outputs {
            if night {
                guard !output.muted else { continue }
                if done.contains(output.uid) {
                    owed.remove(output.uid)   // turned back on by hand: no longer ours to restore
                } else if set(output.uid, true) {
                    done.insert(output.uid); owed.insert(output.uid); muted += 1
                } else { failed += 1 }
            } else if owed.contains(output.uid) {
                if !output.muted { owed.remove(output.uid) }
                else if set(output.uid, false) { owed.remove(output.uid); unmuted += 1 }
                else { failed += 1 }
            }
        }
        return (muted, unmuted, failed)
    }
}

// MARK: - CoreAudio

private func audioAddress(_ selector: AudioObjectPropertySelector,
                          _ scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal) -> AudioObjectPropertyAddress {
    AudioObjectPropertyAddress(mSelector: selector, mScope: scope, mElement: kAudioObjectPropertyElementMain)
}

private func audioDevices() -> [AudioObjectID] {
    let system = AudioObjectID(kAudioObjectSystemObject)
    var address = audioAddress(kAudioHardwarePropertyDevices)
    var size: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(system, &address, 0, nil, &size) == noErr, size > 0 else { return [] }
    var ids = [AudioObjectID](repeating: 0, count: Int(size) / MemoryLayout<AudioObjectID>.size)
    guard AudioObjectGetPropertyData(system, &address, 0, nil, &size, &ids) == noErr else { return [] }
    return Array(ids.prefix(Int(size) / MemoryLayout<AudioObjectID>.size))
}

private func audioUID(_ id: AudioObjectID) -> String? {
    var address = audioAddress(kAudioDevicePropertyDeviceUID)
    var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
    var uid: Unmanaged<CFString>?
    guard AudioObjectGetPropertyData(id, &address, 0, nil, &size, &uid) == noErr else { return nil }
    return uid?.takeRetainedValue() as String?
}

/// nil when the device has no output mute switch that can be changed.
private func audioMuted(_ id: AudioObjectID) -> Bool? {
    var address = audioAddress(kAudioDevicePropertyMute, kAudioObjectPropertyScopeOutput)
    var settable = DarwinBoolean(false), value: UInt32 = 0, size = UInt32(MemoryLayout<UInt32>.size)
    guard AudioObjectHasProperty(id, &address),
          AudioObjectIsPropertySettable(id, &address, &settable) == noErr, settable.boolValue,
          AudioObjectGetPropertyData(id, &address, 0, nil, &size, &value) == noErr else { return nil }
    return value != 0
}

/// Every output macOS can mute. One without a mute switch (some monitors) is left out.
func soundOutputs() -> [SoundOutput] {
    audioDevices().compactMap { id in
        guard let muted = audioMuted(id), let uid = audioUID(id) else { return nil }
        return SoundOutput(uid: uid, muted: muted)
    }
}

/// Sets the switch and reads it back: a device can accept the call and ignore it.
func setSoundOutput(_ uid: String, muted: Bool) -> Bool {
    guard let id = audioDevices().first(where: { audioUID($0) == uid }) else { return false }
    var address = audioAddress(kAudioDevicePropertyMute, kAudioObjectPropertyScopeOutput)
    var value: UInt32 = muted ? 1 : 0
    guard AudioObjectSetPropertyData(id, &address, 0, nil, UInt32(MemoryLayout<UInt32>.size), &value) == noErr else { return false }
    return audioMuted(id) == muted
}

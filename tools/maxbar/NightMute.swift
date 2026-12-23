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

/// Which outputs to mute or unmute now. Everything is muted when the night starts and again
/// when the screen is locked. In between, sound turned back on by hand stays on, and so does
/// an output connected while the Mac is unlocked: someone is using it. In the morning only
/// the outputs Maxbar muted come back: one muted by hand stays muted.
struct NightMute: Equatable, Sendable {
    private(set) var owed: Set<String>          // muted by Maxbar, or sent a mute it may still obey
    private var handled: Set<String> = []       // present and settled since the last sweep
    private var wasNight = false, wasLocked = false

    init(owed: Set<String> = []) { self.owed = owed }

    /// `save` gets the owed outputs before any is muted, so a kill in between loses none.
    /// `set` mutes (true) or unmutes (false) one output and says whether it did; otherwise
    /// the next step looks again, as a change can show up late.
    mutating func step(night: Bool, locked: Bool, outputs: [SoundOutput], save: (Set<String>) -> Void,
                       set: (String, Bool) -> Bool) -> (muted: Int, unmuted: Int, failed: Int) {
        guard night else {
            (handled, wasNight, wasLocked) = ([], false, false)
            for output in outputs where !output.muted { owed.remove(output.uid) }
            let back = outputs.filter { owed.contains($0.uid) && set($0.uid, false) }
            let failed = outputs.filter { owed.contains($0.uid) }.count - back.count
            owed.subtract(back.map(\.uid))
            return (0, back.count, failed)
        }
        let sweep = !wasNight || (locked && !wasLocked)
        (wasNight, wasLocked) = (true, locked)
        // An output that went away is new when it returns.
        handled = sweep ? [] : handled.intersection(outputs.map(\.uid))
        var toMute: [String] = []
        for output in outputs {
            if output.muted {
                handled.insert(output.uid)
            } else if handled.contains(output.uid) {
                owed.remove(output.uid)   // turned back on by hand: no longer ours to restore
            } else if sweep || locked || owed.contains(output.uid) {
                toMute.append(output.uid)
            } else {
                handled.insert(output.uid)
            }
        }
        guard !toMute.isEmpty else { return (0, 0, 0) }
        owed.formUnion(toMute)
        save(owed)
        let muted = toMute.filter { set($0, true) }
        handled.formUnion(muted)
        return (muted.count, 0, toMute.count - muted.count)
    }
}

func saveNightMuteOwed(_ owed: Set<String>) {
    UserDefaults.standard.set(owed.sorted(), forKey: kPrefsNightMuteOwed)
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

private func audioText(_ id: AudioObjectID, _ selector: AudioObjectPropertySelector) -> String? {
    var address = audioAddress(selector)
    var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
    var text: Unmanaged<CFString>?
    guard AudioObjectGetPropertyData(id, &address, 0, nil, &size, &text) == noErr else { return nil }
    return text?.takeRetainedValue() as String?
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

private func audioHasOutput(_ id: AudioObjectID) -> Bool {
    var address = audioAddress(kAudioDevicePropertyStreams, kAudioObjectPropertyScopeOutput)
    var size: UInt32 = 0
    return AudioObjectGetPropertyDataSize(id, &address, 0, nil, &size) == noErr && size > 0
}

/// Every sound output: the ones macOS can mute, and the names of those it cannot (some monitors).
func soundOutputs() -> (outputs: [SoundOutput], unmutable: [String]) {
    var outputs: [SoundOutput] = [], unmutable: [String] = []
    for id in audioDevices() where audioHasOutput(id) {
        guard let uid = audioText(id, kAudioDevicePropertyDeviceUID) else { continue }
        if let muted = audioMuted(id) { outputs.append(SoundOutput(uid: uid, muted: muted)) }
        else { unmutable.append(audioText(id, kAudioObjectPropertyName) ?? "an unnamed output") }
    }
    return (outputs, unmutable)
}

/// Sets the switch and reads it back: a device can accept the call and ignore it, or obey late.
func setSoundOutput(_ uid: String, muted: Bool) -> Bool {
    guard let id = audioDevices().first(where: { audioText($0, kAudioDevicePropertyDeviceUID) == uid }) else { return false }
    var address = audioAddress(kAudioDevicePropertyMute, kAudioObjectPropertyScopeOutput)
    var value: UInt32 = muted ? 1 : 0
    guard AudioObjectSetPropertyData(id, &address, 0, nil, UInt32(MemoryLayout<UInt32>.size), &value) == noErr else { return false }
    return audioMuted(id) == muted
}

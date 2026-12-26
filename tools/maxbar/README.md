# Maxbar

Menu-bar app for the team: one-click toggle of macOS `sleepoff`/`sleepon`, auto-join of
your iPhone hotspot when Wi-Fi drops, lid-close screen lock while sleep is off, a night mute, and
Pool/Direct routing switches for Claude and Codex.

Ported from Max's personal SleepMenu; the hotspot name is now per-user configuration
(set it in the menu — nothing personal is compiled in).

## What it does

| Feature | Behavior |
|---|---|
| Excluded Wi-Fi networks | Menu → "Excluded Wi-Fi networks" → "Add network…": type a name (it need not be in range or remembered) or pick one macOS remembers. Maxbar never picks an excluded network when it looks for a backup or leaves the phone. If only excluded networks are in range, it falls through to the phone hotspot, but only when Auto-join is on, the outage persists, Stay awake mode is on and a hotspot name is set (otherwise it just keeps looking). Matching ignores case (accents count: "Café" and "Cafe" are different networks). At most 256 networks; a damaged entry in the saved list is skipped and logged without dropping the others. The list lives in Maxbar's own preferences (`excludedWiFiNetworks`). An exclusion never disconnects you by itself, but Maxbar's outage handling can still move you off a network that has lost internet. It does **not** change macOS's own auto-join or the Wi-Fi menu, so macOS can still join an excluded network on its own, including when Maxbar switches Wi-Fi off and on (lid closed on the phone hotspot, reconnecting the hotspot). To keep macOS off a network, turn off "Auto-Join" for it in System Settings → Wi-Fi → Details |
| Toggle sleep | Click menu icon → "Stay awake (sleepoff)" / "Allow sleep (sleepon)". Runs the exact two passwordless-sudo commands granted by `/etc/sudoers.d/sleep-control` (template: `sudoers-example` in this folder) |
| Icon | coffee cup = staying awake, z's = normal sleep |
| Auto-join hotspot | In stay-awake mode, Maxbar tries saved Wi-Fi before the phone. It waits for two failed internet checks with no Wi-Fi link, four on the same hotspot or eight on the same other connected network (2 to 4 minutes, as a failing check itself takes time). A check where no web page answers but a ping does means the Wi-Fi is up and something is slow (often a busy Mac): it does not count towards the eight, and Maxbar leaves after 24 failed checks in all (6 to 12 minutes). A Wi-Fi that Maxbar has just joined is judged on its web check within about 45 seconds. After its own switch to a hotspot, Maxbar can look for Wi-Fi sooner (see "A phone with no internet"). When a VPN carries traffic and Wi-Fi stays connected, failed checks alone do not trigger a switch. If the route changes, Maxbar checks again before acting. |
| Return to Wi-Fi | With Auto-join and Wi-Fi discovery enabled, Maxbar looks for saved Wi-Fi about once a minute while online on a hotspot. This includes hotspots selected in macOS. To stay on your phone until you disconnect, choose **Join hotspot now** in Maxbar. If the switch leaves you disconnected or the Wi-Fi fails its internet check, Maxbar can try to reconnect to your phone. [Search, retry and return rules](#return-to-wi-fi-in-detail) |
| "Join hotspot now" | Manual join from the menu. Up to 4 tries 8s apart; ⏳ shows in the menu bar while it works; a notification on success/give-up (if notifications are allowed in System Settings) |
| Wake the phone | Every join first wakes the iPhone hotspot over Bluetooth — the same private Sharing.framework call (`SFRemoteHotspotSession enableHotspotForDevice:`) the Wi-Fi menu's Personal Hotspot entry makes — and joins with the password the phone hands back (never logged). This is what fixes "Could not find network" / `-3900 tmpErr` on an idle phone |
| Radio refresh | After ~2 min of failed dials, Wi-Fi is switched off/on for a fresh scan |
| Battery: lid closed in sleep-on | If the Mac rides the phone hotspot with sleep ON and the lid closes, Wi-Fi is switched off (maintenance wakes would keep re-waking the phone's hotspot all night); switched back on when the lid opens |
| Lock when lid closes | With sleep OFF, macOS no longer locks on lid close (its lock is tied to sleep). The app watches the lid every 2s and locks with the same call as Apple menu → Lock Screen. Skipped when an external monitor is connected. Checkbox, on by default |
| Mute sound at night | Off by default. When the night starts (10:00 PM until you choose **Set night hours…**) Maxbar mutes every sound output, and at its end (8:00 AM) turns back on the ones it muted, in the Mac's own time zone. It checks every 15 seconds, at launch, on wake and when the screen locks. If you unmute at night, sound stays on until you lock the screen or restart Maxbar. Headphones or speakers you connect at night while the screen is unlocked keep their sound until then too. Sound you muted yourself before the night stays muted. If Maxbar is not running when the night ends, the sound comes back when it next starts. macOS cannot mute some outputs, such as some monitors; the menu names them |
| Claude routing | Pool writes the local proxy, mkcert CA, and an opt-in for the gate's `all` profile to `~/.claude/settings.json`, and sets the gate's route switch `~/.config/rc-gate-route` to `pool`. Direct removes those settings and sets the switch to `direct`, which sends every Claude request going through the gate straight to Anthropic, terminal `cc` sessions included (they sign in with your own Claude login, so they keep working). Maxbar shows Direct whenever the switch says `direct`, even if it was set with `maxpool route`. `maxpool route pool\|direct` sets the same switch. The gate re-reads it on every request, so chats already going through the gate change on their next request in both directions. A Claude app started without the proxy needs one restart after Pool. Explicit client profiles and `RC_GATE_PROFILE` take precedence over the profile default |
| Codex routing | Pool selects MaxPool's authenticated loopback Codex listener. Direct restores the previous provider setting. New chats use the selected route at once, and the running Codex app needs no restart. A chat already open keeps the route it started on |
| Launch at Login | Toggle in the menu (SMAppService) |

## Setup (per machine, ~5 minutes)

Requires an arm64 (Apple Silicon) Mac with Xcode Command Line Tools
(`xcode-select --install`). Built for macOS 13+ (developed and verified on
macOS 26 / arm64).

```bash
git clone https://github.com/2solarmax/maxpool.git   # or KarpelesLab/teamclaude
cd maxpool/tools/maxbar
./build.sh        # builds Maxbar.app with swiftc, ad-hoc signed
cp -R Maxbar.app /Applications/ && open /Applications/Maxbar.app
```

Why build from a git checkout: Maxbar is a Swift menu-bar app; an .app bundle can't
ship inside the npm tarball cleanly (`package.json` `files` is `src/` only). The git
repo IS the distribution for this tool; the npm package continues to ship the proxy.

1. **Sudoers — one-time admin step.** The sleep toggle calls `sudo -n pmset` with no
   password prompt. Grant exactly those two commands:

   ```bash
   sed "s/YOURNAME/$(whoami)/" sudoers-example | sudo tee /etc/sudoers.d/sleep-control >/dev/null
   sudo chown root:wheel /etc/sudoers.d/sleep-control && sudo chmod 0440 /etc/sudoers.d/sleep-control
   sudo visudo -cf /etc/sudoers.d/sleep-control   # must print: parsed OK
   ```

   Without it the sleep toggle fails with "sudo: a password is required" (everything
   else still works). Removing the file reverts the grant.

2. **Hotspot name — yours, not Max's.** Menu → "Set hotspot name…" → type your
   iPhone's hotspot name (iPhone Settings → Personal Hotspot). Or seed it on first
   launch: `open -a Maxbar --args --hotspot-ssid "Your iPhone"` (also honored via the
   `MAXBAR_HOTSPOT_SSID` env var; either is saved to UserDefaults and only applies
   when nothing is saved yet). Auto-join and "Join now" stay inert until a name is
   set. The Bluetooth wake needs Bluetooth on and the phone nearby, signed into the
   same Apple Account as the Mac.

3. **Launch at Login** — toggle it in the menu so the app survives reboots.

4. **Claude routing (optional).** Works only on machines where the maxpool rc-gate
   proxy is installed (`tools/rc-gate/`, incl. its mkcert root CA and LaunchAgent).
   Toggle "Claude routing" in the menu. It also sets the gate's live route switch
   (`~/.config/rc-gate-route`, the same one `maxpool route pool|direct` sets), so open
   chats that already go through the gate change on their next request, with no restart,
   in both directions. Restart the Claude app once only if it was started without the
   proxy setting, because a running session keeps the proxy setting it started with.
   If Pool was already selected before
   upgrading Maxbar, switch to Direct and back to Pool once to opt into `all`.

5. **Codex routing (optional).** Start MaxPool with an authenticated loopback listener.
   Pool uses local native ChatGPT accounts first. If none are available, Maxbar checks
   for a single eligible linked pool. Both workers need native link support, a named
   team key and HTTPS or a loopback tunnel. The team pool receives your Codex requests
   and owns account selection. Maxbar checks the configured model before switching.

   No restart is needed: a running Codex re-reads its provider default, so new chats use
   the selected route at once. A chat already open stays on the route it started on.
   Codex keeps the provider ID of each saved chat. Direct restores your previous default.
   Saved Pool chats use `maxbar_pool` as an alias for Codex's own OpenAI login. Reopen the
   same chat, or use `codex resume <thread-id>`. If an older version removed the alias,
   run `/usr/bin/python3 /Applications/Maxbar.app/Contents/Resources/codex-routing.py direct`
   while on Direct. Chats created on OpenAI stay on OpenAI. To use Pool for a new chat,
   select Pool first. Custom defaults are restored without copying their credentials.

## Return to Wi-Fi in detail

- **Search.** Maxbar checks the full scan, then looks up hidden or missing networks individually. It considers each saved name once per search, skipping the current network, exclusions and cooldowns (see "A phone with no internet" for the one exception). Set `preferredWiFiSSID` in local defaults to prioritize one name.
- **Join routes.** Each try rescans for a matching access point. Maxbar compares the saved and advertised security categories before asking CoreWLAN to join directly without reading a Wi-Fi password; when a lookup by name finds no access point that qualifies, a full scan is checked too, and the log says which scan found it. Conflicting saved profiles favor the stricter category; an unknown category prevents a direct join. If no access point qualifies or CoreWLAN fails without timing out, Maxbar can ask macOS to join by name with `networksetup`. The last route determines the retry decision.
- **Changes during a search.** Before each submission Maxbar checks for cancellation, exclusions, a changed association and whether the target is already connected. During an outage it also checks whether internet access has returned. A dropped link alone does not stop retries. A request already submitted to macOS may still finish.
- **Retries.** For `-3900` or “Could not find network”, the first search allows three tries with four-second pauses. Repeated refusals get one try per eligible search. The initial cooldown is 45 seconds from the start of the search, then 3, 12 and 48 minutes, capped at two hours. Other failures start at 10 minutes and double to the same cap. A verified internet connection over the saved Wi-Fi resets both counts when no trial is pending.
- **Trial.** Maxbar allows 45 seconds for internet access. After a CoreWLAN association timeout (-3905), it waits for the target before starting that clock; `networksetup` running out of time is an ordinary failure. If the target is still missing at the first usable check after 45 seconds, that counts as a refusal. If checks remain unusable for 90 seconds without a confirmed association (the route kept changing, or a VPN held them), the trial ends without a verdict; internet reported over another interface ends a trial at once without a verdict. Another or unidentified link with internet does not prove the target works; when it is another phone hotspot after a join that went through, the target still enters the failure cooldown and nothing is dialed. A timed-out join already seen on the target when the join answers starts its trial at once. If it is offline when a completed join’s trial expires, the target enters cooldown and ordinary outage rules apply.
- **A phone with no internet.** When a connected saved Wi-Fi fails its outage checks, Maxbar moves the Mac to its hotspot, and the hotspot fails its first two checks too, Maxbar looks for Wi-Fi at once instead of after four. As long as that hotspot has not worked, a saved Wi-Fi that is waiting only because it had no internet is tried again (the hotspot is no better); one whose join was refused or failed waits its pause. Once the Mac is on a Wi-Fi reached that way, Maxbar keeps looking for other saved Wi-Fi but does not dial the hotspot from there for 10 minutes. Internet returning, opening the lid, a new hotspot name, Auto-join off or choosing **Join hotspot now** ends the wait; with no Wi-Fi link, or on another network, the ordinary rules apply meanwhile. Opening the lid also ends the pause of the Wi-Fi Maxbar left or went back to. A hotspot chosen with **Join hotspot now**, one that has worked since Maxbar joined it, one you pick after the Mac is back on Wi-Fi, another phone, Auto-join off, or Location access off (the hotspot is known by its name) keeps the ordinary rules.
- **Back to the phone.** After leaving an online phone, Maxbar can try to reconnect in either sleep mode if the link is lost. After a successful or timed-out join that fails its internet trial, Maxbar can also return from the verified saved network. Seeing a network after a refusal does not prove Maxbar joined it, so that observation alone cannot authorize a return from it. If the trial lands on the configured phone or a target that is itself a hotspot, Maxbar can redial the configured phone only while the observed hotspot name still matches. Other outages follow the Stay awake rule.
- **Log.** Search results, stop reasons, submitted routes and bounded error details are logged locally.

## The internet check

Maxbar is online when Apple's or Google's check page loads (10 seconds each, asked together).
While the Mac is on Wi-Fi with no VPN, each page is also asked for through the Wi-Fi port
itself. A badly overloaded Mac can fail to open ordinary connections for many minutes although
the Wi-Fi works, and that must not send it to the phone. Under a VPN nothing is sent that way.

## Wi-Fi discovery

macOS requires Location Services and permission for Maxbar to show nearby Wi-Fi
names. Maxbar never requests coordinates. To opt in, enable Location Services in
System Settings → Privacy & Security, then choose **Set up Wi-Fi discovery…** in
Maxbar. Only **Request access** starts the macOS prompt. If you previously denied
access, allow Maxbar in Location Services instead. Turning on Location Services
is system-wide and may restore access for other apps with existing grants.

Use **Check Wi-Fi discovery…** in the running app to count saved networks in
range without asking it to join one. The count is before exclusions and retry
delays. Partial searches still report confirmed matches. When a failing Wi-Fi
link stays connected but its name is unknown, Maxbar skips saved-network
retries to avoid rejoining that link. This does not block a return from the
phone or recovery after disconnection. The normal watchdog runs independently. A terminal’s `--survey` can
have different permissions, so verify in the menu. If access is off, automatic
return to saved Wi-Fi is unavailable. Hotspot fallback and manual selection
still work independently of discovery.

## Caveats

- The Bluetooth wake uses a private Apple API: a macOS update can break it
  (symptom: `Bluetooth wake of <name> failed: …` in the log on every join; the plain
  join is still tried).
- Critically low battery still forces sleep even in sleepoff mode (pmset limitation).
- Requires arm64 (Apple Silicon): built with the default target of `swiftc`.
- The Wi-Fi device is auto-detected from `networksetup -listallhardwareports`
  (usually en0); nothing is hardcoded.

## Log

`~/Library/Logs/Maxbar.log` — Wi-Fi-loss events, tunnel holds, scan counts, eligible networks, cancelled switches, join attempts and toggles.

## Revert

Delete `/Applications/Maxbar.app` and, if you made it,
`/etc/sudoers.d/sleep-control`. Nothing else is touched (pmset, sudoers, Wi-Fi
config are unchanged by this app — it only calls existing commands).

### Separate Claude gateway on one Mac

Maxbar looks for the Claude gateway on loopback port 3457 by default. To give
new Claude Desktop sessions their own gateway, start another rc-gate LaunchAgent
on an unused loopback port with its own label and log. Point it at the same local
MaxPool backend. Set `RC_GATE_TITLE_SYNC=0` on the second process to keep a single
title-sync writer. Omit `RC_GATE_PROFILE` so the explicit Maxbar Pool choice and
client profile determine routing. Give the second gate its own route switch file
if the original gate uses a separate Direct/Pool control.

Copy these two keys from `tools/rc-gate/launchd/com.mokka.rc-gate.plist` into the
second gate's plist so it gets the same fixes as the original: `ProcessType` =
`Interactive` (expected to remove launchd's light CPU and I/O throttling for jobs
with no process type, per `man launchd.plist`) and `ExitTimeOut` = `25` (the
gate drains in-flight responses for up to 20 seconds on shutdown; the launchd
default would kill it first).

With Claude routing set to Direct, select the new port for Maxbar. For example:

```sh
defaults write com.maxpool.maxbar claudeGatePort -int 3458
```

The accepted range is 1024–65535. An absent or invalid preference uses 3457.
Changing this preference does not edit Claude settings. Choosing **Claude routing
→ Pool** writes the selected gateway for new Claude processes. To return to the
original gateway, choose **Direct** first, then remove the preference with
`defaults delete com.maxpool.maxbar claudeGatePort`. Stop the extra LaunchAgent
after clients using its port have exited.

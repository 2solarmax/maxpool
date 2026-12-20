# Maxbar

Menu-bar app for the team: one-click toggle of macOS `sleepoff`/`sleepon`, auto-join of
your iPhone hotspot when Wi-Fi drops, lid-close screen lock while sleep is off, and a
Pool/Direct routing switches for Claude and Codex.

Ported from Max's personal SleepMenu; the hotspot name is now per-user configuration
(set it in the menu — nothing personal is compiled in).

## What it does

| Feature | Behavior |
|---|---|
| Excluded Wi-Fi networks | Menu → "Excluded Wi-Fi networks" → "Add network…": type a name (it need not be in range or remembered) or pick one macOS remembers. Maxbar never picks an excluded network when it looks for a backup or leaves the phone. If only excluded networks are in range, it falls through to the phone hotspot, but only when Auto-join is on, the outage persists, Stay awake mode is on and a hotspot name is set (otherwise it just keeps looking). Matching ignores case (accents count: "Café" and "Cafe" are different networks). At most 256 networks; a damaged entry in the saved list is skipped and logged without dropping the others. The list lives in Maxbar's own preferences (`excludedWiFiNetworks`). An exclusion never disconnects you by itself, but Maxbar's outage handling can still move you off a network that has lost internet. It does **not** change macOS's own auto-join or the Wi-Fi menu, so macOS can still join an excluded network on its own, including when Maxbar switches Wi-Fi off and on (lid closed on the phone hotspot, reconnecting the hotspot). To keep macOS off a network, turn off "Auto-Join" for it in System Settings → Wi-Fi → Details |
| Toggle sleep | Click menu icon → "Stay awake (sleepoff)" / "Allow sleep (sleepon)". Runs the exact two passwordless-sudo commands granted by `/etc/sudoers.d/sleep-control` (template: `sudoers-example` in this folder) |
| Icon | coffee cup = staying awake, z's = normal sleep |
| Auto-join hotspot | In stay-awake mode, Maxbar tries saved Wi-Fi before the phone. It waits for two failed internet checks with no Wi-Fi link or four on the same connected network. When a VPN carries traffic and Wi-Fi stays connected, failed checks alone do not trigger a switch. If the route changes, Maxbar checks again before acting. |
| Return to Wi-Fi | On the phone hotspot, Maxbar looks for saved Wi-Fi about once a minute and joins the best one in range (set `preferredWiFiSSID` in the app’s local defaults to prefer one). It needs Auto-join on and Wi-Fi discovery set up. Only a phone you joined with “Join hotspot now” is kept until the Mac leaves it; a phone or hotspot picked in the macOS Wi-Fi menu is left for saved Wi-Fi in range. Excluded networks, networks waiting out a retry delay and any saved network you pick yourself are left alone. A join macOS refuses is retried a few times, then waits 45 s, growing to 2 h; a network that joins but has no internet waits 10 min, growing to 2 h. When a join Maxbar made from the phone leaves the Mac with no link, or reached the network with no internet, Maxbar takes you back to the phone (other cases follow the ordinary outage rules); it never dials the phone over a network or another hotspot you picked. Details: [Return to Wi-Fi in detail](#return-to-wi-fi-in-detail). |
| "Join hotspot now" | Manual join from the menu. Up to 4 tries 8s apart; ⏳ shows in the menu bar while it works; a notification on success/give-up (if notifications are allowed in System Settings) |
| Wake the phone | Every join first wakes the iPhone hotspot over Bluetooth — the same private Sharing.framework call (`SFRemoteHotspotSession enableHotspotForDevice:`) the Wi-Fi menu's Personal Hotspot entry makes — and joins with the password the phone hands back (never logged). This is what fixes "Could not find network" / `-3900 tmpErr` on an idle phone |
| Radio refresh | After ~2 min of failed dials, Wi-Fi is switched off/on for a fresh scan |
| Battery: lid closed in sleep-on | If the Mac rides the phone hotspot with sleep ON and the lid closes, Wi-Fi is switched off (maintenance wakes would keep re-waking the phone's hotspot all night); switched back on when the lid opens |
| Lock when lid closes | With sleep OFF, macOS no longer locks on lid close (its lock is tied to sleep). The app watches the lid every 2s and locks with the same call as Apple menu → Lock Screen. Skipped when an external monitor is connected. Checkbox, on by default |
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

- **Search.** The full scan is matched first; directed lookups cover hidden names and missing matches. Each saved name is tried at most once per look, in priority order. After a manual “Join hotspot now”, Maxbar does not look until the Mac leaves the phone.
- **Join routes.** Each try scans for the network again and asks macOS's Wi-Fi API to join it from Maxbar's own process, but only an access point that offers the saved network's kind of security: an open access point using the name of a saved secured network is never joined this way and never counts as that network. When a name has several saved profiles of different security, the strictest decides. If the API join fails for any reason but a timeout, if no access point qualifies, or if the saved security cannot be read, the same try goes on with `networksetup`, the route Maxbar used before, and that answer decides what happens next. Both routes are kept because on macOS 27 `networksetup` cannot see the Mac's Wi-Fi state, and Apple documents a password as required for WPA2 networks on the API route (Maxbar passes none; it never reads your Wi-Fi password).
- **Your choice wins.** The exclusion list and the current link are read again right before each join route. A network excluded meanwhile, a link someone else picked, or the Mac already being on the network before anything is sent stops the join; nothing is sent and it is not counted as Maxbar's join.
- **Outage searches.** When the Mac's own Wi-Fi lost internet, the search stops as soon as internet comes back on it, before any further try; a refusal already received still waits its pause.
- **Retries and waits.** A refusal (`-3900`, or "Could not find network") is tried again, up to 3 tries 4 s apart; then the network waits 45 s from the start of that look, four times longer on each repeat (3 min, 12 min, …) up to 2 h. Once macOS has refused a network, each later look gives it one try, so a network macOS keeps refusing gets about 6 tries in the first hour. Joining with no internet, or any other failure, makes the network wait 10 min, doubling up to 2 h. The two counts are kept apart. Both start over when the network carries internet over the Wi-Fi itself (not through a VPN), the link is that saved network, and no join is under trial. A retry stops when the Wi-Fi link changes (another network, a new address or a VPN) or cannot be read; a link that simply dropped does not stop it, and a refusal already received is kept.
- **The 45 s trial.** After a join that went through, no link yet is given the 45 s; an associated link counts as the network only when its name and saved security prove it. Another network, another phone hotspot or a link whose name cannot be read that has internet is left alone and judges nothing; one with no internet when the trial ends means the join did not hold, so the network waits 10 min and nothing is dialed (the ordinary outage rules decide, the phone only with Stay awake). When the API route times out, the switch may still be completing: Maxbar watches for 45 s from the moment the Mac is on that network. If the Mac has not reached it after 45 s, it counts as a refusal and the Mac is not moved off a network someone picked; a timed-out join that never reached the network and could not be checked for 90 s (the route kept changing, or a VPN held the checks) is dropped without a verdict.
- **Back to the phone.** Maxbar goes back to the phone on its own, in either sleep mode, only when it owes the way back: after a failed join from the phone, and only from no link; or after its own join from the phone (one that answered success or timed out) reached a network proven by name and saved security that had no internet, from no link or that network. A late success after a refusal may be someone's pick of that network, so it never owns the way back from it. The link is read again right before each dial, with the saved security checked fresh, so it never dials over a network someone picked, a link whose name cannot be read, or another phone hotspot. A later join's trial takes over the way back.
- **Log.** The log names the route each join took and the answer of its last try. A join stopped by an exclusion, one cancelled (Auto-join off or a newer selection), one stopped because the link changed, and one not sent because the Mac was on the network already are logged apart, with the last answer when a try was sent.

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

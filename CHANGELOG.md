# Changelog

All notable changes to maxpool are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.24.168] - 2026-12-31

### Fixed

- Compacting a long chat on ChatGPT no longer runs for 15 minutes

## [1.24.167] - 2026-12-31

### Fixed

- A request is not held behind another model's weekly limit
- A request is not held behind another model stuck on closed accounts
- ChatGPT answers use the length setting Codex uses
- Read the catalog again for a reconnected ChatGPT account too

## [1.24.165] - 2026-12-27

### Added

- Z Code gets GLM first; the provider list follows the client that asks
- A new Codex chat falls back to the linked pool; Claude stays, last, for Z Code

### Changed

- An idle Claude chat asks whether Claude has room

### Fixed

- The linked pool refuses before a reset is spent; Z Code's list holds in every mode
- A linked pool that cannot serve does not cost a new chat its local reset
- An unknown model is answered as such after both pools refused it
- The local account's own answer is kept when the linked pool cannot serve
- A linked pool failing with a non-JSON body is held too; screen and README texts match the order

## [1.24.164] - 2026-12-27

### Added

- Give the app its own icon
- Each user sets the account order; local accounts first by default

### Changed

- Declare require in the slow-connect helper for lint
- Build on GitHub's Intel Macs, arm64 ones are not being assigned
- The When out cases of the account order run on the table itself

### Documentation

- Say how to rebuild the icon from its drawing
- Record the gate's longer first-address wait

### Fixed

- A slow connection is no longer dropped after 250 ms and retried
- Wait 2.5 s per address, so a heartbeat survives a network with silent IPv6
- Do not take an overloaded Mac for a lost Wi-Fi
- A chat idle past the cache window follows the account order again
- A chat stays where the order placed it; a terminal's new chats follow the order
- A warm chat is compared without the local/cloud place
- A warm chat stays when its terminal's own account runs out
- A turn beside its terminal's account is no migration and never re-homes it

## [1.24.163] - 2026-12-26

### Added

- Show when a linked pool's key is used outside the pool

### Changed

- The cloud-decides link test keeps an edge that rotates
- Prove the cloud's own record again, and the retry hint for a terminal

### Fixed

- A team pool that just restarted reads as not measured
- A sticky pool keeps a chat that has no terminal id on its Claude account
- A sticky chat with no terminal id keeps the affinity bonus too

## [1.24.162] - 2026-12-24

### Fixed

- Start both timer checks from one main-actor method
- Sharing policies never loop, lock people out or double up on Kimi
- A continued Claude turn is placed as its own chat
- Fixed shares apply to a request that is already waiting, and a share of 0 survives a restart

## [1.24.161] - 2026-12-23

### Fixed

- Requests only Claude serves go to a Claude account
- The connector list still waits out a brief connection drop

## [1.24.160] - 2026-12-23

### Added

- Mute sound at night

### Fixed

- Keep a hand unmute after a lock, and name outputs that can't be muted
- A busy Claude peer's room is read from its own replies

## [1.24.159] - 2026-12-23

### Changed

- Cover a hotspot that gets its address two polls late
- The cloud line names the cloud's own pause point
- The second cloud's line names its pause point first, too

### Documentation

- Separate two decision entries

### Fixed

- Go back to Wi-Fi when the fallback hotspot has no internet
- Retry Wi-Fi from a hotspot that has no internet
- Keep looking for Wi-Fi while the dead hotspot is held off
- Do not take a slow Mac for a lost Wi-Fi
- Keep a hotspot that has worked through a short gap
- Leave a hotspot picked after the return alone
- Keep every routing control on a short terminal; remove the old routing screen
- The cloud's pause point is never cut short; header rows give way before a control

## [1.24.158] - 2026-12-22

### Changed

- The drain-first price starts at the critical band

### Fixed

- GLM accounts use their whole weekly quota

## [1.24.157] - 2026-12-22

### Changed

- The restore and source-tag tests drive the panel the way a person does
- The source-tag test leaves the per-person switch to the pool's own tests
- The recorded set says nothing about Claude→ChatGPT; the cloud-table test names its preconditions
- The cloud-table test marks its row as a mirror the way the link does
- The scope-sentence check reads the wrapped frame with single spaces
- Drop three names the linter found unused
- The scope-line test follows the sentence's new first words
- The scope-line position check follows the sentence's new opening words
- Drop a binding the linter found unused

### Fixed

- A saved table acts only where its cells were edited; council and second review findings fixed
- The routing panel's scope line, mode label, header fragment and peak tags; tests follow the panel
- A new install's default table is told apart from an edit everywhere, the cloud's reported table is applied, status prints the table
- A stray bracket kept every module that imports the settings from loading
- The status keeps a hand-set key's source, a cloud's edited table reaches its rows, and the drawn table is checked against the router's recorded decisions
- A pool reports custom exactly when its router applies an edited table, so a new-install cloud's table reaches its rows on a linked Mac; the screen says what governs cloud rows
- Every cell of a cloud's custom table is the rule for its rows on a linked Mac; the older-cloud notice, preset confirmation and 80-column rows restored
- The wrapped scope sentence is dimmed once, so no escape code is nested
- The screen names what really holds a cloud's rows back (this Mac's earlier key, never the cloud's inert ones); status prints the cells whenever it says custom
- The cloud notice follows the router's own rules: a custom cloud's cell, this Mac's earlier key only in the one-account mode, an older cloud's own key; no key it cannot change is offered
- The scope sentence fits two lines, so the controls stay on an 80x24 screen

## [1.24.156] - 2026-12-21

### Changed

- Stage 2b editable move-over table, owned limits and order switches (unverified)
- Fix the first rented run's 14 failures (tests and one measurement bug)
- Fix the ordered-choice and preset-menu tests
- Fix the review's verified findings (router, terminal, owned limits, measurement)
- Drop an unused binding the linter refused

### Fixed

- The routing panel's legend and hint fit 80 columns whole
- Count a Claude account with no five-hour window as having room by its weekly usage

## [1.24.155] - 2026-12-21

### Fixed

- Serve a full GLM row's pinned request on a sibling instead of refusing it busy

## [1.24.154] - 2026-12-21

### Changed

- A Claude row Anthropic reports no five-hour window for is not unchecked

### Fixed

- Show a Claude row Anthropic reports no five-hour window for as active, not unchecked
- Keep the five-hour change display-only; reset holds stay as they were

## [1.24.153] - 2026-12-21

### Changed

- Build the mirror and plan fixtures the tests describe
- Read the renewal-quote registry files as a local account does
- Exercise the merged renewal-quote row, and keep one mark

### Fixed

- Report every term source for linked rows and plans without one
- Supersede a stale mirror only for the same login
- Never assemble a plan price from incomplete rows
- Keep a renewal-quote mark through merged plan rows
- Let the amounts alone decide whether plan terms conflict
- Compare every plan row across the accounts of a row

## [1.24.152] - 2026-12-20

### Changed

- Check recovery of a reduced account at the next request depth

### Fixed

- Keep workspace-less usage out of learned workspaces
- Keep report fixes off the routing path
- Headroom shows waits for a chat own account separately from waits for capacity
- Require a successful extra request before raising a reduced account limit
- Let a queued request run a due recovery trial without skipping the queue

## [1.24.151] - 2026-12-20

### Added

- One adaptive limit rule for every account family, Claude included

### Changed

- Cover saved-network join retries, bench length and join targets

### Fixed

- Join saved Wi-Fi through CoreWLAN and retry refused joins
- Retry a CoreWLAN join error too; leave the phone join's rule as it was
- Rescan before each join retry, name why a retry stopped, and fix the join checks
- Fall back to networksetup when the direct join is refused; fix the late-join branch and the CI path
- Hand a timed-out join to the trial; judge a two-route answer by its last route
- Keep the no-internet backoff, judge timed-out joins after the trial, and fall back by name on any direct error
- Join directly only an access point with the saved network's security; judge a timed-out join by whether the Mac reached it
- Count a late or timed-out join as reached only on the saved network with its security
- Reset a saved network's cooldown only on that network, and bound the timed-out join's trial
- Judge trials verdict-first, never join over a newer choice, and slow repeat refusals
- Keep refusals when the link changes, bench joins that do not hold, judge reached slow joins
- Return to the phone only from a proven link, keep refusals across rescans, strictest saved profile decides
- An unnamed associated link is never taken for the target after a join
- A later join owns the way back to the phone; prove the return link before each dial
- Judge phone links by their own name, and owe the way back only after a lost link
- A network the Mac is already on is not Maxbar's join; owe a return from a network only when proven
- A late success keeps its trial but not the way back; an outage search stops when the link recovers
- A target seen before the fallback keeps the refusal; a phone is replaced only while its name holds
- A timed-out join seen on the target keeps its own trial
- Full-scan fallback for the direct route; bench a target lost to another phone; start a reached timeout trial at once
- Full scan when no directed hit qualifies; VPN guard and clock restart for reached timeout trials
- Keep operator safety caps, a takeover keeps the newer cut, and unique fixture sessions
- Confirm isolated Claude throttling before learning and enforce trial backoff across restarts

## [1.24.150] - 2026-12-20

### Added

- Account sharing policies and hand assignments
- One adaptive per-account limit for z.ai, Kimi and Codex

### Changed

- One refusal burst is one cut, and an idle cloud row at a limit of 1 takes new work
- A bench from another cause is not the same burst, and a burst does not renew the limit
- A new burst after the first bench has run out lowers the limit again
- Pin capacity history, projected windows and private billing on the terminal page
- Reconcile capacity notes with the latest release
- Pin linked reports to the exported refill reading
- Keep both release notes after merging main
- Sync the capacity draft with main and keep both decision records
- Pin the merged refill window, the narrow-row check and typed provider fixtures

### Documentation

- Say that only the merged refill week is withheld

### Fixed

- A refusal burst no longer steps a GLM row down to one request, and an idle row at a limit of 1 is not skipped
- Only refusals from the burst that taught the limit keep it
- The burst tag is the bench the teaching refusal leaves, not the bench it found
- Keep expired limits out of linked placement and test independent cooldowns on one clock
- Release departed assignments and keep balance neutral
- Report measured window capacity and period-adjusted subscription costs
- Keep endpoint estimates on long windows with modest usage
- Report only identity-matched measurements and verified billing periods
- Restart paired capacity readings after small refills
- Ignore one-point rounding when finding refill breaks
- Keep reused names, shared windows and default prices out of measured costs
- Keep a learned organization and an in-flight window with their account
- Prove window ownership before linked reports use it
- Bind legacy capacity to its first identity and reject stale or unpaired readings
- Keep placement exports unchanged and bind legacy history to the account
- Read a shared ledger name once and keep organizations apart in legacy history
- Carry the refill reading in a report-only export field
- Keep capacity history labels tied to the correct account
- Keep provider history on a cold start and the price column on narrow terminals
- Wait for a provider identity that was not known at boot
- Bind waiting capacity history only to a holder of the same provider kind
- Withhold the estimate of a merged laptop-and-cloud week that spans a refill
- Withhold a shared week whose other half is unproven and keep the expected provider kind across restarts
- Explain a blank current figure and the plan placeholders in the capacity legend
- Exclude incomplete shared windows and mark withheld capacity history
- Withhold capacity weeks any pool, axis or open window shares, and price aliases in any order
- Read a moved account history only by its owner, and keep the price basis beside the price
- Treat an unresolved account owner as unknown, never as another account
- Keep capacity reads separate from workspace assignment and reconcile partial plan records
- Persist workspace assignments and reconcile linked subscription terms
- Keep pre-workspace history with the login that saved it
- Keep inferred cache workspaces out of usage and prices

## [1.24.149] - 2026-12-20

### Changed

- The routing screen leaves the router untouched and every status cell fits

### Fixed

- The routing screen asks the router without changing it, and the status cell fits

## [1.24.148] - 2026-12-20

### Changed

- A GLM row that refused a request is eased back in, not stampeded
- A body too large to replay is still held while it waits for capacity
- Queued requests take a reopened GLM row one slot at a time
- The large-body hold on a plain account's short refusal
- The bounded network hold gets a limit that outlasts its own 45 seconds

### Fixed

- Ease a GLM row back in after a refusal, hold large bodies, and name the busy side
- Bound a reopened GLM row before and after a refusal, and log the provider's refusal code
- Keep the learned GLM limit conservative, and hold an un-replayable body only while an account can free
- A held body too large to replay waits for the account that refused it, and for no other
- A held request with no account to wait for passes no exclusion set, and proxy tests time out instead of hanging

## [1.24.147] - 2026-12-19

### Added

- Show where each routing setting comes from, each account's pause point, and where a chat may move
- Warn when Claude → GLM or Kimi is Never and their accounts sit idle while chats wait
- Show requests refused in the last hour by cause on the routing screen, and routing settings with their source in maxpool status

### Changed

- Record which account every routing setting picks, before the settings redesign
- Add the routing picks recorded on v1.24.146 for every routing setting

### Fixed

- Make the routing screen's new labels match what the router does
- Fit the move table's legend in 80 columns
- Fit the move table's legend in 80 columns
- Show the pause point and an unchecked account in the status cell, where every terminal width shows it

## [1.24.146] - 2026-12-18

### Fixed

- Add opt-in Wi-Fi discovery and distinguish unavailable network names
- Preserve failed-network cooldowns and report inconclusive scans
- Never infer the current Wi-Fi name from channel or signal strength
- Skip self-joins on unknown links and label partial Wi-Fi searches
- Recheck association identity across Wi-Fi searches and joins
- Replace unreadable images in a replayed transcript instead of surfacing the 400
- Latch by session or conversation, release neutral only when an image was replaced
- Keep the image latch across clean sibling requests; never re-arm a spent replay
- Keep the pinned neutral-release expression; release an image repair through its own flag

## [1.24.145] - 2026-12-17

### Changed

- Reproduce a Codex stream error on a pinned cloud turn
- Check negotiated search safety and single-pin recovery across linked workers
- Exercise timeout retry and cloud-local recovery across the replay boundary
- Cover negotiated recovery after a cloud refusal and after its own ping
- Exercise a timed-out legacy alternate and a current peer on separate links
- Cover refresh after search, disabled tools and refused replay
- Cover an expired credential reported in a spent response after rotation

### Fixed

- Let a linked pool move a Codex 502 that came before any output
- Allow one safe move per linked Codex 502 and keep the client alive through it
- Keep linked Codex recovery to one alternate and avoid replaying hosted searches
- Distinguish a busy pin from an unreadable compressed request
- Carry the final retry to the alternate and preserve cloud-owned recovery
- Require the receiving pool to honor the last attempt and log completed recoveries
- Preserve a refreshed account without repeating a spent turn or search
- Keep a rotated account when a stale credential is rejected

## [1.24.144] - 2026-12-17

### Changed

- Hold a five-hour GLM reset for a refused session, pending the fix
- Exercise GLM fallback and a nearly full window before card expiry
- Check reset history changes and throttles during redemption

### Documentation

- State the five-hour last resort as built; keep the listing failure reason in the log

### Fixed

- Separate tunnel outages from Wi-Fi loss and rediscover saved networks
- Recheck automatic joins and respect active split VPNs
- Hold on incomplete VPN reads and serialize manual takeover
- Verify the successful probe source and order Wi-Fi joins
- Recognize Wi-Fi probe sources from both address families
- Spend a GLM five-hour card on a five-hour refusal and before it expires
- Limit the five-hour last resort to session-only plans; guard manual resets and short throttles
- Log once why a full five-hour window kept its card
- Keep redeemed quota windows separate from display history and retain newer throttles
- Let one reset clear duplicate session refusals without removing an independent throttle

## [1.24.143] - 2026-12-16

### Added

- Show the last paid day and No charge for non-renewing plans

### Fixed

- Keep unknown charges distinct and use the next source when details are missing
- Distinguish plans in analytics and validate end dates before showing no charge
- Prefer current terms to past end dates across subscription sources
- Skip incomplete billing sources when a current charge is available

## [1.24.142] - 2026-12-16

### Changed

- Scan for z.ai and Kimi keys before every commit and push
- Close review gaps in the secret scan
- Merge main into fix/secret-scan-glm-kimi
- Merge main into fix/secret-scan-glm-kimi

## [1.24.141] - 2026-12-15

### Changed

- Sync main and clarify that fallback routes are not standalone accounts
- A Claude throttle must not cool Codex mirror rows
- Wait for the cloud's refusal record instead of racing it

### Fixed

- A team-pool account switched off still covers its provider, so no second Kimi row
- A Claude-only throttle no longer cools Codex rows

## [1.24.140] - 2026-12-14

### Changed

- Reproduce a lost reply after empty streaming events
- Check both relay and serving worker for duplicate attempts
- Cover reset timing, cancellation, usage and linked errors
- Cut the upstream only once the request has reached it
- Send the drop-after-startup case to the message path
- Drop a timing-dependent case
- One function applies a terminal save, shared by the pool and its test

### Fixed

- Recover an interrupted reply before any output and say when it is not retried
- Save the routing mode when it is changed, so it survives a restart
- Relay a linked connection drop unchanged and keep recovery before output
- Leave a congested account family once its wait budget is spent
- Save only the setting an action changed, and say when a save fails
- Every terminal save writes only the settings its action changed
- Switch the routing mode only after it is saved
- Activate a terminal setting only after it is saved
- Keep the pin in step with account edits, and reserve "interrupted" for a reply that was shown
- A relay also marks when answer content has reached its client
- Judge an interrupted reply by what its own attempt delivered
- Empty startup events do not count as the reply having begun

### Removed

- Withdraw the congestion escape; ordinary failover already moves a busy turn

## [1.24.139] - 2026-12-13

### Changed

- A dying weekly window joins the negotiated set
- Build the pre-reset fixture from real mirrors; prove red on main code

### Fixed

- Offer a weekly window about to reset in the negotiated set
- Offer weekly-critical rows in the pre-reset window only
- Check only the pre-reset window, no pressure scan in the link path

## [1.24.138] - 2026-12-12

### Added

- Per-person account routing in the account manager
- Negotiated pin between Mac and cloud for per-person routing
- Persist routing.perPerson and add the TUI switch
- Per-person columns in the accounts table and the switch on the routing screen

### Changed

- Say what is live after a Claude or Codex routing switch, not 'restart'
- Claude toggle also sets the gate's live route switch, so it applies without a restart both ways
- Run the Claude routing helper tests
- Per-person routing tests and the v1.24.136 baseline
- Lint-clean per-person routing tests
- Lint-clean the link test and the label cleaner
- Fix two round-3 pins
- Read served lines from one source, so a late log copy is not the next turn

### Documentation

- Per-person routing in README and CONTEXT (2026-12-10)
- Per-person columns and switch key in README and CONTEXT (2026-12-10)

### Fixed

- Keep Maxbar running when macOS replies to notification permission requests
- A live team-pool account covers its provider, so no extra GLM/Kimi fallback rows
- Keep the session key as GLM/Kimi fallback while cloud rows sit on the link-fault bench
- Show the gate's real route; never delete an unreadable route file
- Per-person round-1 review fixes, booking at first deliverable byte
- Per-person round-1 review fixes, book the cloud row that really served
- Round-1 config and status fixes, switch scope and owner checks
- Per-person columns in the main view, protected notes, cell widths, round-1 TUI fixes
- Book only answers, keep one line per account, restore switch-off parity
- Round-3 review, cloud-row owner verdict and three switch-off parity gaps
- Ignore an eligible set while the cloud's switch is off
- Retry the failed file, not a file named "file"
- Handle keys that arrive together in one read; keep ignoring pastes

## [1.24.137] - 2026-12-12

### Changed

- Reproduce unavailable native Codex routing on a linked Mac
- Retain the tested Maxbar main build for installation

### Fixed

- Keep Codex chats resumable on Direct and route linked-only Macs through their team pool
- Preserve saved Pool chats with custom defaults and stop retrying removed owners
- Let a Mac start MaxPool with an authenticated team link alone
- Keep link-only startup and status polling on trusted destinations

## [1.24.136] - 2026-12-08

### Changed

- Pin the push stage's own ceiling (red until the fix)
- GLM's [400] shape rejection is recovered end to end through the real server
- MUTANT (to be reverted): drop the [400] alternative to show the end-to-end test bites
- Revert the mutant: restore the [400] alternative (CI was red at 32606da on exactly the end-to-end test and the classifier pin, run 47880508517)
- Compress requests sent to a linked cloud pool
- MUTANT (to be reverted): drop the hop binding, the rollback resend and the cache guard to show the tests bite
- Revert the mutant: restore the hop binding, the rollback resend and the cache guard (mutant run 48130062349 failed exactly tests 1007, 1008 and 1011)

### Fixed

- Give the push stage its own time limit
- Tie the compression signal to the pool that sent it, and resend plain after a rollback

## [1.24.135] - 2026-12-07

### Changed

- Z.ai's [400] invalid-parameter envelope must reach the provider-shape recovery
- Capacity V1/M4 give the reading and the accrual one timestamp

### Fixed

- GLM's [400] invalid-parameter rejection gets the same recovery as [1210]

## [1.24.134] - 2026-12-06

### Changed

- A stop during a streaming reply lets the reply finish
- The stub upstream sends message_start so the pool really streams
- Compare the streamed reply as the list of deltas it is

### Documentation

- Log the rotated-key self-heal decision

### Fixed

- A stop lets a streaming reply finish instead of cutting it after 15s
- An idle pool reports zero active requests; the stream test reads whole events

## [1.24.133] - 2026-12-06

### Changed

- A rotated key returns a key-rejected provider to service

### Fixed

- A rotated key returns a key-rejected GLM/Kimi account to service

## [1.24.132] - 2026-12-02

### Fixed

- Report a full weekly allowance consistently in the text status command
- Preserve the weekly status for other account types

## [1.24.131] - 2026-12-02

### Fixed

- A throttle on a full week reads exhausted; exhausted is gray, reauth is red

## [1.24.130] - 2026-11-30

### Changed

- Give the dead-link case enough patience to be moved, and pin the short-deadline case

### Fixed

- Keep 20 MB x 10 of the event log so an incident's start survives
- A missed tunnel health check no longer aborts requests the cloud is serving

## [1.24.129] - 2026-11-28

### Added

- List accounts by shown provider, then shown name, on every dashboard

### Changed

- Wait for the reload worker to serve before asserting it serves

## [1.24.128] - 2026-11-28

### Added

- Spend banked resets when the limit is reached, and 5-hour cards in their own column
- Share expiry planning and last-resort redemption across account providers

### Changed

- Restore park-lift from live, move limit fixtures to the limit, begin the 100% rule
- No automatic reset below 100%; refill hold with compatible spare accounts

### Fixed

- Keep reset display and worker-handoff checks deterministic

## [1.24.127] - 2026-11-27

### Fixed

- A spent reset puts a parked account back in service
- Lift a park on status alone, and cover the Codex path with a real-pool test

## [1.24.126] - 2026-11-26

### Fixed

- Last-route also answers for slow link-served GLM turns

## [1.24.125] - 2026-11-26

### Fixed

- Last-route answers for GLM/Kimi turns served through a linked pool

## [1.24.124] - 2026-11-24

### Changed

- Log heartbeat hedge outcomes with HTTP status and winner
- Label hedge outcome by why the attempt launched, not by connection kind
- Compare hedge-outcome lines from the tag, past the gate's timestamp
- A Codex session pin must not outlive every Codex account's weekly limit
- A Codex session with no servable Codex account continues on Claude
- Sticky-provider tests opt into same-provider explicitly
- Construct the sticky Codex policy the snapshot tests exercise
- The restored manager also opts into sticky Codex routing
- The takeover handoff test opts into sticky Codex routing
- Codex-origin session continues on Claude by default when Codex is out

### Fixed

- Release a Codex session pin while every Codex account is out for days
- Codex sessions use the shared provider fallback by default

## [1.24.123] - 2026-11-22

### Changed

- Pin heartbeat-stall retry, loopback pool survival on net-evac, scoped idle sweep
- Pin heartbeat hedge, 12.5s deadline, scoped/debounced sweep, long-poll exemption
- Pin council findings - hedge replacement, held non-2xx, stall sweep, fresh hedge socket, plist ExitTimeOut, seam opt-in
- Pin delta-round findings - held attempt teardown, held body delivery, attempt-1 replacement, spawn-type check
- Pin merge-head council findings - loop-lag stall race, final 4xx delivery, create-status parse, install pre-check
- Pin the final delta - DEST untouched on pre-check failure, no hedge beside a scheduled retry
- Rename dashboard 'link drops' label to 'slow cloud'
- Use the owner's exact wording: 'slow connection(s) to cloud'

### Documentation

- Deploy comment names the real reload path; install test goes behavioural

### Fixed

- Keep Remote Control heartbeats alive through network blips and CPU starvation
- Council round - keep pursuing a 2xx heartbeat, opt-in evac seam, safe reload
- Delta round - tear down the held attempt, wait for its body, replace a dead attempt 1, verify spawn type
- Merge-head council - no hedge/sweep on a late stall timer, final 4xx at once, create-status parse, install pre-check
- Final delta - verify the plist before it replaces the installed one; no hedge beside a scheduled retry; monotonic lag clock

## [1.24.122] - 2026-11-21

### Added

- Saved exclusion list for automatic Wi-Fi selection
- Headroom headline and analytics for request wait vs capacity

### Changed

- Build and test Maxbar on macOS
- Drive the headroom fixture ledger from the controlled clock so all 35 requests stay in window
- Drive the quiet-Headroom span test from one clock
- Check exhausted accounts with confirmed empty reset inventory once a day
- Document daily exhausted-account inventory check in README
- Anchor the daily empty-inventory check on the older of listing and usage success
- Pin the restored-listing guard, bound skewed clocks, pace stale disabled accounts, plainer wording
- Share the weekly-idle gate, keep restored non-empty listings pending, split README wake triggers
- Require synced main and CI success for HEAD instead of local tests
- Release guards: review round 1 fixes
- Release guards: review round 2 fixes
- Release guards test: clear bash's command hash after removing the timeout stub
- Publish watch gets its own ceiling; CI proof must be main's run; precise recovery hints
- Run from repo root, push the full branch ref, gate the push-undo on a successful empty check

### Fixed

- Review round 1 for Wi-Fi exclusions
- Review round 2 for Wi-Fi exclusions
- Headroom headline respects the 20-request minimum, honest window, help text and labels
- Headroom headline ignores trivial waits, times holds from the first wait, and coerces linked-worker figures

## [1.24.121] - 2026-11-20

### Changed

- Reduce repeated work in routing analytics
- Cover shutdown intent across legacy and modern worker takeover
- Distinguish clean shutdown from Linux Node PTY teardown

## [1.24.119] - 2026-11-20

### Fixed

- Bound quota retries and preserve valid waits through worker takeover

## [1.24.118] - 2026-11-20

### Added

- Measure routing service and unused quota at natural resets

### Changed

- Verify released worker reaping and cold restart by IPC events

### Fixed

- Preserve shadow identity across compaction and support CI runtime
- Attribute pin refusals and buffered stream errors to their real outcomes
- Keep placement telemetry failures off the routing path
- Preserve quota protections and replay worker drains exactly once
- Keep supervising when a released worker exits during takeover
- Reconcile late quota evidence and retain malformed worker drains
- Honor operator shutdown during worker takeover

## [1.24.117] - 2026-11-20

### Changed

- Pin migration state and historical coverage across upgrades

### Fixed

- Import legacy hourly usage once across account changes
- Mark historical imports with unknown source ownership as estimates

## [1.24.116] - 2026-11-20

### Added

- Show account cache and private subscription details in activity analytics

### Changed

- Preserve held reset decisions while quota reads are deferred
- Verify terminal cleanup precedes asynchronous drain on exit

### Fixed

- Include unassigned historical usage in linked provider totals
- Retain the newest usage when link reports share a timestamp
- Preserve configured display names in capacity and activity

## [1.24.115] - 2026-11-19

### Added

- Cap client requests for a selected local terminal

### Changed

- Schedule exhausted Claude quota checks by account and report owner timing
- Back off full weeks with no grants and allow an owner-requested recheck
- Keep the Claude weekly check indicator scoped to Claude on the released pool
- Verify named and legacy cap scope across retries
- Fix the four baseline lint fixtures that block the terminal-cap checks

### Fixed

- Disarm a terminal cap with a missing run directory

## [1.24.114] - 2026-11-19

### Added

- Route Claude Code through ChatGPT subscriptions
- Route Claude Code through native Codex subscriptions
- Show automatic reset preference in MaxPool account details
- Switch Codex between MaxPool and Direct
- Route native Codex clients through local MaxPool

### Changed

- Align release checks with supported Node versions
- Cover Codex quota ownership and banked reset routing
- Support Claude Code web tools on native Codex accounts
- Honor Codex web search limits and blocked domains
- Keep web search caps across Messages tool continuations
- Clarify cache and quota reporting for local Codex accounts
- Select the all-provider profile when Maxbar enables pool routing
- Revert "Select the all-provider profile when Maxbar enables pool routing"
- Compare local prereleases against the full numeric patch before auto-updating
- Verify banked resets wait for weekly need and provider eligibility
- Split the efficiency line into Cache (health, 15m + restart-safe 24h) and Moves (causes + hold-reason split)
- Align TUI/CLI efficiency tests with the two-line Cache/Moves split
- Drop five dead symbols the newer eslint flags (pre-existing on main)
- Thread-id harness must consume the POST body (req.resume), not drop the listener
- Protect Codex credentials during team pool enrollment
- Invalidate superseded Codex reset inventory after confirmed redemption
- Allow a local alternate Claude gateway port in Maxbar
- Preserve Claude Code prompt cache affinity on native Codex
- Verify automatic updates enter the refresh-safe restart path
- Preserve request classification when optional client headers are absent
- Await title sync requests and release fixture servers on failure
- Show serving Codex effort in the Claude Code status line
- Preserve dashboard cache slots and status wording from PR 8
- Adopt the outgoing Claude session provider pins before serving a takeover
- Carry unanswered sticky-provider first turns through the release boundary
- Check Codex miss tokens in Routing details
- Isolate Claude login and TUI account writes by provider
- Restore legacy Claude cap edits and shared identity matching

### Documentation

- Explain independent Claude and Codex routing in Maxbar

### Fixed

- Handle ChatGPT plan streams in the isolated provider pilot
- Report unavailable Codex routes accurately
- Follow stable Codex clients for model discovery
- Allow time for interactive Codex sign-in
- Reuse MaxPool's weekly reset policy for Codex
- Scope the reset toggle to the selected Codex account
- Show actionable Codex resets and honor desktop pool routing
- Keep dashboard favicon requests out of the inference queue
- Show the banked Codex reset balance even while usage is low
- Preserve a rotated Codex grant during config sync
- Cap standalone web searches in each Messages request
- Reserve Anthropic recovery probes for Claude accounts
- Keep Codex token refresh bound to its account
- Use shared account identity check during token refresh
- Follow Codex credit inventory and redemption verdict at weekly limits
- Recover OAuth refreshes from identity and disk races
- Scope Claude desktop pool routing to Maxbar opt-in
- Preserve Codex ownership and refresh continuity during handoff
- Serialize config writes across local login and refresh processes

## [1.24.112] - 2026-11-19

### Changed

- Warm-hold ceiling counts in-flight requests, not conversation size
- Warm-hold release reason, separate reserve ceiling, knob validation

## [1.24.111] - 2026-11-19

### Changed

- Provider add: an unsaved row matched by KEY (not only name) is dropped before the dedupe, never a false exists

## [1.24.110] - 2026-11-18

### Changed

- Share reserve tightening between cache affinity and warm-hold ceiling
- Provider add: plain wording on the busy and not-saved replies

## [1.24.109] - 2026-11-18

### Changed

- Warm hold: red-team round 1 — no hold on a degraded identity; depth ceiling (target + 2x allowance, reserve-scaled)
- Warm hold: the depth ceiling counts this turn's weight
- Add-provider flow: keep other providers, hand off the screen for [T/l], refuse a taken name, save the resolved key
- Provider add: a rollback that meets an in-flight request disables + marks the row; the next add replaces it (503 while busy)
- Header comment matches the two-answer lift

### Fixed

- Hold warm conversations on their Claude account (claudeWarmHold)
- Lift link-fault bench on any probe answer; down on persistent soft poll failures; poll at once on UP
- Lift the link-fault bench only after two probe answers in a row (lossy link must not re-open every 5 s)

## [1.24.108] - 2026-11-18

### Fixed

- Slow status poll no longer declares the cloud link down while the probe answers

## [1.24.107] - 2026-11-18

### Fixed

- A probe DOWN no longer benches mirrors for 30s; UP lifts link-fault benches

## [1.24.106] - 2026-11-18

### Added

- The provider add flow asks cloud-or-laptop and can land the key on the team pool

### Fixed

- The GLM/Kimi add flow imports resolve again ('./config.js', not '../config.js')

## [1.24.105] - 2026-11-18

### Changed

- Link probe: 5s fresh-connection ping marks a dead tunnel down in ~15s; mirrors leave routing
- Link hop: probe-down cuts waiting requests; a link fault moves off the whole link
- Link probe test: pin agent:false — a probe never borrows a pooled keep-alive socket
- Link fault bench is probe-gated: an answering ping lifts the link-wide cooldown at once (only this fault's exact stamp)
- Capacity screen: a row with no finished week says why in Prev ('1st wk MM-DD' / 'old count' / 'too short') + legend line (audit D16)
- Link probe: check the tunnel before benching (probe-first), veto DOWN while replies flow, never write after a cut; fake clouds answer pings outside the hop count
- Fake clouds answer the 5s link probe; accounting pin moves to probe-first semantics
- Restore main's original link-fault expectations — probe-first preserves the sibling move on a live tunnel

## [1.24.104] - 2026-11-18

### Changed

- Admit refill-safe cycles, prefer exact whole-window estimates, export the open week (audit D1 D3 D5 D6 D7)
- Capacity screen: Current = live window, Prev = newest finished, monthly-normalized price (audit D2 D4 D8 D10)
- V11 price expectation moves to the monthly-normalized value
- Capacity page: anchor each identity row at its primary's display position (audit D17)
- Capacity screen: no-weekly row labelled as a peak-aware ceiling, N marked 5h (audit D11 D12)
- Capacity screen: Plan cell shows the live z.ai price (D13); legend states what the code does (D14-D16)
- Cross-pool live-tank test + golden test on both pools' snapshots (audit D3)
- Price pins move to the monthly-normalized values (pool-link suite)
- Red-team fixes F1-F6: Current respects ledger floors + mirrors read the cloud's live week; exported est preferred; sample-only util span; significant-digit prices; honest test pins

## [1.24.103] - 2026-11-17

### Fixed

- One state, one word — GLM weekly-full reads "exhausted" too

## [1.24.102] - 2026-11-17

### Fixed

- A weekly-full account reads "wk full", not "active"

## [1.24.101] - 2026-11-17

### Changed

- Thread gate: judge a continue by its thread id, not the terminal
- Pin the three thread-id capture seams (stream, body, link tap)
- Thread gate: drop the inert link-path capture; pin the direct path end to end
- Thread gate: red-team fixes — capture survives repairs, threaded-only, own bound

## [1.24.100] - 2026-11-17

### Changed

- Pin the hold guards that survived mutation; drop a redundant one
- A busy GLM row moves to its GLM sibling, not Claude

### Fixed

- Route warm GLM conversations to GLM siblings and cap repeat cold Claude re-writes
- A GLM-held request never stalls other traffic; dead GLM rows end the hold
- Show the true cost on the efficiency dashboard
- Red-team round 2 polish on the GLM hold

## [1.24.99] - 2026-11-16

### Fixed

- Count a bounced request once per row and log a move once per request

## [1.24.98] - 2026-11-16

### Changed

- Pin the GLM blank against a pool with no Fable readings anywhere
- GLM rows show no Fable label (into 1.24.98)

### Fixed

- Log the reason when the cloud pool relays a refusal
- GLM and other non-Anthropic rows show no Fable label

## [1.24.97] - 2026-11-16

### Fixed

- Self-update runs npm from the home directory, not the inherited cwd

## [1.24.96] - 2026-11-16

### Added

- Two reset columns (MRst model / ARst account); Fable tag matches the bar
- A warm conversation waits for its busy cloud account instead of moving
- Cache efficiency line, per-account cache share and busy-wait setting
- Q closes the view when Maxpool runs as a background service
- Background service keeps the pool running when Terminal closes

### Changed

- RED — prober sweeps benched duplicates with dead tokens
- Pin that a benched row takes no pacing slot (kills sweep-filter mutant)
- RED — countPeersWithRoom ignores every cloud mirror row
- Comment wording
- Fix/skip-benched-probes into the 1.24.96 release
- RED — warm conversation's busy refusal moves instead of waiting
- One rule for served-event telemetry (explicit outcome fields win)
- Pin the busy-exclusion and hard-pin rules in balance mode
- Shared helpers for the cache-affinity window and efficiency window mapping
- Feat/sticky-busy-and-efficiency into the 1.24.96 release
- Skip the launchd/tmux/plutil harness on non-macOS runners
- Feat/pool-launchd-service into the 1.24.96 release

### Fixed

- Fbl bar draws a real reading even when Anthropic reports is_active=false
- Prober skips benched duplicates; status marks their quota as cloud-mirror
- Reset-hold counts fresh cloud mirror rows as peers with room
- Maxpool status no longer crashes on a benched duplicate's null quota
- The Mac counts the cloud's own wall holds against shared spare capacity
- The busy wait now reaches the whole budget (60s by default)
- Throttle cooldown spares GLM mirrors; stale depth no longer denies a route
- Count_tokens calls are not turns — not counted served, never re-point a conversation
- The dashboard sees cloud traffic — bounces, waits, move causes, latency
- The cloud says 'busy' only for an account that can serve once a slot frees
- Client cancels aren't pool errors; forced moves keep their cause; the wait setting can't lie; cloud depth is live
- Two regressions the full suite caught (pre-existing on the branch)
- Background service starts the pool without waiting for a viewer

## [1.24.95] - 2026-11-15

### Changed

- Contributor guide + lean, gated CI

### Fixed

- End client stream when the upstream leg dies after the status was sent
- Capacity history spans an org-less row; injected rows get one unique name; regression tests
- Round-2 from adversarial verification — symmetric healing, local-side wildcard ambiguity, group-deduped peers

## [1.24.94] - 2026-11-14

### Added

- Show a Fable weekly bar between the session and week bars
- Keep two organizations of one Claude login as separate accounts
- Leave out the session bar when no account reports a session window
- Put the Fable weekly bar first, before the session and week bars
- Hold a wall claim for the imminent free refill while the pool has room

### Changed

- RED — hold the wall claim when the free refill is <24h away and the pool has room
- Mutation round — pin fractional peer count, roomy/identity-less self, scoped prober wiring; drop dead null check
- RED — red-team round 1 findings 1-4, 6 (+ scoped reactive insurance); single-now boundary tests (#5)
- Pin the model-loop hold fall-through with a second (injected) model family
- RED — red-team round 2 (#1 stranded hold, #2 pool-wide budget, #4 identity-less peer); #3 driven in server order
- Round-2 mutation pins; held line logs once per hold episode
- RED — red-team round 3: the hold is for the general weekly wall only
- RED — red-team round 4 (7 findings)
- RED — red-team round 5 (3 findings)
- Simplify pass — reattach _holdsUsableReset JSDoc displaced by the R7 block
- Isolated reload files get the same one-retry policy as the fast tests

### Fixed

- Fbl staleness marker + stable Ses column
- Org-less rows heal instead of duplicating; two orgs never share tokens by name
- Red-team round 1 — model-aware room, fall-through hold, direct reactive gate, cap-measured room, distinct identities
- Red-team round 2 — held-wall rescue, pool-wide hold budget, identity-less peers skipped
- Red-team round 3 — hold only the general weekly wall
- Red-team round 4 — seven findings
- Red-team round 5 — give-back keeps the hold, dead holders don't count, hold survives restart

## [1.24.93] - 2026-11-14

### Changed

- RED — seamless reload stalls when the terminal is not reading (supervisor + reload worker block on tty writes)
- Pin the terminal-not-reading fix elements the pty test cannot see
- Red-team round 2 — id-less notices settle but never cold-restart; helper process; quit/respawn never wait on the terminal
- Round-2 greens hardened; dead reload worker never touches the live dashboard
- Gate the pending-raw-switch pty tests on a measured kernel capability

### Fixed

- Seamless reload no longer stalls when the terminal is not reading
- Cold start keeps synchronous raw mode; deferred reclaim fires on progress
- Red-team round 1 — rollback notices name their reload, terminal mode switches never stall a serving worker
- Hand the terminal over before closing the listener; old-supervisor compat test; rollback clock
- A supervised cold restart hands the terminal to its successor; one update-flag reset
- Crash-class exit-75s hand the terminal off when supervised

## [1.24.92] - 2026-11-13

### Added

- Client-patience deadline for non-streaming + scrubbed-stream keepalive + client-gone guards

### Fixed

- Red-team round 1 — cloud 120s timer vs pool deadline (F3), mixed-version 504 gate (F1), chokepoint coverage (F5), test hardening (F2/F7/F8)
- Red-team round 2 — deadline-aware backstop reaper (R2-1), 504 for direct long-patience clients at the hop cap (R2-2)

## [1.24.91] - 2026-11-12

### Changed

- Pin reclaimRawMode by behaviour (toggle + no tcsetattr while the terminal is behind)

### Fixed

- The pool never blocks on its own terminal; link faults count as link drops, not failures
- Crash paths keep output non-blocking; bounded, overlap hand-off; keys detached during it

## [1.24.90] - 2026-11-12

### Fixed

- A fully-lifted account is not priced on its weekly window

## [1.24.89] - 2026-11-11

### Fixed

- The 10-min lift hold through listing failures starts at the FIRST failure

## [1.24.88] - 2026-11-11

### Fixed

- D2 reaches uncapped accounts; Rst column shows count AND expiry

## [1.24.87] - 2026-11-11

### Changed

- Drop three unused test variables (CI lint red since the resets work)

### Fixed

- A not-yet-rechecked mixed cell keeps 1+2Fable instead of flipping to 3?

## [1.24.86] - 2026-11-11

### Fixed

- Show the weekly half of a full reset (1+2Fable) and spend narrow grants first

## [1.24.85] - 2026-11-10

### Fixed

- Spell the model name (2Fable) and survive self-updates

## [1.24.84] - 2026-11-10

### Fixed

- Rst column — model-scoped grants display under their model tag even when they also give back to the weekly

## [1.24.83] - 2026-11-10

### Fixed

- Accept the live claim success shape {result:'reset',reset:true}

## [1.24.82] - 2026-11-10

### Changed

- One shared appliesTo() across display, routing, claim and lift
- Pin the sibling-pull regression against a terminal-keyed home; fix home-map field comment
- Return-home routing fix (repro/home-note-missing) into reset-machinery release
- Prefix intentionally-unused params (window, now, weeklyUtil) per no-unused-vars

### Documentation

- CONTEXT entry for the 2026-11-10 reset-machinery decisions
- Record the reset-machinery judge-round decisions

### Fixed

- Fall back to the 'origin' remote when 'private' is absent; fail before the test stage on a missing remote
- Keep last good reset count (mark stale) on failed grant check; log ttfb
- Per-grant scope from Anthropic's own clears field; fail-closed normalizer
- Cap lift while a full-refill reset is held; z.ai cards keep last good; claim pacing + backoff
- Every row shows its resets with scope; mirrors display and honour the holder's verdict
- Reactive claim on the serving lease's 429; ttfb anchors the real upstream byte
- One shared claim lock + backoff for prober and reactive paths; lift start-gates read cooldown and backoff
- Request path — reactive claim off the request, ttfb per serving attempt, one timing module
- Judge round 1 — one claim per wall, refill-aware lift, exported ceiling, exact skip reasons
- Keep return-home memory across identity-key flips and LRU eviction
- Key the return-home memory by conversation with its own detour flag

## [1.24.81] - 2026-11-10

### Added

- Return a conversation to its last Claude account after a GLM/Kimi detour

### Changed

- Pin GLM-pick guard, pre-return why=, unlock bookkeeping on return-home
- Delete dead accountLevel branch in the link catch — remote 429/503 never reach it (equivalent mutant M49)

### Fixed

- Return-home review round 1 — attributable throttle line, reset/refusal/503 pins, dead stores, degraded-identity test, window guard
- Return-home review round 2 — spread test counts switched turns only; pool-wide throttles tagged on the throttle line
- Client cancel is neutral, request-level faults stop evicting held conversations, every failed attempt logged
- Size-scaled first-byte wait, retry-same for big prompts, remaining attempt-log sites
- Red-team r1 — outcome-decided attempt tokens, direct-only retry-same with a patience rule, gates after keep-alive
- Red-team r2 — request-scoped faults keep held conversations, refusal reroute after keep-alive, first-real-byte heartbeat
- Retry a rejected transcript only when a foreign tool block was converted
- Delete the unreachable post-rejection repair branch
- Red-team r3 — request-scoped body stall, link idle bound, echo-hold cap, soft-cooled home
- Red-team r4 — revert link header deferral, honest post-headers link stall, echo-hold anchor
- Red-team r5 — refusal cap shares the first-held-byte anchor; dedupe comment

## [1.24.80] - 2026-11-08

### Added

- Hold a conversation on its account until it cannot serve; why= on move log

### Changed

- Hold-until-cannot-serve affinity + anti-dogpile cap (4fdc70b, 25f52f7)

### Fixed

- Cap the depth a cache-affinity hold can buy (anti-dogpile) + production-size spread tests

## [1.24.79] - 2026-11-08

### Fixed

- Never black-hole connections the supervisor's acceptor wins

## [1.24.78] - 2026-11-08

### Added

- Self-healing guard for conversation identity — detects all-new-ids traffic (proved on today's broken window: 100% vs 24% healthy), falls back to per-terminal affinity, recovers with hysteresis, one log line per transition, status.affinityIdentity

## [1.24.77] - 2026-11-08

### Fixed

- Conversation hash also ignores Claude Code's per-request billing header (cause #2 found on live traffic — identical systems differing only in cch/cc_prev_req checksums)

## [1.24.76] - 2026-11-08

### Fixed

- Conversation hash was unstable across turns (cache_control marker moves per turn) — affinity was inert on ALL real traffic; 1,360/1,360 tagged turns had unique ids. Strip positioning markers before hashing.

## [1.24.75] - 2026-11-08

### Added

- Every request log line tags [cv <conversation> <terminal>] — exact transcript↔account join for cache analysis (peer audit 2026-11-08; timestamp windows confused switches with expiry)

## [1.24.74] - 2026-11-08

### Added

- Size-scaled cache affinity (bigger conversations hold harder, 1x→3x by 450KB) + a per-move evidence log; flat 400 only cut re-writes 18.9%→14.8%

### Changed

- Pin the conversation-move evidence log

## [1.24.73] - 2026-11-08

### Added

- Cache affinity in balance mode — a conversation stays on its last healthy Anthropic account unless load/quota/exclusion says move (default for all users)
- Per-conversation cache affinity (terminal + prefix hash) so subagent fan-out no longer drags the main thread; bonus scaled to each row's per-unit price; no affinity without a quota signal (Kimi); bounded LRU (red-team r1)

### Changed

- Affinity uniform across account types per owner (GLM included, gated by its own 5h reading)
- GLM 5h release pinned (low weekly + high session window)
- Reload-oauth waitFor names the stalled step and keeps the child's log tail (flaked twice on 2026-11-08 with no evidence)

### Fixed

- Affinity gates ordered (5h/failure before unknown-weekly neutral); sticky excluded; prefer-* covered; tests for every release condition + 6 mutants killed
- Affinity holds through the soft weekly tier (releases at reserve 85%, as designed)

## [1.24.72] - 2026-11-08

### Added

- Add Maxbar menu-bar app + whole-repo gitleaks secret scan

### Changed

- Fix 5 no-unused-vars in tests (pre-existing on main, blocking CI)
- Close two mutation gaps (mirror-first failover, apikey never takes the shape path)

### Fixed

- Request-shape 429s no longer bench healthy accounts; z.ai reset parsing (UTC+8, bracketed id); 'no coding plan' named
- Red-team round 1 — fail shape refusals over to non-subscription routes; confirm (not fail) the recovery probe; narrow noPlan; z.ai millis + bracket-tolerant next_flush_time; skip Haiku
- Red-team r2 — mirror-entry shape refusals fail over to local routes; probe relinquished (ambiguous evidence); oauth-only + canQueueBufferedBody arg

## [1.24.71] - 2026-11-07

### Added

- One fixed client identity per upstream account; per-account concurrency cap 3

### Changed

- Adapt to the per-account cap of 3 (load markers stay below the cap; rebalance tests keep their intent)

### Fixed

- Untrack an accidentally committed node_modules symlink; ignore node_modules as file or dir

### Removed

- Per-account concurrency cap back to 50 (measured against real traffic first)

## [1.24.70] - 2026-11-07

### Changed

- Rc-gate route-switch behaviour test skips without the local MITM key

### Fixed

- Flaky Wi-Fi no longer paints every cloud account red; SIGHUP from another program no longer kills the terminal pool

## [1.24.69] - 2026-11-06

### Changed

- Provider-thinking scrub (flag OFF) — streaming+buffered lanes, renumbering, placeholder, allowlist
- Log every request-side pre-strip, not just the first latch
- Decode each stream chunk once — shared-decoder double-decode garbled the accounting lane
- Log every fired scrub (V1 evidence gap)
- Convert provider tool blocks to text (not drop) — red-team fixes on the v1.24.68 base

## [1.24.68] - 2026-11-06

### Changed

- Repair GLM mcp_tool_use/mcp_tool_result blocks on Claude replay — no more GLM-only pin when the repair cures it
- Honest per-account tank — no clamp, multi-sample medians, all-token axis, one row per account
- Red-team fixes — tested SSE accrual seam, rollback-safe state, Med column, merged-cycle marker, real z.ai usage fixture
- Provision NEW Claude accounts straight into the linked cloud team pool (TUI + CLI)
- Med-3 and Med-all columns — recent-3-cycle median beside the all-time median
- Raise the test-stage ceiling to 40 min (env-overridable) — the suite outgrew 15 min
- De-flake the capacity-window timing bound (order-of-magnitude, not hard 500ms)
- Retry the pool-link first poll under load (de-flake)
- Drop unused planLabel params (release lint gate)
- Load-aware concurrency + one retry of failed files (release-stage de-flake)

## [1.24.67] - 2026-11-05

### Changed

- Remote login inject: new account enters the config mirror — no more duplicate row after adding an account

## [1.24.66] - 2026-11-02

### Changed

- Pool team: one-command link to the shared cloud pool

## [1.24.65] - 2026-10-31

### Changed

- Live routing switch: flip Claude Code between pool and direct with NO restart (owner 2026-11-01)

## [1.24.64] - 2026-10-31

### Changed

- Capacity page opens on weekly — the true tank (owner 2026-10-31)

## [1.24.63] - 2026-10-31

### Changed

- Capacity page: cloud rows actually get their price and tank (owner's screen showed '--' on every cloud row)

## [1.24.62] - 2026-10-31

### Changed

- Delete the aggregate type:'pool' row mechanism — mirrors are the only link rows (architect#5, second attempt, by hand)

## [1.24.61] - 2026-10-31

### Changed

- Head-skip removes the ADMITTED ticket, not the head

## [1.24.60] - 2026-10-31

### Changed

- Thinking-signature 400s: stop charging healthy Claude accounts a failure (owner 2026-10-31 'why so many errors')
- Boot-seed integration test kills its whole process group (release suite hang)
- /v1/environments/* goes DIRECT — Remote Control machine registration is identity-bound

## [1.24.59] - 2026-10-31

### Changed

- Price cell: weekly-plan derivation corrected to 5h × 5.5 (measured weekly/5h ratio)

## [1.24.58] - 2026-10-31

### Changed

- Bounded head-skip — a serveable waiter passes a stuck head after 60s (redteam#5)
- Pin the aggregate pool-row mechanism as dead (architect#5)

## [1.24.57] - 2026-10-31

### Changed

- Capacity page: $/1M price-per-token column (owner 2026-10-31 'price per token, not per subscription')

## [1.24.56] - 2026-10-31

### Changed

- Architect fixes: weekly ladder tiers on the weekly window (cap keeps worst-window), inject 507 on persist failure + config.accounts guard, pin-drop named loudly
- Pin-drop regex matches the escaped source string

## [1.24.55] - 2026-10-31

### Changed

- Integration test proving the seed benches at boot (mutant-verified); seed moved into the link-setup tick; divergence alarm once per episode
- Tests for the review fixes that had none (sanitizer, body cap, screen, double count); persisted identities now age from the last good poll; boot test no longer races its own config write

## [1.24.54] - 2026-10-31

### Changed

- Redteam fixes: boot-time single-writer seed (blocking), benched rows never claim grants, suite-wide test isolation, rc-gate 405 logging, token-divergence alarm

## [1.24.53] - 2026-10-31

### Changed

- Council review fixes (product+security): live bars for benched rows, weekly-only dying spend, screen de-dupe, cloud-down status, ingress sanitizer, fail-closed clients, value-based key strip, inject body cap
- Drop session-util locals the weekly-only dying gate no longer reads

## [1.24.52] - 2026-10-30

### Changed

- Requests released from the queue survive cloud replies, repairs and refusals; GLM session wall 100%
- Requests released from the queue keep their repairs and failover; capacity refusals wait instead of reaching the client; GLM session wall 100%

## [1.24.51] - 2026-10-30

### Changed

- Widen glob to *.test.mjs + nullglob (link-ttfb/ultra tests now run at release); rename to .test.js

## [1.24.50] - 2026-10-30

### Changed

- Reset policy: never spend any reset on a session limit (owner 2026-10-30); pin Ultra no-5h behavior

## [1.24.49] - 2026-10-30

### Changed

- Test isolation: pin MAXPOOL_CONFIG to a temp dir in remote-inject tests

## [1.24.48] - 2026-10-30

### Changed

- Remote login: one-keystroke cloud re-auth through the TUI (D15/D16)

## [1.24.47] - 2026-10-30

### Changed

- Link forward: TTFB guard follows direct-path budget (120s default, MAXPOOL_LINK_TTFB_MS, floor 15s)

## [1.24.46] - 2026-10-29

### Changed

- Team pool: sort by Where first (local then cloud, existing order within), h also hides guarded local duplicates

## [1.24.45] - 2026-10-29

### Changed

- Team pool: People screen visible-width alignment + SC22 pin (columns, deltas, merge, nobody-yet)

## [1.24.44] - 2026-10-29

### Changed

- Team pool: every cloud account is its own row (Where: Local/Cloud), balanced by the unchanged routing logic; pinned forwarding with fast failover; reset cards exported for cloud rows
- Team pool: SC20 test — auto-guarded duplicate stays listed (Where=Local, status 'in cloud'), never routes/refreshes
- Team pool: red-team #3 P1-P5+H/M fixes (pin ceiling, no mirror-of-mirror, pins skip queue gate, link timeout/exclusion/cap, never-remove mirrors, uuid non-aliasing) + People analytics screen (SC22: persisted buckets, tokens+requests, delta columns, no double counting)
- Team pool: drop duplicate capUtilization key (release lint)

## [1.24.43] - 2026-10-29

### Changed

- Team pool: link scores by the cloud's real load + remaining capacity, so local balancing respects the accounts inside the team pool

## [1.24.42] - 2026-10-29

### Changed

- Team pool: cloud rows render live remote state (status/bars/req-rate), strip client provider tokens on link forward, benched copies never redeem cards or flag outside-usage

## [1.24.41] - 2026-10-29

### Changed

- Team pool: People line in the terminal app — usage by person (local + cloud callers), owner 2026-10-29

## [1.24.40] - 2026-10-29

### Changed

- Team pool: status exports Claude accountUuid so linked pools can bench a duplicate Claude login (caught by live drill; unit test now uses the real status shape)

## [1.24.39] - 2026-10-29

### Changed

- Team pool: cloud pool as one account (D8) — link status poll, duplicate auto-bench, per-account cloud rows, loop guard, 7/7 mutants killed
- Team pool: link-forward lease accounting — success flag + single release (live-rehearsal bug: failed counter and stuck inFlight on the screen)
- Team pool: links carry /v1 API traffic only — browser noise (favicon) pinned link leases for the remote hold window (live rehearsal)
- Team pool: screen shows local/cloud account counts, link row labelled Team pool
- Team pool: drop unused import caught by release lint

## [1.24.38] - 2026-10-29

### Changed

- Team pool: red-team fixes — run passes shared key, legacy key attributed, pool switch atomic, rc-gate strips pool key on direct leg, 0.0.0.0 warning, freeze clock in flaky cap test

## [1.24.37] - 2026-10-28

### Changed

- Team pool — per-person keys + caller identity, account screen, rc-gate remote leg, pool switch, GCP project env
- Team pool: headless named-caller log line, screen copy/layout fixes from live render
- Team pool: simplify strict-auth startup log

## [1.24.36] - 2026-10-28

### Changed

- Queue-never-fail — always hold the window before erroring (owner 2026-10-28)
- Short queue window in config — burst holds now resolve bounded, hang-detector invariant preserved

## [1.24.35] - 2026-10-28

### Fixed

- Baseline at adoption — hours before an account joined the pool are its previous owner's, not a leak

## [1.24.34] - 2026-10-27

### Changed

- Stage watchdog — a frozen stage fails loudly and stops the release

## [1.24.33] - 2026-10-27

### Added

- Detect a z.ai key used outside the pool; hold reset cards for it (R7)

### Changed

- Replace a REAL z.ai key literal with a fake (public-repo leak root cause)
- Fail the suite on any live credential literal in a tracked file

### Fixed

- Red-team hardening — no fail-open, restart persistence, hour-floor labels

## [1.24.32] - 2026-10-23

### Fixed

- A held weekly card must not starve the 5h wall (red-team R6 concern 1)

## [1.24.31] - 2026-10-23

### Added

- R6 — hold a wall redeem when the free weekly refill is <24h out

## [1.24.30] - 2026-10-23

### Changed

- Red-team findings ×4 — stable backoff key, account-scoped idempotency, GLOBAL fallback, tries reset

## [1.24.29] - 2026-10-23

### Fixed

- Pass grantType on card redeem + back off failed redeems

## [1.24.28] - 2026-10-21

### Documentation

- Four working rules from the weekly-capacity task — history-check TUI labels, 80-col render, review before release, u-key cutover

### Fixed

- Back off on GLM 429 — 60s floor doubling to 15min, burst-safe, forgets after 1h

## [1.24.27] - 2026-10-13

### Documentation

- Comment matches the no-marker ruling
- Comment grammar

### Fixed

- Red-team batch — peak discipline, floor on partial history, usable cap input

## [1.24.26] - 2026-10-13

### Removed

- Keep owner's 2026-08-26 no-marker ruling — ≈ stays off the derived row

## [1.24.25] - 2026-10-13

### Fixed

- Weekly tank from partial cycles + unit-coherent columns + plain-English cap prompt

## [1.24.24] - 2026-10-13

### Changed

- Routing clarity round 2 — red-team findings on v1.24.23

## [1.24.23] - 2026-10-13

### Changed

- Routing clarity — honest status, scoped cap label, visible unpin

## [1.24.22] - 2026-10-12

### Fixed

- Red-team findings on the outage fixes (2026-10-12)

## [1.24.21] - 2026-10-12

### Fixed

- Hold a streaming request across the window when the reset is finite-but-far, instead of erroring every window

## [1.24.20] - 2026-10-12

### Changed

- Widen pool-request-open wait to 15s (release-suite flake on a loaded machine)

### Fixed

- Cap fast-429 retry-after at 60s — a longer value bricks Claude Code sessions

## [1.24.19] - 2026-10-11

### Fixed

- A seamless update no longer drops requests waiting in the queue

## [1.24.18] - 2026-10-11

### Fixed

- Reap dead-client tunnels and answer stalled uploads readably

## [1.24.17] - 2026-10-10

### Fixed

- The proxy owns provider keys — session-supplied keys no longer create duplicate accounts

## [1.24.16] - 2026-10-09

### Added

- Pick up rotated provider keys from Secret Manager every 30 min

## [1.24.15] - 2026-10-09

### Fixed

- Net-evac requires the address gone 2 consecutive samples

## [1.24.14] - 2026-10-09

### Changed

- Re-pin hold-window tests to the CLI stream ceiling

### Fixed

- Cap EVERY streaming hold below the CLI's 30-min stream ceiling

## [1.24.13] - 2026-10-09

### Fixed

- Cedar_ember claim read organizations (plural) — personal accounts return organization (singular)

## [1.24.12] - 2026-10-08

### Fixed

- Raise Node's 250ms dual-stack attempt timeout — it aborted IPv4 fallback on degraded-IPv6 networks

## [1.24.11] - 2026-10-08

### Documentation

- Provider keys resolve over IPv4 REST — gcloud CLI hangs on IPv6-broken networks

### Fixed

- Blind-tunnel dual-stack race — IPv6-black-holed networks killed every non-Anthropic tunnel

## [1.24.10] - 2026-10-08

### Documentation

- Never hand-signal the live worker — release.sh + auto-updater only

### Fixed

- Fetch provider keys over IPv4 REST — the gcloud CLI hangs on IPv6
- One time budget per key lookup; a definitive REST answer skips the CLI

## [1.24.9] - 2026-10-08

### Fixed

- False 'no sub' latch + reset-aware account preference
- Latched account's first recheck waits a full window

## [1.24.8] - 2026-10-07

### Fixed

- Cap network holds below Claude Code's 30-min absolute stream ceiling

## [1.24.7] - 2026-10-06

### Changed

- Stub the Claude reset-grant listing — tests were hitting api.anthropic.com

### Fixed

- Secret re-resolve loop reset every GLM provider to 'unknown'

## [1.24.6] - 2026-10-05

### Fixed

- Transparent pre-response retry absorbs network flaps
- Reap orphaned long-polls when the CLI side closes
- Replay-safe retries; re-resolve secret-unresolved providers

## [1.24.5] - 2026-10-01

### Fixed

- Fixed-width Rst column so reset expiry never shifts quota bars

## [1.24.4] - 2026-10-01

### Fixed

- Z.ai card timestamps are Beijing time (UTC+8), not UTC

## [1.24.3] - 2026-10-01

### Changed

- Rst expiry always visible when a reset exists (owner rule)

## [1.24.2] - 2026-10-01

### Changed

- Half-open socket reaper + RC reconnect watchdog
- Install the RC reconnect watchdog as a LaunchAgent
- Drop the notification watchdog — owner: no more notifications, RC status is already visible in-session
- Drop watchdog script with the agent
- Rst column shows expiry when it matters (1~2d / 1~10h)

## [1.24.1] - 2026-09-30

### Changed

- Rst column — banked limit resets as a count (owner request)

## [1.24.0] - 2026-09-30

### Added

- Auto-redeem limit resets (Claude cedar_ember + z.ai cards), on by default

### Changed

- Transcript model-id normalizer — fixes glm-5.3 resume warning + opus-5 restore
- Recursive walk, [1m] pairing, auto-detected target; alias rejected
- Single machine updater — ends the 'Auto-update failed' banner

### Fixed

- A successful version bump is success, not failure

## [1.23.0] - 2026-09-26

### Added

- A no-weekly account becomes the default route until its session window is nearly full

### Fixed

- Remote Control "server unreachable" was direct-pool saturation + a stall timer that never disarmed

## [1.22.3] - 2026-09-25

### Fixed

- Ordering repair dropped string-form system text, and had no fallback for accounts that reject output_config itself

## [1.22.2] - 2026-09-24

### Fixed

- Architect council findings — session-oracle ramp crossing, comment overclaim, hot-sync gaps, dead serialization

## [1.22.1] - 2026-09-24

### Fixed

- Name the governing window in the TUI cap tag

## [1.22.0] - 2026-09-24

### Added

- Dynamic usage cap — the reserve shrinks as the window nears reset, instead of expiring unused

### Fixed

- Close the pre-mortem findings on the dynamic cap

## [1.21.4] - 2026-09-23

### Fixed

- Model-echo rewrite never matched real z.ai wire bytes — regex required compact "model":"id", z.ai emits "model": "id"

## [1.21.3] - 2026-09-23

### Fixed

- Recover the Sep-2026 mid-conversation-system ordering 400

## [1.21.2] - 2026-09-22

### Fixed

- List the 'u' usage-cap key on the Accounts footer

## [1.21.1] - 2026-09-20

### Fixed

- The OAuth login prompt gets an escape hatch

## [1.21.0] - 2026-09-20

### Added

- SubscriptionGone latch — maxpool knows when a plan is dead

### Fixed

- Headers-phase stall timeout on the direct path
- Stall timeout only on short-RPC paths — long-poll exempt (v2)
- Exempt /client/presence from the stall timer (held-open beacon)
- Evict pooled direct sockets when a session-create stalls

### Removed

- Revert working-tree to HEAD (bad headers-timeout reverted live via launchd restart; rollback already deployed)

## [1.20.4] - 2026-09-17

### Fixed

- Title-sync suite gets the same fixture-skip guard

## [1.20.3] - 2026-09-17

### Fixed

- Rc-gate suite skips without local fixtures; startGate kills on timeout

## [1.20.2] - 2026-09-16

### Fixed

- Persist weeklyAwareScoring in the production saveConfig merge

## [1.20.1] - 2026-09-16

### Fixed

- Red-team round 1 on v1.20.0

## [1.20.0] - 2026-09-16

### Added

- Weekly-aware scoring + peak de-preference off

## [1.19.8] - 2026-09-15

### Added

- Operator-triggered net-evac probe seam for live soak
- Reroute Anthropic safeguard refusals to a provider account

### Changed

- Log the LOST addresses in net-evac

### Fixed

- Evacuate pooled sockets when local interfaces change
- Evacuate only when an IPv4 source address DISAPPEARS
- Graceful drain on SIGTERM/SIGINT — stop cutting in-flight responses
- Drain waits on in-flight INFERENCE responses, not all sockets

## [1.19.7] - 2026-09-13

### Fixed

- Rewrite Anthropic-only tool_reference blocks for providers — ends the [1210] retries

## [1.19.6] - 2026-09-13

### Added

- Opt-in capture of a failing provider request body
- Transcript model-id migration — stop session-restore warnings on history

### Fixed

- Stop paging on ordinary sub-second event-loop stalls
- Page ONCE per stall burst, not on every event after the threshold
- Route the v1-compat /v1/sessions API direct — identity, not pool
- Refuse every thread continue routed to a provider — ends the 'amnesia' answers

## [1.19.5] - 2026-09-11

### Changed

- Drop the unused field and the triple gate check

### Fixed

- Cover session-less threaded turns; persist provider disable + hide-disabled

## [1.19.4] - 2026-09-11

### Added

- Let the client fall back to stateless when a turn is routed off-thread

### Changed

- Revert "fix(routing): keep server-side-thread and oversized requests off providers"

### Fixed

- Stop paging on system sleep — a suspend is not an event-loop stall
- The sleep detector was inert — use the kernel's wake clock
- Keep server-side-thread and oversized requests off providers

## [1.19.3] - 2026-09-10

### Added

- Launchd supervision + test-seam CA pin; delete hand-rolled supervisor
- Timestamp the gate log, detect loop stalls, probe both hops
- Instrument the response leg — 'Connection lost mid-response' was invisible
- Name the connection churn by host
- Push the /rename name up as the Remote Control title
- Wire title-sync in, fail-safe

### Fixed

- Stop fd leak that dropped Remote Control across all sessions
- SSE streams off the keep-alive pool; socket-race retry for one-shot posts
- Never replay ownership-claiming requests (close code 4090 loop)
- Buffer direct-post bodies — 'stream has been aborted' on session create
- Watcher no longer replays history or pages on healthy churn
- Page on abort BURSTS, not single client interrupts
- Route a z.ai parameter rejection to Claude instead of surfacing it
- Make the rc-gate suite pass under `npm test`, not only by hand

## [1.19.2] - 2026-09-02

### Fixed

- Normalize model echo on the NON-STREAMING path too

## [1.19.1] - 2026-08-31

### Added

- CONNECT-MITM front door — Claude Code Remote Control through maxpool

### Changed

- Fix L5 time-bomb — fixture day bucket hardcoded 2026-08-23, aged out of the 7d rolling window on 2026-08-26+

### Fixed

- Normalize provider model echo in SSE responses
- Honor client-sent profile header; strip x-maxpool-* on direct-forwarded paths

## [1.19.0] - 2026-08-28

### Changed

- Drop unused FIVE_H constant (lint)
- Fast-refill discount extends to the in-flight terms (concurrency + capPenalty)

## [1.18.0] - 2026-08-28

### Changed

- Fast-refill discount now offsets the SPREAD term too

## [1.17.0] - 2026-08-27

### Changed

- Plain-words account rows — settings column, self-explaining staleness, no legend

## [1.16.0] - 2026-08-27

### Changed

- Account-row cleanup — cap visible everywhere, exhausted vocabulary, quiet-when-idle activity cell

## [1.15.0] - 2026-08-26

### Added

- Per-account usage cap — reserve capacity, never exhaust the account

### Fixed

- Capacity table — numbers only, % lives with Current

## [1.14.0] - 2026-08-26

### Added

- Capacity page rebuilt to the owner's table spec

## [1.13.2] - 2026-08-26

### Fixed

- Physical floor — a tank can never be smaller than a past delivery

## [1.13.1] - 2026-08-25

### Fixed

- Share the rounding floor + render restored readings

## [1.13.0] - 2026-08-25

### Added

- TANK — tokens ÷ utilization is the limit, not delivered tokens

### Changed

- 5 unused-var fixes (1 new, 4 pre-existing) — CI green for the first time since v1.11.1

### Fixed

- Relative import — the absolute home path made CI fail on every run (20 consecutive reds since v1.11.1, invisible locally)

## [1.12.0] - 2026-08-25

### Added

- Fast-refill discount for no-weekly-limit plans

## [1.11.1] - 2026-08-25

### Added

- Live now-column on the capacity page — '▸ 118k' ticks with every request

## [1.11.0] - 2026-08-24

### Added

- Situational critical unlock — dying capacity drains, congested fleets get relief, peak is available behind a flag

## [1.10.4] - 2026-08-24

### Added

- Weekly view for no-weekly plans — session-derived ceiling + retire the dead wk cycle

## [1.10.3] - 2026-08-24

### Fixed

- Read-time junk floor — a sub-window 'complete' cycle never reaches the columns

## [1.10.2] - 2026-08-24

### Fixed

- A thinking-only system turn was deleted; messages[0] guard kept the wrong role

## [1.10.1] - 2026-08-24

### Fixed

- Transcript repair orphaned a mid-array system message, bricking the session

## [1.10.0] - 2026-08-24

### Added

- DELTA-method estimates — exact mid-window, pre-join usage cancels

## [1.9.0] - 2026-08-23

### Added

- Live capacity ESTIMATE from utilization — the page is useful from minute one

## [1.8.9] - 2026-08-23

### Fixed

- RunningVersion populated at construction, not after the first update check

## [1.8.8] - 2026-08-23

### Fixed

- Report the EXECUTING version, not the package.json disk read

## [1.8.7] - 2026-08-23

### Fixed

- Future-endedAt repair at EVERY schema version, not just on v2→v3 migration

## [1.8.6] - 2026-08-23

### Fixed

- V3 migration also clamps a FUTURE-dated endedAt to the cycle start

## [1.8.5] - 2026-08-23

### Fixed

- The summary said '5 of 4 closed cycles'
- The advance-close dated a cycle 4.9h in the FUTURE

## [1.8.4] - 2026-08-23

### Fixed

- V3 migration demotes unverifiable history; span-based invariant catches the variants the floor missed

## [1.8.3] - 2026-08-23

### Fixed

- Fix(capacity)+monitor: joined-mid-window first cycles are partial; live invariant checker wired into the 15-min health monitor

## [1.8.2] - 2026-08-23

### Fixed

- A late probe's ALREADY-EXPIRED stamp closed a minutes-long sliver cycle

## [1.8.1] - 2026-08-23

### Changed

- Pin the RT3-2 fold condition; de-vacuum J2's header assertion

### Fixed

- OAuth reset-stamp jitter shredded real windows into sliver cycles

## [1.8.0] - 2026-08-22

### Added

- True-capacity ledger — observed tokens per completed cycle, TUI capacity page

### Changed

- Simplify pass — dedupe stamp-advance call sites, share the screen-write tail, drop dead tuple element and a vacuous loop

### Fixed

- Red-team round 1 — both close paths, unbumped merge write, downtime-based partial, calendar 7d window, stream-death accrual
- Red-team round 2 — single-shot rollover, clock-anchored 7d window, same-boundary fold, weekly-close pin, narrow-width page
- Red-team round 3 residuals — restore reset-log/session-signal path, fold only complete tails, fail-loud drain bail, pin M2/M4/M5
- Pad-name truncation aligned every column — the round-3 RT3-4 residual

## [1.7.1] - 2026-08-19

### Fixed

- Peak footer wording + spacing

## [1.7.0] - 2026-08-19

### Added

- Peak settings are now visible and controllable from the routing screen

## [1.6.1] - 2026-08-18

### Fixed

- Critic round 2 — setter coercion trap + a vacuous pin

## [1.6.0] - 2026-08-18

### Added

- Peak-hour governance for provider accounts — de-preference + usage cap

### Fixed

- Red-team round 1 — 7 findings, all fixed and mutation-pinned

## [1.5.87] - 2026-08-18

### Changed

- Add release-bypass guard hook

### Documentation

- Release-pipeline traps (manual bump publishes nothing; >3 tags per push fires zero workflows)

### Fixed

- Weekly-exhausted PROVIDER killed live sessions instead of parking them

## [1.5.86] - 2026-08-16

### Fixed

- Write a terminal SSE error frame when the upstream dies mid-event

## [1.5.85] - 2026-08-16

### Changed

- Default model maps glm-5.2/5.1 → glm-5.3

### Fixed

- Group provider accounts by family in the account table

## [1.5.84] - 2026-08-14

### Documentation

- Update CLAUDE.md + CONTEXT.md for multi-provider + routing modes era

### Fixed

- 429 message counts only ENABLED accounts; name the disabled share

## [1.5.83] - 2026-08-11

### Fixed

- Hide inert Cross-provider text under non-sticky routing modes

## [1.5.82] - 2026-08-10

### Fixed

- Cache-first secret resolution + routing modes in TUI

## [1.5.81] - 2026-08-10

### Fixed

- Skip pre-drain on seamless path, honest UX, clear 503 message

## [1.5.80] - 2026-08-10

### Added

- Routing modes — balance / prefer-* / sticky, replacing hidden session pinning

### Changed

- Task scaffolding + session-window hot trigger + provider merge tests (checkpoint before redesign)
- Routing modes (balance/prefer-*/sticky) — core logic verified, 23 existing tests need retargeting

## [1.5.79] - 2026-08-10

### Changed

- Merge Providers into Accounts — one screen, one mental model

## [1.5.78] - 2026-08-10

### Fixed

- Config providers never live-synced; unify add-account; hide-disabled key

## [1.5.77] - 2026-08-10

### Fixed

- Bare `claude` sessions leaked through maxpool without provider access

## [1.5.76] - 2026-08-10

### Fixed

- Disabling an account hid that its credentials were dead

## [1.5.75] - 2026-08-10

### Fixed

- 10MB retry buffer barred the repair that shrinks the body — deadlock

## [1.5.74] - 2026-08-09

### Fixed

- Provider-issuer signature loop — fail-safe reverts to a provider that can't repair

## [1.5.73] - 2026-08-09

### Fixed

- Provider sessions stuck on a near-exhausted account — rebalance blocked

## [1.5.72] - 2026-08-08

### Changed

- Pin the quarantine dead-end + TTY reassert wiring (coverage gaps from audit)

## [1.5.71] - 2026-08-08

### Fixed

- Seamless reload clobbers the terminal — re-assert raw mode after old worker exits

## [1.5.70] - 2026-08-08

### Fixed

- Provider quota is invisible to the scheduler — load imbalance

## [1.5.69] - 2026-08-07

### Fixed

- Z.ai CREDIT_LIMIT plans, inert disabled-account guard, dead code

## [1.5.68] - 2026-08-07

### Fixed

- Disabled accounts no longer spend refresh tokens; provider-only fleets boot

## [1.5.67] - 2026-08-07

### Fixed

- Config providers need model maps (400 from z.ai without them); dedup state-restored duplicates; human-readable names

## [1.5.66] - 2026-08-07

### Fixed

- Increase GCP secret resolution timeout to 45s (gcloud cold auth takes 17s)

## [1.5.65] - 2026-08-07

### Added

- Multi-provider support + honest quota display + 429 cause fix

## [1.5.64] - 2026-08-06

### Fixed

- A rejected thinking block on a non-assistant role was invisible

## [1.5.63] - 2026-08-06

### Fixed

- Stop benching an account the upstream explicitly says is ALLOWED

## [1.5.62] - 2026-08-06

### Fixed

- A quota probe that fails on every call now says so

## [1.5.61] - 2026-08-05

### Fixed

- The header showed a knob that no longer governs routing

## [1.5.60] - 2026-08-05

### Added

- Soak through a network blip instead of throwing the turn away — hard-bounded

## [1.5.59] - 2026-08-04

### Documentation

- Record the hold-outlives-a-dead-fleet issue as known, deferred

### Fixed

- Stop blaming the user's internet for an upstream mid-flight drop

## [1.5.58] - 2026-08-03

### Fixed

- Stop destroying accounts by re-sending a single-use refresh token

## [1.5.57] - 2026-08-02

### Fixed

- Show parked requests; correct three stale provider assumptions

## [1.5.56] - 2026-08-02

### Fixed

- Actually hold requests for the client's real patience (was clamped to 4 minutes)

## [1.5.55] - 2026-08-02

### Fixed

- Three lies in one unavailable-message sentence

## [1.5.54] - 2026-08-01

### Fixed

- Stop racing a blackholed IPv6 address on every upstream connect

## [1.5.53] - 2026-07-31

### Changed

- Raise local-HTTP timeouts in the process-spawning reload test

### Fixed

- Reap requests stuck behind our OWN keepalive + newest-first activity panel

## [1.5.52] - 2026-07-28

### Fixed

- Give up fast on a DEAD route instead of holding it for hours

## [1.5.51] - 2026-07-28

### Added

- Keep the proxy running via launchd instead of a terminal window

### Changed

- Revert "feat: keep the proxy running via launchd instead of a terminal window"

### Fixed

- The queue keepalive was an SSE COMMENT, so it never reset the client's stall watchdog

## [1.5.50] - 2026-07-26

### Added

- Check for updates every 30 minutes instead of every 6 hours

## [1.5.49] - 2026-07-26

### Fixed

- Heal rejected effort levels + log 4xx reasons (they were invisible)

## [1.5.48] - 2026-07-26

### Fixed

- Repair provider web-search sessions on Claude + make rolled-back updates land

## [1.5.47] - 2026-07-25

### Added

- Per-provider GLM/Kimi control + stop re-paying the contamination tax

## [1.5.46] - 2026-07-25

### Fixed

- Make the Updates screen visible + repair Kimi contamination too

## [1.5.45] - 2026-07-25

### Fixed

- Unwedge the fleet on a client-side 400 + recover provider-contaminated sessions on Claude

## [1.5.44] - 2026-07-25

### Fixed

- Make in-place updates/restarts actually land on a loaded machine

## [1.5.43] - 2026-07-24

### Changed

- Use-it-or-lose-it — raise weekly exhausted-bench threshold 0.985 -> 0.999

## [1.5.42] - 2026-07-24

### Added

- Reserve overflow + cross-provider default-off + smooth in-app updates + wider column

## [1.5.41] - 2026-07-24

### Fixed

- Bound streaming hold to a client-tolerance ceiling + kill the false thinking-fallback log; TUI provider toggle; keep probing disabled accounts
- Pin oversized sessions to Claude + durable GLM/Kimi disable

## [1.5.40] - 2026-07-23

### Added

- Fully-automatic auto-apply — seamless self-reload into new versions (opt-in autoApply)

### Fixed

- Move apply-marking to the caller — fixes M1 cold-start-strand + false logs

## [1.5.39] - 2026-07-23

### Added

- Update reminder + visible disabled + cross-provider footer + wider name + login-flood fix

### Documentation

- Note restart drain-count semantics; open-issues #46

### Fixed

- Live 'Restarting — draining N…' feedback on R→Yes (no more frozen screen) + dedup teardown

## [1.5.38] - 2026-07-23

### Changed

- Build release notes from commit log, not PRs
- Generate in-repo CHANGELOG.md from commits via git-cliff
- Add project-context + self-updating memory harness
- Address code-review nits — extract+test grace callback, warmup-pull hot-path short-circuit, doc refresh

### Documentation

- Mark release-hygiene + builder harness shipped; npm 2FA done

### Fixed

- Streaming idle-timeout keep-alive + TUI provider column/order + warmup-pull for mid-session-added accounts

## [1.5.37] - 2026-07-23

### Changed

- Auto-create a GitHub Release per version tag (best-practice release notes)

### Fixed

- Cap count_tokens queue wait low so it fast-fails instead of hanging past the client idle window

## [1.5.36] - 2026-07-22

### Fixed

- Disable Nagle on client sockets to smooth SSE streaming
- Provider 403 → recoverable cooldown, not a permanent disable

## [1.5.35] - 2026-07-20

### Added

- Provider-routing visibility — session-tagged log lines + overflow indicator

## [1.5.34] - 2026-07-20

### Fixed

- Active ► marks accounts SERVING now in automatic mode, not last-routed

## [1.5.33] - 2026-07-20

### Changed

- Npm Trusted Publishing via GitHub Actions (OIDC, no token)

### Fixed

- Stale marker honors response-header freshness; label the footer legend

## [1.5.32] - 2026-07-19

### Fixed

- De-burst OAuth usage probes so weekly quota actually refreshes
- Let long streams survive reload; expose on/off toggle; drop dead-account probe echo

## [1.5.31] - 2026-07-15

### Fixed

- Activity header shows "N in-flight · M sessions" (was "N active", misread as sessions)

## [1.5.30] - 2026-07-15

### Fixed

- Keep image requests off Kimi (Moonshot 400s on images GLM/Anthropic accept)

## [1.5.29] - 2026-07-14

### Fixed

- Reauth-persist confirm log, header footer, idle-keyed reaper, reload-rollback self-heal

## [1.5.28] - 2026-07-13

### Added

- Zero-downtime TUI reload — no more ECONNREFUSED on r/reload

### Fixed

- Bound the client backpressure await → stop the phantom "N active" leak

## [1.5.27] - 2026-07-13

### Fixed

- Persist fresh re-auth token to disk (was dead on next restart) + aligned column header

## [1.5.26] - 2026-07-12

### Fixed

- Persist rotated refresh token before serving on it + fingerprint audit trail

## [1.5.25] - 2026-07-11

### Changed

- Make the browser-login flow clearly show re-auth vs add-new

## [1.5.24] - 2026-07-11

### Fixed

- Stop the 60s retry storm on a dead (invalid_grant) refresh token

## [1.5.23] - 2026-07-11

### Fixed

- In-flight lease LEAK (106 phantom active) + Kimi coding-plan quota

## [1.5.22] - 2026-07-10

### Fixed

- Align provider rows with OAuth + honest quota placeholders; de-flake reload test

## [1.5.21] - 2026-07-10

### Fixed

- Persist runtime fallback providers so glm/kimi survive a restart

## [1.5.20] - 2026-07-09

### Fixed

- Clear a healed network blip's lastError so it stops showing as a phantom Err

## [1.5.19] - 2026-07-09

### Fixed

- Use computed `fam` in incompat-session message (kills no-unused-vars)

## [1.5.18] - 2026-07-09

### Fixed

- Rebalance a bound session off a near-cap weekly account (reserve band)

## [1.5.17] - 2026-07-08

### Fixed

- Provider Ses/Wk bars, real Fable %, sticky reactive-429, staleness marker

## [1.5.16] - 2026-07-08

### Fixed

- Narrow cross-provider pinning — Kimi/GLM sessions CAN use Claude (react-and-heal)

## [1.5.15] - 2026-07-08

### Added

- Cross-provider session pinning — a GLM/Kimi session never routes to Claude (fixes the srvtoolu_ 400 on cc-all resume)

## [1.5.14] - 2026-07-05

### Fixed

- A per-model (Fable) rejection blocked the WHOLE account (display + routing)

## [1.5.13] - 2026-07-04

### Fixed

- Interactive `r` restart hung blank — supervisor respawned worker with a dead socket

## [1.5.12] - 2026-07-04

### Fixed

- Per-model (Fable) weekly-cap awareness — balance a capped model to headroom accounts instead of failing

## [1.5.11] - 2026-07-04

### Fixed

- HOLD streaming requests through temporary throttles instead of failing them; TUI shows rejected accounts as blocked

## [1.5.10] - 2026-07-03

### Changed

- Revert-to-issuer thinking-signature fail-safe + flip flag ON
- End-to-end proof restart-with-in-flight completes bounded + comes back

## [1.5.9] - 2026-07-02

### Added

- Pace-based rebalance trigger + flag for cross-account thinking migration

## [1.5.8] - 2026-07-02

### Fixed

- Bound the pre-restart drain so 'r' can't hang forever

## [1.5.7] - 2026-07-02

### Documentation

- Record #12 macOS sleep-guard — overnight terminated→503 was Maintenance Sleep (v1.5.6)

### Fixed

- Probe on by default + never prefer blind accounts

## [1.5.6] - 2026-07-01

### Added

- Keep macOS awake while serving so overnight streams survive Maintenance Sleep

### Documentation

- Record #11 persistent event log + connectivity watcher (v1.5.5)

## [1.5.5] - 2026-06-30

### Added

- Persistent rotating event log so incidents are investigable

### Documentation

- Record #10 terminal-close orphan + TUI-on-reload fix (v1.5.4)

## [1.5.4] - 2026-06-29

### Documentation

- Record #9 network-outage auto-recovery fix (v1.5.3)

### Fixed

- Clean shutdown on terminal close + restore TUI on interactive reload

## [1.5.3] - 2026-06-29

### Fixed

- Network-class failures use a short fixed cooldown → auto-recover after an outage

## [1.5.2] - 2026-06-27

### Documentation

- Record #7 signed-thinking FIFO-queue error-kill fix (v1.5.1)
- Close #1 Phase 3 — premise didn't survive a code read (global pause is veto-gated, not single-429)

### Fixed

- Hold a thinking session through a network blip instead of error-killing it

## [1.5.1] - 2026-06-27

### Documentation

- Mark #3 import-removal DONE (was stale; shipped in b6353fa)

### Fixed

- Hold a signed-thinking session behind the FIFO queue, never error-kill it

## [1.5.0] - 2026-06-27

### Added

- Near-zero-downtime reload via supervisor-owns-socket + single-writer baton

### Changed

- Cover baton, single-writer, gen guard, drain, rollback, TTY, storm
- Partial blocker/major fixes from code review — INCOMPLETE, DO NOT SHIP
- B2 asserts the no-parent-swallow invariant (no hang + every served response worker-stamped), not a brittle 200/200 throughput count that flaked under concurrent-subprocess contention
- Run files serially (--test-concurrency=1) so subprocess-heavy reload tests don't contend
- Per-file process isolation + fail-fast caps so the reload suite doesn't wedge under resource pressure
- Guard the child exit-wait so cleanup cannot hang forever
- Extract M4 (state-generation) into its own file for a fresh process
- Drop the SIGUSR2 self-kill from M4 (it terminated the supervisor)

### Documentation

- Mark #1 Phase 2 safe-point rebalancing DONE (shipped v1.4.0); herd-jitter tracked as Phase 3
- #6 re-integrated onto main (feat/reload-reintegrate, clean merge); 6 must-fixes + brick-safety council remain before ship
- #6 RE-ASSESSED — product done + brick-safety torture test PROVEN green; real blocker is integration-test contention flakiness, not missing must-fixes
- #6 deep-dive — brick-safety proven, suite made reliable, SIGUSR2 self-kill fixed; single residual = M4 state-generation advancement (product-vs-test call)

### Fixed

- Force the final quota flush on baton-release + graceful-shutdown (was a silent no-op)
- Forced final flush bypasses the cross-worker generation guard (review nit)

## [1.4.0] - 2026-06-27

### Added

- #1 safe-point session rebalancing — drain a bound session off a hot account onto fresh capacity

### Documentation

- Mark #5 TUI clarity DONE (shipped v1.3.1)

## [1.3.1] - 2026-06-27

### Added

- #5 clarity — throttled countdown + clearer 'Now' load label

### Fixed

- Bound throttled countdown to single-unit so multi-hour cooldowns don't shift the column

## [1.3.0] - 2026-06-27

### Added

- Remove the import mechanic — browser login only (issue #3)
- Hold the session indefinitely on rate-limit + raw-weekly routing consistency (issue #2)

### Documentation

- Log issue #6 (seamless/graceful version upgrade — draining restart + zero-downtime)
- #6 pre-mortem outcome — drop symmetric overlap (bricks accounts), adopt single-writer baton
- Mark #2 hold-session+routing DONE (shipped v1.3.0)

### Fixed

- Hold streaming sessions on weekly-critical; ghost-only eviction; routing on raw weekly state
- Surface SOON short-term recovery for weekly-critical accounts; real bug-A red-green
- Clear stale queueAdmitted on re-queue; min-merge weekly buckets; pin reapDead
- Re-hold session on post-resume failover; bounded weekly-critical hold; 3-way min-merge
- Terminal status before weekly-critical; clear queueAdmitted post-acquire; dead-code
- Release lease on client-disconnect; concurrency-cap holds finite; frame non-SSE resume; catch EPIPE ghost
- Focused-review follow-ups on c77c9ed (listener leak, concurrency-cap window, hardening)

## [1.2.0] - 2026-06-26

### Added

- Spread-to-stay-healthy — concurrency dominant, raw-weekly gate (issue #1 phase 1)

### Documentation

- Track open issues + core routing philosophy (spread-to-stay-healthy)
- Log issue #5 (TUI clarity — throttled countdown + Load label)

## [1.1.0] - 2026-06-26

### Added

- Wait-don't-error on rate limits; weekly caps queue too

## [1.0.7] - 2026-06-25

### Documentation

- Prominent account-risk + Anthropic ToS disclaimer

## [1.0.6] - 2026-06-25

### Documentation

- Recommended alias-based setup (keep normal claude separate) + FAQ

## [1.0.5] - 2026-06-25

### Added

- Active-account indicator in automatic mode + browser login + rename

## [1.0.4] - 2026-06-25

### Added

- TUI account+routing management, rate-based balancing, resilient errors
- Persist learned quota across restarts (state file)
- Opt-in background quota probe (zero message spend)
- Startup update check + opt-in auto-update + release.sh pipeline

### Changed

- Update screenshot with better example
- Add OAuth token capture and refresh proxy support
- Substitute current account's refresh token in intercepted token renewals
- Fix token capture overwriting wrong account on refresh
- Atomic config saves, account sync, and TUI improvements
- Fix one-shot commands not exiting due to fetch keep-alive
- Update screenshot with new progress bar showing time until reset
- Update README: promote OAuth login, document new features
- Fetch profile on TUI import, use spawnSync for run command
- Allow pasting authorization code during OAuth login
- Fix stale active requests in TUI when forwardRequest throws
- Wait and retry on 429 instead of switching accounts
- Fix stale active requests when client disconnects mid-stream
- Reload also refreshes credentials for existing accounts
- Fix imported tokens becoming unusable after re-import
- Fix removed accounts reappearing after saveConfig
- Normalize expires_at from seconds to milliseconds
- Auto-recover accounts from transient network errors
- Use exponential backoff for transient error recovery (1s–32s)
- Drop connection on transient network errors instead of retrying
- Fix token rotation bugs causing refresh tokens to be lost
- Update README to reflect current project state
- Clarify token refresh only happens when nearing expiry
- Add --json flag to import command for inline credential input
- Switch to account with soonest-expiring weekly limit
- Add package-lock.json to .gitignore
- Probe accounts with unknown weekly quota, then re-evaluate
- Reset display instantly when a quota window expires
- Start accounts in probing mode
- Switch on session reset to a sooner-expiring weekly account
- Add adaptive account load balancing
- Use localhost OAuth redirect
- Avoid Claude auth conflict in env output
- Add GLM and Kimi fallback profile
- Queue requests when all routes are unavailable
- Show provider fallback telemetry
- Parse provider rate limit error bodies
- Add rolling load telemetry view
- Add sticky session routing and graceful shutdown
- Add weekly-aware routing and network error handling
- Fix provider auth and quota telemetry
- Record provider rate limits in telemetry
- Protect signed thinking sessions from provider fallback
- Improve queueing for long-running agents
- Allow weekly critical accounts as last resort
- Fix weekly quota display and pacing
- Add native TUI server restart
- Harden TUI restart relaunch
- Queue large preflight requests
- Rebrand to maxpool + publishing prep

### Fixed

- Recover temporary OAuth refresh failures
- Keep restarted TUI attached to terminal
- Avoid listener gap during restart drain
- Self-heal shared Anthropic throttling
- Make overload recovery and restart deterministic
- Fail over before declaring Anthropic outage
- Complete honest no-route message + review findings
- Drop a restored quota utilization that has no reset window
- Identity-restore test needs a reset window now that bare utilization is dropped
- Fall back to macOS Keychain when ~/.claude/.credentials.json is absent
- Bound shutdown drain to 15s so q/Ctrl-C/SIGTERM quits under a flood
- Read legacy x-teamclaude-* headers as fallback for x-maxpool-*

## [1.0.1] - 2026-03-24

### Changed

- Initial implementation of TeamClaude multi-account proxy
- Add CLI with subcommands and auto-config
- Create FUNDING.yml
- Add TUI dashboard for server mode
- Fix ZlibError and auth conflict with Claude Code
- Revert auth to simple proxy key check, restore ANTHROPIC_API_KEY
- Add --log-to for full request/response logging
- Use underscore between date and time in log filenames
- Support unified rate limits (Claude Max session/weekly quotas)
- Fix OAuth endpoints for login and token refresh
- Add interactive login menu, use full OAuth scopes
- Only show login menu on TTY, default to OAuth otherwise
- Fix OAuth client_id, add state param, match Claude Code flow
- Fix token exchange: use form-urlencoded, not JSON
- Fix OAuth token endpoint to console.anthropic.com
- Fix OAuth token endpoint to console.anthropic.com/v1/oauth/token
- Fix token exchange: use JSON format, include state parameter
- Fix process hanging after successful OAuth login
- Add 'teamclaude api' command for testing API endpoints
- Auto-name accounts from profile, deduplicate by UUID
- Enhance 'teamclaude accounts' to show live profile info
- Auto-cleanup duplicates and update account info on 'accounts'
- Add 'teamclaude check' to probe quota for all accounts
- Fix check command: use Bearer auth for OAuth accounts
- Handle token refresh properly
- Coalesce concurrent token refreshes per account
- Remove check command and 401 refresh-retry
- Redirect to platform.claude.com success page after OAuth callback
- Add README with screenshot and usage documentation
- Clear quota data when reset timestamps expire
- Add eslint config for static analysis
- Track account source (import/login) in config
- Add -v flag to accounts command showing token expiry
- Don't switch accounts on 429 — pass through to client
- Show '(none available)' instead of '?' when all accounts exhausted
- Skip proxy auth for localhost, drop ANTHROPIC_API_KEY from run

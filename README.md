# Maxpool

Multi-account proxy for [Claude Code](https://claude.ai/claude-code) that spreads your work across several Claude accounts with adaptive, rate-aware load balancing.

Sits transparently between Claude Code and the Anthropic API, managing multiple Claude Max (or API key) accounts. Instead of waiting until one account hits a wall, it continuously balances requests by how much quota each account has *and* how soon that quota resets — so an account about to refresh gets used, and one burning through its budget early gets spared.

![Maxpool TUI](screenshots/maxpool.png)

## ⚠️ Read this first: account risk and Anthropic's terms

This tool sits in a **contested gray area** of Anthropic's terms. Using it could put your Claude accounts at risk. Please read before installing.

- **Not blessed by Anthropic.** This is an independent project. Anthropic has not approved multi-account proxying, and nothing here is covered by an official "this is allowed" statement.
- **The terms can be read to prohibit it.** Anthropic's Consumer Terms (Section 3, automated access) and its February 2026 rule that subscription OAuth tokens are "only authorized for use with Claude Code" can reasonably be read to cover a proxy that selects and injects tokens across accounts. It is genuinely ambiguous, and the ambiguity is not in your favor.
- **Multiplexing is a detectable pattern.** Many accounts fronted by one machine, with parallel sessions and fast token rotation, looks like the anomaly Anthropic's automated systems flag, regardless of intent. People have lost accounts to pattern detection, and a clawback can hit all your pooled accounts at once.
- **Owned accounts only. No spoofing.** Only use accounts you personally own and pay for. Never share accounts across people (that is the clear violation), and never add IP/residential proxies, fingerprint spoofing, or MITM. Those are the documented ban triggers, and this fork deliberately leaves them out. PRs adding them will be rejected.
- **You are accepting the risk.** If you use this, you may lose accounts you pay for. This notice protects honesty, not your account.
- **Do your own research. This is not legal advice.** The terms have moved several times in 2026. Check the current terms yourself before relying on it.

If you want certainty, ask Anthropic support directly, or use **API-key accounts** (the sanctioned path for tooling) instead of subscription OAuth.

## Features

- **Rate-aware load balancing** — ranks accounts by remaining quota ÷ time-to-reset, not raw usage %, so a near-reset account with quota left is drained (use-it-or-lose-it) and one burning fast early in its window is spared; sequential traffic rotates across accounts instead of funnelling onto one
- **Interactive account & routing management** — add/import/enable-disable accounts and switch between automatic load balancing and a preferred (manual) account, all from the TUI
- **Quota-aware routing** — avoids accounts when session (5h) or weekly (7d) quota reaches the configured threshold (default 90%)
- **Session affinity** — optional session headers keep one Claude Code session on the same account until that account becomes unavailable
- **Fast failover on 429/overload** — parks the affected account and retries another account before response bytes are sent
- **Account order** — each user decides which accounts are used first; by default local accounts before cloud ones, and in each place Claude, ChatGPT, GLM, Kimi
- **Provider telemetry** — GLM/Kimi rows show active requests, completed/failed counts, last status/latency, and standard rate-limit headers when providers return them
- **Rolling load view** — each row shows current in-flight load plus request counts/average latency over the last 15 minutes and 1 hour
- **Interactive TUI** — real-time dashboard with color-coded quota bars, reset countdowns, activity log, and keyboard controls
- **Graceful drain on restart** — restart/quit/Ctrl-C stops new requests and waits for active streams to finish before exiting or relaunching
- **OAuth token management** — automatically refreshes tokens nearing expiry and persists them to config; client token refreshes pass through untouched
- **Hot-sync accounts** — add accounts via `import` or `login` while the server is running; the server auto-syncs config and **s** can sync immediately
- **Account deduplication** — detects duplicate accounts by UUID and keeps the most recent
- **Request logging** — optional full request/response logging for debugging
- **Zero dependencies** — uses only Node.js built-in modules

## Quick Start

Requires Node.js 18+.

```bash
# Install
npm install -g maxpool

# Add your first account (opens browser for OAuth)
maxpool login

# Add a second account
maxpool login

# Start the proxy
maxpool server

# In another terminal, run Claude Code through the proxy
maxpool run
```

## Recommended setup

The cleanest way to use maxpool day-to-day: **keep your normal `claude` login untouched, and add a separate alias that routes through the pool.** Then plain `claude` still uses your default single account, and `ccmax` (call it whatever you like) spreads work across all your accounts.

1. **Install and add your accounts** (see [Adding Accounts](#adding-accounts)):
   ```bash
   npm install -g maxpool
   maxpool login        # repeat for each account (browser) — or `maxpool import`
   ```
2. **Start the proxy** and leave it running (it shows a live dashboard):
   ```bash
   maxpool
   ```
3. **Add an alias** to your `~/.zshrc` (or `~/.bashrc`):
   ```bash
   # Run Claude Code through the maxpool proxy.
   # Your plain `claude` stays on its own separate login.
   ccmax() {
     local url
     url="$(maxpool env | sed -n 's/^export ANTHROPIC_BASE_URL=//p')"
     ( unset ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN
       ANTHROPIC_BASE_URL="$url" \
       ANTHROPIC_CUSTOM_HEADERS="x-maxpool-session: $(uuidgen)" \
       claude "$@" )
   }
   ```
   Reload with `source ~/.zshrc` (or just open a new terminal).
4. **Use it:**
   ```bash
   ccmax            # Claude Code, load-balanced across all your accounts
   claude           # unchanged — still your normal single-account login
   ```

Why this approach:

- **Your normal `claude` stays separate.** maxpool keeps its own account tokens in its config; your everyday Claude Code login (in the OS keychain) is never touched. Use `ccmax` when you want the pool, `claude` when you don't.
- **Session affinity.** The `x-maxpool-session` header pins each terminal to one account (with automatic failover), so a single task doesn't bounce between accounts mid-stream. A client that sends no header is kept by its chat instead: each chat prefers the account that served it last.
- **No key needed locally.** The proxy listens on `127.0.0.1` and accepts local clients without an API key, so the alias stays short.
- **Composes with your other aliases.** If you already use aliases for other providers (GLM, Kimi, …), `ccmax` slots right in alongside them.

> Prefer zero config? `maxpool run` launches Claude Code through the proxy for you — the alias above is the same idea, just composable with your own setup. Most people end up making an alias.

## Adding Accounts

### OAuth Login (recommended)

The easiest way to add accounts — opens your browser for authentication:

```bash
maxpool login
```

Uses the same OAuth flow as Claude Code. Auto-detects the account email and subscription tier. Logging in with the same account again updates its credentials.

You can add accounts while the server is running — press **s** in the TUI to sync immediately, or wait for automatic sync.

> **Note on adding accounts:** OAuth login adds whatever account you're currently signed into at claude.ai — there's no account picker. To add a *different* account, sign into that account at claude.ai first (or use a logged-out / incognito browser window), then run `maxpool login`. (Importing the Claude Code CLI's own local login was removed — it shares a single-use credential the CLI keeps rotating, which broke the pooled copy. Use browser login so maxpool holds its own independent grant.)

### API Key

For Anthropic API key accounts (billed via Console):

```bash
maxpool login --api
```

## Usage

### Start the proxy server

```bash
maxpool server
```

When running from a TTY, shows an interactive TUI with:
- Account table with session, Fable weekly and weekly quota progress bars and reset countdowns
- Real-time activity log with request tracking
- Keyboard shortcuts (see below)

Falls back to plain log output when not a TTY (e.g. running as a service).

#### Activity analytics

The account table’s **Cache 3h** column shows the percentage of measured input tokens served from cache over the past three hours. Press **v** to open Activity analytics. Select an account and press **Enter** to inspect fresh input, cache reads, cache writes and output over the last hour, 24 hours, seven days and all tracked time. Press **p** to group by provider, including Codex.

The percentage uses total cache-read tokens divided by all measured input tokens. A dash means a percentage is unavailable. A measured zero means none of that input came from cache. An asterisk marks incomplete or uncertain history. Version 1.24.116 could import a historical hour again after an account identity changed. Until these old hours leave a rolling window, its totals are estimates and can be too high. All-time totals retain that warning. The old records lack the account aliases and request IDs needed to reconstruct them. When upgrading from older versions, historical hours with an unmatched or ambiguous account name are omitted. New accounts begin with their own measured usage. The detail view shows when tracking began.

#### Private subscription details

Activity analytics can display the price per billing period, currency, cadence and next renewal or end date for each account. A local z.ai account can supply this information through its existing subscription probe. For another provider, or for an account on a linked pool, the viewer can read an optional **private file on their own machine**. Unknown fields stay blank. A provider’s quota reset date does not establish a subscription renewal date.

Add a `subscriptionRegistries` list under `ui` in your MaxPool config. Use an absolute file path. The optional `pool` is the exact name of a configured link. An entry without `pool` applies to local accounts. For each account, the first matching file supplies its terms.

```json
{
  "ui": {
    "subscriptionRegistries": [
      { "file": "/absolute/private/local-subscriptions.json" },
      { "pool": "team", "file": "/absolute/private/team-subscriptions.json" }
    ]
  }
}
```

A registry contains rows scoped by provider and the account name on its credential-owning worker. A row may have several active subscriptions. This example uses fictional terms.

```json
[
  {
    "vendor": "codex",
    "account": "example",
    "subscriptions": [
      { "price": 12, "currency": "EUR", "cycle": "quarterly", "next_renew": "2027-04-01" }
    ]
  }
]
```

Use `monthly`, `quarterly` or `annual`. Specify the price for the whole billing period. Include the currency only when known. For a non-renewing subscription, set `"auto_renew": false` and provide `"paid_through": "YYYY-MM-DD"`. The listed `next_renew` date is a fallback for the last paid day, not a scheduled payment. Existing subscription tracker JSON exports with `vendor`, `maxpool_account` and `subscriptions` are also accepted. Export only the records the viewer is entitled to see and ensure the account alias matches the worker that serves it. A personal and a linked account with the same name have separate scopes.

Keep the file outside your repository, owned by your operating-system user and mode `0600` or `0400`. When refreshing a private export, create a temporary file with `umask 077` in the same directory, complete the export, and rename it over the previous file only on success. MaxPool refreshes these files locally within 30 seconds. The file path and its contents stay off the pool link.

#### TUI Keyboard Shortcuts

| Key | Action |
|-----|--------|
| `v` | Open Activity analytics |
| `a` | Open account management |
| `m` | Choose automatic routing or a preferred account |
| `s` | Sync accounts and credentials from config now |
| `r` | Restart server after draining active requests |
| `q` | Stop server after draining active requests |

State-changing actions show what will happen and require `y` or `n`. In selection mode, use `j`/`k` or arrow keys to navigate, `Enter` to choose, and `Esc` to go back.

The Accounts menu (`a`) lets you add and manage accounts without leaving the TUI:

| Key | Action |
|-----|--------|
| `l` | Log in via browser — add an account, then name it |
| `k` | Add an Anthropic API key account |
| `n` | Rename the selected account |
| `t` | Enable or disable the selected account |
| `d` | Permanently delete an idle account |

Disabling keeps credentials in config but prevents new requests from using the account. Deletion is blocked while that account has active requests. The currently-active account is marked with a green `►`.

Routing modes:

- **Automatic** spreads requests across healthy accounts using live load, quota pressure, and recent errors.
- **Manual preference** sends subsequent requests, including the next request from existing idle sessions, to the selected Claude account whenever it is healthy. Maxpool still fails over automatically when necessary and returns to the preferred account after recovery.

Routing changes do not move requests already in flight.

**Account order.** A new chat gets the first account with room on your own list. Unless you change it, that is every local account and then every cloud one, and in each place Claude, ChatGPT, GLM, Kimi. `s` on the routing screen (`m`) edits it: Enter on the first line chooses what comes first (local, cloud, or no preference), Enter on a provider moves it up one, `r` brings the default back. It is saved in this pool's config only, as `scheduler.accountOrder`, so everyone who runs MaxPool has their own.

- An account at its in-flight limit, its pause point or its usage cap has no room; the next one on the list takes the chat.
- A chat under way stays on its account while that account can take it. The order decides again when it cannot.
- **Balance all** ignores the provider order, and **Prefer Claude / GLM / Kimi** puts that provider first. Local and cloud keep their order in every mode.
- The table on the routing screen still decides where a chat may go at all. **Never** bars a provider wherever the order puts it. **When out** is about a chat under way: a new one starts on the first account in the order, so with GLM above Claude new Claude Code chats start on GLM. It looks at the chat's own provider in the place the order reaches first: with local accounts first, a Claude chat goes to a local GLM account once the local Claude accounts are out, even if a cloud Claude account has room.
- A provider in its peak hours goes behind every other account.
- **The app that asks changes the provider list, not local against cloud.** Claude Code and any other client follow your list.
  - **Codex** uses ChatGPT accounts only: a new chat takes a local account, and the first linked pool by name when no local one can. It stays where it started.
  - **Z Code** gets GLM first, then the rest of your list with Claude last; the same screen gives it a list of its own, used in every routing mode. MaxPool knows Z Code by the headers it sends, so it needs no profile header. A GLM account gets the GLM model Z Code named, and such a request never goes to Claude, which has no such model. Kimi still needs Claude → Kimi set to When out or Anytime. Claude is last because [Anthropic](https://code.claude.com/docs/en/legal-and-compliance) means subscription accounts for its own apps.
- Only accounts the request may use are considered: a session without `x-maxpool-profile: all` does not use GLM or Kimi, unless it comes from Z Code.
- Claude chats use GLM unless you set Claude → GLM to Never. Kimi needs Claude → Kimi set to When out or Anytime, except on an install created since v1.24.157, where it already is.

**Account sharing** (team pools with `proxy.clients`). `x` on the routing screen (`m`) lists how the pool can share its accounts between people; Enter sets one. On the serving machine, `maxpool per-person <policy>` does the same:

- **Fixed assignments** (`fixed`): each person keeps a share of the accounts, re-sized at most daily from use. Nobody runs on another person's account, even an idle one. The shares never add up to more than the accounts there are, so with more people than accounts of a provider, those who use it least have none there. Kimi accounts have no shares and stay open to everyone; assign one by hand to reserve it.
- **One person at a time** (`exclusive`): an idle account goes to whoever needs it, at once. An account never serves two people at the same time: with no idle account the request waits, as it does when every account is at its limit, until one frees up.
- **Share as last resort** (`last-resort`): as above, but when no account of any allowed provider can take the request without overlap, it runs beside another person's work on an account with room. The next request checks again, so the overlap ends as soon as an account frees up. Nothing waits for this. A Mac linked to a team pool with this policy on both sides first tries its own accounts and the team pool's other providers before the team pool overlaps.
- **Balance across everyone** (`balance`): no per-person preference.

A pool with no policy keeps the per-person rules below; `No policy` on the same list, or `maxpool per-person none`, goes back to them. Separately, `o` on the accounts screen (`a`) assigns one account to one person (a `proxy.clients` name) for good, or back to automatic with a blank answer: that person alone uses it in every policy and with none chosen, switch on or off, in every provider family; it is never moved to anyone else. Reassigning it takes effect at once: a request of the previous owner already running on it still completes, and their next request waits for another account. When someone leaves, reassign their accounts the same way; until then an account assigned to a name that is no longer a client serves nobody. A cloud account is assigned on the team pool's host. Who is working on an account is known per running pool process: during an update's hand-over (seconds to a minute), work still finishing on the old process is not seen by the new one.

**Per-person routing** (team pools with `proxy.clients`). Each account belongs to at most one teammate per provider family, learned from use. A new chat goes to the person's own account when it has room, otherwise to an unassigned account (which becomes theirs), otherwise to a teammate's account at once — never a wait. A chat that had to use a teammate's account stays there and moves back once, at its next turn after the person's own account has room. Running chats are never moved for this. `e` on the routing screen (`m`) turns it off and on for that pool; off is the routing from before this setting existed. On a Mac linked to a team pool, `e` changes only the Mac's own switch: the team pool keeps its own, which the Mac names in its header while it is off (`Per-person routing off (team pool)`) and in the log line each time `e` is pressed. The team pool's switch is set on the machine that serves it, with `maxpool per-person on` or `maxpool per-person off` (no restart; the running pool applies it at its next config read, and the command waits for that). `maxpool per-person` shows the saved and running state. Each served request is logged as `[Maxpool] served person=<name> account=<account> …`; a name with spaces, `=`, quotes or control characters is printed as a JSON string, so every field reads back exactly. `maxpool status` shows the switch, the last 7 days' borrowed turns, each account's assignment and who it served lately. An `assignedTo` must be a `proxy.clients` name exactly (`Alice` is not `alice`): one that names no client is reported in the log and in `maxpool status` as "owner not found", and an exclusive account with such an owner serves nobody until the name is corrected.

On a wide enough terminal the accounts table adds **Assigned to** (the person the account belongs to, with `only` when routing keeps everyone else off it), **Used by** (the people it served in the last 10 minutes, with `(borrowed)` after anyone who is not the assigned person), **Next renewal** and **Next charge**, read from the private subscription details above: a live z.ai probe for GLM, the registry file for Claude and ChatGPT. The columns take their room from the quota bars, which shrink to their narrowest before a column is dropped (Next charge goes first, Assigned to last); with a session reading Assigned to shows from about 118 columns and all four from about 187, and an 80-column terminal is unchanged. A `needs login` note after the bars keeps its room. A renewal date that has already passed reads `stale`, and a price shows only beside a known renewal date. If every plan has auto-renew off and a known end date, the row shows `Ends YYYY-MM-DD` and `No charge`. The latest end date wins and reads `Ended` after that day (UTC). A dated renewal takes precedence. Unknowns show `–`, never a default price. On a Mac, cloud rows show the cloud's assignment (`–` from an older cloud). Narrower terminals are unchanged, and the header reads `Per-person routing off` while the switch is off.

### Run Claude Code through the proxy

```bash
maxpool run
```

Or manually set the environment:

```bash
eval "$(maxpool env)"
claude
```

`maxpool env` exports only `ANTHROPIC_BASE_URL` by default so Claude Code can keep using your claude.ai subscription login without showing an `ANTHROPIC_API_KEY` auth conflict warning. Use `maxpool env --with-key` only for non-local clients that need to authenticate to the proxy.

The proxy also understands an optional internal header profile:

- default/absent `x-maxpool-profile`: Claude accounts only (a Z Code request counts as `all`)
- `x-maxpool-profile: all`: every provider, in the account order

Provider fallback credentials can be supplied per Claude Code process with `ANTHROPIC_CUSTOM_HEADERS`. Maxpool strips all `x-maxpool-*` headers before forwarding upstream.

`x-maxpool-session: <id>` enables session affinity. With this header, the first request for a Claude Code process is routed by the adaptive load balancer, then later requests from the same process keep using that home account while it remains available. If the home account is rate-limited, exhausted, in cooldown, or removed, the session temporarily uses another eligible route. When the home account becomes available again, the session returns to it, except for a chat whose cache is still warm on another provider or on the other side of the local/cloud line. A new chat of the terminal goes to a better place on the account order when one has room. For the `all` profile, a Claude session that had to go to GLM/Kimi stays there while its cache is warm (an hour after its last turn), then goes back to Claude.

**Changing provider in the middle of a chat (`all` profile).** Every provider can continue a chat that another one started. MaxPool repairs the parts of a GLM or Kimi reply that Anthropic would refuse (thinking blocks, server-tool ids) before it sends the chat to Claude; if Anthropic still refuses, that chat goes on with a provider account and the client sees no error. When Claude Code sends only its newest messages and the account that got them has no earlier part, MaxPool asks once for the whole chat and Claude Code sends it at once. `scheduler.crossProviderFallbackPolicy` is the older setting for Claude chats: `never`, `when-exhausted` (only once Claude is out) or `always`. It applies to a provider with no setting of its own, except that an inherited `never` reads as `when-exhausted` for GLM. A cell edited on the routing screen (`m`) overrides it. (Claude Code may warn that a resumed `glm-*` model "could not be restored"; that message is the client's and does not change routing.)

Provider rows do not use Claude Max session/week bars unless the provider returns compatible quota headers. For GLM/Kimi, Maxpool always tracks operational telemetry (`Act`, `OK`, `Fail`, `Last`) and also parses common `x-ratelimit-*` / `ratelimit-*` headers if present.

When GLM/Kimi return 429 without standard retry headers, Maxpool also parses provider-specific JSON error bodies. Z.AI `next_flush_time` / weekly-monthly exhausted messages and Kimi “try again after N seconds” rate-limit messages are converted into provider cooldowns and queue wake-up timing.

Every account/provider row also includes load telemetry: `Load current/weight`, `15m <requests> <avg latency>`, and `1h <requests>`. This is based on completed requests retained in memory for the last hour, plus current in-flight requests.

### ChatGPT subscriptions in Claude Code

Connect each account with a distinct name. MaxPool opens the Codex sign-in
for the selected ChatGPT workspace and maintains its own grant. Use
**Accounts → Add account → ChatGPT subscription** in the terminal UI to
connect it. In Accounts, **c** reconnects an existing Codex row in its owning
pool.

```sh
maxpool login --codex --cloud --name "ChatGPT work"
maxpool login --codex --local --name "ChatGPT laptop"
```

Use `--pool <name>` for a specific linked team pool or `--model <slug>` to
select the account's default model. Upgrade both MaxPool endpoints before
adding accounts to a linked cloud pool. For Codex sign-in, connect to the
team pool over HTTPS or use a tunnel with a loopback address. The chosen
pool owns token renewal.
MaxPool lists the account as Codex. Clients continue to send Claude Code's
Messages API, and MaxPool translates requests and tool results to OpenAI
Responses when it picks a ChatGPT account. The `all` profile considers
ChatGPT along with the configured Claude, GLM, and Kimi accounts.
`cc --model <OpenAI model slug>` selects OpenAI explicitly. An Anthropic model
name on a request using automatic routing selects the newest compatible
model for that class from the serving account's live Codex catalog. Fable and
Opus use Astra, Sonnet uses Sol, and Haiku uses Luna. These names specify
families, so compatible updates can roll in as the catalog refreshes. The
catalog refresh follows the current stable Codex client version without
requiring a Codex installation. A newly named family stays available by exact
model ID. Automatic class routing skips it until it has a class mapping. If
no eligible class match exists, the configured routing policy selects another
eligible account or reports that none is available. Claude Code's status line
shows the serving model and effort. An omitted effort uses the model default.

**Session routing.** A session that starts on Codex follows the same
fallback rules as Claude, GLM and Kimi sessions: when no Codex account can
serve it, another eligible provider can. To keep ChatGPT sessions on ChatGPT
instead, open the routing screen (**m**), press **o** to move the cursor to the
ChatGPT row of the table, and set that row's cells to Never. On a Mac linked to a cloud pool
this covers the Mac's own accounts; cloud accounts follow the cloud's edited table, else the
Mac's `sessionRouting`. Set `scheduler.sessionRouting` to
`same-provider` or `cross-provider` for a pool-wide default, or override that
default in `scheduler.providers.<name>.sessionRouting`. Provider names are
`claude`, `zai`, `kimi`, and `codex`. Cross-provider routing still checks
transcript and request compatibility.

Local shell, editing, and MCP tools are executed by Claude Code. Provider
reasoning blocks are omitted when translating the transcript for OpenAI.
Claude Code WebSearch uses OpenAI search and returns source links.
ChatGPT subscription requests with `max_uses` or `blocked_domains` use
Codex's standalone search. MaxPool forwards the domain filter and caps
standalone searches at 32 per request. An explicit `max_uses` also limits
searches across the turn, including client tool continuations. Extra search
calls receive `max_uses_exceeded`. If standalone search is unavailable,
the client receives an error. Use `allowed_domains` to restrict the search
to approved sites.
Claude Code WebFetch downloads the page locally and uses the routed model
to extract information. Standalone Anthropic-hosted `web_fetch` and
ChatGPT-hosted connectors use separate APIs.

Codex quota and reset times appear in the account views whenever OpenAI
reports the corresponding window. The account reset column shows how many
unused credits are saved for later and when the soonest one expires (`~11h`,
`~3d`, or `~never` when every credit is confirmed non-expiring). A count with
no date means the pool has not read the credit details recently. Cloud rows show
the same, without any credit identifiers. Use **Accounts → r** on a local Codex
account to inspect its free banked resets or confirm a redemption.

Automatic redemption is on for every locally owned native Codex account unless
you turn it off: press **a** in the reset inventory, or set `autoRedeemReset: false`
on its account entry. An explicit off is never overridden. MaxPool applies its
shared weekly reset policy after a fresh quota reading:

- **A confirmed credit lifts the usage cap.** While an account holds a confirmed,
  spendable credit and automatic resets are on, its cap does not apply (the same
  lift Claude grants and z.ai cards get), so the reserve the cap keeps is restored
  by the reset instead of being held back from the pool. Within a day of the free
  weekly refill the cap returns.
- **It fires at 100 percent.** The credit is spent when the weekly limit is fully
  used. MaxPool keeps routing to the account until the provider itself refuses
  it, then spends the credit straight away, so an account that reads 99.9
  percent is never left blocked with a credit unspent. A usage cap is your
  reservation, not the provider's limit: a cap that binds never spends a credit.
  The credit lifts the cap instead.
- **It waits while other accounts have room.** At least two other compatible
  accounts per held reset with ample weekly and session headroom carry the load
  instead, however far the free refill is. The hold ends the moment that room is
  gone. A credit that would expire before the free refill is never held for it.

The same rules apply to every automatic reset, for every provider (Claude grants,
Codex credits and GLM cards), through one shared planner:

- **Plan ahead in the last day.** While a weekly reset has less than a day to
  live, work is steered to its account so it can reach 100 percent on its own
  before the reset expires. That steering leaves the account's 5-hour cost alone:
  a busy session still makes it an expensive pick. A reset with more than a day
  left never steers.
- **Last resort in the last 30 minutes.** If the account is still below 100
  percent, the reset is spent within 30 minutes of expiring, as long as at least
  30 percent of the week is used. A failed attempt inside those 30 minutes is
  retried about every five minutes, whether the spend was a last resort or the
  routine one at 100 percent. A free refill that arrives before the reset expires
  makes it worthless, so the reset is kept then. Most Claude grants can only ever
  be used at the limit (the listing marks them so); those are never spent early.
- **GLM weekly cards** at 100 percent wait for z.ai's free weekly refill only when
  that refill lands in less than a day, the card will still be valid after it,
  and at least two other compatible GLM accounts have room right now. Otherwise
  the card is spent at once. A weekly refusal from z.ai spends the card at once
  too, without waiting for the next quota check.
- **GLM 5-hour cards** normally reset a full 5-hour window. A dated 5-hour refusal
  triggers an immediate check. MaxPool uses a card only if the same window is full
  and no weekly limit blocks the account. On plans without a weekly limit, a
  scheduled check can also use a card in its last 30 minutes if at least 30 percent
  of the session is used and the free refill comes after the card expires.
- **What happened to each reset** shows on the accounts screen, on a `Resets` line
  under the accounts (and on the web screen): spent at 100 percent, spent as last
  resort with the share of the window used, or expired unused. The share is rounded
  down, so a spend below the limit never reads as 100 percent. A weekly refusal
  and a manual spend are identified separately. If a reset disappears and the
  provider does not confirm it expired unused, its outcome is unknown. Each
  window shows its latest outcome from the last seven days. No Slack alert is sent.

Token counts requested on the ChatGPT route are estimates. Claude Code
Remote Control can steer the same running terminal session from a browser
or app. Sessions launched on Anthropic's hosted workers use their own runtime.

### Codex CLI and desktop on Mac

Choose **Codex routing → Pool** in Maxbar, then start a new CLI process or
restart the desktop app and open a new chat. MaxPool selects an eligible local
ChatGPT account for the first turn and keeps the conversation on that account.
This preserves provider-owned reasoning and tool state across turns. **Direct**
restores your previous Codex provider for new chats. The Claude routing switch
works independently. See the [Maxbar setup instructions](tools/maxbar/README.md).

## Restart behavior

When you confirm Restart, confirm Stop, press Ctrl-C, or send SIGTERM, Maxpool enters draining shutdown:

1. The proxy stops accepting new requests.
2. Existing in-flight streams keep running.
3. The process exits when active requests finish.
4. If you selected Restart, Maxpool starts a fresh `maxpool server` process in the same terminal.
5. Press Ctrl-C again to force exit.

Idle Claude Code sessions are not tied to the server process. If the server is restarted while a Claude Code session is idle, its next request reconnects to the new server. If the server is forced closed while a stream is actively running, that stream can still fail because the TCP connection disappears.

### Other commands

```bash
maxpool accounts          # List accounts with subscription tier and token status
maxpool accounts -v       # Also show token expiry times
maxpool status            # Show live proxy status (requires running server)
maxpool per-person [on|off|fixed|exclusive|last-resort|balance|none]  # Show or set per-person routing and account sharing for this machine's pool
maxpool remove <name>     # Remove an account
maxpool rename <name|#> <new>  # Rename an account (by name or list number)
maxpool api <path>        # Call an API endpoint with account credentials
maxpool help              # Show all commands
```

### Request logging

Log full request/response details to a directory (one file per request):

```bash
maxpool server --log-to /tmp/requests
```

Request logging includes prompt and response bodies. Use it only for short debugging windows and delete logs afterwards.

## Run as a background service (macOS)

Keeps the pool running when you close the Terminal tab, quit Terminal, or something kills it. launchd starts the pool at login and restarts it within seconds if it stops. The dashboard is the same one you see in a tab.

How it works: launchd runs `tools/pool-service/start.sh`, which starts a private tmux server (its own socket and config, so your `~/.tmux.conf` never loads) and connects to it once, because the server only creates the pool session after a client connects. The tmux pane runs `tools/pool-service/pane.sh`, which runs `maxpool` with a real terminal, so the dashboard and seamless updates behave exactly as in a tab.

Install (needs Homebrew tmux at `/opt/homebrew/bin/tmux` and maxpool 1.24.95 or newer):

```bash
tools/pool-service/install.sh              # writes ~/Library/LaunchAgents/com.maxpool.pool.plist and loads it
tools/pool-service/install.sh --no-load    # writes the plist only, so you can inspect it first
```

Then source the shell function from `~/.zshrc`:

```bash
source ~/maxpool/tools/pool-service/maxpool.zsh
```

| Command | What it does |
|---------|--------------|
| `maxpool` | Shows the dashboard. If you turned the pool off it says so; if it is starting it says so and points to the log. It never starts a second pool. |
| `q` or `Ctrl-C` in the dashboard | Closes the view. The pool keeps running. `q` closes every open view; `Ctrl-C` closes only yours. |
| `maxpool off` | Sends every session straight to Anthropic, then stops the pool. It stays off, even after a restart. |
| `maxpool on` | Starts the pool and sends sessions back to it once it answers. If it does not start, it says so loudly and sessions keep going direct. |
| anything else | Runs the real `maxpool` command unchanged. |

A shell without the function (bash, scripts) runs the real binary. Typing `maxpool server` there while the service runs fails with "already in use".

Switching over from a Terminal pool, once, while idle (install prints these steps):

1. `maxpool route direct`, so sessions go straight to Anthropic.
2. In the Terminal tab running the pool, press `q`, then `y`.
3. Wait until `maxpool status` answers. The service takes the port within about a second.
4. `maxpool route pool`, so sessions go back to the pool.

Logs: `~/.config/maxpool/pane.log` (start, node/npm/gcloud found, port waits, exit codes) and `~/.config/maxpool/tmux.log`.

After a node upgrade, rerun `install.sh` so the service pins the new node. Until you do, it falls back to your nvm default and notes `FALLBACK` in `pane.log`.

Remove it:

```bash
maxpool route direct
launchctl bootout gui/$(id -u)/com.maxpool.pool && rm ~/Library/LaunchAgents/com.maxpool.pool.plist
```

Then remove the `source` line from `~/.zshrc` and start the pool in a tab with `maxpool` as before, followed by `maxpool route pool`.

A test copy that never touches the live pool: `install.sh --label com.maxpool.canary --port 3466 --dir ~/.config/maxpool-canary`. Any label other than `com.maxpool.pool` gets its own config: one dummy local account, an upstream that cannot leave the Mac (`127.0.0.1:9`), no providers and updates off. The socket path (`<dir>/tmux.sock`) must be 100 characters or fewer.

An earlier launchd attempt (July 2026) was reverted within hours with no reason recorded. Two likely causes: it ran without a terminal, so there was no dashboard to open; and its wrapper could take the port while a Terminal pool was restarting. This design keeps the dashboard and waits for the port to be free before it starts.

## Configuration

Config is stored at `~/.config/maxpool.json` (or `$XDG_CONFIG_HOME/maxpool.json`). A random proxy API key is generated on first use.

Override the config path with `TEAMCLAUDE_CONFIG`:

```bash
TEAMCLAUDE_CONFIG=./my-config.json maxpool server
```

### Config format

```json
{
  "proxy": {
    "host": "127.0.0.1",
    "port": 3456,
    "apiKey": "tc-auto-generated-key"
  },
  "upstream": "https://api.anthropic.com",
  "updateCheck": true,
  "autoUpdate": false,
  "switchThreshold": 0.90,
  "scheduler": {
    "mode": "adaptive-least-loaded",
    "safetyMaxActivePerAccount": 50,
    "safetyMaxGlobalActive": 150,
    "cooldownMs": 30000,
    "maxCooldownMs": 900000,
    "weeklySoftThreshold": 0.65,
    "weeklyReserveThreshold": 0.85,
    "weeklyCriticalThreshold": 0.95,
    "weeklyExhaustedThreshold": 1.0,
    "weeklyBurnDebtWeight": 0.6
  },
  "retry": {
    "maxAttemptsPerRequest": 0,
    "maxRetryBufferBytes": 10485760
  },
  "queue": {
    "enabled": true,
    "maxWaitMs": 86400000,
    "autoMaxWaitMs": null,
    "capacityMaxWaitMs": 900000,
    "weeklyMaxWaitMs": 86400000,
    "nonStreamMaxWaitMs": 300000,
    "maxConcurrentQueued": 64,
    "maxQueuedBytes": 1073741824,
    "maxQueuedBodyBytes": 268435456,
    "pollMs": 1000
  },
  "shutdown": {
    "drainTimeoutMs": 15000
  },
  "accounts": [
    {
      "name": "user@example.com",
      "type": "oauth",
      "accountUuid": "...",
      "organizationUuid": "...",
      "accessToken": "sk-ant-oat01-...",
      "refreshToken": "sk-ant-ort01-...",
      "expiresAt": 1774384968427
    }
  ]
}
```

| Field | Description |
|-------|-------------|
| `proxy.host` | Local interface the proxy listens on; defaults to `127.0.0.1` |
| `proxy.port` | Local port the proxy listens on |
| `proxy.apiKey` | API key clients use for status/admin requests |
| `upstream` | Upstream API base URL |
| `updateCheck` | Check npm for a newer maxpool on startup and notify; defaults to `true` |
| `autoUpdate` | Install new versions automatically (applied on next restart, never interrupting sessions); defaults to `false` |
| `switchThreshold` | Quota utilization (0–1) at which an account is avoided (5h *and* weekly); default `0.90`. Raise toward `0.97` to use more before rotating |
| `scheduler.weeklySoftThreshold` / `weeklyReserveThreshold` / `weeklyCriticalThreshold` / `weeklyExhaustedThreshold` | Weekly (7d) quota tiers (0–1) controlling how aggressively an account is de-prioritised as its weekly usage climbs |
| `scheduler.safetyMaxActivePerAccount` | Emergency circuit breaker, not a normal capacity cap |
| `scheduler.safetyMaxGlobalActive` | Emergency global circuit breaker |
| `retry.maxAttemptsPerRequest` | Retry attempts before returning an error; `0` means one pass over accounts |
| `retry.maxRetryBufferBytes` | Maximum buffered request body eligible for cross-account retry |
| `queue.enabled` | Hold requests instead of returning 429 when every eligible route is temporarily unavailable |
| `queue.maxWaitMs` | Hard maximum time a request can wait in the proxy queue before returning an error; defaults to 24h for long-running agent loops |
| `queue.autoMaxWaitMs` | Optional shorter auto-queue cap. Set to `null` or omit it to use `queue.maxWaitMs`; set a number for interactive sessions where you prefer fast errors |
| `queue.capacityMaxWaitMs` | Separate cap for repeated upstream 5xx/overload failures; defaults to 15m so broken providers do not park requests for 24h |
| `queue.maxQueuedBodyBytes` | Maximum request body Maxpool will hold in memory while waiting for capacity before the request has been sent upstream; defaults to 256 MiB |
| `queue.weeklyMaxWaitMs` | How long to hold a request when every account is at its weekly (7d) cap. Defaults to 24h — but the early-exit gates on each account's REAL reset time, so it only waits when a reset genuinely lands inside the window and errors honestly otherwise. (Was `0` = fail-fast, which killed sessions the instant all accounts hit their weekly cap.) |
| `queue.nonStreamMaxWaitMs` | Max hold for non-streaming requests; defaults to 5m. They have no SSE keepalive, so a longer hold would die on the client timeout anyway |
| `queue.maxConcurrentQueued` | Backpressure: max requests held waiting at once; defaults to 64. Beyond it, new waiters get a clear "queue full" error instead of growing the heap |
| `queue.maxQueuedBytes` | Backpressure: max aggregate buffered request-body bytes across all held requests; defaults to 1 GiB |
| `queue.pollMs` | How often queued requests check for a recovered account/provider |
| `queue.heartbeatMs` | SSE heartbeat interval for queued streaming requests; defaults to 10s so Claude Code keeps the queued connection alive |
| `requestCompression` | Compress request bodies on the way to the vendors that take it, to save upload traffic. `false` switches it off everywhere. Per vendor: `anthropic` (default `gzip`), `codex` (default `zstd`; needs Node 22.15 or later, otherwise plain) and `zai` (default `off`; `gzip` to try it). For example `{ "anthropic": "off" }`. Only the vendors' own addresses are compressed to, never a custom `upstream`. A vendor that refuses the encoding gets that request again uncompressed, and plain bodies for the next hour. A running pool picks a change up without a restart; `maxpool status` shows the bytes before and after |
| `requestCompression.minBytes` | Bodies below this many bytes are sent as they are; defaults to `16384` |
| `shutdown.drainTimeoutMs` | Maximum time quit/Ctrl-C waits for active requests before exiting |
| `routing.perPerson.policy` | How a team pool shares its automatic accounts: `fixed`, `exclusive`, `last-resort` or `balance` (see Account sharing). Unset keeps the per-person rules. Set with `x` on the routing screen or `maxpool per-person <policy>` |
| `accounts[].assignedTo` with `exclusive: true` | Assigns that account to one person for good, in every sharing policy. Set with `o` on the accounts screen |
| `routing.perPerson.enabled` | Per-person routing on a team pool (one with `proxy.clients`): each teammate's new chats go to that person's own accounts while they have room. Defaults to `true`; `false` is the routing from before this setting existed. Toggle with `e` on the routing screen, or `maxpool per-person on\|off` on the serving machine |
| `routing.perPerson.retentionDays` | Days an account stays a person's after their last use; defaults to `7` |
| `routing.perPerson.resizeHours` | How often each person's share of accounts is re-sized from the last 7 days' use; defaults to `24` |
| `routing.perPerson.room.inFlight` / `room.reserveInFlight` | An own account "has room" below this many requests in flight; defaults to `6`, and `4` on an account in its weekly reserve |
| `routing.perPerson.returnHome` | A chat that had to use another person's account moves back once its own account has room; defaults to `true` |
| `routing.perPerson.families` | Which provider families are routed per person: any of `anthropic`, `codex`, `zai`; defaults to all three |
| `accounts[].assignedTo` | Give this account to a teammate by hand (a `proxy.clients` name, matched exactly); overrides what was learned. A name that is not a client is reported as "owner not found". Also on `providers[]` entries |
| `accounts[].exclusive` | With `assignedTo`: nobody else is ever served on this account, even when that leaves their request to wait or fail |

Weekly Claude quota is treated as long-horizon budget, not the same as the 5-hour session cap:

- `normal`: accepts new and sticky sessions.
- `soft`: remains available, but new sessions prefer cooler accounts.
- `reserve`: existing sticky sessions can continue; new sessions use other Claude accounts when possible.
- `critical`: avoided unless no healthier eligible route exists. This can be raw weekly usage or reset-aware pace pressure.
  A GLM (z.ai) account with a weekly limit skips this step: it stays in `reserve` until 100%, so the last few percent are used before the reset.
- `exhausted`: unavailable until weekly reset or upstream recovery.

For a fully exhausted Claude account whose last successful inventory check showed no resets available, MaxPool checks once a day. It also checks sooner on any of these:

- the natural reset
- a listing cooldown expiring
- an observed claim
- a check you request
- the provider's Retry-After allowing it

A failed inventory check goes back to the regular polling schedule. An outside redemption is usually seen within a day, or on the next check after you press `v` in Accounts and select a local account. The weekly usage bar on these accounts is also read once a day. When several accounts are due at once, MaxPool checks one per sweep. A provider rate limit can defer a check for up to six hours.

The weekly usage bar shows raw upstream utilization and reset timing. Reset-aware burn rate is a separate pace signal used for routing pressure; it can mark an account as `Pace critical`, but only raw near-exhaustion or upstream rejection can show/block as `Wk exhausted`.

## How It Works

1. Claude Code connects to the local proxy instead of `api.anthropic.com`
2. The proxy selects the least-loaded healthy account and forwards requests with that account's credentials
3. If the client sends `x-maxpool-session`, the session is pinned to that account while it stays available
4. OAuth tokens expiring within 5 minutes are automatically refreshed and persisted to config
5. Rate limit headers from the API (`anthropic-ratelimit-unified-*`) track session (5h) and weekly (7d) quota utilization
6. 5-hour quota controls immediate availability; weekly quota controls new-session admission and preservation; weekly `critical` is last-resort, while weekly `exhausted` is blocked
7. Account quota 429s cool down only that account and fail over before response bytes are sent
8. Anthropic's server-side 429 and 529 responses first fail over across every eligible Claude account; only a request-wide set of matching failures with no concurrent Claude success promotes to the shared circuit breaker. One real request probes recovery after `retry-after`, then queued work resumes automatically
9. Queued streaming requests receive SSE heartbeats, preventing Claude Code's client timeout from abandoning temporary waits
10. Transient network errors (connection reset, timeout) fail over before the stream starts; if every eligible route has a network failure, the proxy returns `503 connection_unavailable` instead of a quota error
11. Accounts are tried in the account order, among those the request may use: by default local before cloud, and in each place Claude, ChatGPT, GLM, Kimi
12. If all eligible accounts/providers are temporarily unavailable for a temporary reason (5h/session limit, provider cooldown, short 429), the proxy queues the request and retries when one recovers
13. Repeated upstream 5xx/overload failures use the shorter `capacityMaxWaitMs` cap, not the long quota wait
14. Weekly (7d) exhaustion is held and retried like a 5h cap, up to `weeklyMaxWaitMs`, but only when an account's real reset lands inside the window; if the soonest reset is beyond it (or unknown), it returns 429 promptly with an honest message naming the soonest reset rather than spinning. Non-retryable 4xx errors still fail fast
15. Temporary OAuth refresh failures cool the account down and queue/fail over; invalid refresh credentials disable only that account and require login
16. In an interactive terminal, the server runs under a foreground supervisor so confirmed Restart (`r`) can drain and restart without detaching the replacement TUI
17. When Restart is confirmed, new upstream admission pauses immediately. Existing upstream requests finish, queued requests cannot deadlock restart, and their sockets close during relaunch so Claude Code reconnects automatically
18. Client token refresh requests (`/v1/oauth/token`) are relayed to upstream untouched — the proxy and client manage their own token lifecycles independently

## FAQ

**Does this touch my normal Claude Code login?**
No. maxpool stores its own account tokens in its config file. Your everyday `claude` login lives in the OS keychain and is never modified. Run `ccmax` for the pool, `claude` for your normal login.

**How do I add another account?**
`maxpool login` (browser — adds any account), or in the TUI press `a` then `l`. To add the account you're currently logged into Claude Code with, use `maxpool import` (or `a` then `i`).

**Can I rename an account?**
Yes — `maxpool rename <name|number> <new-name>`, or in the TUI press `a` then `n`.

**An account stopped being used before it hit 100% — why?**
maxpool stops routing to an account at `switchThreshold` (default 90%) of its 5-hour or weekly window, leaving a safety margin so it's never hard rate-limited. Raise it in your config (toward 0.97) to use more before rotating.

**One account shows empty quota bars but it's serving requests — is it broken?**
No. The bars show how *full* an account is toward its limit, so an empty bar means lots of headroom (good). Actual activity is in the `15m`/`1h` request-count columns.

**Will updates apply automatically?**
Set `"autoUpdate": true` in your config and maxpool installs new versions itself (applied on the next restart; running sessions are never interrupted). Otherwise `npm i -g maxpool` updates it.

**Where do my tokens go?**
MaxPool stores credentials in the account's chosen pool config (file mode `0600`). Inference uses the selected provider's credential. A cloud login transfers the new credential to the authenticated linked pool, which handles renewal. MaxPool has zero third-party runtime dependencies.

**How do I stop it?**
Press `q` in the TUI (or Ctrl-C). It drains briefly, then exits.

## Credits

maxpool is a fork of [KarpelesLab/teamclaude](https://github.com/KarpelesLab/teamclaude)
by Mark Karpelès, substantially extended with rate-aware (use-it-or-lose-it)
load balancing, interactive account & routing management, atomic credential
storage, and resilient upstream-error handling. Thanks to the original authors.

## Cap one existing terminal

Check that the **serving local worker** returns `x-maxpool-session-cap-version: 1` on
`GET /maxpool/ping`. A terminal using the pool route sends its full session UUID
in `x-maxpool-session`. Use the same MaxPool config as the running worker.

```sh
maxpool session-cap arm "$terminal_uuid" 3
maxpool session-cap status "$terminal_uuid"
maxpool session-cap disarm "$terminal_uuid"
```

A named pool client adds `--caller NAME` to each command. A shared proxy key
in strict-client mode uses `--caller legacy-key`. The default local anonymous
caller omits it. Status includes the number of admitted client
requests and whether an over-limit request was blocked. The cap takes effect
on the next local `POST /v1/messages`. It persists through restarts until
disarmed. Any in-flight requests admitted before arming run to completion.
A fresh client retry consumes a slot. Requests past the cap receive a
non-retryable 403 before forwarding. Internal upstream retries, token counts
and account quota are separate. Terminals using a direct provider route bypass
this local control.
If an armed cap’s run directory goes missing, that terminal receives 403 until you disarm its cap.

## Contributing and secret scanning

Pull requests are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md). Report a
security problem privately: see [SECURITY.md](SECURITY.md).

This repository is public, so a key committed here is a leaked key. Every commit
and push is scanned for secrets with [gitleaks](https://github.com/gitleaks/gitleaks),
using gitleaks' own rules plus rules for z.ai (GLM) and Kimi/Moonshot keys
(`.gitleaks.toml`):

- **Before you commit and push:** run `git config core.hooksPath .githooks` once
  in your clone and install gitleaks (`brew install gitleaks`). The hooks then
  refuse a commit or push that contains a key, and refuse it too when gitleaks
  is missing.
- **On GitHub:** the Secret scan workflow scans the whole history on every pull
  request and push to `main`.

## License

MIT — see [LICENSE](LICENSE). Copyright © 2026 KarpelesLab and Max Krasnykh.

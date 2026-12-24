# Account sharing between people: design

**Status:** decided 2026-12-20. No policy is set by default.
**Owner decision:** "Allow last resort". All four policies are selectable, not competing
designs. A separate lasting per-account assignment is editable in the terminal. Nothing is
hard-coded to one team.

This replaces the weekly-owner rule of the 2026-12-10 per-person design as the acceptance
test. The measures are: no two people on one account at the same time unless nothing else
can serve; no request waiting while an account it may use is idle; accounts moving between
people as demand changes.

## The problem, in one example

Three people and three accounts, each able to carry six requests at once.

| Account | Serving | Free slots |
|---|---|---:|
| 1 | Person A | 2 |
| 2 | Person B | 4 |
| 3 | Nobody | 6 |

Person C starts. Every policy below gives them account 3 at once, whoever used it last.

Now account 3 has run out of quota for the week.

- **One person at a time:** C cannot use 1 or 2 until one is idle, although six slots are free.
- **Share as last resort:** C uses a free slot on an account someone else is using, at once.
  The next request checks again, so the sharing ends as soon as an account is free.

If every account is out of quota, moving people creates no capacity. The request then takes
another allowed provider or, failing that, follows the existing "no account" handling.

## The four policies

| Policy | Automatic accounts | When no separate account can start now |
|---|---|---|
| Fixed assignments | Stable shares, recalculated at most daily. | No borrowing. Capacity can sit idle until the next recalculation. |
| One person at a time | Idle accounts move to whoever needs them, at once. | Never beside another person; the request waits for an account, as when all are at their limit. |
| **Share as last resort** (chosen) | Same. Own capacity and idle accounts first, across allowed providers. | Then a spare slot beside someone else's work, re-judged on every request. |
| Balance across everyone | No per-person preference. | Sharing without first exhausting separate accounts. |

A lasting assignment is a separate setting on each account: that person alone uses it in
every policy, and it is never redistributed. It is reassigned by hand, including when
someone leaves.

## Why the earlier rules did not achieve this

- The person step only re-ordered candidates the base selection had already accepted, in the
  base winner's family and tier, and allowed another person's account with room before the
  person's own account without soft room.
- Assignments were sized from served requests, so a person who was never served could never
  gain a share.
- An unowned account could serve without being claimed once a person was at their target.
- The Mac-to-cloud link offered only same-link, same-family, same-tier rows.
- Native Codex used a separate path with no per-person placement.

## How it works

- `fixed` sizes its shares when it is chosen, then daily. An account in use at that moment is
  given back within about a minute of its work ending. The shares add up to the accounts there
  are. Kimi accounts have no shares.
- A linked pool asks each row of the serving pool only once per request to refuse rather than
  overlap. If every other route refuses too, the request then runs there.
- A ChatGPT chat stays on the account that owns its thread, also beside someone else's work.
- `routing.perPerson.policy`: `fixed`, `exclusive`, `last-resort` or `balance`. No policy set
  keeps the earlier behaviour exactly.
- Who is working on an account is tracked from acquire to release, per account object.
- `last-resort` runs selection twice: once with no account someone else is on, across every
  allowed provider; then, only if that finds nothing, with overlap allowed. The two passes
  use separate request views, so one pass's per-request memos do not leak into the other.
- A linked pool that still has a route without overlap says so; a would-be overlap on the
  serving pool then comes back as a refusal to move on, not a wait.
- A lasting assignment (`assignedTo`, `exclusive`, `locked`) holds with any policy or none,
  in every provider family.
- Known limit: activity is known per running process. During an update's hand-over, work
  still finishing on the old process is invisible to the new one for seconds to a minute.

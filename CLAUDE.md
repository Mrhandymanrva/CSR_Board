# CLAUDE.md — st-wallboard

Context for whoever (human or agent) picks this repo up. Read before changing anything.

## What this is

A TV wallboard for a home-services call center, driven by one ServiceTitan tenant.
It answers one question for the CSRs, continuously:

> **Are we booking work faster than we're running it?**

Everything else on the board supports that question.

**Nothing in this repo is market-specific.** Branding, business hours and
business-unit tags all come from env — see `.env.example`. If you are adding a
franchise, `docs/SHARING.md` is the checklist; `docs/RICHMOND-FINDINGS.md` is the
originating tenant's private analysis and does not ship.

## Architecture

```
ServiceTitan API ──(creds, server-side only)──▶ poller ──▶ in-memory snapshot
                                                              │
                                          GET /api/snapshot ◀─┘
                                                              │
                                                    board.html on the TV
```

- **No database.** Deliberate. Jobs carry `createdOn` and appointment dates, so the
  7-day trend is recomputed from the API hourly rather than accumulated. A redeploy
  costs one poll cycle, not the day's history. Do not add Postgres "so we can keep
  history" without a real reporting requirement — it introduces a second source of
  truth that will disagree with ServiceTitan.
- **The browser never touches ServiceTitan.** No credentials reach the TV. It reads
  one JSON endpoint. This is not negotiable: the display hangs on a wall in a room
  people walk through.
- **Access is pair-once, not token-in-URL.** Opening `/board?k=<BOARD_TOKEN>` sets a
  signed httpOnly cookie and redirects to a clean `/board`; the bare domain then
  works on that device forever. The original design required the 48-character token
  in the URL on every load, which is unusable on a wall-mounted TV and left the
  token visible in the address bar of a screen people walk past. The cookie is an
  HMAC under `BOARD_TOKEN`, so rotating the token revokes every paired device.
  `board.html` holds no token and reads the cookie only implicitly, via a
  same-origin fetch — do not reintroduce a `k=` parameter in page JavaScript.
- **Snapshot shape IS the render contract.** `snapshot()` in `src/poll/index.js`
  returns exactly the object `render()` in `board.html` consumes. Change one, change
  the other in the same commit.

## Build order

1. `npm run probe` — **do this first, before trusting any poller code.** See below.
2. Fill `ESTIMATE_JOB_TYPE_IDS` and `CSR_EMPLOYEE_IDS` in `.env` from probe output.
3. Fix anything in `src/st/endpoints.js` that probe showed is wrong.
4. `npm start`, hit `/healthz`, then `/board?k=$BOARD_TOKEN`.

## Known traps

**Unknown query parameters are silently ignored, not rejected.** ServiceTitan does
not 400 on a misspelled filter — it returns the unfiltered set. A wrong parameter
name therefore shows up as a board reporting all-time totals that look plausible at
a glance. This is the single most likely way this project ships broken. `npm run probe`
compares filtered vs unfiltered counts specifically to catch it.

Two things about that check, learned the hard way on 2026-07-29:

- **`totalCount` is null unless you pass `includeTotal=true`.** The first version of
  the check compared `null` to `null` on every row and reported nothing, which is
  worse than not checking — it looked like a pass. It now requests the total.
- **It sends a deliberately bogus parameter as a control.** If the bogus filter
  returns the same count as no filter at all, silent-drop is confirmed live, and the
  real filters narrowing means they are genuinely being honoured. Keep the control.

**Telecom records are nested, jobs records are flat.** A call's useful fields live
under `leadCall` (`direction`, `callType`, `agent`, `reason`), not at the top level.
The first poller read `call.direction`, `call.abandoned`, `call.reasonId` and
`call.createdById` — none exist. They all resolved to `undefined` in expressions that
happily produced numbers, so the board showed a 0.0% abandon rate and zero
opportunities for every CSR: wrong, but wrong in a way that reads as a quiet day.
Go through the `CALL` accessors in `src/st/endpoints.js`; do not reach into a call
record directly. Attribution for inbound is `leadCall.agent` — `createdBy` is
populated on outbound only (0 of 46 inbound calls carried it).

**Timezone.** Railway containers run UTC. Without `TZ=America/New_York` the local day
rolls over at 8pm EDT and the board blanks mid-shift. Never compute the day boundary
with `toISOString().slice(0,10)`; use `localDayWindow()` in `src/config.js`.

**`createdById` may be an automation account.** Online booking, web forms, and
integrations create jobs under a service user, which would appear on the leaderboard
as a phantom CSR outbooking everyone. Verify during probe; use `CSR_EMPLOYEE_IDS`
to pin the roster.

**Hiding someone from the people grid.** `CSR_HIDE_EMPLOYEE_IDS` is optional and
empty by default. Those employees are left out of the People rows only. Their jobs
and leads stay in the CSR subtotal on the team row, and their in-hours inbound
calls count under team in the header split. The jobs-booked KPI, net, work-jobs
line, and ticker count every non-canceled job created today — the same set the
business-unit rows use — including jobs typed by Client Coordinators and Other
staff. A hidden id is counted only if it would have been counted anyway. When
`CSR_EMPLOYEE_IDS` is pinned, keep the hidden ids in that list too — an id on the
hide list but not the roster is ignored, the same as any other employee who is
not on the roster.

**Tokens last ~15 minutes.** `src/st/client.js` caches and refreshes 60s early, and
de-duplicates concurrent refreshes. Don't add a second token path.

**Rate limit is 60 req/sec/app/tenant.** A 60-second poll is nowhere near it. The
constraint that matters is pagination depth, not frequency — `stGetAll` caps at
25 pages to stop a bad filter turning into an unbounded crawl. The 60-day lead
corpus is the exception: it asks for up to 40 pages, once an hour, not every minute.
Booking phones and customer phones are the other exception.
`/bookings/{id}/contacts` runs for every booking, and
`/customers/{id}/contacts` runs for every customer the lead corpus needs
to match: jobs, estimates, calls, CRM leads, and bookings. Both are
cached by id, and only the ids missing from that cache are fetched on the
next hour. A 404 or a 409 "not active" is cached as no contacts and does
not count toward the stop limit. Only consecutive transient failures
(network, 429, 5xx) halt the rest of that hour's load. Do not refetch the
whole set on the 60-second poll. A callback with no customer is matched
on those phones. Customer `mergedToId` is followed when the episode key
is chosen.

**RingCentral is optional and server-side.** `CC_RC_LOG_URL` + `CC_RC_LOG_KEY`, or
else `RC_CLIENT_ID` + `RC_CLIENT_SECRET` + `RC_JWT`. Unset means ServiceTitan-only
missed calls, one log line, no crash. The browser still never sees a credential.
Today's log refreshes on `RC_POLL_MS` (default 5 minutes). The recovery window
refreshes hourly. Do not refetch 30 days of calls on the 60-second poll.

## Business rules — decided, not open

Demand, net, and job attribution live in `src/domain/rules.js`. The People
table lives in `src/domain/leads.js`. Changing either changes what CSRs are
measured on, so change them there and nowhere else.

| Rule | Decision | Why |
|---|---|---|
| Booking attribution | `createdById` — whoever typed the job in | Callbacks credit the CSR who closed it, not who took the first call |
| Booked today | Job `createdOn` inside the local day, not cancelled | |
| Booked for a future date | **Still counts today** | This is a replacement measure, not a same-day measure. Expect CSRs to ask why booked and dispatched don't reconcile — that's the honest answer |
| On today's board | Live count, re-polled every cycle, Canceled excluded | Adds and cancellations are real; the TRUE net is what matters |
| Estimates | Distinct `jobTypeId` values | Estimates are not immediately convertible revenue, and booking a free estimate is the easy way to inflate a booking rate |
| Per-call booking rate | **DELETED 2026-07-29 — do not reinstate** | Intake-first business. See § What replaced booking rate |
| CSR measurement | **People table: leads, closing %, jobs. No rank, no per-call rate, no target** | Owner-approved mockup D, 2026-11-12. Closing % is one lead per customer over 30 days (see `src/domain/leads.js`), not the deleted per-call rate |
| What a lead is | One customer who asked for new work. Starts at an inbound or outbound Booked/Unbooked call, at a trigger (ServiceTitan booking, CRM lead, or inbound Abandoned call) that a CSR works within 7 days, at an inbound call RingCentral shows a person took, or at a qualifying work job when that customer has no open lead. An inbound call with a trigger in that window starts when the customer reached out. A job-started lead starts at the job, or at the earliest related call or estimate that same local day. Any other outbound call counts as that work only at 30 seconds or more, and only after a trigger. Excused with no reason, Inquiry Only, and a cold outbound call that is not Booked or Unbooked are not leads. A customer with an open job, or an estimate still Open from the last 30 days, is not a new lead from a call. A job-started lead is blocked only when that open job or estimate is from before that local day. The customer key follows `mergedToId` | Mason, 2026-12-17, updated 2026-12-30. Thresholds live in `src/config.js` (`LEAD_TRIGGER_LOOKBACK_DAYS`, `LEAD_OUTBOUND_MIN_SECS`, `LEAD_OWNER`, and the three count flags). See `src/domain/leads.js` |
| Lead owner | Whoever created the first non-canceled work job in the 30-day window. An estimate-only lead belongs to whoever created that estimate job. An unconverted lead stays with the first CSR who talked: the agent on the inbound lead call, or the caller on the outbound follow-up. In/Out is that first touch. Client Coordinators keep their row | Mason, 2026-12-17, option A2. `LEAD_OWNER=first` is the previous rule |
| Lead converted | A non-canceled job for that customer, from 15 minutes before the lead start through 30 days after, that is not an estimate type or a recall (`recallForId` other than 0). A Booked call does not count by itself. Estimate-only leads are a separate count beside the 30-day rate. Leads with no customer stay in the denominator and are counted on the row. ServiceTitan's `noCharge` flag is unreliable in this tenant and must not be used, and an invoice of $0 is not a substitute. Today's Booked column and closing % count the converting job on the day that job was created, credited to whoever created it, even if the lead started earlier. The 30-day rate still buckets by lead start | Mason, 2026-12-16. Canceled-only Booked calls and estimate jobs were inflating the rate. Corrected 2026-12-17: `noCharge` was set on about half of real paid jobs and was throwing those bookings out. Booked-today moved to the job's created day on 2026-12-30 |
| Unworked online leads | Team figure. Bookings in the trailing 30 days with no CSR follow-up from 1 day before the booking through 7 days after, one customer each. A booking with no phone and no customer is not in the count | Mason, 2026-12-17. About 1 in 4 electronic leads was getting no call |
| CSR row contents | Inbound, outbound, leads (with in/out), booked leads, closing % (today, still settling), trailing 30-day conversion, estimate-booked leads, no-customer leads, unbooked, jobs booked, estimates, plus a team total and the unworked-online figure | Not-a-lead is still counted for lead math and is not a column. Jobs booked stay `createdById`. Inbound and outbound call columns are today's external phone calls: see below |
| CSR row order | **Alphabetical**, from the server | Sorting by any metric is a ranking. Stable order also lets someone find their own line from across the room |
| Hidden from the grid | `CSR_HIDE_EMPLOYEE_IDS` drops them from People rows. Team totals still include their leads and jobs | Empty by default. If the roster is pinned, the id has to stay in `CSR_EMPLOYEE_IDS` or it is not counted |
| Missed calls | "Missed", never "lost". With RingCentral unset, ServiceTitan `Abandoned` is still the miss. With it set, a call is missed when nobody here talked: no real user leg, including a hang-up in the IVR and a callback request | A person who talked and left Abandoned in ServiceTitan is "answered, no disposition", not a miss. The menu, queue, voicemail, and callback are not a person. In-hours forwards to Broadly / old Nonstop are "sent to Broadly". After hours stay off the demand tiles |
| Missed → booked | Per CUSTOMER, over a trailing 7 days, settled calls only | Median recovery lag is 2.1 days, so today's misses cannot be scored today |
| Business hours | Mon–Fri 08:00–15:59, configurable. Calls outside are counted, never scored | 97% of out-of-hours calls go unanswered because the office is shut |
| Viewing a past day | Allowed, up to 30 days back. Header turns amber, clock is replaced by "Yesterday" / "N days ago" | A finished day must never be mistakable for the live board |
| Churn on a past day | **Omitted, not reconstructed** | "Opened at N" was never recorded for a finished day; an end-of-day total would look identical and mean something else |
| Caller counting | One caller per day, not one call | 36% of missed calls are the same person retrying |
| Average call length | Mean `leadCall.duration` over ANSWERED inbound calls | Not "talk time" — the field includes pre-answer time. See below |
| Net = 0 | **"Even" — amber, third state** | Zero is not ahead. Do not collapse `netState()` to a boolean |

## The measurement stance — and why you must re-derive it

This board deliberately shows **no per-call booking rate** and **no conversion
target**, and ranks nobody. That was not a style choice; it was measured. The full
derivation, with the numbers, lives in `docs/RICHMOND-FINDINGS.md`.

The short version, and the part that generalises:

- **A call-based booking rate could only see 19% of booked jobs here.** Most work
  arrived from repeat customers, callbacks and follow-up with no call attached.
- **ServiceTitan's `Booked` means booked *during* the call** — every job-to-call lag
  measured under an hour. It is structurally a first-call-close rate.
- **Intake converts late.** Missed and unbooked callers came back days later. A
  same-day rate scores correct behaviour as failure.
- So conversion on this board is measured at the **customer level over a trailing
  30-day window**, where delayed booking is visible. As of 2026-12-16 a lead
  converts only when a real job exists in that window: not canceled, not an
  estimate, not a recall, and not a job that was already open before the
  customer reached out. ServiceTitan's `noCharge` flag is unreliable in this
  tenant and must not be used. The People table is that measure (closing %
  today, still settling, and a trailing 30-day rate, with estimate-only leads
  and no-customer leads counted beside it). As of 2026-12-17 the lead itself
  is the customer reaching out — a call, or an online lead a CSR then worked
  — and the person who booked the job owns it. The per-call rate stays
  deleted, and nobody is ranked.

**If you are deploying this for a different franchise, re-run the analysis before
trusting any of it.** A more dispatch-first operation may genuinely close on the
call, in which case a booking rate is a fair measure there. The transferable part is
the method, not the conclusion:

1. Check what share of your booked jobs are attributable to a call at all.
2. Measure conversion at the customer level over 7–14 days, not per call.
3. **Always include a control cohort.** Callers who already booked re-book at ~3%;
   without that baseline, "X% convert later" proves nothing.
4. Scope every call metric to business hours before believing an abandon rate.

## Viewing another day

`‹` / `›` in the header page back and forth, `Today` returns, and ←/→/Home do the
same from a keyboard. `/api/snapshot?day=-1` is yesterday, clamped to 30 days back.

Only today is polled on a timer. Any other day is fetched on demand and cached for
15 minutes (`dayCache` in `poll/index.js`) — a finished day does not change, so
paging back costs one round trip and is then free.

Three things keep history from being mistaken for live data, which is the whole
risk of this feature on a wall-mounted screen:

- The header goes amber, the status reads `Historical · <date>`, and the pulsing
  live dot stops.
- The **clock is replaced** by "Yesterday" / "N days ago". A ticking clock above
  finished numbers is the single most misleading thing this board could show.
- **It snaps back to today after 10 minutes idle.** Someone checks yesterday, walks
  away, and the TV is left lying to the room until somebody notices. Any click or
  keypress resets the timer.

`stale` is only ever computed for today — a finished day is done, not stale, and
flagging it amber would train people to ignore the warning that actually matters.

## Two scopes — do not unify them

The board deliberately counts two different things. Someone will eventually
notice and try to make them consistent. Don't.

| | Scope | Why |
|---|---|---|
| **Demand** — KPI strip: calls in hours, reached a person, missed | Inbound, in business hours | Measures how reachable we were and who we missed. Out-of-hours calls are not a service failure — nobody is there |
| **Leads** — People table | One customer who asked for new work, over 30 days, any hour. Inbound or outbound Booked/Unbooked, or a booking / CRM lead / missed call that a CSR worked within 7 days | A callback is the same lead. NotLead, Excused, Inquiry Only, and a cold outbound call that is not Booked or Unbooked are not leads. This is not the demand tally and not a per-call rate |

An outbound Booked or Unbooked call is a lead on its own. Any other outbound
call belongs in a lead when it works a trigger: a booking, a CRM lead, or a
missed call in the prior 7 days, and the call lasted at least 30 seconds.
A no-customer callback joins the customer when its phone matches the booking
contact or the customer's own contacts. Outbound still never enters the
demand tiles. Jobs booked (`createdById`) are a third number: one lead can
book several jobs. The lead's owner is whoever created the first converting
job, which is often that same person and is not the same count as jobs booked
today.

**Inbound and outbound on the People table are call counts for the local day,**
the same ServiceTitan telecom rows as "Inbound calls (in hours)" and "Reached a person"
(RingCentral only decides answered vs missed when that log is joined). They are
not a ranking and not a per-call booking rate.

| | Counts | Does not count |
|---|---|---|
| Inbound | External inbound calls a person actually took today. Answered means a user leg with result Accepted or Call connected, at least 10 seconds: a person's extension, or a forwarded / Ring Directly leg named to the roster or to the extension that was ringing. The menu, queue, voicemail, and callback never count. Booked or Unbooked with a ServiceTitan agent credits that agent (the closer, decided 2026-12-10). Otherwise the RingCentral talker, mapped through `RC_EXT_TO_EMPLOYEE_IDS`, then `leadCall.agent.id`. One RingCentral session pairs with one ServiceTitan row | Missed, menu hang-up, callback request, voicemail, Abandoned with nobody on it and no talker, overflow nobody here took, extension-to-extension |
| Outbound | External outbound calls that CSR placed today, connected or not. Agent when ServiceTitan set one, otherwise `createdBy` | Extension-to-extension. The office caller-id on the from side does not make an extension dial external |

The window is the board's local day (`America/New_York` via `TZ`), including
after hours. The "Inbound calls (in hours)" tile stays business hours only,
and its subtitle splits that total into team (CSR roster, including anyone
`CSR_HIDE_EMPLOYEE_IDS` hides from the grid), coordinators (Claire, Ivie, Paul),
other staff (Amy, Carli, Lyra, and whoever `OTHER_STAFF_EMPLOYEE_IDS` names),
sent to Broadly, unattributed, and missed. Those six add up to the tile.
A hidden CSR stays in the CSR subtotal and off the grid; their in-hours calls
count under team, not in Other staff and not in unattributed. Unattributed is
only a call with nobody to credit. The people Inbound column can run
ahead of the in-hours figures once calls arrive outside open hours. Not-a-lead calls are
still tallied (`notLead` on the row) because lead math uses that count; the
column is not on the TV. Team totals add the roster, including anyone
`CSR_HIDE_EMPLOYEE_IDS` hides from the grid. Phone time stays off.

**A CSR showing zero leads is often correct.** Some enter jobs and rarely take a
Booked or Unbooked call. Before assuming an attribution bug, check the raw calls —
`leadCall.agent.id` does equal the employee `id`. The `agentId` field on the
employee record is **0 for every employee** and is not the join key; it looks like
one and is not.

## Not available from ServiceTitan

**Live CSR phone status** ("On call" / "Available" / "Wrap-up"). The mockups showed
this; it comes from the phone platform, not the API. With `STATUS_SOURCE=none` the
status line renders empty. Wiring it means a QUO integration — a separate piece of
work, not a config change. Don't fake it with "booked something in the last 5 minutes".

**Speed to answer.** There is no wait / queue / time-to-answer field on the telecom
record, so the KPI tile that showed it now shows abandonment instead — which is real,
comes from `callType`, and is more actionable anyway (28% today, 54% yesterday).

**Pure talk time.** Asked for on 2026-07-29; what shipped is average CALL LENGTH,
which is not the same thing. `leadCall.duration` is the only time field on the record,
and abandoned calls — which no agent ever touched — carry a duration too: 117s average
and 779s max today, 77s average across 102 abandoned calls yesterday. So the field
clearly runs from the moment the call arrives, not from pickup. An answered call's
duration is therefore wait + talk, and nothing on the payload can separate them.

Consequences, both deliberate:
- The average is taken over ANSWERED calls only (`isAnswered` in rules.js). With
  RingCentral matching off that is an agent present and not `Abandoned`. With
  matching on, a call RingCentral accepted counts too. Averaging all inbound
  would fold hold time on calls nobody took into a number captioned as conversation.
- It is labelled "avg call", never "talk time". Do not relabel it without a real
  talk-time field to back it up.

Real talk time needs the phone platform (QUO), same integration as live CSR status.

## Layout

`public/board.html` is a fixed 1920×1080 stage scaled to the viewport. Panel heights
are a hand-balanced budget: header 104 + KPI 158 + footer 76 leaves 740 for the main
grid; the net panel takes 336 and the BU panel the remaining 402. **Adding content to
either right-hand panel will clip the bottom row.** If something new must go there,
take height from somewhere explicitly rather than shrinking type until it fits — that
was tried, and it just moves the break.

The People table divides its height across however many CSRs exist, with density tiers
at 7+ and 10+, plus a team total that does not grow with them. Above ~14 it stops
being readable at distance; split the board by location instead. `CSR_HIDE_EMPLOYEE_IDS`
removes people from that grid without removing them from the team total. The row
budget is the visible roster only.

The People grid is the CSR name plus the lead metrics: inbound, outbound,
leads (the count, with in/out under it), booked, closing %, 30-day conversion,
estimate-booked leads, no-customer leads, unbooked, jobs booked, estimates.
The team row adds unworked online leads for the trailing 30 days.
Estimate-booked and no-customer were added 2026-12-16 in the width of this
panel; the in/out split and the unworked figure were added 2026-12-17 in
that same cell, not as new columns. The right-hand panels and the footer
chips are unchanged; do not steal height from them to fit another People column.

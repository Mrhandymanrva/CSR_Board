import { ccCoordinatorEmployeeIds, cfg, otherStaffEmployeeIds, rcExtensionEmployeeId } from '../config.js';
import { CALL, CALL_TYPE } from '../st/endpoints.js';
import { externalPhone, farPartyExternal } from './phone.js';
import {
  bookedBy, bookedToday, inBusinessHours, initials, isAnswered, isCancelled,
  isEstimate, isInbound, isMissed,
} from './rules.js';

/**
 * Lead episodes — what the People table calls a conversion.
 *
 * A lead is an episode, not a call. Decided with Mason, 2026-12-16, after
 * the conversion audit: the old rule trusted a Booked disposition and any
 * live job, including estimates, and it looked two hours back before the
 * first call. That counted canceled-only leads and estimate visits as won.
 *
 *   - Every Booked or Unbooked call, inbound or outbound, for the same
 *     customer — or the same phone when no customer is known — within 30
 *     days of the FIRST such call, is one lead. NotLead and Excused are not.
 *   - Owner is the person on the first call, not whoever later books and not
 *     the job's createdById.
 *   - Converted only when a real job for that customer is created from 15
 *     minutes before the first call through 30 days after it. A real job is
 *     not canceled, not an estimate type, and not a recall. ServiceTitan's
 *     noCharge flag is unreliable in this tenant and must not be used.
 *     The Booked disposition does not convert a lead on its own.
 *   - Estimate-only: not converted, and a non-canceled estimate job falls in
 *     that same window. Counted beside the 30-day rate, not inside it.
 *   - No ServiceTitan customer: the lead can never match a job, so it does
 *     not convert. It stays in the denominator and is counted on the row.
 *   - Closing % today and the trailing 30-day rate use that same converted
 *     flag.
 *
 * Jobs booked on the People table are NOT this. They are non-cancelled jobs
 * created that day by job.createdById — the board's existing attribution.
 */

export const LEAD_WINDOW_MS = 30 * 86400000;
/**
 * How early a job may be and still belong to this lead.
 *
 * `receivedOn` is when the call arrived, so a job typed during the call
 * lands after it and needs no look-behind. The grace is only for a job
 * ServiceTitan stamped a little earlier: clock skew, or the job saved
 * before the call record. Fifteen minutes covers that. Two hours, the old
 * value, also covered a job from earlier the same morning, which is a
 * different piece of work and does not convert this lead. The Dec 16 audit
 * found no trailing lead closed only by a job created before the call, so
 * narrowing the grace does not move that day's rates by itself.
 */
export const JOB_GRACE_MS = 15 * 60 * 1000;

export function isLeadCall(call) {
  const t = CALL.type(call);
  return t === CALL_TYPE.BOOKED || t === CALL_TYPE.UNBOOKED;
}

export function isNotLeadCall(call) {
  return CALL.type(call) === CALL_TYPE.NOT_LEAD;
}

/**
 * How a live job counts toward a lead. Canceled jobs never get here.
 *
 *   recall    — `recallForId` is a real id. A return visit on a previous job.
 *               `0` is not a recall: ServiceTitan uses 0 as an empty id.
 *   estimate  — job type is in ESTIMATE_JOB_TYPE_IDS. A recall whose type is
 *               Estimate stays a recall: it is not a new estimate booking.
 *   work      — the only kind that converts a lead.
 *
 * ServiceTitan's `noCharge` flag is unreliable in this tenant and must not
 * be used. It is set on about half of real paid jobs, including completed
 * invoiced work, so it does not mean the visit was free. A work job with
 * `noCharge === true` still converts. Do not replace this with an invoice
 * total of $0: a new booking has no invoice yet.
 *
 * Absent flags count as work. A job we cannot identify as recall or estimate
 * is still a conversion; we do not drop it on a missing field.
 */
export function leadJobKind(job) {
  const recall = job?.recallForId;
  if (recall != null && recall !== 0 && recall !== '0') return 'recall';
  if (isEstimate(job)) return 'estimate';
  return 'work';
}

/** Inbound agent, otherwise the outbound createdBy. Same join the poller used. */
export function callAgentId(call) {
  return CALL.agentId(call) ?? CALL.inner(call).createdBy?.id ?? null;
}

function numId(id) {
  if (id == null || id === '') return null;
  const n = Number(id);
  return Number.isFinite(n) ? n : id;
}

/**
 * Replace rows whose timestamp falls in [startMs, endMs) with `fresh`.
 * History is refreshed hourly; today's slice is swapped in on the 60s poll
 * so the lead table moves without another 60-day download.
 */
export function mergeFresh(history, fresh, startMs, endMs, timeOf) {
  const prior = (history ?? []).filter((row) => {
    const t = timeOf(row);
    return !Number.isFinite(t) || t < startMs || t >= endMs;
  });
  return prior.concat(fresh ?? []);
}

function leadKey(call, phoneToCustomer) {
  const phone = externalPhone(call);
  const cust = numId(CALL.customerId(call)) ?? (phone ? phoneToCustomer.get(phone) ?? null : null);
  if (cust != null) return `c:${cust}`;
  if (phone) return `p:${phone}`;
  return `call:${call?.id ?? CALL.receivedAt(call)}`;
}

/**
 * @returns episodes sorted by first call. Each has ownerId, customerId, booked,
 *   estimateOnly, noCustomer, inDenominator, pending, firstAt, calls.
 */
export function buildEpisodes(calls, jobs, now = Date.now()) {
  const eligible = [];
  for (const call of calls ?? []) {
    if (!isLeadCall(call)) continue;
    if (CALL.receivedAt(call) == null) continue;
    eligible.push(call);
  }

  const phoneToCustomer = new Map();
  for (const call of eligible) {
    const cust = numId(CALL.customerId(call));
    const phone = externalPhone(call);
    if (cust != null && phone && !phoneToCustomer.has(phone)) phoneToCustomer.set(phone, cust);
  }

  const groups = new Map();
  for (const call of eligible) {
    const key = leadKey(call, phoneToCustomer);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(call);
  }

  const jobsByCustomer = new Map();
  for (const job of jobs ?? []) {
    if (isCancelled(job)) continue;
    const cust = numId(job.customerId);
    if (cust == null) continue;
    const t = Date.parse(job.createdOn ?? '');
    if (!Number.isFinite(t)) continue;
    if (!jobsByCustomer.has(cust)) jobsByCustomer.set(cust, []);
    jobsByCustomer.get(cust).push({
      t,
      createdById: numId(job.createdById),
      id: job.id,
      kind: leadJobKind(job),
    });
  }

  const episodes = [];
  for (const [key, list] of groups) {
    list.sort((a, b) => CALL.receivedAt(a) - CALL.receivedAt(b) || (Number(a.id) || 0) - (Number(b.id) || 0));
    let current = null;
    for (const call of list) {
      const t = CALL.receivedAt(call);
      if (!current || t > current.firstAt + LEAD_WINDOW_MS) {
        current = {
          key,
          firstAt: t,
          calls: [],
          ownerId: numId(callAgentId(call)),
          customerId: numId(CALL.customerId(call)) ?? (key.startsWith('c:') ? numId(key.slice(2)) : null),
        };
        episodes.push(current);
      }
      current.calls.push(call);
      const cust = numId(CALL.customerId(call));
      if (current.customerId == null && cust != null) current.customerId = cust;
    }
  }

  for (const ep of episodes) {
    const custJobs = ep.customerId != null ? (jobsByCustomer.get(ep.customerId) ?? []) : [];
    const windowStart = ep.firstAt - JOB_GRACE_MS;
    const windowEnd = ep.firstAt + LEAD_WINDOW_MS;
    const inWindow = custJobs.filter((j) => j.t >= windowStart && j.t <= windowEnd);
    const converting = inWindow.filter((j) => j.kind === 'work');
    ep.bookedByJob = converting.length > 0;
    /* Disposition is not a conversion. A Booked call whose only job was
       canceled, or that never produced a job, stays open. */
    ep.booked = ep.bookedByJob;
    ep.estimateOnly = !ep.booked && inWindow.some((j) => j.kind === 'estimate');
    ep.bookedForOthers = converting
      .map((j) => j.createdById)
      .filter((id) => id != null && id !== ep.ownerId);
    ep.noCustomer = ep.customerId == null;
    ep.pending = now - ep.firstAt < LEAD_WINDOW_MS;
    /* No-customer leads stay in the rate after the window too. Dropping
       them would hide the reason a percentage is low: they can never match
       a job, and the row shows that count beside the rate. */
    ep.inDenominator = true;
    ep.unbooked = !ep.booked;
  }

  episodes.sort((a, b) => a.firstAt - b.firstAt);
  return episodes;
}

export function pctRounded(booked, denom) {
  if (!denom) return null;
  return Math.round((booked / denom) * 100);
}

function blank(id) {
  return {
    id,
    inbound: 0,
    outbound: 0,
    leads: 0,
    bookedLeads: 0,
    unbooked: 0,
    notLead: 0,
    rateLeads: 0,
    rateBooked: 0,
    trailLeads: 0,
    trailBooked: 0,
    estimateBooked: 0,
    noCustomer: 0,
    booked: 0,
    est: 0,
  };
}

/**
 * Which way a telecom row points. Anything else (blank, internal transfer
 * labels) is not an inbound or an outbound call.
 */
function callDirection(call) {
  const d = String(CALL.direction(call) ?? '').trim().toLowerCase();
  if (d.startsWith('in')) return 'in';
  if (d.startsWith('out')) return 'out';
  return null;
}

/**
 * Who the call counts for on the People table.
 * A Booked or Unbooked row with a ServiceTitan agent credits that agent —
 * the closer — even when someone else talked first. Every other disposition,
 * and any row with no agent (Abandoned with nobody on it), credits the
 * RingCentral talker when that extension or roster id is known. An extension
 * that is not in the map falls back to `leadCall.agent`, the same as when no
 * talker leg qualified. Outbound stays the ServiceTitan agent when one is
 * set, otherwise `createdBy` (the field ServiceTitan fills on outbound).
 */
function volumeAgentId(call) {
  if (isInbound(call)) {
    if (call?._rc?.duplicate) return null;
    const type = CALL.type(call);
    const agent = numId(CALL.agentId(call));
    if (agent != null && (type === CALL_TYPE.BOOKED || type === CALL_TYPE.UNBOOKED)) {
      return agent;
    }
    const ext = call?._rc?.talkerExt;
    if (ext != null && String(ext).trim() !== '') {
      const mapped = numId(rcExtensionEmployeeId(ext));
      if (mapped != null) return mapped;
    }
    const talkerId = numId(call?._rc?.talkerId);
    if (talkerId != null) return talkerId;
    return agent;
  }
  const agent = numId(CALL.agentId(call));
  if (agent != null) return agent;
  return numId(CALL.inner(call).createdBy?.id ?? null);
}

/**
 * Ids for a rollup row. Anyone already on the pinned CSR roster, including
 * someone `CSR_HIDE_EMPLOYEE_IDS` hides, keeps the CSR accounting: their own
 * row when visible, or the Team total when hidden. They are not copied into
 * a rollup. An unpinned roster still rolls these ids up instead of giving
 * each of them a personal row. `skip` drops people already claimed by an
 * earlier rollup (coordinators win over other staff).
 */
function rollupMemberIds(explicit, fallback, csrIds, skip = []) {
  const raw = (explicit ?? fallback()).map(numId).filter((id) => id != null);
  const unique = [...new Set(raw)];
  const want = (csrIds ?? []).map(numId).filter((id) => id != null);
  const drop = new Set(want.length ? want : []);
  for (const id of skip) drop.add(id);
  if (!drop.size) return unique;
  return unique.filter((id) => !drop.has(id));
}

export function coordinatorMemberIds(coordinatorIds, csrIds) {
  return rollupMemberIds(coordinatorIds, ccCoordinatorEmployeeIds, csrIds);
}

export function otherStaffMemberIds(otherStaffIds, csrIds, coordinatorIds = null) {
  const claimed = coordinatorMemberIds(coordinatorIds, csrIds);
  return rollupMemberIds(otherStaffIds, otherStaffEmployeeIds, csrIds, claimed);
}

/**
 * In-hours inbound, split so the header adds up.
 * team + coordinators + other staff + unattributed + missed = every
 * in-hours inbound row.
 *
 * Team is the displayed CSR roster (CSR_EMPLOYEE_IDS minus hidden).
 * Coordinators and other staff are the two rollup rows. Unattributed is
 * what remains: a hidden CSR (still inside the Team total, not on a row),
 * a call with nobody to credit, a forward to Broadly, an
 * extension-to-extension call. The people column is the whole local day, so
 * after hours it can run ahead of these in-hours figures.
 */
export function splitInboundHours(calls, {
  csrIds = null,
  hideIds = null,
  coordinatorIds = null,
  otherStaffIds = null,
} = {}) {
  const want = (csrIds ?? cfg.rules.csrEmployeeIds).map(numId).filter((id) => id != null);
  const hide = new Set(
    (hideIds ?? cfg.rules.csrHideEmployeeIds).map(numId).filter((id) => id != null),
  );
  const coordinatorsSet = new Set(coordinatorMemberIds(coordinatorIds, want));
  const staffSet = new Set(otherStaffMemberIds(otherStaffIds, want, coordinatorIds));
  const displayed = (id) => {
    if (id == null) return false;
    if (coordinatorsSet.has(id) || staffSet.has(id)) return false;
    if (hide.has(id)) return false;
    if (want.length && !want.includes(id)) return false;
    return true;
  };

  let total = 0;
  let teamAnswered = 0;
  let coordinators = 0;
  let otherStaff = 0;
  let unattributed = 0;
  let missed = 0;
  for (const call of calls ?? []) {
    if (!isInbound(call) || !inBusinessHours(call)) continue;
    total++;
    if (isMissed(call)) {
      missed++;
      continue;
    }
    const id = isAnswered(call) && farPartyExternal(call) ? volumeAgentId(call) : null;
    if (displayed(id)) teamAnswered++;
    else if (id != null && coordinatorsSet.has(id)) coordinators++;
    else if (id != null && staffSet.has(id)) otherStaff++;
    else unattributed++;
  }
  return { total, teamAnswered, coordinators, otherStaff, unattributed, missed };
}

/**
 * Today's external phone calls for the People columns.
 * Inbound: a person actually took the call (a real RingCentral user leg when
 * the log is joined — not the menu, queue, voicemail, or a callback — otherwise
 * an agent and a disposition other than Abandoned). Booked and Unbooked credit
 * the ServiceTitan agent. Other rows credit the RingCentral talker when that
 * person is known, otherwise the ServiceTitan agent. Missed, voicemail, menu
 * hang-ups, callback requests, and overflow that nobody here took are out.
 * A call with neither a mapped talker nor an agent is credited to nobody.
 * Outbound: every external call placed, connected or not.
 * Extension-to-extension calls are out of both. The window is the board's
 * local day, not the business-hours filter on the inbound-in-hours tile.
 */
export function tallyCallVolume(calls, dayStart, dayEnd) {
  const inbound = new Map();
  const outbound = new Map();
  for (const call of calls ?? []) {
    const t = CALL.receivedAt(call);
    if (t == null || t < dayStart || t >= dayEnd) continue;
    const dir = callDirection(call);
    if (!dir || !farPartyExternal(call)) continue;
    if (dir === 'in' && !isAnswered(call)) continue;
    const id = volumeAgentId(call);
    if (id == null) continue;
    const map = dir === 'in' ? inbound : outbound;
    map.set(id, (map.get(id) || 0) + 1);
  }
  return { inbound, outbound };
}

/**
 * People rows for one board day, plus a team total.
 * `leadsReady` false → episode columns are null (history not loaded yet).
 * Jobs booked still render; they come from the day's jobs alone.
 * `booked` on a row is JOBS, so the rest of the board's sums stay job counts.
 *
 * `hideIds` (default `CSR_HIDE_EMPLOYEE_IDS`) are accumulated exactly like
 * everyone else, then dropped from `rows` only. `team` still includes them.
 * An id the roster already rejects is not counted: when `CSR_EMPLOYEE_IDS`
 * is pinned, a hidden person has to be in that list too.
 *
 * Coordinators and other staff are not CSR rows and are not part of `team`
 * (that total is what jobs booked, net, and the ticker read). Each list is
 * one combined row. Inbound still comes from the same talker credit.
 */
export function buildPeopleRows({
  employees = new Map(),
  dayEpisodes = [],
  trailingEpisodes = [],
  notLeadByEmployee = new Map(),
  inboundByEmployee = new Map(),
  outboundByEmployee = new Map(),
  jobs = [],
  csrIds = null,
  hideIds = null,
  coordinatorIds = null,
  otherStaffIds = null,
  leadsReady = true,
}) {
  const want = (csrIds ?? cfg.rules.csrEmployeeIds).map(numId).filter((id) => id != null);
  const hide = new Set(
    (hideIds ?? cfg.rules.csrHideEmployeeIds).map(numId).filter((id) => id != null),
  );
  const coordIds = coordinatorMemberIds(coordinatorIds, want);
  const staffIds = otherStaffMemberIds(otherStaffIds, want, coordinatorIds);
  const coordSet = new Set(coordIds);
  const staffSet = new Set(staffIds);
  const coord = coordIds.length ? blank('coordinators') : null;
  const staff = staffIds.length ? blank('otherStaff') : null;
  const acc = new Map();

  const ensure = (id) => {
    const key = numId(id);
    if (key == null) return null;
    if (coordSet.has(key)) return coord;
    if (staffSet.has(key)) return staff;
    if (want.length && !want.includes(key)) return null;
    if (!acc.has(key)) acc.set(key, blank(key));
    return acc.get(key);
  };

  for (const id of want) ensure(id);

  if (leadsReady) {
    for (const ep of dayEpisodes) {
      const row = ensure(ep.ownerId);
      if (!row) continue;
      row.leads++;
      if (ep.booked) row.bookedLeads++;
      else row.unbooked++;
      if (ep.inDenominator) {
        row.rateLeads++;
        if (ep.booked) row.rateBooked++;
      }
    }
    for (const ep of trailingEpisodes) {
      const row = ensure(ep.ownerId);
      if (!row) continue;
      if (!ep.inDenominator) continue;
      row.trailLeads++;
      if (ep.booked) row.trailBooked++;
      if (ep.estimateOnly) row.estimateBooked++;
      if (ep.noCustomer) row.noCustomer++;
    }
  }

  for (const [id, n] of notLeadByEmployee) {
    const row = ensure(id);
    if (!row) continue;
    row.notLead += n;
  }

  for (const [id, n] of inboundByEmployee) {
    const row = ensure(id);
    if (!row) continue;
    row.inbound += n;
  }
  for (const [id, n] of outboundByEmployee) {
    const row = ensure(id);
    if (!row) continue;
    row.outbound += n;
  }

  for (const job of bookedToday(jobs)) {
    const row = ensure(bookedBy(job));
    if (!row) continue;
    row.booked++;
    if (isEstimate(job)) row.est++;
  }

  const accumulated = [...acc.values()];
  const toRow = (r) => {
    const name = employees.get(r.id)?.name ?? employees.get(String(r.id))?.name ?? `Employee ${r.id}`;
    return {
      n: name,
      i: initials(name),
      inbound: r.inbound,
      outbound: r.outbound,
      leads: leadsReady ? r.leads : null,
      bookedLeads: leadsReady ? r.bookedLeads : null,
      unbooked: leadsReady ? r.unbooked : null,
      notLead: r.notLead,
      closingPct: leadsReady ? pctRounded(r.rateBooked, r.rateLeads) : null,
      trailPct: leadsReady ? pctRounded(r.trailBooked, r.trailLeads) : null,
      trailBooked: leadsReady ? r.trailBooked : null,
      trailLeads: leadsReady ? r.trailLeads : null,
      estimateBooked: leadsReady ? r.estimateBooked : null,
      noCustomer: leadsReady ? r.noCustomer : null,
      rateBooked: leadsReady ? r.rateBooked : null,
      rateLeads: leadsReady ? r.rateLeads : null,
      booked: r.booked,
      est: r.est,
      st: 'none',
      stl: '',
    };
  };
  const rows = accumulated
    .filter((r) => !hide.has(r.id))
    .map(toRow)
    .sort((a, b) => a.n.localeCompare(b.n));

  const coordinators = coord
    ? { ...toRow(coord), n: 'Client Coordinators', i: 'CC' }
    : null;
  const otherStaff = staff
    ? { ...toRow(staff), n: 'Other staff', i: 'OS' }
    : null;

  const team = {
    inbound: 0, outbound: 0,
    leads: 0, bookedLeads: 0, unbooked: 0, notLead: 0, booked: 0, est: 0,
    rateLeads: 0, rateBooked: 0, trailLeads: 0, trailBooked: 0,
    estimateBooked: 0, noCustomer: 0,
  };
  for (const r of accumulated) {
    team.inbound += r.inbound || 0;
    team.outbound += r.outbound || 0;
    team.notLead += r.notLead || 0;
    team.booked += r.booked || 0;
    team.est += r.est || 0;
    if (!leadsReady) continue;
    team.leads += r.leads || 0;
    team.bookedLeads += r.bookedLeads || 0;
    team.unbooked += r.unbooked || 0;
    team.rateLeads += r.rateLeads || 0;
    team.rateBooked += r.rateBooked || 0;
    team.trailLeads += r.trailLeads || 0;
    team.trailBooked += r.trailBooked || 0;
    team.estimateBooked += r.estimateBooked || 0;
    team.noCustomer += r.noCustomer || 0;
  }

  return {
    ready: leadsReady,
    rows,
    coordinators,
    otherStaff,
    team: {
      inbound: team.inbound,
      outbound: team.outbound,
      leads: leadsReady ? team.leads : null,
      bookedLeads: leadsReady ? team.bookedLeads : null,
      unbooked: leadsReady ? team.unbooked : null,
      notLead: team.notLead,
      booked: team.booked,
      est: team.est,
      closingPct: leadsReady ? pctRounded(team.rateBooked, team.rateLeads) : null,
      trailPct: leadsReady ? pctRounded(team.trailBooked, team.trailLeads) : null,
      trailBooked: leadsReady ? team.trailBooked : null,
      trailLeads: leadsReady ? team.trailLeads : null,
      estimateBooked: leadsReady ? team.estimateBooked : null,
      noCustomer: leadsReady ? team.noCustomer : null,
    },
  };
}

export function peopleForWindow({
  calls = [],
  jobs = [],
  employees,
  dayStart,
  dayEnd,
  trailStart,
  trailEnd,
  now = Date.now(),
  leadsReady = true,
  csrIds = null,
  hideIds = null,
  coordinatorIds = null,
  otherStaffIds = null,
}) {
  const notLeadByEmployee = new Map();
  for (const call of calls) {
    if (!isNotLeadCall(call)) continue;
    const t = CALL.receivedAt(call);
    if (t == null || t < dayStart || t >= dayEnd) continue;
    const id = numId(callAgentId(call));
    if (id == null) continue;
    notLeadByEmployee.set(id, (notLeadByEmployee.get(id) || 0) + 1);
  }

  const volume = tallyCallVolume(calls, dayStart, dayEnd);

  const dayJobs = (jobs ?? []).filter((job) => {
    const t = Date.parse(job.createdOn ?? '');
    return Number.isFinite(t) && t >= dayStart && t < dayEnd;
  });

  let dayEpisodes = [];
  let trailingEpisodes = [];
  if (leadsReady) {
    const episodes = buildEpisodes(calls, jobs, now);
    dayEpisodes = episodes.filter((ep) => ep.firstAt >= dayStart && ep.firstAt < dayEnd);
    trailingEpisodes = episodes.filter((ep) => ep.firstAt >= trailStart && ep.firstAt < trailEnd);
  }

  return buildPeopleRows({
    employees,
    dayEpisodes,
    trailingEpisodes,
    notLeadByEmployee,
    inboundByEmployee: volume.inbound,
    outboundByEmployee: volume.outbound,
    jobs: dayJobs,
    csrIds,
    hideIds,
    coordinatorIds,
    otherStaffIds,
    leadsReady,
  });
}

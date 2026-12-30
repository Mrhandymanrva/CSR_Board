import {
  ccCoordinatorEmployeeIds, cfg, localDayKey, localDayStart, otherStaffEmployeeIds, rcExtensionEmployeeId,
} from '../config.js';
import { CALL, CALL_TYPE } from '../st/endpoints.js';
import { externalPhone, farPartyExternal } from './phone.js';
import {
  bookedBy, bookedToday, inBusinessHours, initials, isAnswered, isCancelled,
  isEstimate, isInbound, isMissed,
} from './rules.js';

/**
 * Lead episodes — what the People table calls a conversion.
 *
 * A lead is one customer asking for new work, not one call. Mason approved
 * this definition on 2026-12-17. The 2026-12-16 conversion rule still
 * decides whether the lead was won.
 *
 * A lead starts at the earliest of:
 *   (a) an inbound or outbound call marked Booked or Unbooked, or
 *   (b) a trigger followed within LEAD_TRIGGER_LOOKBACK_DAYS by a CSR
 *       touch. Triggers are a ServiceTitan booking, a CRM lead record,
 *       or an inbound Abandoned call. A touch is an outbound call of at
 *       least LEAD_OUTBOUND_MIN_SECS, a Booked/Unbooked call, or an
 *       inbound call RingCentral shows a person took for 10 seconds or
 *       more, even when ServiceTitan left it Abandoned.
 *   (c) a qualifying work job for a customer with no open lead in the
 *       30-day window. The lead starts at that job, or at the earliest
 *       related call or estimate that same local day, and counts as
 *       converted. An open job or estimate from before that day still
 *       blocks it. An estimate created and sold the same day does not.
 * For (b), and for an inbound Booked/Unbooked call that has a trigger
 * in that window, the clock starts when the customer reached out, not
 * when we called. The 30-day conversion window runs from that start.
 * Today's Booked column counts the converting job's created day, not
 * the day the lead started.
 *
 * Not a lead, unless the matching config flag is turned on:
 *   - NotLead and Excused, including "Inquiry Only" and Excused with no
 *     reason (LEAD_COUNT_INQUIRY_ONLY, LEAD_COUNT_EXCUSED_NOREASON).
 *   - An outbound call that is not Booked or Unbooked and has no
 *     trigger in the lookback (LEAD_COUNT_UNTRIGGERED_OUTBOUND).
 *   - The customer already has an open job at the touch: created more
 *     than 15 minutes earlier, not canceled, not yet completed.
 *   - The customer has an estimate still Open, created in the prior 30
 *     days, not sold. That is follow-up on a lead already counted.
 *
 * The key is the ServiceTitan customer id after following mergedToId,
 * else the 10-digit phone. A phone joins a customer when a call, the
 * customer's own contacts, or a booking contact links them. A booking
 * with neither is keyed by its id. Touches and triggers within 30 days of the start
 * belong to that one lead. The next lead for the same key waits until
 * day 30, and the open-job / open-estimate rules still apply.
 *
 * Owner (LEAD_OWNER, default `closer`):
 *   - Converted: the employee who created the first non-canceled work job
 *     in the window.
 *   - Estimate-only: the employee who created the first estimate job.
 *   - Not converted: the first CSR who talked. That is the agent on the
 *     inbound lead call, or the caller on the outbound follow-up.
 * `first` keeps the pre-Dec-17 rule (whoever talked first, even when
 * someone else booked the job). Channel is In or Out from that first
 * touch, whichever owner the row uses.
 *
 * Converted only when a real job for that customer is created from 15
 * minutes before the lead start through 30 days after it. A real job is
 * not canceled, not an estimate type, and not a recall. ServiceTitan's
 * noCharge flag is unreliable in this tenant and must not be used, and
 * an invoice total of $0 is not a substitute. The Booked disposition
 * does not convert a lead on its own.
 *
 * Estimate-only is counted beside the 30-day rate, not inside it.
 * No ServiceTitan customer stays in the denominator. A trigger nobody
 * touches is not a lead; bookings in that state are the team-level
 * "Unworked online leads" count.
 *
 * Jobs booked on the People table are NOT this. They are non-cancelled
 * jobs created that day by job.createdById.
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

/** ServiceTitan uses 0 as an empty id. It is not a customer or an employee. */
function positiveId(id) {
  const n = numId(id);
  if (n == null || n === 0) return null;
  return n;
}

/** Real timestamps only. ServiceTitan's empty date is year 1, which parses. */
function timeOf(value) {
  const t = Date.parse(value ?? '');
  if (!Number.isFinite(t) || t < Date.UTC(2000, 0, 1)) return null;
  return t;
}

export function callReasonName(call) {
  return CALL.reasonName(call);
}

export function isInquiryOnly(call) {
  return callReasonName(call).toLowerCase() === 'inquiry only';
}

/** Excused, and the reason was left blank. A named excuse stays a non-lead. */
export function isExcusedNoReason(call) {
  return CALL.type(call) === CALL_TYPE.EXCUSED && callReasonName(call) === '';
}

function leadRules() {
  const days = cfg.rules.leadTriggerLookbackDays;
  const pre = cfg.rules.leadUnworkedPreDays;
  return {
    lookbackMs: (Number.isFinite(days) ? days : 7) * 86400000,
    preMs: (Number.isFinite(pre) ? pre : 1) * 86400000,
    outboundMinSecs: cfg.rules.leadOutboundMinSecs,
    owner: cfg.rules.leadOwner === 'first' ? 'first' : 'closer',
    countExcusedNoReason: cfg.rules.leadCountExcusedNoReason === true,
    countInquiryOnly: cfg.rules.leadCountInquiryOnly === true,
    countUntriggeredOutbound: cfg.rules.leadCountUntriggeredOutbound === true,
  };
}

function isOutbound(call) {
  return callDirection(call) === 'out';
}

/**
 * Inbound call that can start a lead or work a trigger.
 * Booked and Unbooked always can. The two flags add the ambiguous
 * dispositions Mason left out: Excused with no reason, and Inquiry Only.
 */
function inboundLeadTouch(call, rules) {
  if (callDirection(call) !== 'in') return false;
  const type = CALL.type(call);
  if (type === CALL_TYPE.BOOKED || type === CALL_TYPE.UNBOOKED) {
    if (isInquiryOnly(call) && !rules.countInquiryOnly) return false;
    return true;
  }
  if (rules.countExcusedNoReason && isExcusedNoReason(call)) return true;
  if (rules.countInquiryOnly && isInquiryOnly(call)) return true;
  /* RingCentral answered: a person took it. ServiceTitan may still say
     Abandoned, and the row may have no customer. Phone matching joins it. */
  if (!farPartyExternal(call) || call?._rc?.answered !== true || !isAnswered(call)) return false;
  if (type === CALL_TYPE.NOT_LEAD) return false;
  if (type === CALL_TYPE.EXCUSED) return rules.countExcusedNoReason && isExcusedNoReason(call);
  if (isInquiryOnly(call) && !rules.countInquiryOnly) return false;
  return true;
}

function isBookedOrUnbooked(call) {
  const type = CALL.type(call);
  return type === CALL_TYPE.BOOKED || type === CALL_TYPE.UNBOOKED;
}

/**
 * Outbound Booked or Unbooked is a lead on its own, the same as inbound.
 * It does not need a prior trigger and it does not need the 30-second
 * minimum. That minimum is for every other outbound call, which only
 * works a trigger.
 */
function outboundDirectLead(call) {
  return isOutbound(call) && farPartyExternal(call) && isBookedOrUnbooked(call);
}

/** Other outbound calls work a lead only once they last long enough to be a conversation. */
function outboundLeadTouch(call, rules) {
  if (!isOutbound(call) || !farPartyExternal(call) || outboundDirectLead(call)) return false;
  const secs = CALL.durationSecs(call);
  return secs != null && secs >= rules.outboundMinSecs;
}

function rememberPhone(map, phone, customerId) {
  if (!phone || customerId == null || map.has(phone)) return;
  map.set(phone, customerId);
}

function storedPhones(store, id) {
  if (store == null || id == null) return [];
  const raw = typeof store.get === 'function'
    ? (store.get(id) ?? store.get(String(id)))
    : (store[id] ?? store[String(id)]);
  if (raw == null || raw === '') return [];
  const list = Array.isArray(raw) ? raw : [raw];
  return list.map((p) => String(p)).filter(Boolean);
}

/** Follow mergedToId to the surviving customer. A missing list is a no-op. */
export function customerResolver(customers) {
  const to = new Map();
  for (const customer of customers ?? []) {
    const id = positiveId(customer?.id);
    const dest = positiveId(customer?.mergedToId);
    if (id != null && dest != null && dest !== id) to.set(id, dest);
  }
  return function resolve(id) {
    let cur = positiveId(id);
    if (cur == null) return null;
    const seen = new Set();
    while (to.has(cur) && !seen.has(cur)) {
      seen.add(cur);
      cur = to.get(cur);
    }
    return cur;
  };
}

function estimateStatusName(est) {
  const status = est?.status;
  if (status == null) return '';
  if (typeof status === 'string') return status;
  return String(status.name ?? '');
}

/**
 * Open estimate: status Open, created in the prior 30 days, not sold
 * by this moment. A missing status does not block — we do not drop a
 * lead on a field we failed to read.
 */
function estimateBlocks(est, moment) {
  if (est?.active === false) return false;
  const created = timeOf(est?.createdOn);
  if (created == null || created >= moment || created < moment - LEAD_WINDOW_MS) return false;
  if (estimateStatusName(est).trim().toLowerCase() !== 'open') return false;
  const sold = timeOf(est?.soldOn);
  if (sold != null && sold <= moment) return false;
  return true;
}

/**
 * Open job at this moment: created more than 15 minutes earlier, not
 * canceled, not yet completed. The 15 minutes is the same grace as
 * JOB_GRACE_MS, so the job typed on this call does not block the call.
 */
function jobBlocks(job, moment) {
  if (isCancelled(job)) return false;
  const created = timeOf(job?.createdOn);
  /* Equal to the grace is the job being typed on this call, not an
     earlier open job. Only a job created strictly earlier blocks. */
  if (created == null || created >= moment - JOB_GRACE_MS) return false;
  const completed = timeOf(job?.completedOn);
  if (completed != null && completed <= moment) return false;
  if (completed == null && String(job?.jobStatus ?? '').toLowerCase() === 'completed') return false;
  return true;
}

/**
 * Episodes plus the booking list the unworked count reads.
 * `buildEpisodes` returns the array. The extra fields are how the People
 * table counts unworked online leads without a second pass over the rules.
 */
export function buildLeadModel(calls, jobs, now = Date.now(), extras = {}) {
  const rules = leadRules();
  const bookings = extras.bookings ?? [];
  const crmLeads = extras.crmLeads ?? [];
  const estimates = extras.estimates ?? [];
  const bookingPhones = extras.bookingPhones ?? null;
  const customerPhones = extras.customerPhones ?? null;
  const resolve = customerResolver(extras.customers);
  const custId = (id) => resolve(id);

  const callById = new Map();
  for (const call of calls ?? []) {
    const id = positiveId(call?.id);
    if (id != null) callById.set(id, call);
  }

  const leadByBooking = new Map();
  for (const lead of crmLeads) {
    const bid = positiveId(lead?.bookingId);
    if (bid == null) continue;
    const prev = leadByBooking.get(bid);
    if (!prev || (custId(lead?.customerId) != null && custId(prev.customerId) == null)) {
      leadByBooking.set(bid, lead);
    }
  }
  const bookingById = new Map();
  for (const booking of bookings) {
    const id = positiveId(booking?.id);
    if (id != null) bookingById.set(id, booking);
  }

  const phoneToCustomer = new Map();
  for (const call of calls ?? []) {
    rememberPhone(phoneToCustomer, externalPhone(call), custId(CALL.customerId(call)));
  }
  for (const lead of crmLeads) {
    const cust = custId(lead?.customerId);
    const call = callById.get(positiveId(lead?.callId));
    if (call) rememberPhone(phoneToCustomer, externalPhone(call), cust);
  }
  if (customerPhones != null) {
    const entries = typeof customerPhones.entries === 'function'
      ? [...customerPhones.entries()]
      : Object.entries(customerPhones);
    for (const [id, phones] of entries) {
      const cust = custId(id);
      const list = Array.isArray(phones) ? phones : [phones];
      for (const phone of list) rememberPhone(phoneToCustomer, phone, cust);
    }
  }
  for (const booking of bookings) {
    const id = positiveId(booking?.id);
    const lead = id != null ? leadByBooking.get(id) : null;
    const cust = custId(lead?.customerId) ?? custId(booking?.customerId);
    for (const phone of storedPhones(bookingPhones, id)) {
      rememberPhone(phoneToCustomer, phone, cust);
    }
  }

  function callIdentity(call) {
    const phone = externalPhone(call);
    const cust = custId(CALL.customerId(call)) ?? (phone ? phoneToCustomer.get(phone) ?? null : null);
    if (cust != null) return { key: `c:${cust}`, customerId: cust };
    if (phone) return { key: `p:${phone}`, customerId: null };
    return null;
  }

  function bookingIdentity(booking) {
    const id = positiveId(booking?.id);
    const lead = id != null ? leadByBooking.get(id) : null;
    const direct = custId(lead?.customerId) ?? custId(booking?.customerId);
    const phones = storedPhones(bookingPhones, id);
    if (direct != null) return { key: `c:${direct}`, customerId: direct, linked: true };
    for (const phone of phones) {
      const mapped = phoneToCustomer.get(phone) ?? null;
      if (mapped != null) return { key: `c:${mapped}`, customerId: mapped, linked: true };
    }
    if (phones[0]) return { key: `p:${phones[0]}`, customerId: null, linked: true };
    return { key: id != null ? `b:${id}` : `b:${booking?.id}`, customerId: null, linked: false };
  }

  function leadIdentity(lead) {
    const cust = custId(lead?.customerId);
    if (cust != null) return { key: `c:${cust}`, customerId: cust };
    const call = callById.get(positiveId(lead?.callId));
    if (call) {
      const ident = callIdentity(call);
      if (ident) return ident;
    }
    const booking = bookingById.get(positiveId(lead?.bookingId));
    if (booking) {
      const ident = bookingIdentity(booking);
      if (ident.linked) return ident;
    }
    const id = positiveId(lead?.id);
    return { key: `lead:${id ?? lead?.id}`, customerId: null };
  }

  const groups = new Map();
  const ensure = (key, customerId) => {
    let g = groups.get(key);
    if (!g) {
      g = { triggers: [], touches: [], customerId: customerId ?? null };
      groups.set(key, g);
    } else if (g.customerId == null && customerId != null) g.customerId = customerId;
    return g;
  };

  const touchTimes = new Map();
  const callTimes = new Map();
  const noteTime = (map, key, t) => {
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(t);
  };

  for (const call of calls ?? []) {
    const t = CALL.receivedAt(call);
    if (t == null) continue;
    const ident = callIdentity(call);
    if (!ident) continue;
    noteTime(callTimes, ident.key, t);
    const inboundMiss = callDirection(call) === 'in' && CALL.type(call) === CALL_TYPE.ABANDONED;
    if (inboundMiss) {
      ensure(ident.key, ident.customerId).triggers.push({
        t, kind: 'missed', id: positiveId(call.id) ?? 0,
      });
    }
    const inbound = inboundLeadTouch(call, rules);
    const directOut = outboundDirectLead(call);
    const outbound = directOut || outboundLeadTouch(call, rules);
    if (!inbound && !outbound) continue;
    const touch = {
      t,
      dir: inbound ? 'in' : 'out',
      kind: inbound ? 'in' : 'out',
      /* Booked/Unbooked, and an inbound call a person actually took,
         start a lead with no trigger. Other outbound calls only attach
         to one. An inbound lead still dates back to a trigger in the
         lookback, because that check comes first. */
      startsAlone: Boolean(inbound || directOut),
      agentId: positiveId(inbound ? (volumeAgentId(call) ?? callAgentId(call)) : callAgentId(call)),
      customerId: ident.customerId,
      call,
      id: positiveId(call.id) ?? 0,
    };
    ensure(ident.key, ident.customerId).touches.push(touch);
    noteTime(touchTimes, ident.key, t);
  }

  const bookingEvents = [];
  for (const booking of bookings) {
    const t = timeOf(booking?.createdOn);
    if (t == null) continue;
    const ident = bookingIdentity(booking);
    const id = positiveId(booking?.id) ?? 0;
    bookingEvents.push({
      t,
      key: ident.key,
      linked: ident.linked,
      id,
      source: booking?.source ?? booking?.bookingProviderName ?? '',
    });
    ensure(ident.key, ident.customerId).triggers.push({ t, kind: 'booking', id });
  }

  for (const lead of crmLeads) {
    const t = timeOf(lead?.createdOn);
    if (t == null) continue;
    const ident = leadIdentity(lead);
    ensure(ident.key, ident.customerId).triggers.push({
      t, kind: 'lead', id: positiveId(lead?.id) ?? 0,
    });
  }

  const jobsByCustomer = new Map();
  for (const job of jobs ?? []) {
    const cust = custId(job?.customerId);
    const t = timeOf(job?.createdOn);
    if (cust == null || t == null) continue;
    if (!jobsByCustomer.has(cust)) jobsByCustomer.set(cust, []);
    jobsByCustomer.get(cust).push(job);
  }
  const estimatesByCustomer = new Map();
  for (const est of estimates) {
    const cust = custId(est?.customerId);
    if (cust == null) continue;
    if (!estimatesByCustomer.has(cust)) estimatesByCustomer.set(cust, []);
    estimatesByCustomer.get(cust).push(est);
  }

  const blockedAt = (customerId, moment) => {
    if (customerId == null) return null;
    for (const job of jobsByCustomer.get(customerId) ?? []) {
      if (jobBlocks(job, moment)) return 'job';
    }
    for (const est of estimatesByCustomer.get(customerId) ?? []) {
      if (estimateBlocks(est, moment)) return 'estimate';
    }
    return null;
  };

  const exclusions = { openJob: 0, openEstimate: 0 };
  const episodes = [];

  for (const [key, group] of groups) {
    group.triggers.sort((a, b) => a.t - b.t || a.id - b.id);
    group.touches.sort((a, b) => a.t - b.t || a.id - b.id);
    let current = null;
    for (const touch of group.touches) {
      if (current && touch.t > current.firstAt + LEAD_WINDOW_MS) current = null;
      if (current) {
        current.calls.push(touch.call);
        current.touches.push(touch);
        if (current.customerId == null && touch.customerId != null) current.customerId = touch.customerId;
        continue;
      }
      const block = blockedAt(group.customerId ?? touch.customerId, touch.t);
      if (block) {
        if (block === 'job') exclusions.openJob++;
        else exclusions.openEstimate++;
        continue;
      }
      const from = touch.t - rules.lookbackMs;
      let trigger = null;
      for (const tr of group.triggers) {
        if (tr.used || tr.t < from || tr.t > touch.t) continue;
        trigger = tr;
        break;
      }
      let start = null;
      if (trigger) start = trigger.t;
      else if (touch.startsAlone) start = touch.t;
      else if (rules.countUntriggeredOutbound) start = touch.t;
      if (start == null) continue;
      const end = start + LEAD_WINDOW_MS;
      for (const tr of group.triggers) {
        if (tr.t >= start && tr.t <= end) tr.used = true;
      }
      current = {
        key,
        firstAt: start,
        calls: [touch.call],
        touches: [touch],
        channel: touch.dir,
        firstTouchOwnerId: touch.agentId,
        ownerId: touch.agentId,
        customerId: group.customerId ?? touch.customerId ?? (key.startsWith('c:') ? positiveId(key.slice(2)) : null),
      };
      episodes.push(current);
    }
  }

  /* A qualifying work job with no open lead starts a converted lead.
     Follow-on work is excluded when an open job or estimate existed
     before that local day. Same-day estimates, including one sold that
     day, do not count as prior. */
  const workJobs = [];
  for (const job of jobs ?? []) {
    if (isCancelled(job) || leadJobKind(job) !== 'work') continue;
    const cust = custId(job?.customerId);
    const t = timeOf(job?.createdOn);
    if (cust == null || t == null) continue;
    workJobs.push({ job, cust, t, id: positiveId(job.id) ?? 0 });
  }
  workJobs.sort((a, b) => a.t - b.t || a.id - b.id);
  const openLeadAt = (customerId, t) => episodes.some((ep) => (
    ep.customerId === customerId
    && t >= ep.firstAt - JOB_GRACE_MS
    && t <= ep.firstAt + LEAD_WINDOW_MS
  ));
  const blockedBeforeDay = (customerId, moment) => {
    const startOfDay = localDayStart(0, new Date(moment)).getTime();
    for (const job of jobsByCustomer.get(customerId) ?? []) {
      if (jobBlocks(job, startOfDay)) return 'job';
    }
    for (const est of estimatesByCustomer.get(customerId) ?? []) {
      if (estimateBlocks(est, startOfDay)) return 'estimate';
    }
    return null;
  };
  const jobLeadStart = (customerId, jobTime) => {
    const day = localDayKey(new Date(jobTime));
    let start = jobTime;
    let channel = 'in';
    let firstCallAt = null;
    for (const call of calls ?? []) {
      const ident = callIdentity(call);
      if (ident?.customerId !== customerId) continue;
      const ct = CALL.receivedAt(call);
      if (ct == null || localDayKey(new Date(ct)) !== day) continue;
      if (ct < start) start = ct;
      if (firstCallAt == null || ct < firstCallAt) {
        firstCallAt = ct;
        channel = callDirection(call) === 'out' ? 'out' : 'in';
      }
    }
    for (const est of estimatesByCustomer.get(customerId) ?? []) {
      const et = timeOf(est?.createdOn);
      if (et == null || localDayKey(new Date(et)) !== day) continue;
      if (et < start) start = et;
    }
    return { start, channel };
  };
  for (const { job, cust, t } of workJobs) {
    if (openLeadAt(cust, t)) continue;
    const block = blockedBeforeDay(cust, t);
    if (block) {
      if (block === 'job') exclusions.openJob++;
      else exclusions.openEstimate++;
      continue;
    }
    const { start, channel } = jobLeadStart(cust, t);
    const ownerId = positiveId(job.createdById);
    episodes.push({
      key: `c:${cust}`,
      firstAt: start,
      calls: [],
      touches: [],
      channel,
      firstTouchOwnerId: ownerId,
      ownerId,
      customerId: cust,
    });
  }

  /* A call lead and a job lead for the same customer inside one 30-day
     window are one lead. Keep the earlier start. */
  episodes.sort((a, b) => a.firstAt - b.firstAt || String(a.key).localeCompare(String(b.key)));
  const merged = [];
  for (const ep of episodes) {
    const prev = [...merged].reverse().find((other) => (
      ep.customerId != null
      && other.customerId === ep.customerId
      && ep.firstAt <= other.firstAt + LEAD_WINDOW_MS
      && other.firstAt <= ep.firstAt + LEAD_WINDOW_MS
    ));
    if (!prev) {
      merged.push(ep);
      continue;
    }
    if (ep.firstAt < prev.firstAt) {
      prev.firstAt = ep.firstAt;
      prev.channel = ep.channel;
      prev.firstTouchOwnerId = ep.firstTouchOwnerId;
    }
    prev.calls.push(...ep.calls);
    prev.touches.push(...ep.touches);
  }
  episodes.length = 0;
  episodes.push(...merged);

  for (const ep of episodes) {
    const custJobs = ep.customerId != null ? (jobsByCustomer.get(ep.customerId) ?? []) : [];
    const windowStart = ep.firstAt - JOB_GRACE_MS;
    const windowEnd = ep.firstAt + LEAD_WINDOW_MS;
    const inWindow = [];
    for (const job of custJobs) {
      if (isCancelled(job)) continue;
      const t = timeOf(job.createdOn);
      if (t == null || t < windowStart || t > windowEnd) continue;
      inWindow.push({
        t,
        id: positiveId(job.id) ?? 0,
        createdById: positiveId(job.createdById),
        kind: leadJobKind(job),
      });
    }
    inWindow.sort((a, b) => a.t - b.t || a.id - b.id);
    const work = inWindow.filter((j) => j.kind === 'work');
    const estimateJobs = inWindow.filter((j) => j.kind === 'estimate');
    ep.bookedByJob = work.length > 0;
    /* Disposition is not a conversion. A Booked call whose only job was
       canceled, or that never produced a job, stays open. */
    ep.booked = ep.bookedByJob;
    ep.convertedAt = work[0]?.t ?? null;
    ep.convertedById = work[0]?.createdById ?? null;
    ep.estimateOnly = !ep.booked && estimateJobs.length > 0;
    if (rules.owner === 'closer') {
      const source = work[0] || (ep.estimateOnly ? estimateJobs[0] : null);
      if (source?.createdById != null) ep.ownerId = source.createdById;
    }
    ep.bookedForOthers = work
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

  episodes.sort((a, b) => a.firstAt - b.firstAt || String(a.key).localeCompare(String(b.key)));
  return { episodes, touchTimes, callTimes, bookingEvents, exclusions };
}

/**
 * @returns episodes sorted by start. Each has ownerId, channel, customerId,
 *   booked, estimateOnly, noCustomer, inDenominator, pending, firstAt, calls.
 */
export function buildEpisodes(calls, jobs, now = Date.now(), extras = {}) {
  return buildLeadModel(calls, jobs, now, extras).episodes;
}

/**
 * Bookings in [trailStart, trailEnd) whose customer had no CSR follow-up
 * from `pre` days before the booking through the trigger lookback after it.
 * One customer counts once. A booking with no phone and no customer is
 * `unlinked` and is not part of `count`.
 */
export function unworkedOnlineLeads(bookingEvents, touchTimes, trailStart, trailEnd, rules = leadRules()) {
  const keys = new Set();
  const bySource = new Map();
  let unlinked = 0;
  for (const booking of bookingEvents ?? []) {
    if (booking.t < trailStart || booking.t >= trailEnd) continue;
    if (!booking.linked) {
      unlinked++;
      continue;
    }
    const times = touchTimes?.get?.(booking.key) ?? [];
    const followed = times.some((t) => t >= booking.t - rules.preMs && t <= booking.t + rules.lookbackMs);
    if (followed || keys.has(booking.key)) continue;
    keys.add(booking.key);
    const source = booking.source || '(none)';
    bySource.set(source, (bySource.get(source) || 0) + 1);
  }
  return { count: keys.size, unlinked, bySource };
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
    leadsIn: 0,
    leadsOut: 0,
    bookedLeads: 0,
    unbooked: 0,
    notLead: 0,
    rateLeads: 0,
    rateBooked: 0,
    trailLeads: 0,
    trailLeadsIn: 0,
    trailLeadsOut: 0,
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
 * team + coordinators + other staff + broadly + unattributed + missed =
 * every in-hours inbound row.
 *
 * Team is the CSR roster, including anyone CSR_HIDE_EMPLOYEE_IDS hides
 * from the people grid. Coordinators and other staff are the two rollup
 * rows. Broadly is a forward nobody here took. Unattributed is what
 * remains: a call with nobody to credit, or an extension-to-extension
 * call. The people column is the whole local day, so after hours it can
 * run ahead of these in-hours figures.
 */
export function splitInboundHours(calls, {
  csrIds = null,
  hideIds = null,
  coordinatorIds = null,
  otherStaffIds = null,
} = {}) {
  const want = (csrIds ?? cfg.rules.csrEmployeeIds).map(numId).filter((id) => id != null);
  const coordinatorsSet = new Set(coordinatorMemberIds(coordinatorIds, want));
  const staffSet = new Set(otherStaffMemberIds(otherStaffIds, want, coordinatorIds));
  const onTeam = (id) => {
    if (id == null) return false;
    if (coordinatorsSet.has(id) || staffSet.has(id)) return false;
    if (want.length && !want.includes(id)) return false;
    return true;
  };

  let total = 0;
  let teamAnswered = 0;
  let coordinators = 0;
  let otherStaff = 0;
  let broadly = 0;
  let unattributed = 0;
  let missed = 0;
  for (const call of calls ?? []) {
    if (!isInbound(call) || !inBusinessHours(call)) continue;
    total++;
    if (isMissed(call)) {
      missed++;
      continue;
    }
    if (call?._rc?.broadly) {
      broadly++;
      continue;
    }
    const id = isAnswered(call) && farPartyExternal(call) ? volumeAgentId(call) : null;
    if (onTeam(id)) teamAnswered++;
    else if (id != null && coordinatorsSet.has(id)) coordinators++;
    else if (id != null && staffSet.has(id)) otherStaff++;
    else unattributed++;
  }
  return { total, teamAnswered, coordinators, otherStaff, broadly, unattributed, missed };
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
 * (that row is the CSR subtotal). Company jobs booked, net, and the ticker
 * count every non-canceled job created today, including those two rows.
 * Each list is one combined row. Inbound still comes from the same talker credit.
 */
export function buildPeopleRows({
  employees = new Map(),
  dayEpisodes = [],
  trailingEpisodes = [],
  bookedTodayEpisodes = [],
  notLeadByEmployee = new Map(),
  inboundByEmployee = new Map(),
  outboundByEmployee = new Map(),
  jobs = [],
  csrIds = null,
  hideIds = null,
  coordinatorIds = null,
  otherStaffIds = null,
  leadsReady = true,
  unworkedElectronic = null,
  exclusions = null,
  dayStart = null,
  dayEnd = null,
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
    const addChannel = (row, ep, which) => {
      const out = ep.channel === 'out';
      if (which === 'day') {
        if (out) row.leadsOut++;
        else row.leadsIn++;
      } else if (out) row.trailLeadsOut++;
      else row.trailLeadsIn++;
    };
    for (const ep of dayEpisodes) {
      const row = ensure(ep.ownerId);
      if (!row) continue;
      row.leads++;
      addChannel(row, ep, 'day');
      if (ep.inDenominator) row.rateLeads++;
    }
    for (const ep of bookedTodayEpisodes) {
      const row = ensure(ep.convertedById ?? ep.ownerId);
      if (!row) continue;
      row.bookedLeads++;
      row.rateBooked++;
    }
    for (const ep of dayEpisodes) {
      const convertedToday = ep.convertedAt != null
        && (dayStart == null || ep.convertedAt >= dayStart)
        && (dayEnd == null || ep.convertedAt < dayEnd);
      if (convertedToday) continue;
      const row = ensure(ep.ownerId);
      if (!row) continue;
      row.unbooked++;
    }
    for (const ep of trailingEpisodes) {
      const row = ensure(ep.ownerId);
      if (!row) continue;
      if (!ep.inDenominator) continue;
      row.trailLeads++;
      addChannel(row, ep, 'trail');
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
      leadsIn: leadsReady ? r.leadsIn : null,
      leadsOut: leadsReady ? r.leadsOut : null,
      bookedLeads: leadsReady ? r.bookedLeads : null,
      unbooked: leadsReady ? r.unbooked : null,
      notLead: r.notLead,
      closingPct: leadsReady ? pctRounded(r.rateBooked, r.rateLeads || r.rateBooked) : null,
      trailPct: leadsReady ? pctRounded(r.trailBooked, r.trailLeads) : null,
      trailBooked: leadsReady ? r.trailBooked : null,
      trailLeads: leadsReady ? r.trailLeads : null,
      trailLeadsIn: leadsReady ? r.trailLeadsIn : null,
      trailLeadsOut: leadsReady ? r.trailLeadsOut : null,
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
    leads: 0, leadsIn: 0, leadsOut: 0,
    bookedLeads: 0, unbooked: 0, notLead: 0, booked: 0, est: 0,
    rateLeads: 0, rateBooked: 0, trailLeads: 0, trailLeadsIn: 0, trailLeadsOut: 0, trailBooked: 0,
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
    team.leadsIn += r.leadsIn || 0;
    team.leadsOut += r.leadsOut || 0;
    team.bookedLeads += r.bookedLeads || 0;
    team.unbooked += r.unbooked || 0;
    team.rateLeads += r.rateLeads || 0;
    team.rateBooked += r.rateBooked || 0;
    team.trailLeads += r.trailLeads || 0;
    team.trailLeadsIn += r.trailLeadsIn || 0;
    team.trailLeadsOut += r.trailLeadsOut || 0;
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
      leadsIn: leadsReady ? team.leadsIn : null,
      leadsOut: leadsReady ? team.leadsOut : null,
      bookedLeads: leadsReady ? team.bookedLeads : null,
      unbooked: leadsReady ? team.unbooked : null,
      notLead: team.notLead,
      booked: team.booked,
      est: team.est,
      closingPct: leadsReady ? pctRounded(team.rateBooked, team.rateLeads || team.rateBooked) : null,
      trailPct: leadsReady ? pctRounded(team.trailBooked, team.trailLeads) : null,
      trailBooked: leadsReady ? team.trailBooked : null,
      trailLeads: leadsReady ? team.trailLeads : null,
      trailLeadsIn: leadsReady ? team.trailLeadsIn : null,
      trailLeadsOut: leadsReady ? team.trailLeadsOut : null,
      estimateBooked: leadsReady ? team.estimateBooked : null,
      noCustomer: leadsReady ? team.noCustomer : null,
      unworkedElectronic: leadsReady ? unworkedElectronic : null,
    },
    unworkedElectronic: leadsReady ? unworkedElectronic : null,
    exclusions: leadsReady ? exclusions : null,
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
  bookings = [],
  crmLeads = [],
  estimates = [],
  bookingPhones = null,
  customerPhones = null,
  customers = null,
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
  let bookedTodayEpisodes = [];
  let unworkedElectronic = null;
  let exclusions = null;
  if (leadsReady) {
    const model = buildLeadModel(calls, jobs, now, {
      bookings, crmLeads, estimates, bookingPhones, customerPhones, customers,
    });
    const episodes = model.episodes;
    dayEpisodes = episodes.filter((ep) => ep.firstAt >= dayStart && ep.firstAt < dayEnd);
    trailingEpisodes = episodes.filter((ep) => ep.firstAt >= trailStart && ep.firstAt < trailEnd);
    bookedTodayEpisodes = episodes.filter((ep) => (
      ep.convertedAt != null && ep.convertedAt >= dayStart && ep.convertedAt < dayEnd
    ));
    const unworked = unworkedOnlineLeads(model.bookingEvents, model.touchTimes, trailStart, trailEnd);
    unworkedElectronic = unworked.count;
    exclusions = { ...model.exclusions, unlinkedBookings: unworked.unlinked, unworkedBySource: unworked.bySource };
  }

  return buildPeopleRows({
    employees,
    dayEpisodes,
    trailingEpisodes,
    bookedTodayEpisodes,
    notLeadByEmployee,
    inboundByEmployee: volume.inbound,
    outboundByEmployee: volume.outbound,
    jobs: dayJobs,
    csrIds,
    hideIds,
    coordinatorIds,
    otherStaffIds,
    leadsReady,
    unworkedElectronic,
    exclusions,
    dayStart,
    dayEnd,
  });
}

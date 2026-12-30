import assert from 'node:assert/strict';
import test from 'node:test';
import { cfg } from '../src/config.js';
import {
  LEAD_WINDOW_MS,
  JOB_GRACE_MS,
  buildEpisodes,
  mergeFresh,
  peopleForWindow,
  unworkedOnlineLeads,
  buildLeadModel,
} from '../src/domain/leads.js';
import { bookingIdsNeedingContacts, customerIdsNeedingContacts } from '../src/poll/index.js';

const HOUR = 3600_000;
const DAY = 86400000;
const T0 = Date.parse('2026-11-12T15:00:00.000Z');

let seq = 1;
function call({
  type, at, agent, customer, from, to, direction = 'Inbound', outbound = false, id,
  duration = '00:03:00', reason = null,
}) {
  const leadCall = {
    direction: outbound ? 'Outbound' : direction,
    callType: type,
    receivedOn: new Date(at).toISOString(),
    duration,
    from: from ?? null,
    to: to ?? null,
  };
  if (reason) leadCall.reason = { id: 1, name: reason };
  if (customer != null) leadCall.customer = { id: customer };
  if (outbound) leadCall.createdBy = agent != null ? { id: agent } : null;
  else if (agent != null) leadCall.agent = { id: agent, name: 'Agent' };
  return { id: id ?? seq++, leadCall };
}

function job({
  at, by, customer, typeId = 1, status = 'Scheduled', id,
  noCharge = false, recallForId = null, completedOn = null,
}) {
  return {
    id: id ?? seq++,
    createdOn: new Date(at).toISOString(),
    createdById: by,
    customerId: customer,
    jobTypeId: typeId,
    jobStatus: status,
    noCharge,
    recallForId,
    completedOn: completedOn == null ? null : new Date(completedOn).toISOString(),
  };
}

function booking({ at, id, source = 'Angi', customer = null }) {
  return {
    id: id ?? seq++,
    createdOn: new Date(at).toISOString(),
    source,
    customerId: customer,
  };
}

function crmLead({ at, id, customer = null, bookingId = null, callId = null }) {
  return {
    id: id ?? seq++,
    createdOn: new Date(at).toISOString(),
    customerId: customer,
    bookingId,
    callId,
    status: 'Open',
  };
}

function estimate({ at, customer, status = 'Open', soldAt = null, id }) {
  return {
    id: id ?? seq++,
    customerId: customer,
    createdOn: new Date(at).toISOString(),
    status: { name: status, value: 0 },
    soldOn: soldAt == null ? null : new Date(soldAt).toISOString(),
  };
}

const employees = new Map([
  [1, { id: 1, name: 'Jordan Hale' }],
  [2, { id: 2, name: 'Riley Chen' }],
  [3, { id: 3, name: 'Casey Morgan' }],
]);

function people(opts) {
  return peopleForWindow({
    employees,
    dayStart: T0 - 6 * HOUR,
    dayEnd: T0 + 6 * HOUR,
    trailStart: T0 - 29 * DAY,
    trailEnd: T0 + 6 * HOUR,
    now: T0 + HOUR,
    leadsReady: true,
    csrIds: [],
    calls: [],
    jobs: [],
    ...opts,
  });
}

test('one lead per customer within 30 days, inbound and outbound', () => {
  const episodes = buildEpisodes([
    call({ type: 'Unbooked', at: T0, agent: 1, customer: 10, from: '8045550100' }),
    call({ type: 'Unbooked', at: T0 + 2 * DAY, agent: 3, customer: 10, outbound: true, to: '8045550100' }),
    call({ type: 'Booked', at: T0 + 5 * DAY, agent: 3, customer: 10, from: '8045550100' }),
  ], [
    job({ at: T0 + 5 * DAY, by: 3, customer: 10 }),
  ], T0 + 6 * DAY);
  assert.equal(episodes.length, 1);
  assert.equal(episodes[0].firstTouchOwnerId, 1);
  assert.equal(episodes[0].channel, 'in');
  /* The converting job was typed by agent 3, so the booker owns the lead. */
  assert.equal(episodes[0].ownerId, 3);
  assert.equal(episodes[0].booked, true);
  assert.equal(episodes[0].calls.length, 3);
});

test('a call after 30 days starts a new episode; the boundary call stays in the first', () => {
  const first = call({ type: 'Unbooked', at: T0, agent: 1, customer: 10, from: '8045550101' });
  const onBoundary = call({ type: 'Unbooked', at: T0 + LEAD_WINDOW_MS, agent: 2, customer: 10, from: '8045550101' });
  const joined = buildEpisodes([first, onBoundary], [], T0 + LEAD_WINDOW_MS);
  assert.equal(joined.length, 1);

  const after = call({ type: 'Booked', at: T0 + LEAD_WINDOW_MS + 1, agent: 2, customer: 10, from: '8045550101' });
  const split = buildEpisodes([first, after], [
    job({ at: T0 + LEAD_WINDOW_MS + 1, by: 2, customer: 10 }),
  ], T0 + LEAD_WINDOW_MS + DAY);
  assert.equal(split.length, 2);
  assert.equal(split[0].ownerId, 1);
  assert.equal(split[0].booked, false);
  assert.equal(split[1].ownerId, 2);
  assert.equal(split[1].booked, true);
});

test('NotLead and Excused are not leads; NotLead is a call count', () => {
  const { rows } = people({
    calls: [
      call({ type: 'NotLead', at: T0, agent: 1, from: '8045550102' }),
      call({ type: 'NotLead', at: T0 + 1000, agent: 1, from: '8045550103' }),
      call({ type: 'Excused', at: T0, agent: 1, customer: 11, from: '8045550104' }),
      call({ type: 'Unbooked', at: T0, agent: 1, customer: 12, from: '8045550105' }),
    ],
  });
  const jordan = rows.find((r) => r.n === 'Jordan Hale');
  assert.equal(jordan.leads, 1);
  assert.equal(jordan.notLead, 2);
  assert.equal(jordan.unbooked, 1);
});

test('a Booked call does not convert a lead; a real job in the window does', () => {
  const byCall = buildEpisodes([
    call({ type: 'Booked', at: T0, agent: 1, customer: 20, from: '8045550200' }),
  ], [], T0);
  assert.equal(byCall[0].booked, false);
  assert.equal(byCall[0].estimateOnly, false);

  const byJob = buildEpisodes([
    call({ type: 'Unbooked', at: T0, agent: 1, customer: 21, from: '8045550201' }),
  ], [
    job({ at: T0 + 3 * DAY, by: 3, customer: 21 }),
  ], T0 + 3 * DAY);
  assert.equal(byJob[0].booked, true);
  assert.equal(byJob[0].ownerId, 3);
  assert.equal(byJob[0].firstTouchOwnerId, 1);
  assert.deepEqual(byJob[0].bookedForOthers, []);

  const cancelled = buildEpisodes([
    call({ type: 'Unbooked', at: T0, agent: 1, customer: 22, from: '8045550202' }),
  ], [
    job({ at: T0 + HOUR, by: 1, customer: 22, status: 'Canceled' }),
  ], T0 + HOUR);
  assert.equal(cancelled[0].booked, false);

  const early = buildEpisodes([
    call({ type: 'Unbooked', at: T0, agent: 1, customer: 23, from: '8045550203' }),
  ], [
    job({ at: T0 - JOB_GRACE_MS, by: 1, customer: 23 }),
  ], T0);
  assert.equal(early[0].booked, true);

  const tooEarly = buildEpisodes([
    call({ type: 'Unbooked', at: T0, agent: 1, customer: 24, from: '8045550204' }),
  ], [
    job({ at: T0 - JOB_GRACE_MS - 1, by: 1, customer: 24, completedOn: T0 - JOB_GRACE_MS, status: 'Completed' }),
  ], T0);
  /* The earlier job is outside the call's grace, and it starts its own
     converted lead. The later call joins that lead. */
  assert.equal(tooEarly.length, 1);
  assert.equal(tooEarly[0].booked, true);

  const onTheDay = buildEpisodes([
    call({ type: 'Unbooked', at: T0, agent: 1, customer: 25, from: '8045550205' }),
  ], [
    job({ at: T0 + LEAD_WINDOW_MS, by: 1, customer: 25 }),
  ], T0 + LEAD_WINDOW_MS);
  assert.equal(onTheDay[0].booked, true);
});

test('closing % keeps every lead in the rate, including no-customer leads', () => {
  const pending = people({
    now: T0 + DAY,
    calls: [call({ type: 'Unbooked', at: T0, agent: 1, customer: 30, from: '8045550300' })],
  });
  assert.equal(pending.rows[0].closingPct, 0);
  assert.equal(pending.rows[0].leads, 1);

  const lost = people({
    now: T0 + LEAD_WINDOW_MS + DAY,
    calls: [call({ type: 'Unbooked', at: T0, agent: 1, customer: 31, from: '8045550301' })],
  });
  assert.equal(lost.rows[0].closingPct, 0);
  assert.equal(lost.rows[0].unbooked, 1);

  const noCustomer = people({
    now: T0 + LEAD_WINDOW_MS + DAY,
    calls: [call({ type: 'Unbooked', at: T0, agent: 1, from: '8045550302' })],
  });
  assert.equal(noCustomer.rows[0].leads, 1);
  assert.equal(noCustomer.rows[0].bookedLeads, 0);
  assert.equal(noCustomer.rows[0].closingPct, 0);
  assert.equal(noCustomer.rows[0].noCustomer, 1);
  assert.equal(noCustomer.rows[0].trailLeads, 1);

  const bookedAnyway = people({
    now: T0 + LEAD_WINDOW_MS + DAY,
    calls: [call({ type: 'Booked', at: T0, agent: 1, from: '8045550303' })],
  });
  assert.equal(bookedAnyway.rows[0].bookedLeads, 0);
  assert.equal(bookedAnyway.rows[0].closingPct, 0);
  assert.equal(bookedAnyway.rows[0].noCustomer, 1);

  const mixed = people({
    now: T0 + LEAD_WINDOW_MS + DAY,
    calls: [
      call({ type: 'Booked', at: T0, agent: 1, customer: 32, from: '8045550304' }),
      call({ type: 'Unbooked', at: T0 + 1000, agent: 1, from: '8045550305' }),
    ],
    jobs: [job({ at: T0, by: 1, customer: 32 })],
  });
  assert.equal(mixed.rows[0].leads, 2);
  assert.equal(mixed.rows[0].bookedLeads, 1);
  assert.equal(mixed.rows[0].closingPct, 50);
  assert.equal(mixed.rows[0].unbooked, 1);
  assert.equal(mixed.rows[0].noCustomer, 1);
});

test('same phone with no customer is one lead; a later customer id joins it', () => {
  const phoneOnly = buildEpisodes([
    call({ type: 'Unbooked', at: T0, agent: 1, from: '+1 (804) 555-0400' }),
    call({ type: 'Unbooked', at: T0 + DAY, agent: 1, from: '8045550400' }),
  ], [], T0 + DAY);
  assert.equal(phoneOnly.length, 1);

  const linked = buildEpisodes([
    call({ type: 'Unbooked', at: T0, agent: 2, from: '8045550401' }),
    call({ type: 'Unbooked', at: T0 + HOUR, agent: 2, customer: 40, from: '804-555-0401' }),
  ], [
    job({ at: T0 + 2 * HOUR, by: 2, customer: 40 }),
  ], T0 + 2 * HOUR);
  assert.equal(linked.length, 1);
  assert.equal(linked[0].booked, true);
  assert.equal(linked[0].customerId, 40);

  const different = buildEpisodes([
    call({ type: 'Unbooked', at: T0, agent: 1, customer: 41, from: '8045550402' }),
    call({ type: 'Unbooked', at: T0, agent: 1, customer: 42, from: '8045550403' }),
  ], [], T0);
  assert.equal(different.length, 2);
});

test('jobs booked follow createdById, not the lead owner, and estimates are flagged', () => {
  cfg.rules.estimateJobTypeIds = [9];
  const { rows, team } = people({
    calls: [
      call({ type: 'Unbooked', at: T0, agent: 2, customer: 50, from: '8045550500' }),
    ],
    jobs: [
      job({ at: T0, by: 3, customer: 50, typeId: 1 }),
      job({ at: T0 + 1000, by: 3, customer: 50, typeId: 9 }),
      job({ at: T0 + 2000, by: 3, customer: 51, status: 'Canceled' }),
    ],
  });
  const riley = rows.find((r) => r.n === 'Riley Chen');
  const casey = rows.find((r) => r.n === 'Casey Morgan');
  /* Riley took the call. Casey typed the work job, so Casey owns the lead.
     Jobs booked is still every job Casey created, which is not the lead count. */
  assert.equal(riley.leads, 0);
  assert.equal(riley.bookedLeads, 0);
  assert.equal(riley.booked, 0);
  assert.equal(casey.leads, 1);
  assert.equal(casey.bookedLeads, 1);
  assert.equal(casey.booked, 2);
  assert.equal(casey.est, 1);
  assert.equal(team.booked, 2);
  assert.equal(team.est, 1);
  assert.equal(team.bookedLeads, 1);
});

test('one lead can book two jobs, and the team rate is pooled', () => {
  const { rows, team } = people({
    now: T0 + HOUR,
    calls: [
      call({ type: 'Booked', at: T0, agent: 1, customer: 60, from: '8045550600' }),
      call({ type: 'Booked', at: T0 + 1000, agent: 1, customer: 60, from: '8045550600' }),
      ...Array.from({ length: 9 }, (_, i) => call({
        type: 'Booked', at: T0 + 2000 + i, agent: 1, customer: 70 + i, from: `80455507${String(i).padStart(2, '0')}`,
      })),
      call({ type: 'Unbooked', at: T0 + 5000, agent: 3, customer: 90, from: '8045550900' }),
    ],
    jobs: [
      job({ at: T0, by: 1, customer: 60 }),
      job({ at: T0 + 1000, by: 1, customer: 60 }),
      /* Outside today's jobs column, still inside the 30-day conversion window. */
      ...Array.from({ length: 9 }, (_, i) => job({
        at: T0 + 7 * HOUR, by: 1, customer: 70 + i,
      })),
    ],
  });
  const jordan = rows.find((r) => r.n === 'Jordan Hale');
  assert.equal(jordan.leads, 10);
  /* Nine of those jobs land after today's window, so Booked counts only
     the job created today. The 30-day rate still sees all ten. */
  assert.equal(jordan.bookedLeads, 1);
  assert.equal(jordan.booked, 2);
  assert.equal(jordan.closingPct, 10);
  const casey = rows.find((r) => r.n === 'Casey Morgan');
  assert.equal(casey.closingPct, 0);
  assert.equal(team.leads, 11);
  assert.equal(team.bookedLeads, 1);
  assert.equal(team.closingPct, 9);
  assert.notEqual(team.closingPct, Math.round((100 + 0) / 2));
});

test('rows stay alphabetical and a pinned roster hides everyone else', () => {
  const open = people({
    calls: [
      call({ type: 'Unbooked', at: T0, agent: 1, customer: 1, from: '8045550001' }),
      call({ type: 'Unbooked', at: T0, agent: 3, customer: 2, from: '8045550002' }),
    ],
  });
  assert.deepEqual(open.rows.map((r) => r.n), ['Casey Morgan', 'Jordan Hale']);
  assert.equal(open.rows[0].i, 'CM');

  const pinned = people({
    csrIds: [1],
    calls: [
      call({ type: 'Unbooked', at: T0, agent: 1, customer: 1, from: '8045550003' }),
      call({ type: 'Unbooked', at: T0, agent: 3, customer: 2, from: '8045550004' }),
    ],
    jobs: [job({ at: T0, by: 3, customer: 2 })],
  });
  assert.deepEqual(pinned.rows.map((r) => r.n), ['Jordan Hale']);
  assert.equal(pinned.team.leads, 1);
  assert.equal(pinned.team.booked, 0);
});

test('trailing 30-day rate includes older episodes; today does not', () => {
  const { rows } = people({
    calls: [
      call({ type: 'Booked', at: T0 - 10 * DAY, agent: 1, customer: 80, from: '8045550800' }),
      call({ type: 'Unbooked', at: T0, agent: 1, customer: 81, from: '8045550801' }),
    ],
    jobs: [job({ at: T0 - 10 * DAY + HOUR, by: 1, customer: 80 })],
  });
  const jordan = rows.find((r) => r.n === 'Jordan Hale');
  assert.equal(jordan.leads, 1);
  assert.equal(jordan.bookedLeads, 0);
  assert.equal(jordan.closingPct, 0);
  assert.equal(jordan.trailLeads, 2);
  assert.equal(jordan.trailBooked, 1);
  assert.equal(jordan.trailPct, 50);
});

test('lead columns stay blank until the 30-day corpus is ready; jobs still count', () => {
  const { rows, ready, team } = people({
    leadsReady: false,
    calls: [call({ type: 'NotLead', at: T0, agent: 1, from: '8045550009' })],
    jobs: [job({ at: T0, by: 1, customer: 1 })],
  });
  assert.equal(ready, false);
  assert.equal(rows[0].leads, null);
  assert.equal(rows[0].closingPct, null);
  assert.equal(rows[0].estimateBooked, null);
  assert.equal(rows[0].noCustomer, null);
  assert.equal(rows[0].booked, 1);
  assert.equal(rows[0].notLead, 1);
  assert.equal(team.leads, null);
  assert.equal(team.booked, 1);
  assert.equal(team.estimateBooked, null);
  assert.equal(team.noCustomer, null);
});

test('hidden employees are absent from the grid and still inside the team total', () => {
  cfg.rules.estimateJobTypeIds = [9];
  const calls = [
    call({ type: 'Booked', at: T0, agent: 1, customer: 101, from: '8045551101' }),
    call({ type: 'Booked', at: T0 + 1000, agent: 1, customer: 102, from: '8045551102' }),
    call({ type: 'Unbooked', at: T0, agent: 2, customer: 201, from: '8045552201' }),
    call({ type: 'NotLead', at: T0, agent: 2, from: '8045552202' }),
    call({ type: 'Unbooked', at: T0 - 10 * DAY, agent: 2, customer: 202, from: '8045552203' }),
    call({ type: 'Booked', at: T0, agent: 3, customer: 301, from: '8045553301' }),
  ];
  const jobs = [
    job({ at: T0, by: 1, customer: 101 }),
    job({ at: T0 + 500, by: 1, customer: 102 }),
    job({ at: T0, by: 2, customer: 299 }),
    job({ at: T0 + 1000, by: 2, customer: 298, typeId: 9 }),
    job({ at: T0, by: 3, customer: 301 }),
  ];
  const args = { calls, jobs, csrIds: [1, 2, 3] };
  const open = people({ ...args, hideIds: [] });
  const hidden = people({ ...args, hideIds: [2] });
  const hiddenAsString = people({ ...args, hideIds: ['2'] });

  assert.deepEqual(open.rows.map((r) => r.n), ['Casey Morgan', 'Jordan Hale', 'Riley Chen']);
  assert.deepEqual(hidden.rows.map((r) => r.n), ['Casey Morgan', 'Jordan Hale']);
  assert.deepEqual(hiddenAsString.rows.map((r) => r.n), hidden.rows.map((r) => r.n));
  assert.equal(hidden.rows.some((r) => r.n === 'Riley Chen'), false);

  assert.equal(hidden.team.booked, open.team.booked);
  assert.equal(hidden.team.leads, open.team.leads);
  assert.equal(hidden.team.bookedLeads, open.team.bookedLeads);
  assert.equal(hidden.team.closingPct, open.team.closingPct);
  assert.equal(hidden.team.est, open.team.est);
  assert.equal(hidden.team.notLead, open.team.notLead);
  assert.equal(hidden.team.trailPct, open.team.trailPct);
  assert.equal(hidden.team.trailBooked, open.team.trailBooked);
  assert.equal(hidden.team.trailLeads, open.team.trailLeads);

  assert.equal(hidden.team.booked, 5);
  assert.equal(hidden.rows.reduce((s, r) => s + r.booked, 0), 3);
  assert.equal(hidden.team.est, 1);
  assert.equal(hidden.rows.reduce((s, r) => s + r.est, 0), 0);
  assert.equal(hidden.team.leads, 5);
  assert.equal(hidden.rows.reduce((s, r) => s + r.leads, 0), 3);
  assert.equal(hidden.team.notLead, 1);
  assert.equal(hidden.rows.reduce((s, r) => s + r.notLead, 0), 0);
  // Riley's job with no call is a fifth lead, booked today. Visible rows alone would be 100.
  assert.equal(hidden.team.bookedLeads, 4);
  assert.equal(hidden.team.closingPct, 80);
  assert.equal(hidden.team.trailBooked, 4);
  assert.equal(hidden.team.trailLeads, 6);
  assert.equal(hidden.team.trailPct, 67);

  const unpinned = people({ calls, jobs, csrIds: [], hideIds: [2] });
  assert.deepEqual(unpinned.rows.map((r) => r.n), ['Casey Morgan', 'Jordan Hale']);
  assert.equal(unpinned.team.booked, hidden.team.booked);
  assert.equal(unpinned.team.leads, hidden.team.leads);
  assert.equal(unpinned.team.closingPct, hidden.team.closingPct);

  const pending = people({ ...args, hideIds: [2], leadsReady: false });
  assert.deepEqual(pending.rows.map((r) => r.n), ['Casey Morgan', 'Jordan Hale']);
  assert.equal(pending.team.booked, 5);
  assert.equal(pending.team.leads, null);
  assert.equal(pending.team.closingPct, null);
  assert.equal(pending.rows.reduce((s, r) => s + r.booked, 0), 3);
});

test('an empty hide list matches the full roster, totals and all', () => {
  assert.deepEqual(cfg.rules.csrHideEmployeeIds, []);
  cfg.rules.estimateJobTypeIds = [9];
  const args = {
    csrIds: [1, 2, 3],
    calls: [
      call({ type: 'Unbooked', at: T0, agent: 1, customer: 401, from: '8045554401' }),
      call({ type: 'Booked', at: T0, agent: 2, customer: 402, from: '8045554402' }),
      call({ type: 'Booked', at: T0 - 5 * DAY, agent: 2, customer: 403, from: '8045554403' }),
      call({ type: 'Booked', at: T0, agent: 3, customer: 404, from: '8045554404' }),
    ],
    jobs: [
      job({ at: T0, by: 2, customer: 402 }),
      job({ at: T0, by: 3, customer: 404, typeId: 9 }),
    ],
  };
  const empty = people({ ...args, hideIds: [] });
  const prev = cfg.rules.csrHideEmployeeIds;
  cfg.rules.csrHideEmployeeIds = [];
  let viaConfig;
  try {
    viaConfig = people(args);
  } finally {
    cfg.rules.csrHideEmployeeIds = prev;
  }
  assert.deepEqual(empty, viaConfig);
  assert.deepEqual(empty.rows.map((r) => r.n), ['Casey Morgan', 'Jordan Hale', 'Riley Chen']);
  assert.equal(empty.team.booked, empty.rows.reduce((s, r) => s + r.booked, 0));
  assert.equal(empty.team.leads, empty.rows.reduce((s, r) => s + r.leads, 0));
  assert.equal(empty.team.est, empty.rows.reduce((s, r) => s + r.est, 0));
  assert.equal(empty.team.bookedLeads, empty.rows.reduce((s, r) => s + r.bookedLeads, 0));
  assert.equal(empty.team.notLead, empty.rows.reduce((s, r) => s + r.notLead, 0));
  const rateBooked = empty.rows.reduce((s, r) => s + r.rateBooked, 0);
  const rateLeads = empty.rows.reduce((s, r) => s + r.rateLeads, 0);
  assert.equal(empty.team.closingPct, Math.round((rateBooked / rateLeads) * 100));
  const trailBooked = empty.rows.reduce((s, r) => s + r.trailBooked, 0);
  const trailLeads = empty.rows.reduce((s, r) => s + r.trailLeads, 0);
  assert.equal(empty.team.trailPct, Math.round((trailBooked / trailLeads) * 100));
});

test('a hidden id left off a pinned roster is not counted', () => {
  const calls = [
    call({ type: 'Unbooked', at: T0, agent: 1, customer: 501, from: '8045555501' }),
    call({ type: 'Booked', at: T0, agent: 2, customer: 502, from: '8045555502' }),
  ];
  const jobs = [
    job({ at: T0, by: 1, customer: 501 }),
    job({ at: T0, by: 2, customer: 502 }),
  ];
  const pinned = people({ csrIds: [1], hideIds: [], calls, jobs });
  const hiddenOutside = people({ csrIds: [1], hideIds: [2], calls, jobs });
  assert.deepEqual(hiddenOutside, pinned);
  assert.deepEqual(hiddenOutside.rows.map((r) => r.n), ['Jordan Hale']);
  assert.equal(hiddenOutside.team.leads, 1);
  assert.equal(hiddenOutside.team.booked, 1);
  assert.equal(hiddenOutside.team.bookedLeads, 1);
});

test('inbound is answered external calls; outbound is external calls placed', () => {
  const answeredNoDisp = call({ type: 'Abandoned', at: T0, agent: 1, from: '8045556001' });
  answeredNoDisp._rc = { answered: true, missed: false, broadly: false };
  const missed = call({ type: 'Abandoned', at: T0, from: '8045556002' });
  missed._rc = { answered: false, missed: true, broadly: false };
  const voicemail = call({ type: 'Abandoned', at: T0, from: '8045556003' });
  voicemail._rc = { answered: false, missed: true, broadly: false };
  const noAgent = call({ type: 'Booked', at: T0, from: '8045556004' });
  noAgent._rc = { answered: true, missed: false, broadly: false };
  const { rows, team } = people({
    csrIds: [1, 2, 3],
    calls: [
      call({ type: 'Booked', at: T0, agent: 1, customer: 601, from: '8045556101' }),
      call({ type: 'NotLead', at: T0 + 1000, agent: 1, from: '8045556102' }),
      answeredNoDisp,
      missed,
      voicemail,
      noAgent,
      call({ type: 'Unbooked', at: T0, agent: 1, from: '101' }),
      call({ type: 'Unbooked', at: T0 - 2 * DAY, agent: 1, customer: 609, from: '8045556109' }),
      call({ type: 'Unbooked', at: T0, agent: 2, customer: 602, outbound: true, to: '8045556202' }),
      call({ type: 'Excused', at: T0 + 2000, agent: 2, outbound: true, to: '8045556203' }),
      call({ type: 'Unbooked', at: T0, agent: 2, outbound: true, to: '101' }),
      call({ type: 'Unbooked', at: T0, agent: 2, outbound: true, from: '8045550000', to: '1002' }),
      call({ type: 'Booked', at: T0, agent: 3, customer: 603, from: '8045556303' }),
    ],
  });
  const jordan = rows.find((r) => r.n === 'Jordan Hale');
  const riley = rows.find((r) => r.n === 'Riley Chen');
  const casey = rows.find((r) => r.n === 'Casey Morgan');
  assert.equal(jordan.inbound, 3);
  assert.equal(jordan.outbound, 0);
  assert.equal(jordan.notLead, 1);
  assert.equal(riley.inbound, 0);
  assert.equal(riley.outbound, 2);
  assert.equal(casey.inbound, 1);
  assert.equal(casey.outbound, 0);
  assert.equal(team.inbound, 4);
  assert.equal(team.outbound, 2);
  assert.equal(team.inbound, rows.reduce((s, r) => s + r.inbound, 0));
  assert.equal(team.outbound, rows.reduce((s, r) => s + r.outbound, 0));
});

test('hidden CSRs stay in the inbound and outbound team totals', () => {
  const { rows, team } = people({
    csrIds: [1, 2],
    hideIds: [2],
    calls: [
      call({ type: 'Booked', at: T0, agent: 1, from: '8045557001' }),
      call({ type: 'Unbooked', at: T0, agent: 2, outbound: true, to: '8045557002' }),
    ],
  });
  assert.deepEqual(rows.map((r) => r.n), ['Jordan Hale']);
  assert.equal(rows[0].inbound, 1);
  assert.equal(rows[0].outbound, 0);
  assert.equal(team.inbound, 1);
  assert.equal(team.outbound, 1);
});

test('call counts still render before the 30-day lead corpus is ready', () => {
  const { rows, team } = people({
    leadsReady: false,
    calls: [
      call({ type: 'Booked', at: T0, agent: 1, from: '8045558001' }),
      call({ type: 'Unbooked', at: T0, agent: 1, outbound: true, to: '8045558002' }),
    ],
  });
  assert.equal(rows[0].leads, null);
  assert.equal(rows[0].inbound, 1);
  assert.equal(rows[0].outbound, 1);
  assert.equal(team.leads, null);
  assert.equal(team.inbound, 1);
  assert.equal(team.outbound, 1);
});

test('the people table shows inbound and outbound and hides not a lead', async () => {
  const { readFile } = await import('node:fs/promises');
  const html = await readFile(new URL('../public/board.html', import.meta.url), 'utf8');
  assert.match(html, />Inbound</);
  assert.match(html, />Outbound</);
  assert.doesNotMatch(html, />Not a lead</);
  assert.match(html, /c\.inbound/);
  assert.match(html, /c\.outbound/);
  assert.doesNotMatch(html, /c\.notLead/);
  assert.match(html, /Inbound calls \(in hours\)/);
  assert.match(html, /coordinators/);
  assert.match(html, /Client Coordinators/);
  assert.match(html, /Other staff/);
  assert.match(html, /unattributed/);
  assert.match(html, /sent to Broadly/);
  assert.match(html, /CSR subtotal/);
  assert.match(html, /CSR roster only/);
  assert.match(html, /jobsBooked/);
  assert.match(html, /leads, not jobs/);
  assert.match(html, /in · out/);
  assert.match(html, /c\.leadsIn/);
  assert.match(html, /unworked online/);
  assert.match(html, /Booker owns the lead/);
  assert.match(html, /Est\. booked/);
  assert.match(html, /No cust\./);
  assert.match(html, /c\.estimateBooked/);
  assert.match(html, /c\.noCustomer/);
  assert.match(html, /real job within 30 days/);
  assert.doesNotMatch(html, /First-call owner/);
});

test('mergeFresh swaps only the window being refreshed', () => {
  const older = call({ type: 'Unbooked', at: T0 - DAY, agent: 1, customer: 1, from: '8045550010', id: 1 });
  const staleToday = call({ type: 'Unbooked', at: T0, agent: 1, customer: 1, from: '8045550011', id: 2 });
  const fresh = call({ type: 'Booked', at: T0 + 1000, agent: 1, customer: 2, from: '8045550012', id: 3 });
  const merged = mergeFresh(
    [older, staleToday],
    [fresh],
    T0 - HOUR,
    T0 + DAY,
    (c) => Date.parse(c.leadCall.receivedOn),
  );
  assert.deepEqual(merged.map((c) => c.id), [1, 3]);
});

test('a Booked call whose only job was canceled is not converted', () => {
  const calls = [call({ type: 'Booked', at: T0, agent: 1, customer: 820, from: '8045558200' })];
  const jobs = [job({ at: T0 + HOUR, by: 1, customer: 820, status: 'Canceled' })];
  const [ep] = buildEpisodes(calls, jobs, T0 + HOUR);
  assert.equal(ep.booked, false);
  assert.equal(ep.estimateOnly, false);
  assert.equal(ep.bookedCall, undefined);

  const live = buildEpisodes([
    call({ type: 'Booked', at: T0, agent: 1, customer: 821, from: '8045558201' }),
  ], [
    job({ at: T0 + HOUR, by: 1, customer: 821, status: 'Canceled' }),
    job({ at: T0 + 2 * HOUR, by: 3, customer: 821 }),
  ], T0 + 2 * HOUR);
  assert.equal(live[0].booked, true);
  assert.equal(live[0].ownerId, 3);
  assert.deepEqual(live[0].bookedForOthers, []);

  const { rows, team } = people({ calls, jobs });
  const jordan = rows.find((r) => r.n === 'Jordan Hale');
  assert.equal(jordan.leads, 1);
  assert.equal(jordan.bookedLeads, 0);
  assert.equal(jordan.unbooked, 1);
  assert.equal(jordan.closingPct, 0);
  assert.equal(jordan.trailBooked, 0);
  assert.equal(jordan.trailPct, 0);
  assert.equal(jordan.estimateBooked, 0);
  assert.equal(team.bookedLeads, 0);
  assert.equal(team.trailBooked, 0);
  assert.equal(team.closingPct, 0);
});

test('an estimate-only job is not a conversion and is counted beside the 30-day rate', () => {
  const prev = cfg.rules.estimateJobTypeIds.slice();
  cfg.rules.estimateJobTypeIds = [9];
  try {
    const calls = [
      call({ type: 'Booked', at: T0, agent: 1, customer: 830, from: '8045558300' }),
      call({ type: 'Unbooked', at: T0 + 1000, agent: 2, customer: 831, from: '8045558301' }),
    ];
    const jobs = [
      job({ at: T0 + HOUR, by: 1, customer: 830, typeId: 9 }),
      job({ at: T0 + 2 * HOUR, by: 2, customer: 831, typeId: 9 }),
      job({ at: T0 + 3 * HOUR, by: 2, customer: 831, typeId: 1, status: 'Canceled' }),
    ];
    const eps = buildEpisodes(calls, jobs, T0 + 3 * HOUR);
    assert.equal(eps.length, 2);
    assert.equal(eps.every((ep) => ep.booked === false && ep.estimateOnly === true), true);

    const both = buildEpisodes([
      call({ type: 'Unbooked', at: T0, agent: 1, customer: 832, from: '8045558302' }),
    ], [
      job({ at: T0 + HOUR, by: 1, customer: 832, typeId: 9 }),
      job({ at: T0 + 2 * HOUR, by: 1, customer: 832, typeId: 1 }),
    ], T0 + 2 * HOUR);
    assert.equal(both[0].booked, true);
    assert.equal(both[0].estimateOnly, false);

    const { rows, team } = people({ calls, jobs });
    const jordan = rows.find((r) => r.n === 'Jordan Hale');
    const riley = rows.find((r) => r.n === 'Riley Chen');
    assert.equal(jordan.bookedLeads, 0);
    assert.equal(jordan.closingPct, 0);
    assert.equal(jordan.estimateBooked, 1);
    assert.equal(jordan.trailPct, 0);
    assert.equal(riley.estimateBooked, 1);
    assert.equal(riley.bookedLeads, 0);
    assert.equal(team.estimateBooked, 2);
    assert.equal(team.bookedLeads, 0);
    assert.equal(team.trailBooked, 0);
    assert.equal(team.estimateBooked, rows.reduce((s, r) => s + r.estimateBooked, 0));
  } finally {
    cfg.rules.estimateJobTypeIds = prev;
  }
});

test('an open job blocks a new lead; a finished earlier job does not convert the next one', () => {
  assert.equal(JOB_GRACE_MS, 15 * 60 * 1000);

  const earlierToday = buildEpisodes([
    call({ type: 'Booked', at: T0, agent: 1, customer: 840, from: '8045558400' }),
  ], [
    job({ at: T0 - 2 * HOUR, by: 1, customer: 840 }),
  ], T0);
  /* The open job blocks a new call lead. The job itself starts a converted lead. */
  assert.equal(earlierToday.length, 1);
  assert.equal(earlierToday[0].booked, true);

  const dayBefore = buildEpisodes([
    call({ type: 'Unbooked', at: T0, agent: 1, customer: 841, from: '8045558401' }),
  ], [
    job({ at: T0 - DAY, by: 1, customer: 841 }),
  ], T0);
  assert.equal(dayBefore.length, 1);
  assert.equal(dayBefore[0].booked, true);

  const finished = buildEpisodes([
    call({ type: 'Unbooked', at: T0, agent: 1, customer: 841, from: '8045558401' }),
  ], [
    job({ at: T0 - DAY, by: 1, customer: 841, completedOn: T0 - HOUR, status: 'Completed' }),
  ], T0);
  assert.equal(finished.length, 1);
  assert.equal(finished[0].booked, true);

  const during = buildEpisodes([
    call({ type: 'Unbooked', at: T0, agent: 1, customer: 842, from: '8045558402' }),
  ], [
    job({ at: T0 - 10 * 60 * 1000, by: 1, customer: 842 }),
  ], T0);
  assert.equal(during[0].booked, true);

  const justOutside = buildEpisodes([
    call({ type: 'Unbooked', at: T0, agent: 1, customer: 843, from: '8045558403' }),
  ], [
    job({
      at: T0 - JOB_GRACE_MS - 1, by: 1, customer: 843,
      completedOn: T0 - JOB_GRACE_MS, status: 'Completed',
    }),
  ], T0);
  assert.equal(justOutside[0].booked, true);

  const openStill = buildEpisodes([
    call({ type: 'Unbooked', at: T0, agent: 1, customer: 843, from: '8045558499' }),
  ], [
    job({ at: T0 - JOB_GRACE_MS - 1, by: 1, customer: 843 }),
  ], T0);
  assert.equal(openStill.length, 1);
  assert.equal(openStill[0].booked, true);

  const { rows } = people({
    calls: [call({ type: 'Booked', at: T0, agent: 1, customer: 844, from: '8045558404' })],
    jobs: [job({ at: T0 - 2 * HOUR, by: 1, customer: 844 })],
  });
  const jordan = rows.find((r) => r.n === 'Jordan Hale');
  assert.equal(jordan.leads, 1);
  assert.equal(jordan.bookedLeads, 1);
  assert.equal(jordan.closingPct, 100);
  assert.equal(jordan.trailBooked, 1);
  /* The job is still inside the local day, so jobs-booked counts it. */
  assert.equal(jordan.booked, 1);
});

test('a job created within 30 days of the first call converts the lead', () => {
  const late = buildEpisodes([
    call({ type: 'Unbooked', at: T0, agent: 1, customer: 850, from: '8045558500' }),
  ], [
    job({ at: T0 + 20 * DAY, by: 3, customer: 850 }),
  ], T0 + 20 * DAY);
  assert.equal(late[0].booked, true);
  assert.equal(late[0].estimateOnly, false);
  assert.equal(late[0].ownerId, 3);
  assert.equal(late[0].firstTouchOwnerId, 1);
  assert.deepEqual(late[0].bookedForOthers, []);

  const onWindowEnd = buildEpisodes([
    call({ type: 'Unbooked', at: T0, agent: 1, customer: 851, from: '8045558501' }),
  ], [
    job({ at: T0 + LEAD_WINDOW_MS, by: 1, customer: 851 }),
  ], T0 + LEAD_WINDOW_MS);
  assert.equal(onWindowEnd[0].booked, true);

  const tooLate = buildEpisodes([
    call({ type: 'Unbooked', at: T0, agent: 1, customer: 852, from: '8045558502' }),
  ], [
    job({ at: T0 + LEAD_WINDOW_MS + 1, by: 1, customer: 852 }),
  ], T0 + LEAD_WINDOW_MS + DAY);
  assert.equal(tooLate[0].booked, false);

  const { rows } = people({
    now: T0 + 20 * DAY,
    calls: [call({ type: 'Unbooked', at: T0 - 10 * DAY, agent: 1, customer: 853, from: '8045558503' })],
    jobs: [job({ at: T0 - 10 * DAY + 20 * DAY, by: 1, customer: 853 })],
  });
  const jordan = rows.find((r) => r.n === 'Jordan Hale');
  assert.equal(jordan.leads, 0);
  assert.equal(jordan.bookedLeads, 0);
  assert.equal(jordan.trailLeads, 1);
  assert.equal(jordan.trailBooked, 1);
  assert.equal(jordan.trailPct, 100);
  assert.equal(jordan.estimateBooked, 0);
});

test('a lead with no customer cannot convert and stays in the denominator', () => {
  const calls = [
    call({ type: 'Booked', at: T0, agent: 1, from: '8045558600' }),
    call({ type: 'Unbooked', at: T0 - 5 * DAY, agent: 1, from: '8045558601' }),
    call({ type: 'Booked', at: T0, agent: 2, customer: 860, from: '8045558602' }),
  ];
  const jobs = [
    job({ at: T0 + HOUR, by: 2, customer: 860 }),
    job({ at: T0 + HOUR, by: 1, customer: 999 }),
  ];
  const eps = buildEpisodes(calls, jobs, T0 + DAY);
  const orphans = eps.filter((ep) => ep.ownerId === 1 && ep.noCustomer);
  assert.equal(orphans.length, 2);
  assert.equal(orphans.every((ep) => ep.noCustomer && ep.booked === false && ep.inDenominator), true);
  assert.equal(eps.some((ep) => ep.customerId === 999 && ep.booked === true), true);

  const aged = buildEpisodes(
    [call({ type: 'Unbooked', at: T0, agent: 1, from: '8045558603' })],
    [],
    T0 + LEAD_WINDOW_MS + DAY,
  );
  assert.equal(aged[0].noCustomer, true);
  assert.equal(aged[0].booked, false);
  assert.equal(aged[0].inDenominator, true);
  assert.equal(aged[0].pending, false);

  const { rows, team } = people({ calls, jobs, now: T0 + DAY });
  const jordan = rows.find((r) => r.n === 'Jordan Hale');
  const riley = rows.find((r) => r.n === 'Riley Chen');
  assert.equal(jordan.leads, 2);
  assert.equal(jordan.bookedLeads, 1);
  assert.equal(jordan.closingPct, 50);
  assert.equal(jordan.noCustomer, 2);
  assert.equal(jordan.trailLeads, 3);
  assert.equal(jordan.trailBooked, 1);
  assert.equal(jordan.trailPct, 33);
  assert.equal(riley.leads, 1);
  assert.equal(riley.bookedLeads, 1);
  assert.equal(riley.noCustomer, 0);
  assert.equal(riley.closingPct, 100);
  assert.equal(team.noCustomer, 2);
  assert.equal(team.leads, 3);
  assert.equal(team.bookedLeads, 2);
  assert.equal(team.trailLeads, 4);
  assert.equal(team.trailBooked, 2);
  assert.equal(team.trailPct, 50);
  assert.equal(team.noCustomer, rows.reduce((s, r) => s + r.noCustomer, 0));
});

test('a recall does not convert a lead; a noCharge work job does', () => {
  const prev = cfg.rules.estimateJobTypeIds.slice();
  cfg.rules.estimateJobTypeIds = [9];
  try {
    const recall = buildEpisodes([
      call({ type: 'Booked', at: T0, agent: 1, customer: 870, from: '8045558700' }),
    ], [
      job({ at: T0 + HOUR, by: 1, customer: 870, recallForId: 888 }),
    ], T0 + HOUR);
    assert.equal(recall[0].booked, false);
    assert.equal(recall[0].estimateOnly, false);

    const noChargeWork = buildEpisodes([
      call({ type: 'Unbooked', at: T0, agent: 1, customer: 871, from: '8045558701' }),
    ], [
      job({ at: T0 + HOUR, by: 1, customer: 871, noCharge: true }),
    ], T0 + HOUR);
    assert.equal(noChargeWork[0].booked, true);
    assert.equal(noChargeWork[0].estimateOnly, false);

    const noChargeEstimate = buildEpisodes([
      call({ type: 'Unbooked', at: T0, agent: 1, customer: 872, from: '8045558702' }),
    ], [
      job({ at: T0 + HOUR, by: 1, customer: 872, typeId: 9, noCharge: true }),
    ], T0 + HOUR);
    assert.equal(noChargeEstimate[0].booked, false);
    assert.equal(noChargeEstimate[0].estimateOnly, true);

    const recallOfEstimate = buildEpisodes([
      call({ type: 'Unbooked', at: T0, agent: 1, customer: 873, from: '8045558703' }),
    ], [
      job({ at: T0 + HOUR, by: 1, customer: 873, typeId: 9, recallForId: 889 }),
    ], T0 + HOUR);
    assert.equal(recallOfEstimate[0].booked, false);
    assert.equal(recallOfEstimate[0].estimateOnly, false);

    const emptyRecallId = buildEpisodes([
      call({ type: 'Unbooked', at: T0, agent: 1, customer: 874, from: '8045558704' }),
    ], [
      job({ at: T0 + HOUR, by: 1, customer: 874, recallForId: 0 }),
    ], T0 + HOUR);
    assert.equal(emptyRecallId[0].booked, true);

    const realBesideRecall = buildEpisodes([
      call({ type: 'Unbooked', at: T0, agent: 1, customer: 875, from: '8045558705' }),
    ], [
      job({ at: T0 + HOUR, by: 1, customer: 875, recallForId: 890 }),
      job({ at: T0 + 2 * HOUR, by: 1, customer: 875 }),
    ], T0 + 2 * HOUR);
    assert.equal(realBesideRecall[0].booked, true);
  } finally {
    cfg.rules.estimateJobTypeIds = prev;
  }
});

test('a missed call plus a long enough callback is one outbound lead starting at the miss', () => {
  const episodes = buildEpisodes([
    call({ type: 'Abandoned', at: T0, from: '8045559001', customer: 900 }),
    call({
      type: 'Unbooked', at: T0 + 2 * HOUR, agent: 1, customer: 900,
      outbound: true, to: '8045559001',
    }),
  ], [
    job({ at: T0 + 3 * HOUR, by: 2, customer: 900 }),
  ], T0 + DAY);
  assert.equal(episodes.length, 1);
  assert.equal(episodes[0].firstAt, T0);
  assert.equal(episodes[0].channel, 'out');
  assert.equal(episodes[0].firstTouchOwnerId, 1);
  assert.equal(episodes[0].ownerId, 2);
  assert.equal(episodes[0].booked, true);
});

test('an outbound call under 30 seconds does not work a trigger', () => {
  const episodes = buildEpisodes([
    call({ type: 'Abandoned', at: T0, from: '8045559002', customer: 901 }),
    call({
      type: 'Excused', at: T0 + HOUR, agent: 1, customer: 901,
      outbound: true, to: '8045559002', duration: '00:00:29',
    }),
  ], [
    job({ at: T0 + HOUR, by: 1, customer: 901 }),
  ], T0 + HOUR);
  /* The short callback still does not work the miss. The work job does
     start a converted lead for that customer. */
  assert.equal(episodes.length, 1);
  assert.equal(episodes[0].booked, true);
  assert.equal(episodes[0].ownerId, 1);

  const worked = buildEpisodes([
    call({ type: 'Abandoned', at: T0, from: '8045559003', customer: 902 }),
    call({
      type: 'Excused', at: T0 + HOUR, agent: 1, customer: 902,
      outbound: true, to: '8045559003', duration: '00:00:30',
    }),
  ], [
    job({ at: T0 + HOUR, by: 1, customer: 902 }),
  ], T0 + HOUR);
  assert.equal(worked.length, 1);
  assert.equal(worked[0].booked, true);
  assert.equal(worked[0].ownerId, 1);
});

test('a cold outbound that is not Booked or Unbooked is not a lead', () => {
  const cold = buildEpisodes([
    call({
      type: 'Excused', at: T0, agent: 1, customer: 910,
      outbound: true, to: '8045559100',
    }),
  ], [
    job({ at: T0, by: 1, customer: 910 }),
  ], T0);
  /* The cold outbound is still not a lead. The work job starts one. */
  assert.equal(cold.length, 1);
  assert.equal(cold[0].booked, true);
  assert.equal(cold[0].ownerId, 1);

  const prev = cfg.rules.leadCountUntriggeredOutbound;
  cfg.rules.leadCountUntriggeredOutbound = true;
  try {
    const counted = buildEpisodes([
      call({
        type: 'Excused', at: T0, agent: 1, customer: 911,
        outbound: true, to: '8045559101',
      }),
    ], [], T0);
    assert.equal(counted.length, 1);
    assert.equal(counted[0].channel, 'out');
    assert.equal(counted[0].ownerId, 1);
    assert.equal(counted[0].booked, false);
  } finally {
    cfg.rules.leadCountUntriggeredOutbound = prev;
  }
});

test('an outbound Booked or Unbooked call starts a lead without a trigger', () => {
  const [ep] = buildEpisodes([
    call({
      type: 'Booked', at: T0, agent: 1, customer: 320732218,
      outbound: true, to: '8045559137',
    }),
  ], [
    job({ at: T0 + HOUR, by: 2, customer: 320732218, id: 147137 }),
  ], T0 + HOUR);
  assert.equal(ep.channel, 'out');
  assert.equal(ep.firstAt, T0);
  assert.equal(ep.firstTouchOwnerId, 1);
  assert.equal(ep.booked, true);
  assert.equal(ep.ownerId, 2);

  const dated = buildEpisodes([
    call({ type: 'Abandoned', at: T0, customer: 88, from: '8045550088' }),
    call({
      type: 'Unbooked', at: T0 + 2 * DAY, agent: 1, customer: 88,
      outbound: true, to: '8045550088',
    }),
  ], [], T0 + 2 * DAY);
  assert.equal(dated.length, 1);
  assert.equal(dated[0].firstAt, T0);
  assert.equal(dated[0].channel, 'out');
});

test('Excused with no reason and Inquiry Only are not leads', () => {
  const calls = [
    call({ type: 'Excused', at: T0, agent: 1, customer: 920, from: '8045559200' }),
    call({ type: 'Excused', at: T0, agent: 1, customer: 921, from: '8045559201', reason: 'Inquiry Only' }),
    call({ type: 'NotLead', at: T0, agent: 1, customer: 922, from: '8045559202', reason: 'Inquiry Only' }),
    call({ type: 'Excused', at: T0, agent: 1, customer: 923, from: '8045559203', reason: 'Not our work' }),
  ];
  assert.equal(buildEpisodes(calls, [], T0).length, 0);

  const prevReason = cfg.rules.leadCountExcusedNoReason;
  const prevInquiry = cfg.rules.leadCountInquiryOnly;
  cfg.rules.leadCountExcusedNoReason = true;
  cfg.rules.leadCountInquiryOnly = true;
  try {
    const counted = buildEpisodes(calls, [], T0);
    assert.equal(counted.length, 3);
    assert.equal(counted.every((ep) => ep.booked === false), true);
  } finally {
    cfg.rules.leadCountExcusedNoReason = prevReason;
    cfg.rules.leadCountInquiryOnly = prevInquiry;
  }
});

test('an open estimate blocks a new lead; a sold one does not', () => {
  const open = buildEpisodes([
    call({ type: 'Unbooked', at: T0, agent: 1, customer: 930, from: '8045559300' }),
  ], [], T0, {
    estimates: [estimate({ at: T0 - 10 * DAY, customer: 930 })],
  });
  assert.equal(open.length, 0);

  const old = buildEpisodes([
    call({ type: 'Unbooked', at: T0, agent: 1, customer: 931, from: '8045559301' }),
  ], [], T0, {
    estimates: [estimate({ at: T0 - 40 * DAY, customer: 931 })],
  });
  assert.equal(old.length, 1);

  const sold = buildEpisodes([
    call({ type: 'Unbooked', at: T0, agent: 1, customer: 932, from: '8045559302' }),
  ], [], T0, {
    estimates: [estimate({
      at: T0 - 5 * DAY, customer: 932, status: 'Sold', soldAt: T0 - 4 * DAY,
    })],
  });
  assert.equal(sold.length, 1);
  assert.equal(sold[0].booked, false);

  const inactive = estimate({ at: T0 - 5 * DAY, customer: 933 });
  inactive.active = false;
  const dropped = buildEpisodes([
    call({ type: 'Unbooked', at: T0, agent: 1, customer: 933, from: '8045559303' }),
  ], [], T0, { estimates: [inactive] });
  assert.equal(dropped.length, 1);
});

test('a booking followed by a callback starts at the booking, and day 8 does not', () => {
  const phones = new Map([[501, '8045559400']]);
  const inWindow = buildEpisodes([
    call({
      type: 'Unbooked', at: T0 + 3 * DAY, agent: 2, customer: 940,
      outbound: true, to: '8045559400',
    }),
  ], [
    job({ at: T0 + 4 * DAY, by: 1, customer: 940 }),
  ], T0 + 4 * DAY, {
    bookings: [booking({ at: T0, id: 501, source: 'Angi' })],
    crmLeads: [crmLead({ at: T0 + 1000, customer: 940, bookingId: 501 })],
    bookingPhones: phones,
  });
  assert.equal(inWindow.length, 1);
  assert.equal(inWindow[0].firstAt, T0);
  assert.equal(inWindow[0].channel, 'out');
  assert.equal(inWindow[0].firstTouchOwnerId, 2);
  assert.equal(inWindow[0].ownerId, 1);
  assert.equal(inWindow[0].booked, true);

  const late = buildEpisodes([
    call({
      type: 'Unbooked', at: T0 + 8 * DAY, agent: 2, customer: 941,
      outbound: true, to: '8045559401',
    }),
  ], [], T0 + 8 * DAY, {
    bookings: [booking({ at: T0, id: 502 })],
    crmLeads: [crmLead({ at: T0, customer: 941, bookingId: 502 })],
  });
  assert.equal(late.length, 1);
  assert.equal(late[0].firstAt, T0 + 8 * DAY);
  assert.equal(late[0].channel, 'out');
});

test('the same customer inside 30 days is one lead, and the booker owns a converted one', () => {
  const prev = cfg.rules.leadOwner;
  const calls = [
    call({ type: 'Unbooked', at: T0, agent: 2, customer: 950, from: '8045559500' }),
    call({
      type: 'Booked', at: T0 + 2 * DAY, agent: 2, customer: 950,
      outbound: true, to: '8045559500',
    }),
  ];
  const jobs = [job({ at: T0 + 2 * DAY, by: 1, customer: 950, typeId: 1 })];
  try {
    cfg.rules.leadOwner = 'closer';
    const closer = buildEpisodes(calls, jobs, T0 + 2 * DAY);
    assert.equal(closer.length, 1);
    assert.equal(closer[0].ownerId, 1);
    assert.equal(closer[0].channel, 'in');

    cfg.rules.leadOwner = 'first';
    const first = buildEpisodes(calls, jobs, T0 + 2 * DAY);
    assert.equal(first.length, 1);
    assert.equal(first[0].ownerId, 2);
    assert.equal(first[0].booked, true);
  } finally {
    cfg.rules.leadOwner = prev;
  }
});

test('an estimate-only lead is owned by whoever created the estimate job', () => {
  const prev = cfg.rules.estimateJobTypeIds.slice();
  cfg.rules.estimateJobTypeIds = [9];
  try {
    const [ep] = buildEpisodes([
      call({ type: 'Unbooked', at: T0, agent: 2, customer: 960, from: '8045559600' }),
    ], [
      job({ at: T0 + HOUR, by: 1, customer: 960, typeId: 9 }),
    ], T0 + HOUR);
    assert.equal(ep.booked, false);
    assert.equal(ep.estimateOnly, true);
    assert.equal(ep.ownerId, 1);
    assert.equal(ep.firstTouchOwnerId, 2);
  } finally {
    cfg.rules.estimateJobTypeIds = prev;
  }
});

test('unworked online leads are bookings with no follow-up, one customer each', () => {
  const model = buildLeadModel([
    call({
      type: 'Unbooked', at: T0 + HOUR, agent: 1, customer: 970,
      outbound: true, to: '8045559700',
    }),
  ], [], T0 + DAY, {
    bookings: [
      booking({ at: T0, id: 701, source: 'Angi' }),
      booking({ at: T0 + 2 * HOUR, id: 702, source: 'Angi' }),
      booking({ at: T0, id: 703, source: 'LSA' }),
      booking({ at: T0, id: 704, source: 'Other' }),
    ],
    crmLeads: [
      crmLead({ at: T0, customer: 970, bookingId: 701 }),
      crmLead({ at: T0 + 2 * HOUR, customer: 970, bookingId: 702 }),
      crmLead({ at: T0, customer: 971, bookingId: 703 }),
    ],
  });
  const unworked = unworkedOnlineLeads(
    model.bookingEvents, model.touchTimes, T0 - DAY, T0 + DAY,
  );
  assert.equal(unworked.count, 1);
  assert.equal(unworked.unlinked, 1);
  assert.equal(unworked.bySource.get('LSA'), 1);
  assert.equal(unworked.bySource.get('Other'), undefined);
  assert.equal(model.episodes.length, 1);
  assert.equal(model.episodes[0].customerId, 970);
  assert.equal(model.episodes[0].firstAt, T0);

  const { team, rows } = people({
    calls: [
      call({ type: 'Unbooked', at: T0, agent: 1, customer: 980, from: '8045559800' }),
      call({
        type: 'Unbooked', at: T0 + HOUR, agent: 1, customer: 981,
        outbound: true, to: '8045559801',
      }),
    ],
    bookings: [
      booking({ at: T0 - 2 * HOUR, id: 801, source: 'Internet Search' }),
    ],
    crmLeads: [crmLead({ at: T0 - 2 * HOUR, customer: 981, bookingId: 801 })],
  });
  const jordan = rows.find((r) => r.n === 'Jordan Hale');
  assert.equal(jordan.leads, 2);
  assert.equal(jordan.leadsIn, 1);
  assert.equal(jordan.leadsOut, 1);
  assert.equal(team.leadsIn, 1);
  assert.equal(team.leadsOut, 1);
  assert.equal(team.unworkedElectronic, 0);
});

test('booking contact fetches include a CRM customer and skip the cache', () => {
  const bookings = [
    { id: 1 }, { id: 2 }, { id: 3 }, { id: 0 },
  ];
  assert.deepEqual(bookingIdsNeedingContacts(bookings, new Set([3])), [1, 2]);
  assert.deepEqual(bookingIdsNeedingContacts(bookings, new Map([[3, ['8045550100']]])), [1, 2]);
  assert.deepEqual(customerIdsNeedingContacts([50, 50, 0, 51], new Set([50])), [51]);
});

test('a no-customer callback joins the customer through the booking phone or the customer phone', () => {
  const callback = call({
    type: 'Unbooked', at: T0 + 3 * HOUR, agent: 2,
    outbound: true, to: '8045551212',
  });
  const model = buildLeadModel([callback], [], T0 + DAY, {
    bookings: [booking({ at: T0, id: 77, source: 'Angi' })],
    crmLeads: [crmLead({ at: T0, customer: 352364312, bookingId: 77 })],
    bookingPhones: new Map([[77, ['8045551212']]]),
  });
  assert.equal(model.episodes.length, 1);
  assert.equal(model.episodes[0].customerId, 352364312);
  assert.equal(model.episodes[0].channel, 'out');
  assert.equal(model.episodes[0].firstAt, T0);
  assert.equal(model.episodes[0].firstTouchOwnerId, 2);
  const unworked = unworkedOnlineLeads(model.bookingEvents, model.touchTimes, T0 - DAY, T0 + DAY);
  assert.equal(unworked.count, 0);

  const viaCustomer = buildLeadModel([
    call({
      type: 'Unbooked', at: T0 + HOUR, agent: 2,
      outbound: true, to: '8045559999',
    }),
  ], [], T0 + DAY, {
    bookings: [booking({ at: T0, id: 79, source: 'Angi' })],
    crmLeads: [crmLead({ at: T0, customer: 50, bookingId: 79 })],
    customerPhones: new Map([[50, ['8045559999']]]),
  });
  assert.equal(viaCustomer.episodes.length, 1);
  assert.equal(viaCustomer.episodes[0].customerId, 50);
  assert.equal(viaCustomer.episodes[0].firstAt, T0);

  const split = buildLeadModel([
    call({
      type: 'Excused', at: T0 + 3 * HOUR, agent: 2,
      outbound: true, to: '8045551212', duration: '00:02:00',
    }),
  ], [], T0 + DAY, {
    bookings: [booking({ at: T0, id: 78, source: 'Angi' })],
    crmLeads: [crmLead({ at: T0, customer: 352364312, bookingId: 78 })],
  });
  assert.equal(split.episodes.length, 0);
  const still = unworkedOnlineLeads(split.bookingEvents, split.touchTimes, T0 - DAY, T0 + DAY);
  assert.equal(still.count, 1);
});

test('merged customers are one episode, and the survivor owns the job', () => {
  const [ep] = buildEpisodes([
    call({ type: 'Unbooked', at: T0, agent: 1, customer: 11, from: '8045550011' }),
  ], [
    job({ at: T0 + HOUR, by: 2, customer: 22 }),
  ], T0 + HOUR, {
    customers: [
      { id: 11, mergedToId: 22 },
      { id: 22, mergedToId: 33 },
      { id: 33, mergedToId: 0 },
    ],
  });
  assert.equal(ep.customerId, 33);
  assert.equal(ep.booked, true);
  assert.equal(ep.ownerId, 2);
});

test('Booked counts on the day the converting job was created, not the lead start', () => {
  const { rows } = people({
    calls: [call({ type: 'Unbooked', at: T0 - DAY, agent: 1, customer: 1201, from: '8045551201' })],
    jobs: [job({ at: T0, by: 3, customer: 1201 })],
  });
  const casey = rows.find((r) => r.n === 'Casey Morgan');
  assert.equal(casey.leads, 0);
  assert.equal(casey.bookedLeads, 1);
  assert.equal(casey.closingPct, 100);
  assert.equal(casey.trailBooked, 1);
});

test('an answered inbound Abandoned call with no customer books the matching job', () => {
  const inbound = call({ type: 'Abandoned', at: T0, from: '8045553539' });
  inbound._rc = { answered: true, missed: false, broadly: false, talkerId: 1 };
  const episodes = buildEpisodes([inbound], [
    job({ id: 353988209, at: T0 + HOUR, by: 1, customer: 354002356 }),
  ], T0 + HOUR, {
    customerPhones: new Map([[354002356, ['8045553539']]]),
  });
  assert.equal(episodes.length, 1);
  assert.equal(episodes[0].customerId, 354002356);
  assert.equal(episodes[0].booked, true);
  assert.equal(episodes[0].ownerId, 1);
  assert.equal(episodes[0].firstAt, T0);

  const { rows } = people({
    calls: [inbound],
    jobs: [job({ id: 353988209, at: T0 + HOUR, by: 1, customer: 354002356 })],
    customerPhones: new Map([[354002356, ['8045553539']]]),
  });
  const jordan = rows.find((r) => r.n === 'Jordan Hale');
  assert.equal(jordan.leads, 1);
  assert.equal(jordan.bookedLeads, 1);
  assert.equal(jordan.closingPct, 100);
});

test('a same-day sold estimate does not block a job-started lead', () => {
  const episodes = buildEpisodes([], [
    job({ id: 353993470, at: T0, by: 2, customer: 322336048 }),
  ], T0, {
    estimates: [
      estimate({ at: T0 - 40 * DAY, customer: 322336048, status: 'Dismissed' }),
      estimate({ at: T0 - HOUR, customer: 322336048, status: 'Sold', soldAt: T0 - 30 * 60 * 1000 }),
    ],
  });
  assert.equal(episodes.length, 1);
  assert.equal(episodes[0].customerId, 322336048);
  assert.equal(episodes[0].booked, true);
  assert.equal(episodes[0].ownerId, 2);
  assert.equal(episodes[0].firstAt, T0 - HOUR);

  const { rows } = people({
    jobs: [job({ id: 353993470, at: T0, by: 2, customer: 322336048 })],
    estimates: [
      estimate({ at: T0 - 40 * DAY, customer: 322336048, status: 'Dismissed' }),
      estimate({ at: T0 - HOUR, customer: 322336048, status: 'Sold', soldAt: T0 - 30 * 60 * 1000 }),
    ],
  });
  const riley = rows.find((r) => r.n === 'Riley Chen');
  assert.equal(riley.leads, 1);
  assert.equal(riley.bookedLeads, 1);
});

test('follow-on project jobs and recalls do not start leads', () => {
  const followOn = buildEpisodes([], [
    job({ id: 350000001, at: T0 - 5 * DAY, by: 2, customer: 44001 }),
    job({ id: 353984932, at: T0, by: 2, customer: 44001 }),
    job({ id: 354001522, at: T0 + HOUR, by: 2, customer: 44001 }),
  ], T0 + HOUR);
  assert.equal(followOn.length, 1);
  assert.equal(followOn[0].firstAt, T0 - 5 * DAY);
  assert.equal(followOn[0].booked, true);

  const recalls = buildEpisodes([], [
    job({ id: 354030353, at: T0, by: 2, customer: 44002, recallForId: 350000002 }),
    job({ id: 353992946, at: T0 + HOUR, by: 2, customer: 44003, recallForId: 350000003 }),
  ], T0 + HOUR);
  assert.equal(recalls.length, 0);

  const { rows } = people({
    jobs: [
      job({ id: 350000001, at: T0 - 5 * DAY, by: 2, customer: 44001 }),
      job({ id: 353984932, at: T0, by: 2, customer: 44001 }),
      job({ id: 354001522, at: T0 + HOUR, by: 2, customer: 44001 }),
      job({ id: 354030353, at: T0, by: 2, customer: 44002, recallForId: 350000002 }),
      job({ id: 353992946, at: T0 + HOUR, by: 2, customer: 44003, recallForId: 350000003 }),
    ],
  });
  const riley = rows.find((r) => r.n === 'Riley Chen');
  assert.equal(riley.leads, 0);
  assert.equal(riley.bookedLeads, 0);
});

test('customer contact ids include job and estimate customers, not only CRM leads', () => {
  assert.deepEqual(
    customerIdsNeedingContacts([354002356, 322336048, 354002356, 0], new Set([322336048])),
    [354002356],
  );
});

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ccCoordinatorEmployeeIds,
  DEFAULT_CC_COORDINATOR_EMPLOYEE_IDS,
  DEFAULT_OTHER_STAFF_EMPLOYEE_IDS,
  DEFAULT_RC_EXT_TO_EMPLOYEE,
  otherStaffEmployeeIds,
  rcExtensionEmployeeId,
  rcExtToEmployeeMap,
} from '../src/config.js';
import { talkingExtension } from '../src/domain/callClass.js';
import { annotateInbound, reduceCalls } from '../src/domain/demand.js';
import { peopleForWindow, splitInboundHours } from '../src/domain/leads.js';
import { overflowNumbers } from '../src/rc/client.js';
import { indexRcRecords } from '../src/rc/match.js';

const AT = '2026-11-12T15:00:00.000Z'; // Thu 10:00 ET, in hours
const BEFORE = '2026-11-12T12:30:00.000Z'; // Thu 07:30 ET, before open
const DAY_START = Date.parse('2026-11-12T05:00:00.000Z');
const DAY_END = Date.parse('2026-11-13T05:00:00.000Z');
const OVERFLOW = overflowNumbers();

const CHERIE = 200002561;
const KRIS = 316690094;
const CLAIRE = 322116688;
const IVIE = 322135443;
const LYRA = 316508824;
const PAUL = 351468985;
const AMY = 223117800;
const CARLI = 280123806;

const employees = new Map([
  [CHERIE, { id: CHERIE, name: 'Cherie McKesson' }],
  [KRIS, { id: KRIS, name: 'Kris Ranario' }],
  [CLAIRE, { id: CLAIRE, name: 'Claire Yu' }],
  [IVIE, { id: IVIE, name: 'Ivie Villagracia' }],
  [LYRA, { id: LYRA, name: 'Lyra Montano' }],
  [PAUL, { id: PAUL, name: 'Paul Maskarino' }],
  [AMY, { id: AMY, name: 'Amy Williams' }],
]);

let seq = 1;
function stCall({ type = 'Abandoned', from, at = AT, agent = null, direction = 'Inbound' }) {
  return {
    id: seq++,
    leadCall: {
      direction,
      callType: type,
      from,
      receivedOn: at,
      duration: '00:02:00',
      agent: agent ? { id: agent, name: 'Agent' } : null,
    },
  };
}

function userLeg({ ext, name, result = 'Call connected', duration = 90, at = AT, master = false }) {
  return {
    direction: 'Inbound',
    result,
    duration,
    durationMs: duration * 1000,
    master,
    startTime: at,
    from: { extensionNumber: '51', name: 'Customer Care' },
    to: { extensionNumber: String(ext), extensionId: '1', name },
  };
}

function queueLeg({ duration = 200, name = 'Customer Care Queue', ext = '51', result = 'Accepted', at = AT }) {
  return {
    direction: 'Inbound',
    result,
    duration,
    durationMs: duration * 1000,
    master: true,
    startTime: at,
    from: { phoneNumber: '+18045550000' },
    to: { extensionNumber: ext, name },
  };
}

function rcSession({ id, from, at = AT, legs, result = 'Accepted', toExt = '51', toName = 'Customer Care Queue', duration = 200 }) {
  return {
    id,
    direction: 'Inbound',
    result,
    startTime: at,
    duration,
    from: { phoneNumber: from },
    to: { extensionNumber: toExt, name: toName },
    legs,
  };
}

function people(calls, {
  csrIds = [CHERIE, KRIS], hideIds = [], coordinatorIds = null, otherStaffIds = null, jobs = [],
} = {}) {
  return peopleForWindow({
    employees,
    calls,
    jobs,
    dayStart: DAY_START,
    dayEnd: DAY_END,
    trailStart: DAY_START - 29 * 86400000,
    trailEnd: DAY_END,
    now: DAY_END,
    leadsReady: true,
    csrIds,
    hideIds,
    coordinatorIds,
    otherStaffIds,
  });
}

function row(rows, name) {
  return rows.find((r) => r.n === name);
}

test('the committed extension map is the originating office, and a blank override keeps it', () => {
  const prev = process.env.RC_EXT_TO_EMPLOYEE_IDS;
  try {
    delete process.env.RC_EXT_TO_EMPLOYEE_IDS;
    assert.deepEqual(rcExtToEmployeeMap(), { ...DEFAULT_RC_EXT_TO_EMPLOYEE });
    assert.equal(rcExtensionEmployeeId('103'), CHERIE);
    assert.equal(rcExtensionEmployeeId('109'), 258517659);
    assert.equal(rcExtensionEmployeeId('110'), KRIS);
    assert.equal(rcExtensionEmployeeId('107'), 311921192);
    assert.equal(rcExtensionEmployeeId('105'), 310014743);
    assert.equal(rcExtensionEmployeeId('108'), 231746536);
    assert.equal(rcExtensionEmployeeId('102'), 223117800);
    assert.equal(rcExtensionEmployeeId('113'), CLAIRE);
    assert.equal(rcExtensionEmployeeId('114'), PAUL);
    assert.equal(rcExtensionEmployeeId('115'), 322135443);
    assert.equal(rcExtensionEmployeeId('111'), LYRA);
    assert.equal(rcExtensionEmployeeId('104'), CARLI);
    assert.equal(rcExtensionEmployeeId('116'), null);
    assert.equal(rcExtensionEmployeeId('999'), null);
    process.env.RC_EXT_TO_EMPLOYEE_IDS = '   ';
    assert.equal(rcExtensionEmployeeId('103'), CHERIE);
  } finally {
    if (prev == null) delete process.env.RC_EXT_TO_EMPLOYEE_IDS;
    else process.env.RC_EXT_TO_EMPLOYEE_IDS = prev;
  }
});

test('a non-empty extension override replaces the map instead of merging', () => {
  const prev = process.env.RC_EXT_TO_EMPLOYEE_IDS;
  try {
    process.env.RC_EXT_TO_EMPLOYEE_IDS = '103=1, 110 = 5,nope,108=abc';
    assert.equal(rcExtensionEmployeeId('103'), 1);
    assert.equal(rcExtensionEmployeeId('110'), 5);
    assert.equal(rcExtensionEmployeeId('109'), null);
    assert.equal(rcExtensionEmployeeId('108'), null);
  } finally {
    if (prev == null) delete process.env.RC_EXT_TO_EMPLOYEE_IDS;
    else process.env.RC_EXT_TO_EMPLOYEE_IDS = prev;
  }
});

test('Cherie is credited from the RingCentral talker when ServiceTitan stored no agent', () => {
  const from = '8045559103';
  const call = stCall({ from, type: 'Abandoned' });
  const index = indexRcRecords([
    rcSession({
      id: 'cherie',
      from,
      legs: [
        queueLeg({ duration: 220 }),
        userLeg({ ext: '103', name: 'Cherie McKesson', result: 'Call connected', duration: 140 }),
      ],
    }),
  ]);
  annotateInbound([call], index, OVERFLOW);
  assert.equal(call._rc.talkerExt, '103');
  assert.equal(call._rc.answered, true);
  const { rows } = people([call]);
  assert.equal(row(rows, 'Cherie McKesson').inbound, 1);
  assert.equal(row(rows, 'Kris Ranario').inbound, 0);
});

test('an unlabeled queue leg longer than the talker does not take the credit', () => {
  const from = '8045559104';
  const records = [rcSession({
    id: 'unlabeled',
    from,
    toExt: null,
    toName: 'Main',
    legs: [
      queueLeg({ duration: 300, name: 'Customer Care', ext: '51' }),
      userLeg({ ext: '103', name: 'Cherie McKesson', duration: 40 }),
    ],
  })];
  records[0].to = { phoneNumber: '+18045550000' };
  assert.equal(talkingExtension(records, OVERFLOW), '103');
});

test('the longer of two mapped talkers wins, including over a longer queue leg', () => {
  const from = '8045559105';
  const ext = talkingExtension([rcSession({
    id: 'two',
    from,
    legs: [
      queueLeg({ duration: 400 }),
      userLeg({ ext: '103', name: 'Cherie McKesson', duration: 25 }),
      userLeg({ ext: '110', name: 'Kris Ranario', result: 'Accepted', duration: 80 }),
    ],
  })], OVERFLOW);
  assert.equal(ext, '110');
});

test('a talk under 10 seconds is not a talker; the ServiceTitan agent is the fallback', () => {
  const from = '8045559106';
  const call = stCall({ from, type: 'Booked', agent: KRIS });
  annotateInbound([call], indexRcRecords([
    rcSession({
      id: 'short',
      from,
      legs: [
        queueLeg({ duration: 30 }),
        userLeg({ ext: '103', name: 'Cherie McKesson', duration: 9 }),
      ],
    }),
  ]), OVERFLOW);
  assert.equal(call._rc.talkerExt, null);
  const { rows } = people([call]);
  assert.equal(row(rows, 'Cherie McKesson').inbound, 0);
  assert.equal(row(rows, 'Kris Ranario').inbound, 1);
});

test('exactly 10 seconds counts, and durationMs is enough when duration is absent', () => {
  const leg = userLeg({ ext: '103', name: 'Cherie McKesson', duration: 10 });
  delete leg.duration;
  leg.durationMs = 10_000;
  assert.equal(talkingExtension([rcSession({
    id: 'ten',
    from: '8045559107',
    legs: [queueLeg({ duration: 40 }), leg],
  })], OVERFLOW), '103');
});

test('a mapped RingCentral talker wins over a different ServiceTitan agent', () => {
  const from = '8045559108';
  const call = stCall({ from, type: 'Abandoned', agent: KRIS });
  annotateInbound([call], indexRcRecords([
    rcSession({
      id: 'wins',
      from,
      legs: [userLeg({ ext: '103', name: 'Cherie McKesson', duration: 50 })],
    }),
  ]), OVERFLOW);
  assert.equal(call._rc.talkerExt, '103');
  const { rows } = people([call]);
  assert.equal(row(rows, 'Cherie McKesson').inbound, 1);
  assert.equal(row(rows, 'Kris Ranario').inbound, 0);
});

test('no RingCentral talker falls back to the ServiceTitan agent', () => {
  const from = '8045559109';
  const call = stCall({ from, type: 'Unbooked', agent: KRIS });
  annotateInbound([call], indexRcRecords([
    rcSession({
      id: 'miss',
      from,
      legs: [queueLeg({ duration: 20, result: 'Missed', name: 'Customer Care Queue' })],
    }),
  ]), OVERFLOW);
  assert.equal(call._rc.talkerExt, null);
  const { rows } = people([call]);
  assert.equal(row(rows, 'Kris Ranario').inbound, 1);
});

test('an unmapped talker falls back to the ServiceTitan agent', () => {
  const from = '8045559110';
  const call = stCall({ from, type: 'Booked', agent: KRIS });
  annotateInbound([call], indexRcRecords([
    rcSession({
      id: 'newhire',
      from,
      toExt: '120',
      toName: 'New Hire',
      legs: [userLeg({ ext: '120', name: 'New Hire', duration: 60, master: true })],
    }),
  ]), OVERFLOW);
  assert.equal(call._rc.talkerExt, '120');
  const { rows } = people([call]);
  assert.equal(row(rows, 'Kris Ranario').inbound, 1);
  assert.equal(row(rows, 'Cherie McKesson').inbound, 0);
});

test('overflow and forward-to-Broadly legs are not the talker', () => {
  const from = '8045559111';
  const broadly = '+1 (804) 781-4293';
  const records = [rcSession({
    id: 'fwd',
    from,
    legs: [
      queueLeg({ duration: 15, result: 'Missed' }),
      {
        direction: 'Outbound',
        result: 'Accepted',
        duration: 180,
        from: { extensionNumber: '51', name: 'Customer Care Queue' },
        to: { phoneNumber: broadly },
      },
    ],
  })];
  assert.equal(talkingExtension(records, OVERFLOW), null);

  const withUser = rcSession({
    id: 'fwd-user',
    from: '8045559112',
    legs: [
      userLeg({ ext: '103', name: 'Cherie McKesson', duration: 40 }),
      {
        direction: 'Outbound',
        result: 'Call connected',
        duration: 200,
        from: { extensionNumber: '103', name: 'Cherie McKesson' },
        to: { phoneNumber: '8046556490' },
      },
    ],
  });
  assert.equal(talkingExtension([withUser], OVERFLOW), '103');

  const call = stCall({ from, type: 'Abandoned' });
  annotateInbound([call], indexRcRecords(records), OVERFLOW);
  assert.equal(call._rc.broadly, true);
  assert.equal(call._rc.talkerExt, null);
  const { rows, team } = people([call]);
  assert.equal(row(rows, 'Cherie McKesson').inbound, 0);
  assert.equal(team.inbound, 0);
});

test('extension-to-extension stays out of inbound even when a talker extension is known', () => {
  const call = stCall({ from: '1002', type: 'Abandoned' });
  call._rc = { answered: true, missed: false, broadly: false, matched: true, talkerExt: '103' };
  const { rows, team } = people([call]);
  assert.equal(row(rows, 'Cherie McKesson').inbound, 0);
  assert.equal(team.inbound, 0);
});

test('a result of Answered is not a talk result', () => {
  assert.equal(talkingExtension([rcSession({
    id: 'answered-word',
    from: '8045559113',
    legs: [userLeg({ ext: '103', name: 'Cherie McKesson', result: 'Answered', duration: 60 })],
  })], OVERFLOW), null);
});

test('in-hours header split reconciles, and after-hours credit stays on the people column only', () => {
  const cherieIn = stCall({ from: '8045559201', type: 'Abandoned' });
  const krisIn = stCall({ from: '8045559202', type: 'Unbooked', agent: KRIS });
  const claireIn = stCall({ from: '8045559203', type: 'Abandoned' });
  const nobody = stCall({ from: '8045559204', type: 'Abandoned' });
  const missed = stCall({ from: '8045559205', type: 'Abandoned' });
  const broadly = stCall({ from: '8045559206', type: 'Abandoned' });
  const before = stCall({ from: '8045559207', type: 'Abandoned', at: BEFORE });
  const internal = stCall({ from: '1002', type: 'Abandoned' });
  internal._rc = { answered: true, missed: false, broadly: false, matched: true, talkerExt: '103' };

  const raw = [cherieIn, krisIn, claireIn, nobody, missed, broadly, before, internal];
  annotateInbound(raw.filter((c) => c !== internal), indexRcRecords([
    rcSession({
      id: 'c1', from: '8045559201',
      legs: [queueLeg({ duration: 100 }), userLeg({ ext: '103', name: 'Cherie McKesson', duration: 70 })],
    }),
    rcSession({
      id: 'c3', from: '8045559203',
      legs: [userLeg({ ext: '113', name: 'Claire Yu', duration: 60 })],
    }),
    rcSession({
      id: 'c4', from: '8045559204',
      legs: [userLeg({ ext: '120', name: 'New Hire', duration: 40 })],
    }),
    rcSession({
      id: 'c5', from: '8045559205', result: 'Missed',
      legs: [queueLeg({ duration: 12, result: 'Missed' })],
    }),
    rcSession({
      id: 'c6', from: '8045559206',
      legs: [{
        direction: 'Outbound', result: 'Accepted', duration: 30,
        from: { extensionNumber: '51' },
        to: { phoneNumber: '8047814293' },
      }],
    }),
    rcSession({
      id: 'c7', from: '8045559207', at: BEFORE,
      legs: [userLeg({ ext: '103', name: 'Cherie McKesson', duration: 45, at: BEFORE })],
    }),
  ]), OVERFLOW);

  const roster = { csrIds: [CHERIE, KRIS], hideIds: [] };
  const split = splitInboundHours(raw, roster);
  const tally = reduceCalls(raw, { rcEnabled: true });
  assert.equal(split.total, tally.handled);
  assert.equal(split.missed, tally.abandoned);
  assert.equal(
    split.teamAnswered + split.coordinators + split.otherStaff + split.unattributed + split.missed,
    split.total,
  );

  const { rows, team, coordinators } = people(raw, roster);
  const cherie = row(rows, 'Cherie McKesson');
  const kris = row(rows, 'Kris Ranario');
  assert.deepEqual(rows.map((r) => r.n), ['Cherie McKesson', 'Kris Ranario']);
  assert.equal(cherie.inbound, 2);
  assert.equal(kris.inbound, 1);
  assert.equal(team.inbound, 3);
  assert.equal(coordinators.n, 'Client Coordinators');
  assert.equal(coordinators.inbound, 1);
  assert.equal(split.total, 7);
  assert.equal(split.teamAnswered, 2);
  assert.equal(split.coordinators, 1);
  assert.equal(split.otherStaff, 0);
  assert.equal(split.unattributed, 3);
  assert.equal(split.missed, 1);
  assert.equal(split.teamAnswered, cherie.inbound + kris.inbound - 1);
  assert.equal(
    split.teamAnswered + split.coordinators + split.otherStaff + split.unattributed + split.missed,
    tally.handled,
  );
});

test('a hidden employee is answered by others, and still in the people team total', () => {
  const call = stCall({ from: '8045559301', type: 'Abandoned' });
  annotateInbound([call], indexRcRecords([
    rcSession({
      id: 'hide',
      from: '8045559301',
      legs: [userLeg({ ext: '113', name: 'Claire Yu', duration: 50 })],
    }),
  ]), OVERFLOW);
  const roster = { csrIds: [CHERIE, CLAIRE], hideIds: [CLAIRE] };
  const { rows, team } = people([call], roster);
  assert.deepEqual(rows.map((r) => r.n), ['Cherie McKesson']);
  assert.equal(team.inbound, 1);
  const split = splitInboundHours([call], roster);
  assert.equal(split.teamAnswered, 0);
  assert.equal(split.otherStaff, 0);
  assert.equal(split.unattributed, 1);
  assert.equal(split.missed, 0);
  assert.equal(split.coordinators, 0);
  assert.equal(
    split.teamAnswered + split.coordinators + split.otherStaff + split.unattributed + split.missed,
    split.total,
  );
});

test('the override map is what volume credit uses', () => {
  const prev = process.env.RC_EXT_TO_EMPLOYEE_IDS;
  try {
    process.env.RC_EXT_TO_EMPLOYEE_IDS = '103=1';
    const from = '8045559401';
    const call = stCall({ from, type: 'Abandoned' });
    annotateInbound([call], indexRcRecords([
      rcSession({
        id: 'ovr',
        from,
        legs: [
          queueLeg({ duration: 90, name: 'Customer Care' }),
          userLeg({ ext: '103', name: 'Cherie McKesson', duration: 40 }),
        ],
      }),
    ]), OVERFLOW);
    assert.equal(call._rc.talkerExt, '103');
    const { rows } = peopleForWindow({
      employees: new Map([[1, { id: 1, name: 'Override Person' }]]),
      calls: [call],
      jobs: [],
      dayStart: DAY_START,
      dayEnd: DAY_END,
      trailStart: DAY_START,
      trailEnd: DAY_END,
      now: DAY_END,
      leadsReady: false,
      csrIds: [1],
      hideIds: [],
    });
    assert.equal(rows[0].inbound, 1);
    assert.equal(rows[0].n, 'Override Person');
  } finally {
    if (prev == null) delete process.env.RC_EXT_TO_EMPLOYEE_IDS;
    else process.env.RC_EXT_TO_EMPLOYEE_IDS = prev;
  }
});

test('coordinator ids are Claire, Ivie, and Paul; other staff is Amy, Carli, and Lyra', () => {
  const prevC = process.env.CC_COORDINATOR_EMPLOYEE_IDS;
  const prevS = process.env.OTHER_STAFF_EMPLOYEE_IDS;
  try {
    delete process.env.CC_COORDINATOR_EMPLOYEE_IDS;
    delete process.env.OTHER_STAFF_EMPLOYEE_IDS;
    assert.deepEqual(ccCoordinatorEmployeeIds(), [CLAIRE, IVIE, PAUL]);
    assert.deepEqual([...DEFAULT_CC_COORDINATOR_EMPLOYEE_IDS], [CLAIRE, IVIE, PAUL]);
    assert.deepEqual(otherStaffEmployeeIds(), [AMY, CARLI, LYRA]);
    assert.deepEqual([...DEFAULT_OTHER_STAFF_EMPLOYEE_IDS], [AMY, CARLI, LYRA]);
    assert.equal(DEFAULT_CC_COORDINATOR_EMPLOYEE_IDS.includes(LYRA), false);
    process.env.CC_COORDINATOR_EMPLOYEE_IDS = '   ';
    process.env.OTHER_STAFF_EMPLOYEE_IDS = '   ';
    assert.deepEqual(ccCoordinatorEmployeeIds(), [CLAIRE, IVIE, PAUL]);
    assert.deepEqual(otherStaffEmployeeIds(), [AMY, CARLI, LYRA]);
    process.env.OTHER_STAFF_EMPLOYEE_IDS = '9, nope';
    assert.deepEqual(otherStaffEmployeeIds(), [9]);
  } finally {
    if (prevC == null) delete process.env.CC_COORDINATOR_EMPLOYEE_IDS;
    else process.env.CC_COORDINATOR_EMPLOYEE_IDS = prevC;
    if (prevS == null) delete process.env.OTHER_STAFF_EMPLOYEE_IDS;
    else process.env.OTHER_STAFF_EMPLOYEE_IDS = prevS;
  }
});

test('coordinators are Claire, Ivie, and Paul; Lyra is other staff; CSR rows stay put', () => {
  const claireIn = stCall({ from: '8045559501', type: 'Abandoned' });
  const paulIn = stCall({ from: '8045559505', type: 'Abandoned' });
  const ivieOut = stCall({
    direction: 'Outbound', type: 'Excused', agent: IVIE, from: '8045550000',
  });
  ivieOut.leadCall.to = '8045559502';
  const lyraLead = stCall({
    from: '8045559503', type: 'Booked', agent: LYRA,
  });
  lyraLead.leadCall.customer = { id: 9503 };
  const cherieIn = stCall({ from: '8045559504', type: 'Abandoned' });
  const wes = stCall({ from: '8045559506', type: 'Abandoned' });
  annotateInbound([claireIn, paulIn, cherieIn, wes], indexRcRecords([
    rcSession({
      id: 'cc-claire', from: '8045559501',
      legs: [queueLeg({ duration: 80 }), userLeg({ ext: '113', name: 'Claire Yu', duration: 55 })],
    }),
    rcSession({
      id: 'cc-paul', from: '8045559505',
      legs: [userLeg({ ext: '114', name: 'Paul Maskarino', duration: 40 })],
    }),
    rcSession({
      id: 'cc-cherie', from: '8045559504',
      legs: [userLeg({ ext: '103', name: 'Cherie McKesson', duration: 40 })],
    }),
    rcSession({
      id: 'wes', from: '8045559506',
      legs: [userLeg({ ext: '116', name: 'Wes Moore', duration: 40 })],
    }),
  ]), OVERFLOW);

  const jobs = [{
    id: 1,
    createdOn: AT,
    createdById: LYRA,
    customerId: 9503,
    jobTypeId: 1,
    jobStatus: 'Scheduled',
  }, {
    id: 2,
    createdOn: AT,
    createdById: CHERIE,
    customerId: 1,
    jobTypeId: 1,
    jobStatus: 'Scheduled',
  }];

  const { rows, coordinators, otherStaff, team } = people(
    [claireIn, paulIn, ivieOut, lyraLead, cherieIn, wes],
    { csrIds: [CHERIE, KRIS], jobs },
  );
  assert.deepEqual(rows.map((r) => r.n), ['Cherie McKesson', 'Kris Ranario']);
  assert.equal(row(rows, 'Cherie McKesson').inbound, 1);
  assert.equal(row(rows, 'Cherie McKesson').booked, 1);
  assert.equal(rows.some((r) => /Claire|Ivie|Paul|Lyra|Amy/.test(r.n)), false);

  assert.equal(coordinators.n, 'Client Coordinators');
  assert.equal(coordinators.inbound, 2);
  assert.equal(coordinators.outbound, 1);
  assert.equal(coordinators.booked, 0);
  assert.equal(otherStaff.n, 'Other staff');
  assert.equal(otherStaff.inbound, 1);
  assert.equal(otherStaff.leads, 1);
  assert.equal(otherStaff.bookedLeads, 1);
  assert.equal(otherStaff.booked, 1);
  assert.equal(team.inbound, 1);
  assert.equal(team.booked, 1);
  assert.equal(team.outbound, 0);

  const split = splitInboundHours(
    [claireIn, paulIn, ivieOut, lyraLead, cherieIn, wes],
    { csrIds: [CHERIE, KRIS] },
  );
  assert.equal(split.teamAnswered, 1);
  assert.equal(split.coordinators, 2);
  assert.equal(split.otherStaff, 1);
  assert.equal(split.unattributed, 1);
  assert.equal(split.missed, 0);
  assert.equal(
    split.teamAnswered + split.coordinators + split.otherStaff + split.unattributed + split.missed,
    split.total,
  );
});

test('a CSR who is also listed as a coordinator keeps their own row', () => {
  const call = stCall({ from: '8045559601', type: 'Booked', agent: CHERIE });
  const { rows, coordinators } = people([call], {
    csrIds: [CHERIE],
    coordinatorIds: [CHERIE, CLAIRE],
  });
  assert.deepEqual(rows.map((r) => r.n), ['Cherie McKesson']);
  assert.equal(rows[0].inbound, 1);
  assert.equal(coordinators.inbound, 0);
  assert.equal(coordinators.n, 'Client Coordinators');
});

test('a queue-only accept is a miss, credited to nobody', () => {
  const from = '8045559701';
  const call = stCall({ from, type: 'Abandoned' });
  annotateInbound([call], indexRcRecords([
    rcSession({
      id: 'queue-only',
      from,
      legs: [queueLeg({ duration: 40, name: 'Customer Care Queue' })],
    }),
  ]), OVERFLOW);
  assert.equal(call._rc.talkerExt, null);
  assert.equal(call._rc.answered, false);
  assert.equal(call._rc.missed, true);
  const { rows, coordinators, otherStaff, team } = people([call], { csrIds: [CHERIE] });
  assert.equal(row(rows, 'Cherie McKesson').inbound, 0);
  assert.equal(coordinators.inbound, 0);
  assert.equal(otherStaff.inbound, 0);
  assert.equal(team.inbound, 0);
  const split = splitInboundHours([call], { csrIds: [CHERIE] });
  assert.equal(split.coordinators, 0);
  assert.equal(split.teamAnswered, 0);
  assert.equal(split.otherStaff, 0);
  assert.equal(split.unattributed, 0);
  assert.equal(split.missed, 1);
  assert.equal(
    split.teamAnswered + split.coordinators + split.otherStaff + split.unattributed + split.missed,
    split.total,
  );
});

test('Carli on extension 104 joins other staff; Wes on 116 stays unmapped', () => {
  const carli = stCall({ from: '8045559901', type: 'Abandoned' });
  const wes = stCall({ from: '8045559902', type: 'Abandoned' });
  annotateInbound([carli, wes], indexRcRecords([
    rcSession({
      id: 'carli', from: '8045559901',
      legs: [userLeg({ ext: '104', name: 'Carli Hagenbuch', duration: 40 })],
    }),
    rcSession({
      id: 'wes-2', from: '8045559902',
      legs: [userLeg({ ext: '116', name: 'Wes Moore', duration: 40 })],
    }),
  ]), OVERFLOW);
  assert.equal(carli._rc.talkerExt, '104');
  assert.equal(wes._rc.talkerExt, '116');
  const { rows, coordinators, otherStaff } = people([carli, wes], { csrIds: [CHERIE] });
  assert.deepEqual(rows.map((r) => r.n), ['Cherie McKesson']);
  assert.equal(rows[0].inbound, 0);
  assert.equal(coordinators.inbound, 0);
  assert.equal(otherStaff.inbound, 1);
  const split = splitInboundHours([carli, wes], { csrIds: [CHERIE] });
  assert.equal(split.otherStaff, 1);
  assert.equal(split.coordinators, 0);
  assert.equal(split.unattributed, 1);
  assert.equal(
    split.teamAnswered + split.coordinators + split.otherStaff + split.unattributed + split.missed,
    split.total,
  );
});

test('a forwarded Ring Directly leg credits the person named on it', () => {
  const from = '8045551710';
  const call = stCall({ from, type: 'Abandoned' });
  const records = [rcSession({
    id: 'fwd-name',
    from,
    legs: [
      queueLeg({ duration: 30, name: 'Main Menu (Draft)', ext: '1001' }),
      {
        action: 'Ring Directly',
        direction: 'Outbound',
        result: 'Call connected',
        duration: 95,
        durationMs: 95_000,
        startTime: AT,
        from: { name: 'Main Menu (Draft)', extensionNumber: '1001' },
        to: { phoneNumber: '+18045551212', name: 'Cherie McKesson' },
      },
    ],
  })];
  assert.equal(talkingExtension(records, OVERFLOW), '103');
  annotateInbound([call], indexRcRecords(records), OVERFLOW);
  assert.equal(call._rc.answered, true);
  assert.equal(call._rc.missed, false);
  const { rows } = people([call]);
  assert.equal(row(rows, 'Cherie McKesson').inbound, 1);
  assert.equal(row(rows, 'Kris Ranario').inbound, 0);
});

test('a Ring Directly leg with no name credits the extension that was ringing', () => {
  const from = '8045551711';
  const records = [rcSession({
    id: 'fwd-ring',
    from,
    legs: [
      {
        result: 'No Answer',
        duration: 6,
        durationMs: 6_000,
        startTime: AT,
        from: { phoneNumber: `+1${from}` },
        to: { extensionNumber: '103', name: 'Cherie McKesson' },
      },
      {
        action: 'Ring Directly',
        direction: 'Outbound',
        result: 'Call connected',
        duration: 80,
        durationMs: 80_000,
        startTime: AT,
        from: { name: 'Customer Care Queue', extensionNumber: '51' },
        to: { phoneNumber: '+18045551212' },
      },
    ],
  })];
  assert.equal(talkingExtension(records, OVERFLOW), '103');
  const call = stCall({ from, type: 'Abandoned' });
  annotateInbound([call], indexRcRecords(records), OVERFLOW);
  assert.equal(call._rc.answered, true);
  assert.equal(call._rc.talkerExt, '103');
  const { rows } = people([call]);
  assert.equal(row(rows, 'Cherie McKesson').inbound, 1);
});

test('a forwarded leg matches a roster name the alias list does not have', () => {
  const records = [rcSession({
    id: 'roster-name',
    from: '8045551712',
    legs: [{
      action: 'Ring Directly',
      result: 'Call connected',
      duration: 40,
      durationMs: 40_000,
      startTime: AT,
      to: { phoneNumber: '+18045550199', name: 'Riley Chen' },
    }],
  })];
  assert.equal(talkingExtension(records, OVERFLOW), null);
  const roster = new Map([[CHERIE, { id: CHERIE, name: 'Riley Chen' }]]);
  assert.equal(talkingExtension(records, OVERFLOW, roster), '103');

  const callerNamed = [rcSession({
    id: 'caller-name',
    from: '8045551713',
    legs: [{
      action: 'Ring Directly',
      result: 'Call connected',
      duration: 40,
      durationMs: 40_000,
      startTime: AT,
      from: { phoneNumber: '+18045551713', name: 'Cherie McKesson' },
      to: { phoneNumber: '+18045550199' },
    }],
  })];
  assert.equal(talkingExtension(callerNamed, OVERFLOW), null);
});

test('Booked calls credit the ServiceTitan closer, not the first RingCentral talker', () => {
  const TANISHA = 310014743;
  employees.set(TANISHA, { id: TANISHA, name: 'Tanisha Kane' });
  const mk = (from, ext, name) => {
    const call = stCall({ from, type: 'Booked', agent: TANISHA });
    const rec = rcSession({
      id: from,
      from,
      legs: [
        queueLeg({ duration: 40 }),
        userLeg({ ext, name, duration: 80 }),
      ],
    });
    return { call, rec };
  };
  const cherie = mk('8045551051', '103', 'Cherie McKesson');
  const claire = mk('8045551052', '113', 'Claire Yu');
  const paul = mk('8045551053', '114', 'Paul Maskarino');
  const calls = [cherie.call, claire.call, paul.call];
  annotateInbound(calls, indexRcRecords([cherie.rec, claire.rec, paul.rec]), OVERFLOW);
  assert.equal(cherie.call._rc.talkerExt, '103');
  assert.equal(claire.call._rc.talkerExt, '113');
  assert.equal(paul.call._rc.talkerExt, '114');
  const { rows } = people(calls, { csrIds: [TANISHA, CHERIE, CLAIRE, PAUL] });
  assert.equal(row(rows, 'Tanisha Kane').inbound, 3);
  assert.equal(row(rows, 'Cherie McKesson').inbound, 0);
  assert.equal(row(rows, 'Claire Yu').inbound, 0);
  assert.equal(row(rows, 'Paul Maskarino').inbound, 0);
});

test('a call with no ServiceTitan agent credits the RingCentral talker', () => {
  const from = '8045551054';
  const call = stCall({ from, type: 'Abandoned' });
  annotateInbound([call], indexRcRecords([
    rcSession({
      id: 'no-agent',
      from,
      legs: [userLeg({ ext: '103', name: 'Cherie McKesson', duration: 70 })],
    }),
  ]), OVERFLOW);
  assert.equal(call._rc.talkerExt, '103');
  assert.equal(call._rc.answered, true);
  const { rows } = people([call]);
  assert.equal(row(rows, 'Cherie McKesson').inbound, 1);
  assert.equal(row(rows, 'Kris Ranario').inbound, 0);
});

test('one session matched to two ServiceTitan rows credits the agent once', () => {
  const at = '2026-11-12T20:57:00.000Z'; // 3:57 PM ET
  const from = '8045551409';
  const session = rcSession({
    id: 'long-409',
    from,
    at,
    duration: 409,
    legs: [
      queueLeg({ duration: 409, at, name: 'Customer Care Queue' }),
      userLeg({ ext: '103', name: 'Cherie McKesson', duration: 400, at }),
    ],
  });
  const excused = stCall({ type: 'Excused', from, at, agent: CHERIE });
  excused.leadCall.duration = '00:00:02';
  const unbooked = stCall({
    type: 'Unbooked',
    from,
    agent: CHERIE,
    at: new Date(Date.parse(at) + 3000).toISOString(),
  });
  unbooked.leadCall.duration = '00:07:16';
  annotateInbound([excused, unbooked], indexRcRecords([session]), OVERFLOW);
  assert.equal(excused._rc.duplicate, true);
  assert.equal(excused._rc.answered, false);
  assert.equal(unbooked._rc.matched, true);
  assert.equal(unbooked._rc.talkerExt, '103');
  const { rows, team } = people([excused, unbooked]);
  assert.equal(row(rows, 'Cherie McKesson').inbound, 1);
  assert.equal(row(rows, 'Kris Ranario').inbound, 0);
  assert.equal(team.inbound, 1);
  const split = splitInboundHours([excused, unbooked], { csrIds: [CHERIE, KRIS] });
  assert.equal(split.teamAnswered, 1);
  assert.equal(split.missed, 0);
  assert.equal(split.unattributed, 1);
  assert.equal(
    split.teamAnswered + split.coordinators + split.otherStaff + split.unattributed + split.missed,
    split.total,
  );
});

test('a department accept does not inherit an extension that was only ringing', () => {
  // Dec 16, 9:37 AM. Kris talked 137s. Briana's phone was offline at the
  // start, so the main-number accept — longer than Kris's leg and carrying
  // no extension — used to be credited to Briana.
  const from = '8045551714';
  const later = new Date(Date.parse(AT) + 20_000).toISOString();
  const call = stCall({ from, type: 'Abandoned' });
  annotateInbound([call], indexRcRecords([
    rcSession({
      id: 'dept',
      from,
      duration: 176,
      legs: [
        {
          action: 'Phone Call', result: 'Accepted', duration: 176, durationMs: 176_000, startTime: AT,
          from: { name: 'Richmond Main - WIRELESS CALLER' },
          to: { phoneNumber: '+17579078900' },
        },
        {
          action: 'Phone Call', result: 'Accepted', duration: 13, durationMs: 13_000, startTime: AT,
          from: { name: 'WIRELESS CALLER' },
          to: { name: 'Main Menu (Draft)', phoneNumber: '+18043628463' },
        },
        {
          action: 'Phone Call', result: 'Accepted', duration: 162, durationMs: 162_000, startTime: later,
          from: { name: 'Richmond Main - WIRELESS CALLER' },
          to: { name: 'Richmond Main' },
        },
        {
          action: 'VoIP Call', result: 'IP Phone Offline', duration: 0, durationMs: 0, startTime: AT,
          from: { name: 'Briana Logan' },
          to: { extensionNumber: '109', phoneNumber: '+18043628463' },
        },
        {
          action: 'VoIP Call', result: 'Call connected', duration: 137, durationMs: 137_000, startTime: later,
          from: { name: 'Kris Ranario' },
          to: { extensionNumber: '110', phoneNumber: '+18043628463' },
        },
      ],
    }),
  ]), OVERFLOW);
  assert.equal(call._rc.talkerExt, '110');
  assert.equal(call._rc.answered, true);
  assert.equal(call._rc.broadly, false);
  const { rows } = people([call], { csrIds: [CHERIE, KRIS] });
  assert.equal(row(rows, 'Kris Ranario').inbound, 1);
});

test('a queue leg longer than 10 seconds does not make a short handset connection answered', () => {
  const from = '8045551715';
  const call = stCall({ from, type: 'Abandoned' });
  annotateInbound([call], indexRcRecords([
    rcSession({
      id: 'short-handset',
      from,
      duration: 29,
      legs: [
        {
          action: 'Phone Call', result: 'Accepted', duration: 29, durationMs: 29_000, startTime: AT,
          to: { phoneNumber: '+17579078900' },
          from: { name: 'Richmond Main - WIRELESS CALLER' },
        },
        {
          action: 'VoIP Call', result: 'Call connected', duration: 7, durationMs: 7_000, startTime: AT,
          from: { name: 'Kris Ranario' },
          to: { extensionNumber: '110', phoneNumber: '+18043628463' },
        },
      ],
    }),
  ]), OVERFLOW);
  assert.equal(call._rc.talkerExt, null);
  assert.equal(call._rc.answered, false);
  assert.equal(call._rc.missed, true);
});

test('FindMe to Broadly is not reached when the only other accepts are the queue', () => {
  const from = '8045551716';
  const call = stCall({ from, type: 'Abandoned' });
  annotateInbound([call], indexRcRecords([
    rcSession({
      id: 'broadly-queue',
      from,
      duration: 284,
      legs: [
        {
          action: 'Phone Call', result: 'Accepted', duration: 284, durationMs: 284_000, startTime: AT,
          to: { phoneNumber: '+18043628463' },
          from: { name: 'Client Coordinators - RYAN BARNES' },
        },
        {
          action: 'Phone Call', result: 'Accepted', duration: 266, durationMs: 266_000, startTime: AT,
          to: { name: 'Client Coordinators' },
          from: { name: 'Client Coordinators - RYAN BARNES' },
        },
        {
          action: 'VoIP Call', result: 'No Answer', duration: 30, durationMs: 30_000, startTime: AT,
          from: { name: 'Ivie Villagracia' },
          to: { extensionNumber: '115', phoneNumber: '+18043628463' },
        },
        {
          action: 'FindMe', result: 'Call connected', duration: 73, durationMs: 73_000, startTime: AT,
          direction: 'Outbound',
          from: { name: 'Client Coordinators' },
          to: { phoneNumber: '+18047814293' },
        },
      ],
    }),
  ]), OVERFLOW);
  assert.equal(call._rc.answered, false);
  assert.equal(call._rc.broadly, true);
  assert.equal(call._rc.missed, false);
  assert.equal(call._rc.talkerExt, null);
});

test('a NotLead that never leaves the menu is a miss, even when the menu leg also carries the main number', () => {
  const from = '8045551717';
  const call = stCall({ from, type: 'NotLead' });
  annotateInbound([call], indexRcRecords([
    rcSession({
      id: 'menu-only',
      from,
      duration: 24,
      legs: [
        {
          action: 'Phone Call', result: 'Accepted', duration: 24, durationMs: 24_000, startTime: AT,
          from: { phoneNumber: `+1${from}`, name: 'NEWBY ASHLEY' },
          to: { phoneNumber: '+18043628463' },
        },
        {
          action: 'Phone Call', result: 'Accepted', duration: 24, durationMs: 24_000, startTime: AT,
          from: { phoneNumber: `+1${from}`, name: 'NEWBY ASHLEY' },
          to: { name: 'Main Menu (Draft)', phoneNumber: '+18043628463' },
        },
      ],
    }),
  ]), OVERFLOW);
  assert.equal(call._rc.answered, false);
  assert.equal(call._rc.missed, true);
  assert.equal(call._rc.broadly, false);
  assert.equal(call._rc.talkerExt, null);
});

test('a hidden CSR stays in the team total and is not copied onto other staff', () => {
  const call = stCall({ from: '8045559801', type: 'Booked', agent: AMY });
  const roster = { csrIds: [CHERIE, AMY], hideIds: [AMY] };
  const { rows, otherStaff, team } = people([call], roster);
  assert.deepEqual(rows.map((r) => r.n), ['Cherie McKesson']);
  assert.equal(team.inbound, 1);
  assert.equal(otherStaff.inbound, 0);
  const split = splitInboundHours([call], roster);
  assert.equal(split.teamAnswered, 0);
  assert.equal(split.otherStaff, 0);
  assert.equal(split.coordinators, 0);
  assert.equal(split.unattributed, 1);
  assert.equal(
    split.teamAnswered + split.coordinators + split.otherStaff + split.unattributed + split.missed,
    split.total,
  );
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { cfg } from '../src/config.js';
import { snapshot } from '../src/poll/index.js';

test('the ticker counts every job created today, including coordinators', () => {
  const prev = cfg.rules.estimateJobTypeIds.slice();
  cfg.rules.estimateJobTypeIds = [9];
  try {
    const snap = snapshot({
      booked: [
        { jobStatus: 'Scheduled', jobTypeId: 1, businessUnitId: 10, createdById: 1 },
        { jobStatus: 'Scheduled', jobTypeId: 1, businessUnitId: 10, createdById: 1 },
        { jobStatus: 'Scheduled', jobTypeId: 1, businessUnitId: 10, createdById: 1 },
        { jobStatus: 'Scheduled', jobTypeId: 9, businessUnitId: 11, createdById: 99 },
      ],
      dispatch: [],
      calls: { ok: true, handled: 0, missedCallers: 0, abandonPct: null },
      churn: null,
      people: {
        ready: true,
        rows: [{ n: 'Jordan Hale', booked: 1, est: 0 }],
        team: { booked: 3, est: 0 },
        coordinators: { booked: 1, est: 1 },
      },
    }, -1);

    assert.equal(snap.csrs.length, 1);
    assert.equal(snap.team.booked, 3);
    assert.equal(snap.jobsBooked, 4);
    assert.equal(snap.jobsEst, 1);
    assert.equal(snap.bus.reduce((s, b) => s + b.booked, 0), 4);
    assert.equal(snap.bus.reduce((s, b) => s + b.est, 0), 1);
    assert.match(snap.ticker, /3 work jobs booked today · 1 estimates/);
    assert.doesNotMatch(snap.ticker, /3 work jobs booked today · 0 estimates/);
  } finally {
    cfg.rules.estimateJobTypeIds = prev;
  }
});

test('company jobs booked stay ahead of the CSR subtotal when a coordinator types a job', () => {
  const snap = snapshot({
    booked: [
      { jobStatus: 'Scheduled', jobTypeId: 1, businessUnitId: 10, createdById: 1 },
      { jobStatus: 'Completed', jobTypeId: 1, businessUnitId: 20, createdById: 322116688, recallForId: 55 },
    ],
    dispatch: [
      { jobStatus: 'Scheduled', businessUnitId: 10 },
      { jobStatus: 'Scheduled', businessUnitId: 10 },
    ],
    calls: { ok: true, handled: 0, missedCallers: 0, abandonPct: null },
    churn: null,
    people: {
      ready: true,
      rows: [{ n: 'Jordan Hale', booked: 1, est: 0 }],
      team: { booked: 1, est: 0 },
      coordinators: { booked: 1, est: 0 },
    },
  }, -1);

  assert.equal(snap.team.booked, 1);
  assert.equal(snap.jobsBooked, 2);
  assert.equal(snap.jobsEst, 0);
  assert.equal(snap.bus.reduce((s, b) => s + b.booked, 0), snap.jobsBooked);
  assert.equal(snap.jobsBooked - snap.bus.reduce((s, b) => s + b.disp, 0), 0);
});

test('the inbound split names Broadly and keeps hidden CSRs on team', () => {
  const hidden = {
    leadCall: {
      direction: 'Inbound',
      callType: 'Booked',
      from: '8045550101',
      receivedOn: '2026-11-12T15:00:00.000Z',
      duration: '00:02:00',
      agent: { id: 2, name: 'Hidden CSR' },
    },
  };
  const broadly = {
    leadCall: {
      direction: 'Inbound',
      callType: 'Abandoned',
      from: '8045550102',
      receivedOn: '2026-11-12T15:05:00.000Z',
      duration: '00:01:00',
      agent: null,
    },
    _rc: { answered: false, missed: false, broadly: true, matched: true },
  };
  const unmatched = {
    leadCall: {
      direction: 'Inbound',
      callType: 'Unbooked',
      from: '8045550103',
      receivedOn: '2026-11-12T15:10:00.000Z',
      duration: '00:02:00',
      agent: { id: 77, name: 'New Hire' },
    },
  };

  const prevRoster = cfg.rules.csrEmployeeIds.slice();
  const prevHide = cfg.rules.csrHideEmployeeIds.slice();
  cfg.rules.csrEmployeeIds = [1, 2];
  cfg.rules.csrHideEmployeeIds = [2];
  try {
    const snap = snapshot({
      booked: [],
      dispatch: [],
      calls: { ok: true, handled: 3, missedCallers: 0, abandonPct: 0 },
      rawCalls: [hidden, broadly, unmatched],
      churn: null,
      people: { ready: true, rows: [], team: { booked: 0, est: 0 } },
    }, -1);

    assert.equal(snap.teamAnswered, 1);
    assert.equal(snap.broadlyInbound, 1);
    assert.equal(snap.unattributed, 1);
    assert.equal(snap.missedCalls, 0);
    assert.equal(
      snap.teamAnswered + snap.coordinatorsAnswered + snap.otherStaffAnswered
        + snap.broadlyInbound + snap.unattributed + snap.missedCalls,
      snap.callsHandled,
    );
  } finally {
    cfg.rules.csrEmployeeIds = prevRoster;
    cfg.rules.csrHideEmployeeIds = prevHide;
  }
});

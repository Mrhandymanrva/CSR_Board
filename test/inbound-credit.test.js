import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { localDayStart } from '../src/config.js';
import { classifyCall, summarizeRc } from '../src/domain/callClass.js';
import { reduceCalls } from '../src/domain/demand.js';
import { tallyCallVolume } from '../src/domain/leads.js';
import { overflowNumbers } from '../src/rc/client.js';

/**
 * Regression for the Dec 15–16 2026 audit. The fixtures are the read-only
 * RingCentral detailed log and ServiceTitan rows from that audit, condensed
 * to one line per leg. `tc` / `t_person` / `t_broadly` are the independent
 * recompute: a real person leg of at least 10 seconds, never the main
 * number, a department queue, the menu, or the Broadly overflow.
 */

const OVERFLOW = overflowNumbers();
const OFFICE = '+18043628463';

const ID = {
  briana: 258517659,
  cherie: 200002561,
  kris: 316690094,
  rick: 311921192,
  tanisha: 310014743,
  tiffany: 231746536,
  amy: 223117800,
  carli: 280123806,
  paul: 351468985,
  claire: 322116688,
  ivie: 322135443,
  lyra: 316508824,
};

const NAME_TO_ID = {
  'Briana Logan': ID.briana,
  'Cherie': ID.cherie,
  'Cheri McKesson': ID.cherie,
  'Cherie McKesson': ID.cherie,
  'Kris Ranario': ID.kris,
  'Rick.J': ID.rick,
  'Rick Jones': ID.rick,
  'Tanisha': ID.tanisha,
  'Tanisha Kane': ID.tanisha,
  'TiffanyJ': ID.tiffany,
  'Tiffany Jones': ID.tiffany,
  'Claire Yu': ID.claire,
  'Ivie Villagracia': ID.ivie,
  'Paul Maskarino': ID.paul,
  'Lyra': ID.lyra,
  'Lyra Montano': ID.lyra,
  'Amy Williams': ID.amy,
  'Carli Hagenbuch': ID.carli,
};

const ID_TO_NAME = {
  [ID.briana]: 'Briana Logan',
  [ID.cherie]: 'Cherie',
  [ID.kris]: 'Kris Ranario',
  [ID.rick]: 'Rick.J',
  [ID.tanisha]: 'Tanisha',
  [ID.tiffany]: 'TiffanyJ',
  [ID.claire]: 'Claire Yu',
  [ID.ivie]: 'Ivie Villagracia',
  [ID.paul]: 'Paul Maskarino',
  [ID.lyra]: 'Lyra',
  [ID.amy]: 'Amy Williams',
  [ID.carli]: 'Carli Hagenbuch',
};

const employees = new Map(
  Object.values(ID).map((id) => [id, { id, name: ID_TO_NAME[id] }]),
);
employees.get(ID.cherie).name = 'Cherie McKesson';
employees.get(ID.tiffany).name = 'Tiffany Jones';
employees.get(ID.rick).name = 'Rick Jones';
employees.get(ID.tanisha).name = 'Tanisha Kane';
employees.get(ID.lyra).name = 'Lyra Montano';

function loadDay(day) {
  const url = new URL(`./fixtures/inbound-${day}.json`, import.meta.url);
  return JSON.parse(readFileSync(url, 'utf8'));
}

/** "9:37:40 AM" on a December day → UTC. These dates are Eastern Standard. */
function receivedOn(day, label) {
  const [y, mo, d] = day.split('-').map(Number);
  const m = String(label).match(/^(\d+):(\d+):(\d+)\s*(AM|PM)$/);
  if (!m) throw new Error(`bad time ${label}`);
  let h = Number(m[1]);
  if (m[4] === 'PM' && h !== 12) h += 12;
  if (m[4] === 'AM' && h === 12) h = 0;
  return new Date(Date.UTC(y, mo - 1, d, h + 5, Number(m[2]), Number(m[3]))).toISOString();
}

function parseParty(spec) {
  const slash = spec.indexOf('/');
  const ext = slash === -1 ? spec : spec.slice(0, slash);
  const rest = slash === -1 ? '' : spec.slice(slash + 1);
  const party = {};
  if (ext) party.extensionNumber = ext;
  if (!rest) return party;
  if (rest.startsWith('+') || /^\d{10}$/.test(rest)) {
    party.phoneNumber = rest.startsWith('+') ? rest : `+1${rest}`;
  } else {
    party.name = rest;
  }
  return party;
}

/**
 * One condensed audit leg: "VoIP Call|Call connected|137s|to:110/+18043628463|from:/Kris Ranario".
 * Start times follow the order RingCentral lists them. The long main-number
 * accept opens the call; each later ring starts strictly after the one
 * before it, which is how an offline extension was beating the person who
 * actually talked.
 */
function parseLeg(line, sessionStartMs, state) {
  const parts = line.split('|');
  if (parts.length < 5) throw new Error(`bad leg ${line}`);
  const [action, result, durRaw, toRaw, fromRaw] = parts;
  const secs = Number.parseInt(durRaw, 10);
  const to = parseParty(toRaw.replace(/^to:/, ''));
  const from = parseParty(fromRaw.replace(/^from:/, ''));
  const menu = /\b(menu|ivr|receptionist)\b/i.test(to.name || '');
  let startMs;
  if (menu || (action === 'Phone Call' && secs === state.maxDur && result === 'Accepted')) {
    startMs = sessionStartMs;
  } else if (action === 'VoIP Call') {
    startMs = state.cursor;
    state.cursor += Math.max(secs, 0.05) * 1000;
  } else {
    startMs = sessionStartMs + Math.max(0, state.maxDur - secs) * 1000;
  }
  return {
    action,
    result,
    duration: secs,
    durationMs: secs * 1000,
    startTime: new Date(startMs).toISOString(),
    direction: /ring directly|find\s*me|transfer/i.test(action) ? 'Outbound' : 'Inbound',
    from,
    to,
  };
}

function buildSession(sess, from, sessionStartMs) {
  const raw = sess.legs || [];
  const durations = raw.map((line) => Number.parseInt(line.split('|')[2], 10) || 0);
  const maxDur = durations.length ? Math.max(...durations) : 0;
  const menuLine = raw.find((line) => /\b(menu|ivr|receptionist)\b/i.test(line));
  const menuSecs = menuLine ? Number.parseInt(menuLine.split('|')[2], 10) || 0 : 0;
  const state = { maxDur, cursor: sessionStartMs + menuSecs * 1000 };
  const legs = raw.map((line) => parseLeg(line, sessionStartMs, state));
  const to = String(sess.to || '');
  return {
    id: sess.id,
    direction: 'Inbound',
    result: sess.res || 'Accepted',
    startTime: new Date(sessionStartMs).toISOString(),
    duration: sess.dur,
    durationMs: (sess.dur || 0) * 1000,
    from: { phoneNumber: `+1${from}`, name: 'Caller' },
    to: to.startsWith('+') || /^\d{10}$/.test(to.replace(/\D/g, ''))
      ? { phoneNumber: to.startsWith('+') ? to : `+${to.replace(/\D/g, '')}` }
      : { name: to || 'Main' },
    legs,
  };
}

function replay(day) {
  const rows = loadDay(day);
  const noon = new Date(receivedOn(day, '12:00:00 PM'));
  const dayStart = localDayStart(0, noon).getTime();
  const dayEnd = localDayStart(1, noon).getTime();
  const calls = rows.map((row) => {
    const at = receivedOn(day, row.t);
    const agentId = row.stAgent ? NAME_TO_ID[row.stAgent] : null;
    if (row.stAgent && agentId == null) throw new Error(`unknown agent ${row.stAgent}`);
    const call = {
      id: row.id,
      leadCall: {
        direction: 'Inbound',
        callType: row.type,
        from: row.from,
        to: OFFICE,
        receivedOn: at,
        duration: '00:01:00',
        agent: agentId ? { id: agentId, name: row.stAgent } : null,
      },
    };
    const records = (row.rc || []).map((sess) => buildSession(sess, row.from, Date.parse(at)));
    const summary = records.length ? summarizeRc(records, OVERFLOW, employees) : null;
    call._rc = classifyCall(call, summary);
    call._row = row;
    return call;
  });
  return { calls, dayStart, dayEnd };
}

function credited(call, dayStart, dayEnd) {
  const { inbound } = tallyCallVolume([call], dayStart, dayEnd);
  if (!inbound.size) return null;
  const id = [...inbound.keys()][0];
  return ID_TO_NAME[id] ?? `id:${id}`;
}

function counts(calls, dayStart, dayEnd) {
  const { inbound } = tallyCallVolume(calls, dayStart, dayEnd);
  const out = {};
  for (const [id, n] of inbound) out[ID_TO_NAME[id] ?? id] = n;
  return out;
}

function reach(calls) {
  const tally = reduceCalls(calls, { rcEnabled: true });
  const denom = tally.reachedCallers + tally.missedCallers;
  return {
    inHours: tally.handled,
    reachedCalls: tally.handled - tally.abandoned - (tally.broadly || 0),
    reachedCallers: tally.reachedCallers,
    missedCallers: tally.missedCallers,
    missedCalls: tally.abandoned,
    broadly: tally.broadly,
    pct: denom ? Math.round((100 * tally.reachedCallers) / denom) : null,
    pctText: denom ? `${Math.round((100 * tally.reachedCallers) / denom)}% (${tally.reachedCallers} of ${denom})` : null,
  };
}

function assess(day) {
  const { calls, dayStart, dayEnd } = replay(day);
  const bad = [];
  for (const call of calls) {
    const row = call._row;
    const credit = credited(call, dayStart, dayEnd);
    const problems = [];
    if (Boolean(call._rc.answered) !== Boolean(row.t_person)) {
      problems.push(`answered ${call._rc.answered} vs person ${row.t_person}`);
    }
    if (Boolean(call._rc.broadly) !== Boolean(row.t_broadly)) {
      problems.push(`broadly ${call._rc.broadly} vs ${row.t_broadly}`);
    }
    if ((credit || null) !== (row.tc || null)) {
      problems.push(`credit ${credit} vs ${row.tc}`);
    }
    if (problems.length) {
      bad.push(`${row.t} #${row.id} ${row.type || '—'} ${problems.join('; ')}`);
    }
  }
  return { bad, inbound: counts(calls, dayStart, dayEnd), reach: reach(calls), calls };
}

const EXPECT_INBOUND = {
  '2026-12-16': {
    'Briana Logan': 1,
    'Cherie': 4,
    'Kris Ranario': 8,
    'Rick.J': 6,
    'Tanisha': 1,
    'TiffanyJ': 5,
    'Claire Yu': 5,
    'Ivie Villagracia': 6,
    'Paul Maskarino': 7,
    'Lyra': 2,
  },
  '2026-12-15': {
    'Briana Logan': 3,
    'Cherie': 5,
    'Kris Ranario': 12,
    'Rick.J': 5,
    'Tanisha': 3,
    'TiffanyJ': 2,
    'Claire Yu': 11,
    'Ivie Villagracia': 14,
    'Paul Maskarino': 13,
    'Lyra': 9,
  },
};

const EXPECT_REACH = {
  '2026-12-16': { reachedCallers: 44, missedCallers: 30, pct: 59 },
  // 71 of 93 callers is 76%. One caller hung up in the menu at 3:58 PM and
  // had also been sent to Broadly at 3:18 PM. The audit's 77% (71 of 92)
  // counts that person only as Broadly. The board still counts the menu
  // hang-up as a miss, so they stay in the missed-caller denominator.
  '2026-12-15': { reachedCallers: 71, missedCallers: 22, pct: 76 },
};

function find(calls, time) {
  const hit = calls.find((c) => c._row.t === time);
  if (!hit) throw new Error(`no call at ${time}`);
  return hit;
}

for (const day of ['2026-12-16', '2026-12-15']) {
  test(`${day} inbound credit matches the audit, call by call`, () => {
    const { bad, inbound, reach: reached } = assess(day);
    assert.deepEqual(bad, [], bad.slice(0, 12).join('\n'));
    assert.deepEqual(inbound, EXPECT_INBOUND[day]);
    assert.equal(reached.reachedCallers, EXPECT_REACH[day].reachedCallers);
    assert.equal(reached.missedCallers, EXPECT_REACH[day].missedCallers);
    assert.equal(reached.pct, EXPECT_REACH[day].pct);
  });
}

test('Dec 16 examples: the person who talked is credited, and overflow is not a person', () => {
  const { calls, dayStart, dayEnd } = replay('2026-12-16');
  const who = (time) => credited(find(calls, time), dayStart, dayEnd);

  // 9:37 Kris talked 137s. Briana's phone was offline. The main-number
  // accept used to inherit Briana's extension.
  const kris = find(calls, '9:37:40 AM');
  assert.equal(who('9:37:40 AM'), 'Kris Ranario');
  assert.equal(kris._rc.answered, true);
  assert.equal(kris._rc.talkerExt, '110');

  // 8:32 Lyra talked 41s, then Paul 745s. The queue accept credited Lyra.
  assert.equal(who('8:32:02 AM'), 'Paul Maskarino');
  assert.equal(find(calls, '8:32:02 AM')._rc.talkerExt, '114');

  // 8:52 Paul talked 826s. Ivie's leg was Stopped.
  assert.equal(who('8:52:47 AM'), 'Paul Maskarino');

  // 8:33, 9:45, 1:09, 1:10 rolled to Broadly after nobody answered.
  for (const time of ['8:33:51 AM', '9:45:43 AM', '1:09:12 PM', '1:10:08 PM']) {
    const call = find(calls, time);
    assert.equal(call._rc.answered, false, time);
    assert.equal(call._rc.broadly, true, time);
    assert.equal(who(time), null, time);
  }

  // Kris connected 7s and 8s. The queue leg is longer than 10s; hers is not.
  for (const time of ['12:21:52 PM', '1:14:30 PM']) {
    const call = find(calls, time);
    assert.equal(call._rc.answered, false, time);
    assert.equal(call._rc.missed, true, time);
    assert.equal(who(time), null, time);
  }
});

test('Dec 15 examples: menu-only NotLead is not answered, and Kris is not credited to Rick', () => {
  const { calls, dayStart, dayEnd } = replay('2026-12-15');
  const who = (time) => credited(find(calls, time), dayStart, dayEnd);

  const menu = find(calls, '10:34:13 AM');
  assert.equal(menu._row.type, 'NotLead');
  assert.equal(menu._rc.answered, false);
  assert.equal(menu._rc.broadly, false);
  assert.equal(menu._rc.missed, true);
  assert.equal(who('10:34:13 AM'), null);

  for (const time of ['8:37:25 AM', '8:54:35 AM', '1:40:36 PM', '2:40:15 PM', '2:01:10 PM']) {
    assert.equal(who(time), 'Kris Ranario', time);
  }
});

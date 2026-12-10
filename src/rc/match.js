import { CALL } from '../st/endpoints.js';
import { externalPhone, partyNumber } from '../domain/phone.js';

/** Findings matched ServiceTitan to the queue log within 120 seconds. */
export const MATCH_WINDOW_MS = 120_000;

/** Two ServiceTitan rows this close, sharing one RingCentral session, are
 *  one pickup. The shorter one is not a second call to credit. */
const SAME_PICKUP_MS = 30_000;

/** One extra match is always worth more than any in-window score. */
const MATCH_BONUS = 1e12;

function recStart(rec) {
  const t = Date.parse(rec?.startTime ?? '');
  return Number.isFinite(t) ? t : null;
}

function recSpan(rec) {
  const ms = Number(rec?.durationMs);
  if (Number.isFinite(ms) && ms > 0) return ms;
  const s = Number(rec?.duration);
  if (Number.isFinite(s) && s > 0) return s * 1000;
  return 0;
}

function isInboundDir(call) {
  return /inbound/i.test(CALL.direction(call) ?? '');
}

/**
 * Lower is a better pair. Time gap and duration gap count equally, in
 * milliseconds, so a 409s session sticks to the 436s row rather than the
 * 2s row that happens to share its start. Null when the starts are more
 * than `windowMs` apart, or a side has no start.
 */
export function pairScore(call, rec, windowMs = MATCH_WINDOW_MS) {
  const t = CALL.receivedAt(call);
  const s = recStart(rec);
  if (t == null || s == null) return null;
  const dt = Math.abs(s - t);
  if (dt > windowMs) return null;
  const stSecs = CALL.durationSecs(call);
  const dd = stSecs == null ? 0 : Math.abs(stSecs * 1000 - recSpan(rec));
  return dt + dd;
}

/** Index inbound account-log sessions by the caller's 10-digit number. */
export function indexRcRecords(records) {
  const byPhone = new Map();
  for (const rec of records ?? []) {
    if (!/^inbound$/i.test(rec?.direction ?? '')) continue;
    if (recStart(rec) == null) continue;
    const phone = partyNumber(rec.from);
    if (!phone) continue;
    if (!byPhone.has(phone)) byPhone.set(phone, []);
    byPhone.get(phone).push(rec);
  }
  for (const list of byPhone.values()) {
    list.sort((a, b) => recStart(a) - recStart(b));
  }
  return byPhone;
}

/**
 * Best single RingCentral session for one ServiceTitan call, ignoring
 * every other call. The poller does not use this — two calls can both
 * name the same session here. `assignRcSessions` is the one-to-one join.
 */
export function matchCall(call, index, windowMs = MATCH_WINDOW_MS) {
  if (!index) return null;
  const phone = externalPhone(call);
  const t = CALL.receivedAt(call);
  if (!phone || t == null) return null;
  const list = index.get(phone);
  if (!list?.length) return null;

  let best = null;
  let bestScore = Infinity;
  for (const rec of list) {
    const s = recStart(rec);
    if (s > t + windowMs) break;
    const score = pairScore(call, rec, windowMs);
    if (score == null || score >= bestScore) continue;
    best = rec;
    bestScore = score;
  }
  return best ? [best] : null;
}

function chooseAssignment(score) {
  const n = score.length;
  const m = score[0]?.length ?? 0;
  if (!n) return [];
  if (!m) return Array(n).fill(null);
  if (m > 20) return greedyAssignment(score);
  return minCostAssignment(score);
}

/** Best-score-first. Used only when one caller has too many sessions for
 *  the exact assignment. Still one session per call and one call per session. */
function greedyAssignment(score) {
  const n = score.length;
  const m = score[0]?.length ?? 0;
  const chosen = Array(n).fill(null);
  const usedCall = new Set();
  const usedSess = new Set();
  const edges = [];
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < m; j++) {
      if (score[i][j] == null) continue;
      edges.push([score[i][j], i, j]);
    }
  }
  edges.sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]);
  for (const [, i, j] of edges) {
    if (usedCall.has(i) || usedSess.has(j)) continue;
    usedCall.add(i);
    usedSess.add(j);
    chosen[i] = j;
  }
  return chosen;
}

/**
 * Minimum-cost maximum matching. Every in-window pair is worth taking
 * (MATCH_BONUS), and among those the smaller time+duration score wins.
 * Each call and each session is used at most once.
 */
function minCostAssignment(score) {
  const n = score.length;
  const m = score[0].length;
  let dp = new Map([[0, 0]]);
  const prev = new Map();
  for (let i = 0; i < n; i++) {
    const next = new Map();
    const consider = (mask, cost, fromMask, j) => {
      const cur = next.get(mask);
      if (cur != null && cost >= cur) return;
      next.set(mask, cost);
      prev.set(`${i + 1}|${mask}`, { fromMask, j });
    };
    for (const [mask, cost] of dp) {
      consider(mask, cost, mask, -1);
      for (let j = 0; j < m; j++) {
        if (mask & (1 << j)) continue;
        const sc = score[i][j];
        if (sc == null) continue;
        consider(mask | (1 << j), cost + Math.min(sc, MATCH_BONUS - 1) - MATCH_BONUS, mask, j);
      }
    }
    dp = next;
  }
  let bestMask = 0;
  let bestCost = dp.get(0) ?? 0;
  for (const [mask, cost] of dp) {
    if (cost < bestCost) {
      bestCost = cost;
      bestMask = mask;
    }
  }
  const chosen = Array(n).fill(null);
  let mask = bestMask;
  for (let i = n; i >= 1; i--) {
    const step = prev.get(`${i}|${mask}`);
    if (!step) break;
    if (step.j >= 0) chosen[i - 1] = step.j;
    mask = step.fromMask;
  }
  return chosen;
}

function samePickup(loser, winner) {
  const a = CALL.receivedAt(loser);
  const b = CALL.receivedAt(winner);
  if (a == null || b == null) return false;
  if (Math.abs(a - b) > SAME_PICKUP_MS) return false;
  const da = (CALL.durationSecs(loser) ?? 0) * 1000;
  const db = (CALL.durationSecs(winner) ?? 0) * 1000;
  return da < db;
}

/**
 * One RingCentral session ↔ at most one ServiceTitan row, and one row ↔
 * at most one session. Best pair by time proximity and duration.
 *
 * A shorter row that started within 30s of the row that won the session
 * is the same pickup (`duplicates`). It is not a second call to credit.
 */
export function assignRcSessions(calls, index, windowMs = MATCH_WINDOW_MS) {
  const byCall = new Map();
  const duplicates = new Set();
  for (const call of calls ?? []) byCall.set(call, []);
  if (!index) return { byCall, duplicates };

  const groups = new Map();
  for (const call of calls ?? []) {
    if (!isInboundDir(call)) continue;
    const phone = externalPhone(call);
    if (!phone || CALL.receivedAt(call) == null) continue;
    if (!index.get(phone)?.length) continue;
    if (!groups.has(phone)) groups.set(phone, []);
    groups.get(phone).push(call);
  }

  for (const [phone, groupCalls] of groups) {
    const sessions = index.get(phone);
    const full = groupCalls.map((call) => sessions.map((rec) => pairScore(call, rec, windowMs)));
    const active = [];
    for (let j = 0; j < sessions.length; j++) {
      if (full.some((row) => row[j] != null)) active.push(j);
    }
    const localScore = full.map((row) => active.map((j) => row[j]));
    const chosen = chooseAssignment(localScore);
    const winners = new Map();
    for (let i = 0; i < groupCalls.length; i++) {
      const j = chosen[i];
      if (j == null) continue;
      byCall.set(groupCalls[i], [sessions[active[j]]]);
      winners.set(j, groupCalls[i]);
    }
    for (let i = 0; i < groupCalls.length; i++) {
      if (chosen[i] != null) continue;
      for (let j = 0; j < active.length; j++) {
        if (localScore[i][j] == null) continue;
        const winner = winners.get(j);
        if (winner && samePickup(groupCalls[i], winner)) duplicates.add(groupCalls[i]);
      }
    }
  }
  return { byCall, duplicates };
}

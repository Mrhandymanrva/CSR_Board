import { rcExtensionEmployeeId, rcPartyIdentity } from '../config.js';
import { CALL, CALL_TYPE } from '../st/endpoints.js';
import { partyNumber } from './phone.js';

/**
 * Answered vs missed, once a RingCentral account call-log (view=Detailed)
 * has been joined onto the ServiceTitan row.
 *
 * A call reached a person only when that person's own leg was Accepted or
 * "Call connected" for at least 10 seconds. The leg is their handset
 * (VoIP / PstnToSip, with their extension), an accept addressed to them
 * by name or extension, or a forwarded / Ring Directly / FindMe leg to
 * their phone. The 10 seconds are measured on that leg. A main-number
 * accept, a department or queue accept, the menu, voicemail, and a
 * callback are not a person — they often span the whole call and carry
 * no extension, and they must not inherit whichever extension happened
 * to be ringing. A caller who hung up in the menu, or who was sent to
 * the Broadly / Nonstop overflow because nobody here picked up, was
 * not reached.
 *
 * `summary === null` means RingCentral matching is ON but this call did not
 * join to a log row. `summary` is never `undefined` here — the poller simply
 * does not set `_rc` when matching is off, and `isMissed` / `isAnswered` in
 * rules.js then keep the historical ServiceTitan behaviour.
 */

const HANDLED = new Set([
  CALL_TYPE.BOOKED,
  CALL_TYPE.UNBOOKED,
  CALL_TYPE.NOT_LEAD,
  CALL_TYPE.EXCUSED,
]);

function isInbound(call) {
  return /inbound/i.test(CALL.direction(call) ?? '');
}

export function isAnsweredResult(result) {
  const s = String(result ?? '').trim();
  if (!s) return false;
  if (/not\s+accepted|unanswered|not\s+answered/i.test(s)) return false;
  return /accepted|answered|call connected/i.test(s);
}

export function isUnansweredResult(result) {
  const s = String(result ?? '').trim();
  if (!s) return false;
  return /missed|no answer|voicemail|hang ?up|busy|rejected|declined|stopped|offline|gone|abandoned/i.test(s);
}

function mentionsOverflow(leg, overflow) {
  if (!leg || !overflow?.size) return false;
  const nums = [partyNumber(leg.to), partyNumber(leg.from), partyNumber(leg)];
  return nums.some((n) => n && overflow.has(n));
}

/** Dialable extension on a RingCentral party. Not `extension.id` — that is
 *  RingCentral's own id, not the number and not a ServiceTitan employee. */
function extensionNumberOf(party) {
  if (!party || typeof party !== 'object') return null;
  const n = party.extensionNumber;
  if (n == null) return null;
  const s = String(n).trim();
  return s || null;
}

function legSeconds(leg) {
  const ms = Number(leg?.durationMs);
  if (Number.isFinite(ms) && ms > 0) return ms / 1000;
  const s = Number(leg?.duration);
  if (Number.isFinite(s) && s > 0) return s;
  return 0;
}

function legStartMs(leg, rec) {
  const t = Date.parse(leg?.startTime ?? rec?.startTime ?? '');
  return Number.isFinite(t) ? t : null;
}

/** The person who talked, not the queue that accepted the session. */
function isTalkResult(result) {
  const s = String(result ?? '').trim().toLowerCase();
  return s === 'accepted' || s === 'call connected';
}

function partyLabel(...parts) {
  return parts.filter(Boolean).join(' ');
}

/** IVR, menu, queue, voicemail, auto-receptionist, callback. Not a person. */
function isSystemName(name) {
  return /\b(ivr|auto[- ]?attendant|auto[- ]?receptionist|receptionist|voicemail|company greeting|main menu|menu|call ?queue|callback)\b/i.test(name)
    || /\bqueue\b/i.test(name);
}

function isCallbackLeg(leg) {
  const text = partyLabel(leg?.action, leg?.legType, leg?.result, leg?.reason, leg?.reasonDescription, leg?.to?.name, leg?.extension?.name);
  return /\bcallback\b/i.test(text);
}

function isMenuLike(leg) {
  const text = partyLabel(leg?.action, leg?.legType, leg?.to?.name, leg?.extension?.name);
  return /\b(ivr|auto[- ]?attendant|auto[- ]?receptionist|receptionist|voicemail|company greeting|main menu|menu|callback)\b/i.test(text);
}

function actionText(leg) {
  return partyLabel(leg?.action, leg?.legType, leg?.reason, leg?.reasonDescription);
}

/** Forwarded, Ring Directly, or FindMe. The person is the destination, not the queue that sent it. */
function isForwardLeg(leg) {
  return /\b(ring\s*directly|forward(?:ed|ing)?|find\s*me)\b/i.test(actionText(leg));
}

/** A handset leg. RingCentral labels these VoIP Call, or legType PstnToSip / SipToPstn. */
function isDeviceLeg(leg) {
  return /\b(voip(?:\s*call)?|pstn\s*to\s*sip|sip\s*to\s*pstn)\b/i.test(actionText(leg));
}

function isTransferLeg(leg) {
  return /\btransfer\b/i.test(actionText(leg));
}

/**
 * A roster person named on the destination side of the leg.
 * The caller's display name is on `from` and is not the CSR.
 */
function destinationIdentity(leg, employees) {
  for (const party of [leg?.to, leg?.extension]) {
    if (!party?.name || isSystemName(party.name)) continue;
    const id = rcPartyIdentity(party.name, employees);
    if (id) return id;
  }
  return null;
}

/** An extension on the leg, or a destination name that is a roster person. */
function isPersonDestination(leg, employees) {
  if (legPersonExt(leg)) return true;
  return destinationIdentity(leg, employees) != null;
}

/**
 * A queue, IVR, menu, voicemail, callback, main-number, or department leg.
 * A Ring Directly or forward leg whose destination is a phone is a person
 * answering off-site, even when the queue name is on the `from` side.
 *
 * A menu leg often carries the company number next to its name. The name
 * is what makes it a menu; the number must not hide that. An Accepted leg
 * with no user extension and no roster name is the main number or a
 * department ("Richmond Main", "Client Coordinators"). Those span the
 * whole call and are not someone talking.
 */
function isSystemLeg(leg, employees = null) {
  if (!leg) return false;
  if (isForwardLeg(leg) && partyNumber(leg.to) && !isSystemName(leg.to?.name || '')) return false;
  const action = actionText(leg);
  if (/\b(ivr|voicemail|auto[- ]?attendant|auto[- ]?receptionist|receptionist|call ?queue|callback)\b/i.test(action)) {
    return true;
  }
  if (isCallbackLeg(leg)) return true;
  const dest = partyLabel(leg.to?.name, leg.extension?.name);
  if (isSystemName(dest)) return true;
  if (isTalkResult(leg?.result) && !isDeviceLeg(leg) && !isPersonDestination(leg, employees)) return true;
  return false;
}

/** A system leg that explains the call without a person picking up. */
function systemLegExplains(leg, employees = null) {
  if (!isSystemLeg(leg, employees)) return false;
  if (isCallbackLeg(leg)) return true;
  if (isAnsweredResult(leg?.result) || isTalkResult(leg?.result)) return true;
  if (isMenuLike(leg) && isUnansweredResult(leg?.result)) return true;
  return false;
}

/** Extension of a person on this leg. Skips a queue/menu name on the other side. */
function legPersonExt(leg) {
  const parties = [leg?.to, leg?.extension, leg?.from];
  const exts = [];
  for (const party of parties) {
    const ext = extensionNumberOf(party);
    if (!ext) continue;
    if (isSystemName(party?.name || '')) continue;
    exts.push(ext);
  }
  if (!exts.length) return null;
  return exts.find((ext) => rcExtensionEmployeeId(ext) != null) || exts[0];
}

function identityFromNames(leg, employees) {
  const parties = [leg?.to, leg?.extension, leg?.from];
  for (const party of parties) {
    if (!party?.name || isSystemName(party.name)) continue;
    // The caller's number often carries a display name. That is not the CSR.
    if (party === leg?.from && partyNumber(party) && !extensionNumberOf(party)) continue;
    const id = rcPartyIdentity(party.name, employees);
    if (id) return id;
  }
  return null;
}

/**
 * The extension that was ringing when a forwarded / Ring Directly leg
 * connected. The connected leg often has a cell number and no extension.
 */
function ringingExtension(rec, connectedLeg, overflow, employees = null) {
  const cStart = legStartMs(connectedLeg, rec);
  const cEnd = cStart == null ? null : cStart + legSeconds(connectedLeg) * 1000;
  let best = null;
  for (const leg of rec?.legs ?? []) {
    if (leg === connectedLeg) continue;
    if (mentionsOverflow(leg, overflow) || isSystemLeg(leg, employees)) continue;
    const ext = legPersonExt(leg);
    if (!ext) continue;
    const start = legStartMs(leg, rec);
    if (cStart != null && start != null) {
      const end = start + Math.max(legSeconds(leg), 1) * 1000;
      const overlaps = start <= (cEnd ?? cStart) && end >= cStart;
      const shortlyBefore = cStart >= start && cStart - start <= 45_000;
      if (!overlaps && !shortlyBefore) continue;
    }
    const mapped = rcExtensionEmployeeId(ext) != null;
    const secs = legSeconds(leg);
    const closer = cStart == null || start == null ? 0 : Math.abs(start - cStart);
    const rank = { ext, mapped, secs, closer };
    if (!best
      || (rank.mapped && !best.mapped)
      || (rank.mapped === best.mapped && rank.closer < best.closer)
      || (rank.mapped === best.mapped && rank.closer === best.closer && rank.secs > best.secs)) {
      best = rank;
    }
  }
  return best?.ext ?? null;
}

function knownCandidate(c) {
  return c.employeeId != null || (c.ext != null && rcExtensionEmployeeId(c.ext) != null);
}

/**
 * The person who talked on the RingCentral sessions already matched to one
 * ServiceTitan call.
 *
 * The longest real person leg with result Accepted or "Call connected"
 * and duration of at least 10 seconds, measured on that leg. Overflow
 * and forward-to-Broadly legs are out. So are the main-number accept,
 * department and queue accepts, IVR, menu, auto-receptionist, voicemail,
 * and callback legs. A transfer is the same conversation as the handset
 * leg already counted.
 *
 * A forwarded or Ring Directly leg often has no extension. Then the name
 * on the leg is matched to the roster / extension map, and failing that,
 * the extension that was ringing when the call connected. A queue or
 * main-number accept never borrows that extension: it has no person of
 * its own.
 *
 * Returns `{ ext, employeeId }`. Either may be null. `ext` is null when
 * no extension could be named; `employeeId` is set when the name matched
 * a roster person the extension map does not list.
 */
export function talkingParty(records, overflow, employees = null) {
  const candidates = [];
  for (const rec of records ?? []) {
    for (const leg of rec?.legs ?? []) {
      if (!isTalkResult(leg?.result)) continue;
      if (mentionsOverflow(leg, overflow)) continue;
      if (isTransferLeg(leg)) continue;
      if (isSystemLeg(leg, employees)) continue;
      const secs = legSeconds(leg);
      if (secs < 10) continue;
      const forward = isForwardLeg(leg);
      let ext = legPersonExt(leg);
      let employeeId = null;
      if (!ext) {
        // A handset leg names the CSR on `from`. An accept or a forward
        // names them on `to`. The caller's name is not a candidate.
        const named = (forward || isDeviceLeg(leg))
          ? identityFromNames(leg, employees)
          : destinationIdentity(leg, employees);
        if (named) {
          ext = named.ext;
          employeeId = named.employeeId;
        }
      }
      // Only a forward may inherit the extension that was ringing.
      if (!ext && employeeId == null && forward) ext = ringingExtension(rec, leg, overflow, employees);
      if (!ext && employeeId == null) continue;
      if (employeeId == null && ext) employeeId = rcExtensionEmployeeId(ext);
      const start = legStartMs(leg, rec);
      candidates.push({
        ext: ext ?? null,
        employeeId: employeeId ?? null,
        secs,
        start: start ?? 0,
      });
    }
  }
  if (!candidates.length) return { ext: null, employeeId: null };
  const mapped = candidates.filter(knownCandidate);
  const pool = mapped.length ? mapped : candidates;
  pool.sort((a, b) => b.secs - a.secs || b.start - a.start || String(a.ext ?? '').localeCompare(String(b.ext ?? '')));
  return { ext: pool[0].ext, employeeId: pool[0].employeeId };
}

/**
 * Extension of the person who talked. Null when the only identification
 * was a roster id with no extension, or when nobody qualified.
 */
export function talkingExtension(records, overflow, employees = null) {
  return talkingParty(records, overflow, employees).ext;
}

/**
 * Collapse every RingCentral session that belongs to one ServiceTitan call.
 * A leg answered at the Broadly / Nonstop number is overflow, not a CSR answer —
 * Broadly accepting the forward must not count as "reached a person".
 * `accepted` is a real person leg, never the IVR or the queue.
 */
export function summarizeRc(records, overflow, employees = null) {
  let broadly = false;
  let unanswered = false;
  let systemAccept = false;
  const party = talkingParty(records, overflow, employees);
  const accepted = party.ext != null || party.employeeId != null;
  for (const rec of records ?? []) {
    const legs = rec?.legs ?? [];
    const recOverflow = mentionsOverflow(rec, overflow)
      || legs.some((leg) => mentionsOverflow(leg, overflow));
    if (recOverflow) broadly = true;
    if (isUnansweredResult(rec?.result)) unanswered = true;
    if (!legs.length && isAnsweredResult(rec?.result) && !recOverflow) systemAccept = true;
    for (const leg of legs) {
      if (isUnansweredResult(leg?.result)) unanswered = true;
      if (systemLegExplains(leg, employees) && !mentionsOverflow(leg, overflow)) systemAccept = true;
    }
  }
  return {
    accepted,
    broadly,
    unanswered,
    // Broadly does not clear this. A queue accept is still not a person
    // when the call also overflowed.
    systemOnly: !accepted && systemAccept,
    talkerExt: party.ext,
    talkerId: party.employeeId,
  };
}

export function classifyCall(call, summary) {
  const stAgent = CALL.agentId(call) != null;
  const type = CALL.type(call);
  const stAbandoned = type === CALL_TYPE.ABANDONED;
  const stHandled = HANDLED.has(type);
  const human = Boolean(summary?.accepted);
  const systemOnly = Boolean(summary?.systemOnly);
  const sawBroadly = Boolean(summary?.broadly);
  // A menu, queue, main-number, or department accept is not a person, and
  // neither is a forward to Broadly. A NotLead or Excused with nobody on
  // the row does not make it one. An agent still counts — including
  // Booked/Unbooked, where that agent is the closer, and Abandoned where
  // ServiceTitan recorded someone the log called a miss.
  const answered = human || stAgent || (stHandled && !systemOnly && !sawBroadly);
  const broadly = sawBroadly && !answered;
  const matched = summary != null;
  let missed = false;
  if (isInbound(call) && !answered && !broadly) {
    if (!matched) missed = stAbandoned;
    else missed = systemOnly || Boolean(summary.unanswered) || stAbandoned;
  }
  return {
    answered,
    missed,
    broadly,
    answeredNoDisposition: isInbound(call) && answered && stAbandoned,
    matched,
    duplicate: false,
    talkerExt: summary?.talkerExt ?? null,
    talkerId: summary?.talkerId ?? null,
  };
}

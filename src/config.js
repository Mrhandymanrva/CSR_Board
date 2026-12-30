import 'dotenv/config';

const req = (k) => {
  const v = process.env[k];
  if (!v) throw new Error(`Missing required env var: ${k}`);
  return v;
};
const int = (k, d) => (process.env[k] ? parseInt(process.env[k], 10) : d);
const ids = (k) =>
  (process.env[k] || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map(Number);
const flag = (k, d = false) => {
  const v = process.env[k];
  if (v == null || v.trim() === '') return d;
  return /^(1|true|yes|on)$/i.test(v.trim());
};
/* Mason, 2026-12-17: a converted lead belongs to whoever created the job.
   `first` is the earlier rule (whoever first talked) and stays available. */
function leadOwnerMode() {
  return (process.env.LEAD_OWNER || 'closer').trim().toLowerCase() === 'first' ? 'first' : 'closer';
}

export const cfg = {
  st: {
    clientId: req('ST_CLIENT_ID'),
    clientSecret: req('ST_CLIENT_SECRET'),
    appKey: req('ST_APP_KEY'),
    tenantId: req('ST_TENANT_ID'),
    env: process.env.ST_ENV || 'production',
  },
  boardToken: req('BOARD_TOKEN'),
  tz: process.env.TZ || 'America/New_York',
  port: int('PORT', 3000),

  /* ── Branding ────────────────────────────────────────────────────
     Everything market-specific lives here so another franchise can deploy
     this unchanged. Nothing below should ever be hardcoded in board.html
     or rules.js again. */
  brand: {
    name: process.env.BRAND_NAME || 'Call Center',
    market: process.env.MARKET_LABEL || '',
    subtitle: process.env.BOARD_SUBTITLE || 'Call center — booking performance, day to date',
    /* Maps a ServiceTitan business-unit name to the short tag shown on the
       board, as `match=TAG` pairs. BU names are long ("Richmond - Level 1
       Service") and the column has ~500px, so the location is split out.
         BU_LOCATION_TAGS=richmond=RIC,hampton=NN,newport=NN
       Leave empty and the tag column simply stays blank. */
    locationTags: (process.env.BU_LOCATION_TAGS || '')
      .split(',')
      .map((pair) => pair.split('='))
      .filter((p) => p.length === 2 && p[0].trim() && p[1].trim())
      .map(([match, tag]) => ({ match: match.trim().toLowerCase(), tag: tag.trim() })),
  },
  poll: {
    today: int('POLL_TODAY_MS', 60_000),
    refs: int('POLL_REFS_MS', 3_600_000),
    week: int('POLL_WEEK_MS', 3_600_000),
    /* Today's RingCentral log. Not the 60s board poll — see src/rc/client.js. */
    rcToday: int('RC_POLL_MS', 300_000),
  },
  rules: {
    /* BOOKING_TARGET_PCT and ESTIMATE_SHARE_CAP_PCT are gone. There is no
       conversion target on this board and no cap on estimates. See rules.js. */
    avgTicket: int('AVG_TICKET_USD', 520),
    estimateJobTypeIds: ids('ESTIMATE_JOB_TYPE_IDS'),
    csrEmployeeIds: ids('CSR_EMPLOYEE_IDS'),
    /* Omitted from the people grid only. Still accumulated into the CSR
       subtotal on the team row, and counted under team in the inbound
       split. Company jobs booked, net, and the ticker count every
       non-canceled job created today. Counted only when the roster would
       have counted them: if CSR_EMPLOYEE_IDS is pinned, a hidden id has
       to be in that list too. */
    csrHideEmployeeIds: ids('CSR_HIDE_EMPLOYEE_IDS'),
    opportunityCallReasonIds: ids('OPPORTUNITY_CALL_REASON_IDS'),
    statusSource: process.env.STATUS_SOURCE || 'none',
    /* Calls arriving when the office is shut are not a service failure — 97% of
       them go unanswered because nobody is there, and including them reported
       53% abandonment where the real in-hours figure is 35%. Every call metric
       is computed inside these hours. Derived from the tenant's own abandon
       curve, which steps cleanly from 33-49% in-hours to 95-100% outside. */
    openHour: int('BUSINESS_OPEN_HOUR', 8),
    closeHour: int('BUSINESS_CLOSE_HOUR', 16),
    openDays: (process.env.BUSINESS_DAYS || 'Mon,Tue,Wed,Thu,Fri')
      .split(',').map((s) => s.trim()).filter(Boolean),
    /* Days a missed caller gets to come back through the text-back loop before
       the opportunity counts as unrecovered. Observed median lag is 2.1 days. */
    recoveryDays: int('RECOVERY_WINDOW_DAYS', 7),
    /* Lead definition, Mason 2026-12-17. Defaults are the approved decisions.
       See the header of src/domain/leads.js before changing any of these. */
    leadTriggerLookbackDays: int('LEAD_TRIGGER_LOOKBACK_DAYS', 7),
    leadOutboundMinSecs: int('LEAD_OUTBOUND_MIN_SECS', 30),
    leadUnworkedPreDays: int('LEAD_UNWORKED_PRE_DAYS', 1),
    leadOwner: leadOwnerMode(),
    /* Excused with no reason, and "Inquiry Only", are not leads.
       A cold outbound call, with no booking / CRM lead / missed call
       in the lookback, is not a lead either. */
    leadCountExcusedNoReason: flag('LEAD_COUNT_EXCUSED_NOREASON', false),
    leadCountInquiryOnly: flag('LEAD_COUNT_INQUIRY_ONLY', false),
    leadCountUntriggeredOutbound: flag('LEAD_COUNT_UNTRIGGERED_OUTBOUND', false),
  },
};

/* RingCentral extension → ServiceTitan employee id.
   Used only to credit an inbound call to the person who actually talked,
   when ServiceTitan stored no agent (accepted in RingCentral, no disposition).
   These are extension numbers and employee ids, not secrets.
   Another office replaces the whole map with RC_EXT_TO_EMPLOYEE_IDS
   (`ext=stId,ext=stId`). Unset or blank keeps this default. A non-empty
   value does not merge — extensions left out of the override are unmapped. */
export const DEFAULT_RC_EXT_TO_EMPLOYEE = Object.freeze({
  '109': 258517659, // Briana Logan
  '103': 200002561, // Cherie / Cheri McKesson
  '110': 316690094, // Kris Ranario
  '107': 311921192, // Rick.J / Rick Jones
  '105': 310014743, // Tanisha / Tanisha Kane
  '108': 231746536, // TiffanyJ / Tiffany Jones
  '102': 223117800, // AmyW / Amy Williams
  '104': 280123806, // CarliH / Carli Hagenbuch — Dispatch
  '114': 351468985, // Paul Maskarino — Dispatch, Client Coordinator
  '113': 322116688, // Claire Yu
  '115': 322135443, // Ivie Villagracia
  '111': 316508824, // Lyra Montano
  // Extension 116 is Wes Moore in RingCentral (extension id 2931152027),
  // not a second Claire Yu line. It is left unmapped.
});

export function rcExtToEmployeeMap() {
  const raw = process.env.RC_EXT_TO_EMPLOYEE_IDS;
  if (raw == null || raw.trim() === '') return { ...DEFAULT_RC_EXT_TO_EMPLOYEE };
  const map = {};
  for (const part of raw.split(',')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const ext = part.slice(0, eq).trim();
    const id = Number(part.slice(eq + 1).trim());
    if (!ext || !Number.isFinite(id)) continue;
    map[ext] = id;
  }
  return map;
}

/** ServiceTitan employee id for a RingCentral extension, or null if unmapped. */
export function rcExtensionEmployeeId(ext) {
  if (ext == null || String(ext).trim() === '') return null;
  const id = rcExtToEmployeeMap()[String(ext).trim()];
  return id == null ? null : id;
}

/** Extension for a ServiceTitan employee, or null when the active map has none. */
export function rcEmployeeExtension(employeeId) {
  const want = Number(employeeId);
  if (!Number.isFinite(want)) return null;
  for (const [ext, id] of Object.entries(rcExtToEmployeeMap())) {
    if (Number(id) === want) return ext;
  }
  return null;
}

/* Names RingCentral puts on a forwarded or Ring Directly leg, which often
   has no extension number. These are display names, not secrets. An override
   of RC_EXT_TO_EMPLOYEE_IDS still wins: an alias is used only when that
   extension is in the active map. The live employee roster is preferred
   when the poller has one — see rcPartyIdentity. */
const DEFAULT_RC_NAME_TO_EXT = Object.freeze([
  ['briana logan', '109'],
  ['cherie mckesson', '103'],
  ['cheri mckesson', '103'],
  ['kris ranario', '110'],
  ['rick jones', '107'],
  ['rick j', '107'],
  ['tanisha kane', '105'],
  ['tanisha', '105'],
  ['tiffany jones', '108'],
  ['tiffany j', '108'],
  ['amy williams', '102'],
  ['amy w', '102'],
  ['carli hagenbuch', '104'],
  ['carli h', '104'],
  ['paul maskarino', '114'],
  ['claire yu', '113'],
  ['ivie villagracia', '115'],
  ['lyra montano', '111'],
]);

export function normPersonName(value) {
  return String(value ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

/** 0 exact, 1 same person with a spelling or middle-name difference, else null. */
function personNameRank(a, b) {
  if (!a || !b) return null;
  if (a === b) return 0;
  const ta = a.split(' ');
  const tb = b.split(' ');
  if (ta.length < 2 || tb.length < 2) return null;
  if (ta[ta.length - 1] !== tb[tb.length - 1]) return null;
  const fa = ta[0];
  const fb = tb[0];
  if (fa === fb) return 1;
  const shorter = fa.length <= fb.length ? fa : fb;
  const longer = fa.length <= fb.length ? fb : fa;
  if (shorter.length >= 4 && longer.startsWith(shorter)) return 1;
  return null;
}

function eachEmployee(employees) {
  if (!employees) return [];
  if (typeof employees.values === 'function') return [...employees.values()];
  if (Array.isArray(employees)) return employees;
  return Object.values(employees);
}

/**
 * Who a RingCentral party name refers to.
 * Roster first (employee name → id, then the extension map), then the
 * built-in aliases. Returns `{ employeeId, ext }` or null. `ext` is null
 * when the person is on the roster but not in the extension map.
 */
export function rcPartyIdentity(name, employees = null) {
  const n = normPersonName(name);
  if (!n) return null;

  let best = null;
  for (const emp of eachEmployee(employees)) {
    const id = Number(emp?.id);
    const rank = personNameRank(n, normPersonName(emp?.name));
    if (!Number.isFinite(id) || rank == null) continue;
    const ext = rcEmployeeExtension(id);
    if (!best || rank < best.rank || (rank === best.rank && ext && !best.ext)) {
      best = { employeeId: id, ext, rank };
    }
  }
  if (best) return { employeeId: best.employeeId, ext: best.ext };

  let alias = null;
  for (const [known, ext] of DEFAULT_RC_NAME_TO_EXT) {
    const rank = personNameRank(n, known);
    if (rank == null) continue;
    const employeeId = rcExtensionEmployeeId(ext);
    if (employeeId == null) continue;
    if (!alias || rank < alias.rank) alias = { employeeId, ext, rank };
  }
  if (!alias) return null;
  return { employeeId: alias.employeeId, ext: alias.ext };
}

/* Client coordinators share one People row: Claire, Ivie, and Paul.
   Lyra is not part of the sales call flow; she is on the Other staff row.
   CC_COORDINATOR_EMPLOYEE_IDS replaces the whole list when set
   (comma-separated employee ids). Unset or blank keeps this default. */
export const DEFAULT_CC_COORDINATOR_EMPLOYEE_IDS = Object.freeze([
  322116688, // Claire Yu — ext 113
  322135443, // Ivie Villagracia — ext 115
  351468985, // Paul Maskarino — ext 114
]);

export function ccCoordinatorEmployeeIds() {
  return idList(process.env.CC_COORDINATOR_EMPLOYEE_IDS, DEFAULT_CC_COORDINATOR_EMPLOYEE_IDS);
}

/* Mapped people who are not CSRs and not coordinators. One People row.
   Lyra was taken off the coordinator row. Amy and Carli are dispatch, not
   the sales line. OTHER_STAFF_EMPLOYEE_IDS replaces the whole list.
   Unset or blank keeps this. */
export const DEFAULT_OTHER_STAFF_EMPLOYEE_IDS = Object.freeze([
  223117800, // Amy Williams — ext 102
  280123806, // Carli Hagenbuch — ext 104
  316508824, // Lyra Montano — ext 111
]);

export function otherStaffEmployeeIds() {
  return idList(process.env.OTHER_STAFF_EMPLOYEE_IDS, DEFAULT_OTHER_STAFF_EMPLOYEE_IDS);
}

function idList(raw, fallback) {
  if (raw == null || raw.trim() === '') return [...fallback];
  return raw.split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map(Number)
    .filter((n) => Number.isFinite(n));
}

/* ── Timezone-correct day boundaries ───────────────────────────────
   ServiceTitan stores timestamps in UTC. "Today" must mean today in
   America/New_York or the board rolls over at 8pm during EDT.
   Never use toISOString().slice(0,10) for this.                     */

function partsIn(date, tz) {
  const f = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  const p = Object.fromEntries(
    f.formatToParts(date).filter((x) => x.type !== 'literal').map((x) => [x.type, Number(x.value)])
  );
  if (p.hour === 24) p.hour = 0;
  return p;
}

function tzOffsetMs(date, tz) {
  const p = partsIn(date, tz);
  const asIfUTC = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asIfUTC - date.getTime();
}

/** Start of the local day, offset by N days, as a UTC Date. */
export function localDayStart(offsetDays = 0, at = new Date(), tz = cfg.tz) {
  const p = partsIn(at, tz);
  const guess = Date.UTC(p.year, p.month - 1, p.day + offsetDays, 0, 0, 0);
  const off = tzOffsetMs(new Date(guess), tz);
  return new Date(guess - off);
}

/** ISO strings for a local-day window: [start, end) */
export function localDayWindow(offsetDays = 0) {
  return {
    start: localDayStart(offsetDays).toISOString(),
    end: localDayStart(offsetDays + 1).toISOString(),
  };
}

/** Full date label for the header, e.g. "Wed · Jul 29". */
export function localDateLabel(offsetDays = 0) {
  const d = localDayStart(offsetDays);
  return new Intl.DateTimeFormat('en-US', {
    timeZone: cfg.tz, weekday: 'short', month: 'short', day: 'numeric',
  }).format(d).replace(',', ' ·');
}

/** Short weekday label in local tz, e.g. "Mon" / "Today" for offset 0. */
export function dayLabel(offsetDays) {
  if (offsetDays === 0) return 'Today';
  const d = localDayStart(offsetDays);
  return new Intl.DateTimeFormat('en-US', { timeZone: cfg.tz, weekday: 'short' }).format(d);
}

/** Local hour + weekday for a timestamp, used by the business-hours test. */
export function localHourDow(date, tz = cfg.tz) {
  const f = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hour12: false, hour: '2-digit', weekday: 'short',
  });
  const p = Object.fromEntries(
    f.formatToParts(date).filter((x) => x.type !== 'literal').map((x) => [x.type, x.value])
  );
  return { hour: Number(p.hour) % 24, dow: p.weekday };
}

/** Local calendar day key, e.g. "2026-07-29". Used to dedupe callers per day. */
export function localDayKey(date, tz = cfg.tz) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(date);
}

export function localTimeLabel(date = new Date()) {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: cfg.tz, hour: 'numeric', minute: '2-digit',
  }).format(date);
}

/**
 * ENDPOINT + PARAMETER MAP — single source of truth.
 *
 * ⚠️ READ THIS BEFORE WRITING POLLER CODE ⚠️
 *
 * The module/path values below follow the documented ServiceTitan v2
 * pattern: {api}/{module}/v2/tenant/{tenantId}/{path}
 *
 * The QUERY PARAMETER NAMES are the part most likely to be wrong. They
 * differ between endpoints and have changed across releases. DO NOT trust
 * them from memory or from this file alone.
 *
 * Step one of the build is:
 *     npm run probe
 *
 * which calls each endpoint with no filters, prints the response envelope
 * and the first record's keys, and then retries with the filters below so
 * you can confirm each one narrows the result set. Fix anything here that
 * the probe shows is wrong, in this file only. Nothing else references
 * literal parameter names.
 *
 * Authoritative reference: the Swagger/OpenAPI spec on the tenant's own
 * Developer Portal account (developer.servicetitan.io → API Reference).
 */

export const EP = {
  // ── Reference data (polled hourly) ──────────────────────────────
  businessUnits: { module: 'settings', path: 'business-units' },
  employees:     { module: 'settings', path: 'employees' },
  jobTypes:      { module: 'jpm',      path: 'job-types' },

  // ── Jobs (polled every 60s) ─────────────────────────────────────
  jobs: { module: 'jpm', path: 'jobs' },

  // ── Telecom: inbound calls (polled every 60s) ───────────────────
  // CONFIRMED against tenant 412939912: telecom/v2/tenant/{id}/calls answers
  // and paginates. (A v3 surface exists; v2 carries everything the board needs.)
  calls: { module: 'telecom', path: 'calls' },

  // ── Lead triggers (hourly, with the 60-day corpus) ─────────────
  // Bookings are the electronic inbox (Angi, Broadly voice, LSA, web).
  // CRM leads are the lead records those bookings and calls create.
  // Estimates are the open-estimate exclusion, not a conversion.
  // Phones: GET bookings/{id}/contacts for every booking, and
  // GET customers/{id}/contacts for every customer the corpus needs to
  // match. Both are cached by id. Customers carry mergedToId so a merged
  // record and the survivor count as one customer. See poll/index.js.
  bookings: { module: 'crm', path: 'bookings' },
  crmLeads: { module: 'crm', path: 'leads' },
  customers: { module: 'crm', path: 'customers' },
  estimates: { module: 'sales', path: 'estimates' },

  // ── Technician board ────────────────────────────────────────────
  // CONFIRMED live 2026-08-11. See TECHNICIAN BOARD note below before
  // changing any of these or the parameters that go with them.
  technicians: { module: 'settings', path: 'technicians' },
  appointmentAssignments: { module: 'dispatch', path: 'appointment-assignments' },
};

/**
 * TECHNICIAN BOARD — what is reachable, and what is not.
 *
 * ⚠️ `accounting/v2/tenant/{id}/invoices` returns 403 "Scope validation failed".
 * So does `payroll/v2/tenant/{id}/gross-pay-items`. The ServiceTitan app these
 * credentials belong to has NO Accounting and NO Payroll scope, so invoice
 * records — and therefore invoice-level technician splits — are unavailable.
 * Adding them means adding the scope in the Developer Portal and re-consenting
 * in the tenant; it is not a code change. Until then:
 *
 *   money       jpm/jobs → `total`      (reconciled to the cent vs the Liveboard)
 *   day         jpm/jobs → `completedOn`
 *   technician  dispatch/appointment-assignments?jobId={id} → `technicianId`
 *   goal        settings/technicians → `dailyGoal`  (real, 1100-1300)
 *
 * Useful fields on a job record beyond `total`: `noCharge`, `recallForId`
 * (callbacks), `jobTypeId`, `invoiceId`, `completedOn`. `soldById` is NOT
 * usable — populated on 3 of 222 jobs.
 */
export const JOB = {
  revenue: (j) => Number(j?.total) || 0,
  completedAt: (j) => {
    const t = Date.parse(j?.completedOn ?? '');
    return Number.isFinite(t) ? t : null;
  },
};

/**
 * TELECOM RECORD SHAPE — confirmed against the live tenant, not assumed.
 *
 * A call row is NOT flat. Everything the board needs is nested one level down:
 *
 *   { id, jobNumber, projectId, businessUnit, type,
 *     leadCall: { direction, callType, duration, receivedOn,
 *                 agent:    { id, name },        ← who handled it
 *                 reason:   { id, name, lead },
 *                 customer: {...}, campaign: {...}, ... } }
 *
 * The first version of the poller read `call.direction`, `call.abandoned`,
 * `call.reasonId` and `call.createdById` at the top level. None of those exist.
 * Every one silently resolved to undefined, producing a board that showed a
 * 0.0% abandon rate and zero opportunities for every CSR — wrong, but wrong in
 * a way that looks like a quiet day. Read call fields through CALL below.
 *
 * `createdBy` is populated on OUTBOUND calls only (0 of 46 inbound carried it).
 * ServiceTitan's inbound agent is `leadCall.agent`. Abandoned calls often have
 * no agent — that is not proof nobody picked up. The board credits the
 * ServiceTitan agent on Booked and Unbooked rows, and the RingCentral talker
 * otherwise (see callClass.js and volumeAgentId in leads.js).
 */
export const CALL = {
  inner: (c) => c?.leadCall ?? {},
  direction: (c) => CALL.inner(c).direction,
  type: (c) => CALL.inner(c).callType,
  agentId: (c) => CALL.inner(c).agent?.id ?? null,
  agentName: (c) => CALL.inner(c).agent?.name ?? null,
  from: (c) => CALL.inner(c).from ?? null,
  to: (c) => CALL.inner(c).to ?? null,
  reasonId: (c) => CALL.inner(c).reason?.id ?? null,
  reasonName: (c) => {
    const reason = CALL.inner(c).reason;
    if (reason == null) return '';
    if (typeof reason === 'string') return reason.trim();
    return String(reason.name ?? '').trim();
  },
  customerId: (c) => CALL.inner(c).customer?.id ?? null,
  durationSecs: (c) => hhmmssToSecs(CALL.inner(c).duration),
  /** Epoch ms the call arrived. `receivedOn` is the truth; `createdOn` backs it up. */
  receivedAt: (c) => {
    const t = Date.parse(CALL.inner(c).receivedOn ?? CALL.inner(c).createdOn ?? '');
    return Number.isFinite(t) ? t : null;
  },
};

/** Durations arrive as "00:03:46" (sometimes with fractional seconds). */
function hhmmssToSecs(d) {
  if (typeof d !== 'string') return null;
  const [h, m, s] = d.split(':');
  const secs = Number(h) * 3600 + Number(m) * 60 + parseFloat(s);
  return Number.isFinite(secs) ? Math.round(secs) : null;
}

/**
 * ServiceTitan's own call classification — the thing that makes an honest
 * booking rate possible. Observed over three days: 525 of 526 calls carry one.
 *
 *   Booked    — lead call that produced a booking
 *   Unbooked  — lead call that did not              ← the miss
 *   Abandoned — ST's flag. Not the same as "nobody picked up": a CSR can
 *               accept the call in RingCentral and never disposition it.
 *               With RingCentral matching off, the board still treats this
 *               as a miss. With matching on, see classifyCall.
 *   NotLead   — not a booking opportunity (vendor, wrong number, inquiry)
 *   Excused   — opportunity nobody could book for a legitimate reason
 *               (out of area, work we don't do) — kept out of the denominator
 */
export const CALL_TYPE = {
  BOOKED: 'Booked',
  UNBOOKED: 'Unbooked',
  ABANDONED: 'Abandoned',
  NOT_LEAD: 'NotLead',
  EXCUSED: 'Excused',
};

/**
 * Query parameter names, isolated so a rename is a one-line fix.
 * Values are ISO-8601 UTC strings produced by config.localDayWindow().
 */
export const PARAM = {
  jobs: {
    // Jobs CREATED in a window → "booked today"
    createdOnOrAfter: 'createdOnOrAfter',
    createdBefore: 'createdBefore',

    // Jobs SCHEDULED/appointed in a window → "on today's board"
    // NOTE: on some tenants the working filter is appointmentStartsOnOrAfter;
    // on others it is firstAppointmentStartsOnOrAfter. Probe confirms which.
    scheduledOnOrAfter: 'appointmentStartsOnOrAfter',
    scheduledBefore: 'appointmentStartsBefore',

    // Comma-separated status filter, e.g. "Scheduled,Dispatched,InProgress,Completed"
    jobStatus: 'jobStatus',
  },
  calls: {
    createdOnOrAfter: 'createdOnOrAfter',
    createdBefore: 'createdBefore',
  },

  /* Same created-on window as calls. Probe these before trusting them:
     a misspelled name is ignored and the unfiltered corpus comes back.
     Booking `status` is not a filter we use — Dismissed only means the
     inbox was cleared. */
  bookings: {
    createdOnOrAfter: 'createdOnOrAfter',
    createdBefore: 'createdBefore',
  },
  crmLeads: {
    createdOnOrAfter: 'createdOnOrAfter',
    createdBefore: 'createdBefore',
  },
  estimates: {
    createdOnOrAfter: 'createdOnOrAfter',
    createdBefore: 'createdBefore',
  },

  /* Jobs COMPLETED in a window → the technician board's revenue day.
     Verified honoured: 222 rows against 79,630 unfiltered. */
  jobsCompleted: {
    completedOnOrAfter: 'completedOnOrAfter',
    completedBefore: 'completedBefore',
  },

  /* Assignments for ONE job. Singular `jobId` only — see the ignored list. */
  assignments: {
    jobId: 'jobId',
  },
};

/**
 * PARAMETERS THAT ARE SILENTLY IGNORED — verified live, keep this list.
 *
 * ServiceTitan does not 400 on a parameter it does not recognise; it returns
 * the UNFILTERED set. Every name below was sent, came back with the full row
 * count, and would have produced a board that looked plausible and was wrong.
 * This is not hypothetical — the first version of this board's technician join
 * used `appointmentIds` on a v2 endpoint that ignores it, pulled 800 unrelated
 * rows, and reported $0 for every technician.
 *
 *   appointment-assignments : `appointmentId` (singular), `technicianId`
 *   appointments            : `jobIds` (csv)
 *
 * HONOURED on appointment-assignments: `jobId` (singular), `appointmentIds`
 * (csv), `ids` (csv), `createdOnOrAfter`.
 *
 * If you add a filter, prove it narrows before you trust it — send a
 * deliberately bogus parameter alongside as a control, and pass
 * `includeTotal=true` or `totalCount` comes back null and the check silently
 * passes on every row.
 */
export const IGNORED_PARAMS = {
  appointmentAssignments: ['appointmentId', 'technicianId'],
  appointments: ['jobIds'],
};

/**
 * Job statuses that count as "on today's board".
 * Canceled is excluded deliberately — a cancelled job is not work you
 * are running today, and counting it hides the hole it left.
 */
export const DISPATCH_STATUSES = ['Scheduled', 'Dispatched', 'InProgress', 'Completed'];

/** Statuses excluded from "booked today". A job booked then cancelled is not a booking. */
export const CANCELLED_STATUSES = ['Canceled', 'Cancelled'];

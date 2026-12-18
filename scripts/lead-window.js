/**
 * Lead window for 17 Nov–16 Dec, on the board's own path.
 *
 * Loads the corpus the hourly poll loads, then runs peopleForWindow.
 * Read-only: ServiceTitan GETs only. Requires the same env as `npm start`.
 *
 *   node --env-file=.env scripts/lead-window.js
 *
 * The trailing row is what the People table shows for a board opened on
 * 16 Dec: leads whose start falls in that 30 days.
 */
process.env.TZ ||= 'America/New_York';
process.env.ESTIMATE_JOB_TYPE_IDS ||= '239517159';
process.env.CSR_EMPLOYEE_IDS ||= [
  258517659, // Briana
  200002561, // Cherie
  316690094, // Kris
  311921192, // Rick
  310014743, // Tanisha
  231746536, // Tiffany
].join(',');

const { cfg, localDayStart } = await import('../src/config.js');
const { stGet, stGetAll } = await import('../src/st/client.js');
const { EP, PARAM } = await import('../src/st/endpoints.js');
const { loadLeadCorpus } = await import('../src/poll/index.js');
const { peopleForWindow, buildLeadModel, unworkedOnlineLeads } = await import('../src/domain/leads.js');

const AT = new Date('2026-12-16T17:00:00.000Z');
const dayStart = localDayStart(0, AT).getTime();
const dayEnd = localDayStart(1, AT).getTime();
const trailStart = localDayStart(-29, AT).getTime();

function stamp(ms) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: cfg.tz, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date(ms));
}

async function total(ep, params) {
  const json = await stGet(ep.module, ep.path, {
    ...params, includeTotal: true, page: 1, pageSize: 1,
  });
  return json?.totalCount ?? null;
}

/**
 * A misspelled ServiceTitan filter is ignored and the unfiltered set comes
 * back. Refuse to score the window if that is what these endpoints do.
 */
async function assertFiltersNarrow() {
  const oneDay = {
    start: new Date(dayStart).toISOString(),
    end: new Date(dayEnd).toISOString(),
  };
  const checks = [
    ['bookings', EP.bookings, PARAM.bookings],
    ['crm leads', EP.crmLeads, PARAM.crmLeads],
    ['estimates', EP.estimates, PARAM.estimates],
    ['calls', EP.calls, PARAM.calls],
    ['jobs', EP.jobs, PARAM.jobs],
  ];
  for (const [name, ep, params] of checks) {
    const open = await total(ep, {});
    const bogus = await total(ep, { totallyMadeUpFilterXyz: oneDay.start });
    const narrow = await total(ep, {
      [params.createdOnOrAfter]: oneDay.start,
      [params.createdBefore]: oneDay.end,
    });
    console.log(`${name}: unfiltered ${open}, bogus ${bogus}, 16 Dec ${narrow}`);
    if (open == null || bogus == null || narrow == null) {
      throw new Error(`${name}: totalCount was null. includeTotal was not honoured.`);
    }
    if (bogus !== open) {
      throw new Error(`${name}: a bogus parameter changed the count (${open} → ${bogus}).`);
    }
    if (narrow === open) {
      throw new Error(`${name}: the created-on filter did not narrow (${narrow}).`);
    }
  }
}

const employees = new Map(
  (await stGetAll(EP.employees.module, EP.employees.path)).map((e) => [e.id, e]),
);

console.log(`Window ${stamp(trailStart)} → ${stamp(dayEnd)} (${cfg.tz}), owner ${cfg.rules.leadOwner}`);
await assertFiltersNarrow();

const corpus = await loadLeadCorpus();
console.log(
  `corpus calls ${corpus.calls.length}, jobs ${corpus.jobs.length}, `
  + `bookings ${corpus.bookings.length}, leads ${corpus.crmLeads.length}, `
  + `estimates ${corpus.estimates.length}`,
);

const people = peopleForWindow({
  ...corpus,
  employees,
  dayStart,
  dayEnd,
  trailStart,
  trailEnd: dayEnd,
  now: Date.parse('2026-12-17T15:00:00.000Z'),
  leadsReady: true,
});

const model = buildLeadModel(
  corpus.calls, corpus.jobs, Date.parse('2026-12-17T15:00:00.000Z'), corpus,
);
const byCall = unworkedOnlineLeads(model.bookingEvents, model.callTimes, trailStart, dayEnd);

function line(label, row) {
  const leads = row?.trailLeads ?? 0;
  const inn = row?.trailLeadsIn ?? 0;
  const out = row?.trailLeadsOut ?? 0;
  const conv = row?.trailBooked ?? 0;
  const rate = row?.trailPct == null ? '—' : `${row.trailPct}%`;
  console.log(
    `${label.padEnd(22)} ${String(leads).padStart(5)}  ${String(inn).padStart(4)} / ${String(out).padStart(4)}`
    + `  ${String(conv).padStart(5)}  ${rate.padStart(5)}`
    + `  ${String(row?.estimateBooked ?? 0).padStart(4)}  ${String(row?.noCustomer ?? 0).padStart(4)}`,
  );
}

console.log('');
console.log('Row                    Leads    In /  Out   Conv   Rate   Est  NoCust');
for (const row of people.rows) line(row.n, row);
if (people.coordinators) line(people.coordinators.n, people.coordinators);
if (people.otherStaff) line(people.otherStaff.n, people.otherStaff);
line('Team', people.team);
console.log('');
console.log(`Unworked online (CSR follow-up): ${people.unworkedElectronic}`);
console.log(`Unworked if any call counts:     ${byCall.count}`);
console.log(`Bookings with no phone or customer: ${people.exclusions?.unlinkedBookings ?? 0}`);
console.log(
  `Touches excluded — open job ${people.exclusions?.openJob ?? 0}, `
  + `open estimate ${people.exclusions?.openEstimate ?? 0}`,
);
const sources = [...(people.exclusions?.unworkedBySource?.entries?.() ?? [])]
  .sort((a, b) => b[1] - a[1]);
if (sources.length) {
  console.log('Unworked by booking source:');
  for (const [source, n] of sources) console.log(`  ${n}  ${source}`);
}

"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const model = require("../js/calendar-model.js");
const policy = require("../js/macro-policy.js");
const treasury = require("../js/treasury-model.js");
const schedules = require("../scripts/macro-calendar/schedules.cjs");
const { readAuctions, HISTORY } = require("../scripts/macro-calendar/auctions.cjs");
const { adapters } = require("../scripts/macro-calendar/sources.cjs");
const { generate } = require("../scripts/generate-macro-calendar.cjs");
const { SourceUnavailable } = require("../scripts/macro-calendar/availability.cjs");
const fixture = require("./fixtures/treasury-missing-tenor-2026-11-28.json");
const now = Date.parse("2026-11-28T12:00:00Z");
const range = model.getRange(now);

const calendar = (...events) => ["BEGIN:VCALENDAR", "VERSION:2.0",
    ...events.flatMap(fields => ["BEGIN:VEVENT", ...fields, "END:VEVENT"]),
    "END:VCALENDAR"].join("\r\n");
const event = (uid, sequence, name, start, ...extra) => [
    "UID:" + uid, "SEQUENCE:" + sequence, "SUMMARY:" + name, ...(start ? ["DTSTART" + start] : []), ...extra
];
const euroRangeAnchor = event("other", 0, "Other release", ";VALUE=DATE:20261214");
const unavailable = async () => { throw new SourceUnavailable("HTTP 503"); };
const empty = async () => ({ events: [], partial: false });
const adapterSet = (fallback, replacements = {}) =>
    Object.fromEntries(Object.keys(adapters).map(name => [name, replacements[name] || fallback]));

async function workspace(t) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "official-macro-"));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    return path.join(dir, "macro.json");
}

test("BLS revisions move the time, a cancellation removes its UID, and separate editions are not collapsed", () => {
    const result = schedules.parseScheduleIcs(calendar(
        event("cpi", 1, "Consumer Price Index", ";TZID=US-Eastern:20261204T083000"),
        event("cpi", 2, "Consumer Price Index", ";TZID=US-Eastern:20261210T083000"),
        event("jobs", 1, "Employment Situation", ";TZID=US-Eastern:20261204T083000"),
        event("jobs", 2, "Employment Situation", "", "STATUS:CANCELLED"),
        event("jolts", 1, "Job Openings and Labor Turnover Survey", ";TZID=US-Eastern:20261201T100000"),
        event("jolts-duplicate", 1, "Job Openings and Labor Turnover Survey", ";TZID=US-Eastern:20261201T100000"),
        euroRangeAnchor
    ), "BLS", range);
    assert.equal(result.partial, false);
    assert.deepEqual(result.events.map(x => [x.type, new Date(x.instant).toISOString()]), [
        ["cpi", "2026-12-10T13:30:00.000Z"], ["jolts", "2026-12-01T15:00:00.000Z"]
    ]);
});

test("DST follows the BLS source timezone and malformed candidate dates are never normalized silently", () => {
    const spring = { from: "2026-03-05", to: "2026-03-19" };
    const result = schedules.parseScheduleIcs(calendar(
        event("a", 1, "Consumer Price Index", ";TZID=US-Eastern:20260306T083000"),
        event("b", 1, "Producer Price Index", ";TZID=US-Eastern:20260310T083000"),
        event("anchor", 1, "Other", ";VALUE=DATE:20260320")
    ), "BLS", spring);
    assert.equal(result.partial, false);
    assert.deepEqual(result.events.map(row => new Date(row.instant).toISOString()), [
        "2026-03-06T13:30:00.000Z", "2026-03-10T12:30:00.000Z"
    ]);
    assert.throws(() => schedules.parseScheduleIcs("<html>Forbidden</html>", "BLS", range), /envelope/);
    assert.throws(() => schedules.parseScheduleIcs(calendar(
        event("bad", 1, "Employment Situation", ";TZID=US-Eastern:20260230T083000")
    ), "BLS", spring), /Invalid schedule date/);
});

test("BEA validates ICS vs JSON without inventing releases during a control mismatch", async () => {
    const ics = calendar(event("pce", 1, "Personal Income and Outlays, October 2026", ":20261208T133000Z"),
        euroRangeAnchor);
    const control = {
        "Personal Income and Outlays": { release_dates: ["2026-12-08T13:30:00+00:00"] },
        "Gross Domestic Product": { release_dates: ["2026-12-23T13:30:00+00:00"] },
        "U.S. International Trade in Goods and Services": { release_dates: ["2026-12-23T13:30:00+00:00"] }
    };
    assert.equal((await adapters.BEA(async url => url === schedules.BEA ? ics : control, range)).partial, false);
    control["Personal Income and Outlays"].release_dates[0] = "2026-12-09T13:30:00+00:00";
    const partial = await adapters.BEA(async url => url === schedules.BEA ? ics : control, range);
    assert.equal(partial.partial, true);
    assert.deepEqual(partial.events.map(row => row.date), ["2026-12-08"]);
});

test("Eurostat date-only releases survive feed UID changes without false rescheduling", () => {
    const read = uid => schedules.parseScheduleIcs(calendar(
        event(uid, 0, "Flash estimate inflation euro area", ";VALUE=DATE:20261201"), euroRangeAnchor
    ), "Eurostat", range);
    assert.deepEqual(read("old"), read("new"));
    assert.equal(read("old").events[0].instant, undefined);
});

const fedColumns = (name, day, time) => '<div class="row"><div class="col-xs-2">' + time +
    '</div><div class="col-xs-7"><p>' + name + '</p></div><div class="col-xs-3">' + day + "</div></div>";
test("Fed reads decision, conference and minutes and gives an explicit cancellation priority", () => {
    const html = "<title>Federal Reserve Board - Calendar: December 2026</title>" +
        fedColumns("FOMC Meeting", 9, "2:00 p.m.") + fedColumns("FOMC Press Conference", 9, "2:30 p.m.") +
        fedColumns("FOMC Minutes", 30, "2:00 p.m.") + fedColumns("FOMC Press Conference (cancelled)", 9, "");
    const result = schedules.parseFedMonth(html, "2026-12");
    assert.deepEqual(result.events.map(row => row.type), ["fomcDecision", "fomcConference", "fomcMinutes"]);
    assert.equal(new Date(result.events[0].instant).toISOString(), "2026-12-09T19:00:00.000Z");
    assert.ok(result.cancellations.has("fomcConference:2026-12-09"));
});

test("ECB displays announced dates, uses exact weekly hours and removes a cancelled conference", async () => {
    const annual = "<dl><dt>16/12/2026</dt><dd>Governing Council of the ECB: monetary policy meeting in Frankfurt (Day 1)</dd>" +
        "<dt>17/12/2026</dt><dd>Governing Council of the ECB: monetary policy meeting in Frankfurt (Day 2), followed by press conference</dd></dl>";
    const weekly = "<dl><dt>Thursday, 17 December 2026</dt><dd>Event: Monetary policy decisions press release<br>Time: 14:15 CET</dd>" +
        "<dt>Thursday, 17 December 2026</dt><dd>Event: Monetary policy press conference (cancelled)<br>Time: 14:45 CET</dd></dl>";
    const window = { from: "2026-12-07", to: "2026-12-21" };
    assert.equal(schedules.parseEcbAnnual(annual, window)[0].instant, undefined);
    const result = await schedules.readEcb(async url => url === schedules.ECB ? annual : weekly, window);
    assert.deepEqual(result.events.map(row => [row.type, new Date(row.instant).toISOString()]),
        [["ecbDecision", "2026-12-17T13:15:00.000Z"]]);
});

test("Fiscal Data confirms exact reopenings from the audit and leaves the new 3Y and auction hours unresolved", async () => {
    const request = async url => {
        if (url === treasury.ENDPOINT) return fixture.upcoming;
        assert.ok(url.startsWith(HISTORY));
        assert.match(new URL(url).searchParams.get("filter"), /91282CRX1,912810UY2/);
        return { data: fixture.history, meta: { "total-pages": 1 } };
    };
    const result = await readAuctions(request, range, now);
    assert.equal(result.partial, true);
    assert.deepEqual(result.events.map(event => [event.cusip, event.originalTerm, event.auctionDate,
        event.kind, event.confirmation, event.tenorEvidence.issueDate]), [
        ["91282CRX1", "10-Year", "2026-12-08", "unknown-time", "tentative", "2026-11-16"],
        ["912810UY2", "30-Year", "2026-12-10", "unknown-time", "tentative", "2026-11-16"]
    ]);
    const conflict = { ...fixture.history[1], original_security_term: "20-Year" };
    const partial = await readAuctions(async url => url === treasury.ENDPOINT ? fixture.upcoming :
        { data: [...fixture.history, conflict], meta: { "total-pages": 1 } }, range, now);
    assert.deepEqual(partial.events.map(event => event.cusip), ["912810UY2"]);
});

test("fresh, incomplete, stale and unavailable sources stay independent across refreshes", async t => {
    const outputPath = await workspace(t);
    const hicp = { type: "hicp", name: "HICP", date: "2026-12-10", instant: Date.parse("2026-12-10T13:30:00Z") };
    const notices = [];
    const first = await generate({ now, outputPath, onWarning: value => notices.push(value),
        sourceAdapters: adapterSet(empty, {
            BLS: async () => assert.fail("BLS must remain disabled"),
            Eurostat: async () => ({ events: [hicp], partial: false }),
            BEA: unavailable, ECB: async () => ({ events: [], partial: true })
        }) });
    assert.equal(first.sources.BLS.status, "disabled");
    assert.equal(first.sources.Eurostat.status, "fresh");
    assert.equal(first.sources.BEA.status, "unavailable");
    assert.equal(first.sources.ECB.status, "partial");
    assert.equal(first.events[0].impact, policy.impact.hicp);
    assert.match(notices.join("\n"), /BEA.*503/);
    const second = await generate({ now: now + 3600000, outputPath, sourceAdapters: adapterSet(unavailable) });
    assert.equal(second.sources.Eurostat.status, "stale");
    assert.equal(second.sources.Eurostat.lastSuccessAt, first.sources.Eurostat.lastSuccessAt);
    assert.deepEqual(second.events, first.events);
    const expired = await generate({ now: Date.parse("2026-12-14T01:00:00Z"), outputPath,
        sourceAdapters: adapterSet(unavailable) });
    assert.deepEqual(expired.events, []);
    assert.ok(Object.entries(expired.sources).every(([id, source]) => source.status === (id === "BLS" ? "disabled" : "unavailable")));
    assert.doesNotThrow(() => model.parseOfficialSnapshot(expired, Date.parse(expired.generatedAt)));
    const recovered = await generate({ now: Date.parse(expired.generatedAt) + 1000, outputPath,
        sourceAdapters: adapterSet(empty) });
    assert.ok(Object.entries(recovered.sources).every(([id, source]) => source.status === (id === "BLS" ? "disabled" : "fresh")));
    assert.equal(recovered.events.length, 0);
});

test("strict snapshot validation rejects forged provenance, wrong impact and duplicate official events", () => {
    const fallback = model.unavailableSnapshot(now);
    assert.deepEqual(fallback.events, []);
    const stamp = new Date(now).toISOString();
    const sources = model.initialOfficialSources();
    sources.BLS = { status: "fresh", coverage: "complete", lastSuccessAt: stamp, checkedAt: stamp };
    const row = model.officialEvent("BLS", { type: "cpi", name: "<i>CPI</i>", date: "2026-12-10" });
    const snapshot = model.buildOfficialSnapshot([row], sources, now);
    assert.equal(model.parseOfficialSnapshot(snapshot, now).events[0].name, "<i>CPI</i>");
    assert.throws(() => model.parseOfficialSnapshot({ ...snapshot, events: [{ ...row, impact: "medium" }] }, now));
    assert.throws(() => model.parseOfficialSnapshot({ ...snapshot, events: [row, row] }, now), /Duplicate/);
    assert.throws(() => model.parseOfficialSnapshot({ ...snapshot, events: [{ ...row, source: "ECB" }] }, now));
});

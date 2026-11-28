"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const model = require("../js/calendar-model.js");
const { generate } = require("../scripts/generate-macro-calendar.cjs");
const { adapters, requestSource } = require("../scripts/macro-calendar/sources.cjs");
const { SourceUnavailable } = require("../scripts/macro-calendar/availability.cjs");

const now = Date.parse("2026-11-28T12:00:00Z");
const empty = async () => ({ events: [], partial: false });
function mocks(overrides = {}) {
    return Object.fromEntries(Object.keys(adapters).map(name => [name, overrides[name] || empty]));
}
async function workspace(t) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "macro-calendar-test-"));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    return path.join(dir, "macro.json");
}

test("all official endpoints returning 503 produce a valid unavailable snapshot and never request BLS", async t => {
    const outputPath = await workspace(t);
    const requests = [], warnings = [];
    const snapshot = await generate({ outputPath, now,
        fetchImpl: async url => { requests.push(url); return new Response(null, { status: 503 }); },
        onWarning: message => warnings.push(message)
    });
    assert.ok(requests.length >= 5);
    assert.ok(requests.every(url => !new URL(url).hostname.endsWith("bls.gov")));
    assert.equal(snapshot.sources.BLS.status, "disabled");
    assert.equal(snapshot.sources.BLS.checkedAt, null);
    assert.ok(Object.entries(snapshot.sources).filter(([id]) => id !== "BLS")
        .every(([, source]) => source.status === "unavailable" && source.lastSuccessAt === null));
    assert.equal(warnings.length, 5);
    assert.doesNotThrow(() => model.parseOfficialSnapshot(snapshot, now));
    assert.deepEqual(JSON.parse(await fs.readFile(outputPath, "utf8")), snapshot);
});

test("only expected HTTP, timeout and connectivity errors are availability warnings", async () => {
    const url = "https://example.test/schedule";
    for (const status of [401, 403, 404, 429, 503])
        await assert.rejects(requestSource(async () => new Response(null, { status }))(url), SourceUnavailable);
    const timeout = requestSource(async (_, init) => {
        assert.equal(init.redirect, "error");
        assert.ok(init.signal instanceof AbortSignal);
        throw new DOMException("timed out", "TimeoutError");
    });
    await assert.rejects(timeout(url), SourceUnavailable);
    const connectionFailure = requestSource(async () => {
        throw new TypeError("fetch failed", { cause: { code: "ECONNRESET" } });
    });
    await assert.rejects(connectionFailure(url), SourceUnavailable);
    await assert.rejects(requestSource(async () => new Response(null, { status: 302 }))(url),
        error => !(error instanceof SourceUnavailable) && /Unexpected/.test(error.message));
    for (const cause of [{ code: "CERT_HAS_EXPIRED" }, new Error("unexpected redirect")]) {
        await assert.rejects(requestSource(async () => { throw new TypeError("fetch failed", { cause }); })(url),
            error => !(error instanceof SourceUnavailable) && error.cause === cause);
    }
});

test("malformed successful responses and adapter bugs fail without polluting the last snapshot", async t => {
    const outputPath = await workspace(t);
    await generate({ outputPath, now, sourceAdapters: mocks() });
    const before = await fs.readFile(outputPath);
    for (const reason of [new TypeError("adapter bug"), new SyntaxError("invalid JSON")]) {
        await assert.rejects(generate({ outputPath, now, sourceAdapters: mocks({
            Eurostat: async () => { throw reason; },
            BEA: async () => { throw new SourceUnavailable("HTTP 503"); }
        }) }), error => error.cause === reason);
        assert.deepEqual(await fs.readFile(outputPath), before);
    }
    await assert.rejects(generate({ outputPath, now, fetchImpl: async url =>
        new URL(url).hostname === "ec.europa.eu" ? new Response("<html>not ICS</html>") :
            new Response(null, { status: 503 }) }), /Eurostat.*Invalid calendar envelope/);
    assert.deepEqual(await fs.readFile(outputPath), before);
});

test("invalid inputs and failed writes remain hard failures and clean up temporary files", async t => {
    const outputPath = await workspace(t);
    await fs.writeFile(outputPath, "bad bytes");
    await assert.rejects(generate({ outputPath, now, sourceAdapters: mocks() }), SyntaxError);
    assert.equal(await fs.readFile(outputPath, "utf8"), "bad bytes");
    const blocked = path.join(path.dirname(outputPath), "blocked.json");
    await assert.rejects(generate({ outputPath: blocked, now, sourceAdapters: mocks({
        Eurostat: async () => { await fs.mkdir(blocked); return empty(); }
    }) }), error => ["EISDIR", "EPERM", "EEXIST", "EACCES", "ENOTEMPTY"].includes(error.code));
    assert.deepEqual((await fs.readdir(path.dirname(outputPath))).sort(), ["blocked.json", "macro.json"]);
});

test("official snapshot age, date-only expiry and horizon enforce Warsaw DST", () => {
    const spring = Date.parse("2026-03-28T12:00:00Z");
    const fall = Date.parse("2026-10-24T12:00:00Z");
    for (const [start, day, hours] of [[spring, "2026-03-29", 23], [fall, "2026-10-25", 25]]) {
        const stamp = new Date(start).toISOString();
        const sources = model.initialOfficialSources();
        sources.Eurostat = {status:"fresh",coverage:"complete",checkedAt:stamp,lastSuccessAt:stamp};
        const row = model.officialEvent("Eurostat", { type:"hicp", name:"HICP", date:day });
        const snapshot = model.buildOfficialSnapshot([row], sources, start);
        assert.equal((row.expiresAt - row.sortAt) / 3600000, hours);
        assert.equal(model.parseOfficialSnapshot(snapshot, start + model.MAX_AGE_MS).stale, false);
        assert.equal(model.parseOfficialSnapshot(snapshot, start + model.MAX_AGE_MS + 1).stale, true);
        assert.throws(() => model.parseOfficialSnapshot({...snapshot, events:[{...row, expiresAt:row.expiresAt + 1}]}, start));
        assert.throws(() => model.parseOfficialSnapshot({...snapshot, range:{...snapshot.range, to:day}}, start));
    }
});

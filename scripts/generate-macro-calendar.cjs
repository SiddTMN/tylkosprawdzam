"use strict";
const fs = require("node:fs/promises");
const path = require("node:path");
const model = require("../js/calendar-model.js");
const DEFAULT_PATH = path.join(__dirname, "../data/macro-calendar.json");

function previousSnapshot(data, now) {
    try {
        if (data?.schemaVersion === 3) return model.parseOfficialSnapshot(data, now);
        if (data?.schemaVersion !== 2) return null;
        const previous = model.parseSnapshot(data, now);
        const sources = model.initialOfficialSources();
        const oldTreasury = previous.sources.TreasuryDirect;
        if (oldTreasury.lastSuccessAt !== null) sources.TreasuryDirect = {
            status: "stale", coverage: "limited",
            checkedAt: oldTreasury.checkedAt, lastSuccessAt: oldTreasury.lastSuccessAt
        };
        const events = previous.events.filter(event => event.source === "TreasuryDirect")
            .map(event => ({ ...event, tenorEvidence: null }));
        return { events, sources };
    } catch { return null; }
}

function fallbackSnapshot(data, now) {
    const previous = previousSnapshot(data, now);
    const sources = model.initialOfficialSources();
    if (previous) {
        for (const [name, prior] of Object.entries(previous.sources)) {
            if (prior.lastSuccessAt !== null) sources[name] = { ...prior, status: "stale" };
        }
    }
    return model.buildOfficialSnapshot(previous?.events || [], sources, now);
}

async function readPrevious(outputPath) {
    try { return JSON.parse(await fs.readFile(outputPath, "utf8")); }
    catch (error) {
        if (error instanceof SyntaxError || error.code === "ENOENT") return null;
        throw error;
    }
}

async function writeSnapshot(outputPath, snapshot) {
    const temporary = outputPath + ".tmp-" + process.pid;
    await fs.mkdir(path.dirname(outputPath), { recursive: true });
    let written = false;
    try {
        const file = await fs.open(temporary, "wx");
        written = true;
        try { await file.writeFile(JSON.stringify(snapshot, null, 2) + "\n"); }
        finally { await file.close(); }
        await fs.rename(temporary, outputPath);
        written = false;
    } finally {
        if (written) await fs.rm(temporary, { force: true });
    }
}

async function generate({ now, fetchImpl = fetch, timeoutMs, outputPath = DEFAULT_PATH,
    sourceAdapters, onWarning = () => {} } = {}) {
    const { adapters, requestSource } = require("./macro-calendar/sources.cjs");
    const collectors = sourceAdapters || adapters;
    const clock = now === undefined ? Date.now : () => now;
    const startedAt = clock();
    const range = model.getRange(startedAt);
    const previous = previousSnapshot(await readPrevious(outputPath), startedAt);
    const request = requestSource(fetchImpl, timeoutMs);
    const sources = model.initialOfficialSources();
    const names = Object.keys(sources);
    const results = await Promise.all(names.map(async name => {
        try {
            const data = await collectors[name](request, range, startedAt);
            if (!Array.isArray(data?.events) || typeof data.partial !== "boolean")
                throw new Error("Invalid adapter response");
            const events = name === "TreasuryDirect" ? data.events :
                data.events.map(record => model.officialEvent(name, record));
            return { data, events, checkedAt: new Date(clock()).toISOString() };
        } catch (error) {
            return { error, checkedAt: new Date(clock()).toISOString() };
        }
    }));
    const finishedAt = clock();
    const events = [];
    for (const [index, name] of names.entries()) {
        const result = results[index];
        if (result.error) {
            const cached = previous?.sources[name];
            sources[name] = cached?.lastSuccessAt ? { ...cached, status: "stale", checkedAt: result.checkedAt } :
                { ...sources[name], checkedAt: result.checkedAt };
            events.push(...(previous?.events.filter(event => event.source === name) || []));
            onWarning(name + ": " + result.error.message + " (" + sources[name].status + ")");
        } else {
            const partial = result.data.partial || model.getRange(finishedAt).to !== range.to;
            sources[name] = {
                status: partial ? "partial" : "fresh",
                coverage: partial ? "limited" : result.data.coverage || "complete",
                checkedAt: result.checkedAt, lastSuccessAt: result.checkedAt
            };
            events.push(...result.events);
            if (partial) onWarning(name + ": " + (result.data.diagnostic || "niepełne pokrycie"));
        }
    }
    const snapshot = model.buildOfficialSnapshot(events, sources, finishedAt);
    await writeSnapshot(outputPath, snapshot);
    return snapshot;
}

async function main() {
    if (process.argv.length === 3 && process.argv[2] === "--check-availability") {
        const snapshot = model.parseOfficialSnapshot(await readPrevious(DEFAULT_PATH), Date.now());
        if (Object.values(snapshot.sources).every(source => ["unavailable", "stale"].includes(source.status)))
            throw new Error("Żadne źródło makro nie zostało odświeżone. Pages użyje zwalidowanej kopii albo stanu niedostępności.");
        return;
    }
    if (process.argv.length !== 2) throw new Error("Usage: generate-macro-calendar.cjs [--check-availability]");
    const snapshot = await generate({ onWarning: message => console.warn("::warning::" + message.replace(/[\r\n]/g, " ")) });
    console.log("Macro calendar: " + snapshot.events.length + " events; " +
        Object.entries(snapshot.sources).map(([name, source]) => name + "=" + source.status).join(", "));
}
if (require.main === module) main().catch(error => {
    console.error("::error::" + error.message.replace(/[\r\n]/g, " "));
    process.exitCode = 1;
});
module.exports = { generate, fallbackSnapshot };

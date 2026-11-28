"use strict";
const fs = require("node:fs/promises");
const path = require("node:path");
const model = require("../js/calendar-model.js");
const { disabledSources } = require("../js/macro-policy.js");
const { SourceUnavailable } = require("./macro-calendar/availability.cjs");
const DEFAULT_PATH = path.join(__dirname, "../data/macro-calendar.json");

async function readPrevious(outputPath, now) {
    try {
        if (!(await fs.lstat(outputPath)).isFile()) throw new Error("Macro snapshot must be a regular file");
        const data = JSON.parse(await fs.readFile(outputPath, "utf8"));
        const checked = model.parseOfficialSnapshot(data, now, { allowExpired: true });
        return checked.expired ? null : checked;
    }
    catch (error) {
        if (error.code === "ENOENT") return null;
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
    const previous = await readPrevious(outputPath, startedAt);
    const request = requestSource(fetchImpl, timeoutMs);
    const sources = model.initialOfficialSources();
    const names = Object.keys(sources).filter(name => !disabledSources.includes(name));
    const results = await Promise.all(names.map(async name => {
        try {
            const data = await collectors[name](request, range, startedAt);
            if (!Array.isArray(data?.events) || typeof data.partial !== "boolean")
                throw new Error("Invalid adapter response");
            const events = name === "TreasuryDirect" ? data.events :
                data.events.map(record => model.officialEvent(name, record));
            return { data, events, checkedAt: new Date(clock()).toISOString() };
        } catch (error) {
            if (!(error instanceof SourceUnavailable))
                throw new Error(name + ": " + (error?.message || String(error)), { cause: error });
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
    if (process.argv.length !== 2) throw new Error("Usage: generate-macro-calendar.cjs");
    const snapshot = await generate({ onWarning: message => console.warn("::warning::" + message.replace(/[\r\n]/g, " ")) });
    console.log("Macro calendar: " + snapshot.events.length + " events; " +
        Object.entries(snapshot.sources).map(([name, source]) => name + "=" + source.status).join(", "));
}
if (require.main === module) main().catch(error => {
    console.error("::error::" + error.message.replace(/[\r\n]/g, " "));
    process.exitCode = 1;
});
module.exports = { generate };

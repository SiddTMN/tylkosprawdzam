"use strict";
const { getRange } = require("../../js/calendar-model.js");
const { adapters, probes, requestSource } = require("./sources.cjs");
const { disabledSources } = require("../../js/macro-policy.js");
const { SourceUnavailable } = require("./availability.cjs");

async function main() {
    const now = Date.now();
    const range = getRange(now);
    const request = requestSource();
    for (const id of disabledSources) console.log(id + ": temporarily disabled");
    const checks = Object.entries(adapters).filter(([id]) => !disabledSources.includes(id)).map(([id, adapter]) => [id, async () => {
        const result = await adapter(request, range, now);
        if (result.diagnostic || (result.partial && id !== "TreasuryDirect"))
            console.warn("::warning::" + id + ": " + (result.diagnostic || "calendar coverage incomplete"));
        return result.events.length + " valid releases" + (result.partial ? " (partial coverage)" : "");
    }]);
    for (const [id, url] of Object.entries(probes)) {
        checks.push([id, async () => {
            const result = await request(url, "json");
            if (!Array.isArray(result?.data) || !result.data.length || !result.data[0].cusip)
                throw new Error("Fiscal Data response missing auction data");
            return "valid public JSON";
        }]);
    }
    const results = await Promise.allSettled(checks.map(([, check]) => check()));
    for (const [i, result] of results.entries()) {
        const id = checks[i][0];
        if (result.status === "fulfilled") console.log(id + ": " + result.value);
        else if (result.reason instanceof SourceUnavailable)
            console.warn("::warning::" + id + ": " + result.reason.message);
        else {
            console.error("::error::" + id + ": " + result.reason.message);
            process.exitCode = 1;
        }
    }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });

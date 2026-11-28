"use strict";
const calendars = require("./schedules.cjs");
const { readAuctions, HISTORY, UPCOMING } = require("./auctions.cjs");
const { SourceUnavailable, rejectUnexpected } = require("./availability.cjs");

const expectedHttp = new Set([401, 403, 404, 408, 410, 425, 429, 451]);
const transportCodes = new Set([
    "EAI_AGAIN", "ENOTFOUND", "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EPIPE",
    "EHOSTUNREACH", "ENETUNREACH", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT",
    "UND_ERR_BODY_TIMEOUT", "UND_ERR_SOCKET"
]);

function isUnavailable(error) {
    if (["TimeoutError", "AbortError"].includes(error?.name)) return true;
    const cause = error?.cause;
    return transportCodes.has(cause?.code) ||
        Boolean(cause instanceof AggregateError && cause.errors.length &&
            cause.errors.every(failure => transportCodes.has(failure?.code)));
}

function requestSource(fetchImpl = fetch, timeoutMs = 12000) {
    return async (url, format = "text") => {
        const host = new URL(url).hostname;
        let body;
        const maxBytes = 2 * 1024 * 1024;
        try {
            const response = await fetchImpl(url, { redirect: "error", signal: AbortSignal.timeout(timeoutMs),
                headers: { Accept: format === "json" ? "application/json" : "text/calendar, text/html, text/plain" } });
            if (!response.ok) {
                const message = host + " HTTP " + response.status;
                if (expectedHttp.has(response.status) || (response.status >= 500 && response.status <= 599))
                    throw new SourceUnavailable(message);
                throw new Error("Unexpected calendar response: " + message);
            }
            if (Number(response.headers.get("content-length")) > maxBytes) throw new Error("Calendar response too large");
            body = await response.text();
        } catch (error) {
            if (isUnavailable(error)) throw new SourceUnavailable(host + ": timeout or network access unavailable", { cause: error });
            throw error;
        }
        if (!body.length || Buffer.byteLength(body) > maxBytes) throw new Error("Invalid calendar response size");
        return format === "json" ? JSON.parse(body) : body;
    };
}

async function readBea(request, range) {
    const [calendar, control] = await Promise.allSettled([
        request(calendars.BEA).then(body => calendars.parseScheduleIcs(body, "BEA", range)),
        request(calendars.BEA_CONTROL, "json")
    ]);
    rejectUnexpected([calendar, control]);
    if (calendar.status === "rejected") throw calendar.reason;
    if (control.status === "rejected") return { ...calendar.value, partial: true,
        diagnostic: "BEA control JSON unavailable: " + control.reason.message };
    if (calendars.checkBea(calendar.value.events, control.value, range)) return calendar.value;
    return { ...calendar.value, partial: true, diagnostic: "BEA ICS and control JSON disagree" };
}

const adapters = Object.freeze({
    BLS: async (request, range) => calendars.parseScheduleIcs(await request(calendars.BLS), "BLS", range),
    BEA: readBea,
    FederalReserve: calendars.readFed,
    TreasuryDirect: readAuctions,
    Eurostat: async (request, range) => calendars.parseScheduleIcs(await request(calendars.EUROSTAT), "Eurostat", range),
    ECB: calendars.readEcb
});

const probes = Object.freeze({
    "Fiscal Data upcoming": UPCOMING + "?sort=-record_date&page%5Bsize%5D=1",
    "Fiscal Data auction history": HISTORY + "?sort=-issue_date&page%5Bsize%5D=1"
});

module.exports = { adapters, probes, requestSource };

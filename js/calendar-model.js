// Shared browser/generator model. No DOM or network access.
(function (root, factory) {
    if (typeof module === "object" && module.exports) module.exports =
        factory(require("./treasury-model.js"), require("./macro-policy.js"));
    else root.MacroCalendarModel = factory(root.TreasuryCalendarModel, root.MacroCalendarPolicy);
})(typeof globalThis !== "undefined" ? globalThis : this, (treasury, policy) => {
    "use strict";
    const TIME_ZONE = "Europe/Warsaw";
    const DAY_MS = 86400000;
    const MAX_AGE_MS = 6 * 60 * 60 * 1000;
    const civilFormat = new Intl.DateTimeFormat("en-GB", {
        year: "numeric", month: "2-digit", day: "2-digit",
        hour: "2-digit", minute: "2-digit", second: "2-digit",
        hourCycle: "h23", timeZone: TIME_ZONE
    });
    function parseDay(value) {
        if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
        const timestamp = Date.parse(value + "T00:00:00Z");
        return Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 10) === value
            ? timestamp : null;
    }

    function parseTimestamp(value) {
        if (typeof value !== "string") return null;
        // Require an explicit timezone: never let the browser interpret an API time as local.
        const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(Z|[+-](\d{2}):(\d{2}))$/.exec(value);
        if (!match || parseDay(match[1]) === null || Number(match[2]) > 23 ||
            Number(match[3]) > 59 || Number(match[4] || 0) > 59 ||
            Number(match[6] || 0) > 23 || Number(match[7] || 0) > 59) return null;
        const timestamp = Date.parse(value);
        return Number.isFinite(timestamp) ? timestamp : null;
    }

    function warsawMidnight(day) {
        // Resolve a civil midnight with Intl offsets, not fixed UTC+1/UTC+2.
        // Warsaw's DST transitions do not occur at midnight. Resolve the next midnight
        // separately too: a Warsaw civil day can be 23 or 25 hours long.
        let timestamp = day;
        for (let step = 0; step < 3; step += 1) {
            const parts = Object.fromEntries(civilFormat.formatToParts(timestamp)
                .filter(part => part.type !== "literal")
                .map(part => [part.type, Number(part.value)]));
            const localAsUtc = new Date(0);
            localAsUtc.setUTCFullYear(parts.year, parts.month - 1, parts.day);
            localAsUtc.setUTCHours(parts.hour, parts.minute, parts.second, 0);
            const next = day - (localAsUtc.getTime() - timestamp);
            if (next === timestamp) break;
            timestamp = next;
        }
        return timestamp;
    }

    function getRange(now) {
        // Preserve the UTC 14-day query horizon.
        const from = new Date(now).toISOString().slice(0, 10);
        return { from, to: new Date(parseDay(from) + 14 * DAY_MS).toISOString().slice(0, 10) };
    }

    function selectUpcoming(events, now, limit = 5) {
        return events.filter(event =>
            (event.impact === "high" || event.impact === "medium") &&
            (event.kind === "timed" ? event.expiresAt >= now : event.expiresAt > now))
            .sort((a, b) => a.sortAt - b.sortAt).slice(0, limit);
    }

    const officialTimeZones = { BLS: "America/New_York", BEA: "America/New_York",
        FederalReserve: "America/New_York", Eurostat: "Europe/Luxembourg", ECB: "Europe/Berlin" };
    const officialDayFormats = Object.fromEntries(Object.entries(officialTimeZones).map(([name, timeZone]) =>
        [name, new Intl.DateTimeFormat("sv-SE", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" })]));

    function officialEvent(name, record) {
        const source = Object.hasOwn(policy.sources, name) ? policy.sources[name] : null;
        const date = parseDay(record?.date);
        if (!source?.types.includes(record?.type) || date === null ||
            typeof record.name !== "string" || !record.name.trim() || record.name.length > 250)
            throw new Error("Invalid official macro release");
        const timed = record.instant !== undefined;
        if (timed && (!Number.isSafeInteger(record.instant) ||
            officialDayFormats[name]?.format(record.instant) !== record.date))
            throw new Error("Official macro instant disagrees with release date");
        const sortAt = timed ? record.instant : warsawMidnight(date);
        return {
            source: name, type: record.type, name: record.name, category: source.label,
            date: record.date, impact: policy.impact[record.type], kind: timed ? "timed" : "unknown-time",
            sortAt, expiresAt: timed ? sortAt : warsawMidnight(date + DAY_MS)
        };
    }

    function officialSourceIsStale(source, now) {
        return source.status === "stale" || (source.lastSuccessAt !== null &&
            now - parseTimestamp(source.lastSuccessAt) > MAX_AGE_MS);
    }

    function initialOfficialSources() {
        return Object.fromEntries(Object.keys(policy.sources).map(name => [name, {
            status: policy.disabledSources.includes(name) ? "disabled" : "unavailable",
            coverage: "unknown", checkedAt: null, lastSuccessAt: null
        }]));
    }

    function validateOfficialSource(s, generatedAt) {
        const checked = parseTimestamp(s?.checkedAt), success = parseTimestamp(s?.lastSuccessAt);
        if (!s || !["fresh", "partial", "stale", "unavailable", "disabled"].includes(s.status) ||
            !["complete", "limited", "unknown"].includes(s.coverage) ||
            (s.checkedAt !== null && (checked === null || checked > generatedAt)) ||
            (s.lastSuccessAt !== null && (success === null || success > generatedAt)) ||
            (checked !== null && success !== null && success > checked))
            throw new Error("Invalid official macro source metadata");
        if (["unavailable", "disabled"].includes(s.status) && (s.lastSuccessAt !== null || s.coverage !== "unknown") ||
            s.status === "disabled" && s.checkedAt !== null ||
            s.status === "stale" && (checked === null || s.lastSuccessAt === null || s.coverage === "unknown") ||
            ["fresh", "partial"].includes(s.status) &&
                (checked === null || checked !== success || s.coverage === "unknown") ||
            s.status === "partial" && s.coverage !== "limited")
            throw new Error("Inconsistent official macro source status");
        return { status: s.status, coverage: s.coverage, checkedAt: s.checkedAt, lastSuccessAt: s.lastSuccessAt };
    }

    function officialTreasuryEvent(event, checkedAt) {
        const normalized = treasury.validateEvent(event, checkedAt);
        const evidence = event.tenorEvidence;
        if (evidence !== null && (!evidence || evidence.source !== "FiscalData" || !normalized.reopening ||
            parseDay(evidence.issueDate) === null || evidence.issueDate >= normalized.auctionDate ||
            parseDay(evidence.issueDate) > checkedAt))
            throw new Error("Invalid Fiscal Data tenor evidence");
        return { ...normalized, tenorEvidence: evidence === null ? null : { source: "FiscalData", issueDate: evidence.issueDate } };
    }

    function parseOfficialSnapshot(data, now, { allowExpired = false } = {}) {
        const generatedAt = parseTimestamp(data?.generatedAt);
        const from = parseDay(data?.range?.from), to = parseDay(data?.range?.to);
        const names = Object.keys(policy.sources);
        if (data?.schemaVersion !== 3 || data.source !== "official-macro" ||
            data.queryTimezone !== "UTC" || data.displayTimezone !== TIME_ZONE ||
            generatedAt === null || generatedAt > now + 5 * 60 * 1000 ||
            from === null || to !== from + 14 * DAY_MS || getRange(generatedAt).from !== data.range.from ||
            !data.sources || Object.keys(data.sources).length !== names.length ||
            !Array.isArray(data.events) || data.events.length > 300)
            throw new Error("Invalid or expired official macro snapshot");
        const sources = Object.fromEntries(names.map(name => [name, validateOfficialSource(data.sources[name], generatedAt)]));
        const seen = new Set();
        const events = data.events.map(event => {
            const s = event && Object.hasOwn(sources, event.source) ? sources[event.source] : null;
            if (!s || s.lastSuccessAt === null || !["high", "medium"].includes(event.impact) ||
                !Number.isSafeInteger(event.sortAt) || !Number.isSafeInteger(event.expiresAt) ||
                event.sortAt < warsawMidnight(from) || event.sortAt >= warsawMidnight(to + DAY_MS) ||
                (event.kind === "timed" ? event.expiresAt < generatedAt : event.expiresAt <= generatedAt))
                throw new Error("Invalid event in official macro snapshot");
            const normalized = event.source === "TreasuryDirect"
                ? officialTreasuryEvent(event, parseTimestamp(s.lastSuccessAt))
                : officialEvent(event.source, { ...event, instant: event.kind === "timed" ? event.sortAt : undefined });
            if (Object.keys(normalized).some(key => key !== "tenorEvidence" && normalized[key] !== event[key]))
                throw new Error("Inconsistent event in official macro snapshot");
            const id = normalized.id || JSON.stringify([normalized.source, normalized.type, normalized.name, normalized.sortAt]);
            if (seen.has(id)) throw new Error("Duplicate official macro event");
            seen.add(id);
            return normalized;
        });
        const expired = now >= warsawMidnight(to + DAY_MS);
        if (expired && !allowExpired) throw new Error("Expired official macro snapshot");
        return { events, sources, generatedAt, expired,
            stale: now - generatedAt > MAX_AGE_MS || Object.values(sources).some(source => officialSourceIsStale(source, now)) };
    }

    function buildOfficialSnapshot(events, sources, now) {
        const range = getRange(now);
        const from = warsawMidnight(parseDay(range.from)), end = warsawMidnight(parseDay(range.to) + DAY_MS);
        const snapshot = {
            schemaVersion: 3, source: "official-macro", generatedAt: new Date(now).toISOString(),
            queryTimezone: "UTC", displayTimezone: TIME_ZONE, range, sources,
            events: selectUpcoming(events, now, Infinity).filter(event => event.sortAt >= from && event.sortAt < end)
        };
        parseOfficialSnapshot(snapshot, now);
        return snapshot;
    }

    function unavailableSnapshot(now) {
        return buildOfficialSnapshot([], initialOfficialSources(), now);
    }

    return { getRange, selectUpcoming, MAX_AGE_MS, officialEvent, officialSourceIsStale,
        initialOfficialSources, parseOfficialSnapshot, buildOfficialSnapshot, unavailableSnapshot,
        sourceLabels: policy.sources };
});

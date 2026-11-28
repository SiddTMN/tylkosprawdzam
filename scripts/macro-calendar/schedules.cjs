"use strict";
const { parseDocument, DomUtils } = require("htmlparser2");
const ICAL = require("ical.js");
const { zonedInstant } = require("../../js/treasury-model.js");
const { SourceUnavailable, rejectUnexpected } = require("./availability.cjs");

const BLS = "https://www.bls.gov/schedule/news_release/bls.ics";
const BEA = "https://www.bea.gov/news/schedule/ics/online-calendar-subscription.ics";
const BEA_CONTROL = "https://apps.bea.gov/API/signup/release_dates.json";
const EUROSTAT = "https://ec.europa.eu/eurostat/o/calendars/eventsIcal?theme=0&category=2";
const FED = "https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm";
const ECB = "https://www.ecb.europa.eu/press/calendars/mgcgc/html/index.en.html";
const ECB_WEEKLY = "https://www.ecb.europa.eu/press/calendars/weekly/html/index.en.html";
const ET = "America/New_York";
const MONTHS = "January February March April May June July August September October November December".split(" ");
const titles = {
    BLS: [[/^Consumer Price Index$/i, "cpi"], [/^Producer Price Index$/i, "ppi"],
        [/^Employment Situation$/i, "employment", "Employment Situation (NFP · stopa bezrobocia)"],
        [/^Job Openings and Labor Turnover Survey$/i, "jolts"]],
    BEA: [[/^Personal Income and Outlays(?=,|$)/i, "pce"],
        [/^Gross Domestic Product(?=,|$)/i, "usGdp"],
        [/^U\.S\. International Trade in Goods and Services(?=,|$)/i, "usTrade"]],
    Eurostat: [[/^(?:Flash estimate inflation euro area|Inflation \(HICP\))$/i, "hicp"],
        [/^(?:Preliminary flash estimate for GDP|Flash estimate GDP and employment|GDP main aggregates and employment)(?:\s*[-–].*)?$/i, "euroGdp"],
        [/^International trade in goods$/i, "euroTrade"],
        [/^Industrial producer prices, domestic market$/i, "ppi"]]
};
const controlNames = {
    pce: "Personal Income and Outlays", usGdp: "Gross Domestic Product",
    usTrade: "U.S. International Trade in Goods and Services"
};

function isoDay(year, month, day) {
    const value = [year, String(month).padStart(2, "0"), String(day).padStart(2, "0")].join("-");
    const stamp = Date.parse(value + "T00:00:00Z");
    if (!Number.isFinite(stamp) || new Date(stamp).toISOString().slice(0, 10) !== value)
        throw new Error("Invalid schedule date");
    return value;
}

function summary(node) { return DomUtils.textContent(node).replace(/\s+/g, " ").trim(); }
function elements(nodes, test) { return DomUtils.findAll(test, nodes); }
function hasClass(node, name) { return (node.attribs?.class || "").split(/\s+/).includes(name); }
function childTags(node) { return (node.children || []).filter(DomUtils.isTag); }
function rangeMonths(range) {
    return [...new Set([range.from.slice(0, 7), range.to.slice(0, 7)])];
}
function within(date, range) { return date >= range.from && date <= range.to; }

function propertyDate(property, source) {
    if (!property) throw new Error("Missing DTSTART");
    const value = property.jCal[3];
    const match = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}):(\d{2})(Z)?)?$/.exec(value);
    if (!match) throw new Error("Unsupported DTSTART");
    const [, year, month, day, hh, mm, ss, utc] = match;
    const date = isoDay(year, month, day);
    if (hh === undefined) return { date };
    const tz = property.getParameter("tzid");
    const zones = source === "Eurostat" ? ["Europe/Luxembourg"] : ["US-Eastern", ET];
    if ((utc && tz) || (!utc && !zones.includes(tz))) throw new Error("Invalid or missing ICS time zone");
    const instant = zonedInstant(date, Number(hh), Number(mm), utc ? "UTC" : zones.at(-1), Number(ss));
    return { date: utc ? new Intl.DateTimeFormat("sv-SE", { timeZone: zones.at(-1),
        year: "numeric", month: "2-digit", day: "2-digit" }).format(instant) : date, instant };
}

function uniqueEvents(events) {
    const seen = new Set();
    return events.filter(event => {
        const key = JSON.stringify([event.type, event.name, event.date, event.instant]);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
    });
}

function parseScheduleIcs(body, source, range) {
    const unfolded = body.replace(/\r?\n[ \t]/g, "");
    if (!/^BEGIN:VCALENDAR\r?\n/i.test(unfolded) || !/\r?\nEND:VCALENDAR\s*$/i.test(unfolded))
        throw new Error("Invalid calendar envelope");
    const calendar = new ICAL.Component(ICAL.parse(unfolded));
    if (calendar.name !== "vcalendar" || calendar.getFirstPropertyValue("version") !== "2.0")
        throw new Error("Unsupported calendar envelope");
    const entries = calendar.getAllSubcomponents("vevent");
    if (entries.length > 2500) throw new Error("Calendar has too many entries");
    const events = [], revisions = new Map();
    let lastDate = "";
    for (const entry of entries) {
        const name = String(entry.getFirstPropertyValue("summary") || "").replace(/\s+/g, " ").trim();
        const rule = titles[source].find(([pattern]) => pattern.test(name));
        const uid = entry.getFirstPropertyValue("uid");
        const cancelled = entry.getFirstPropertyValue("status") === "CANCELLED" ||
            calendar.getFirstPropertyValue("method") === "CANCEL";
        let event = null;
        if (!cancelled) {
            try {
                const timing = propertyDate(entry.getFirstProperty("dtstart"), source);
                if (timing.date > lastDate) lastDate = timing.date;
                if (rule) {
                    if (entry.hasProperty("rrule") || entry.hasProperty("rdate") || entry.hasProperty("recurrence-id"))
                        throw new Error("Unexpected recurring economic release");
                    event = { type: rule[1], name: rule[1] === "pce" ? "PCE · " + name : rule[2] || name, ...timing };
                }
            } catch (error) {
                if (rule || !name) throw error;
            }
        }
        // Identity is scoped to the response. Eurostat regenerates its UIDs between requests.
        if (!rule && !cancelled) continue;
        const sequence = entry.getFirstPropertyValue("sequence") ?? 0;
        if (typeof uid !== "string" || !uid || !Number.isSafeInteger(sequence) || sequence < 0) {
            throw new Error("Invalid ICS identity or revision");
        }
        const prior = revisions.get(uid);
        if (!prior || sequence > prior.sequence) revisions.set(uid, { sequence, event, cancelled, conflict: false });
        else if (sequence === prior.sequence && (JSON.stringify(event) !== JSON.stringify(prior.event) ||
                cancelled !== prior.cancelled)) revisions.set(uid, { sequence, event: null, conflict: true });
    }
    for (const revision of revisions.values()) {
        if (revision.conflict) throw new Error("Conflicting ICS revision");
        if (revision.event) events.push(revision.event);
    }
    return { events: uniqueEvents(events.filter(event => within(event.date, range))), partial: lastDate < range.to };
}

function checkBea(events, payload, range) {
    const expected = new Set();
    for (const [type, name] of Object.entries(controlNames)) {
        const dates = payload?.[name]?.release_dates;
        if (!Array.isArray(dates) || !dates.length) throw new Error("Invalid BEA control series: " + type);
        for (const value of dates) {
            if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:Z|[+-]\d{2}:\d{2})$/.test(value) ||
                !Number.isFinite(Date.parse(value))) throw new Error("Invalid BEA control date");
            isoDay(...value.slice(0, 10).split("-"));
            if (within(value.slice(0, 10), range)) expected.add(type + ":" + Date.parse(value));
        }
    }
    const actual = new Set(events.map(event => event.type + ":" + event.instant));
    return expected.size === actual.size && [...expected].every(key => actual.has(key));
}

const fedTypes = {
    "FOMC Meeting": ["fomcDecision", "FOMC – decyzja monetarna"],
    "FOMC Press Conference": ["fomcConference", "FOMC – konferencja prasowa"],
    "FOMC Minutes": ["fomcMinutes", "Protokół FOMC"]
};
function fedMonthlyUrl(month) {
    const [year, index] = month.split("-");
    return "https://www.federalreserve.gov/newsevents/" + year + "-" + MONTHS[Number(index) - 1].toLowerCase() + ".htm";
}
function parseFedMonth(html, month) {
    const [year, index] = month.split("-");
    const document = parseDocument(html);
    const title = elements(document.children, node => node.name === "title")[0];
    if (!title || !summary(title).endsWith(MONTHS[Number(index) - 1] + " " + year))
        throw new Error("Unexpected Federal Reserve monthly calendar");
    const rows = elements(document.children, node => hasClass(node, "row"));
    const events = [], cancellations = new Set();
    let partial = false;
    for (const row of rows) {
        const columns = childTags(row);
        if (columns.length !== 3 || !hasClass(columns[0], "col-xs-2") ||
            !hasClass(columns[1], "col-xs-7") || !hasClass(columns[2], "col-xs-3")) continue;
        const title = summary(childTags(columns[1])[0] || columns[1]);
        const cancelled = /\s*[-–(]?\s*cancel(?:l)?ed\)?$/i.test(title);
        const rule = fedTypes[title.replace(/\s*[-–(]?\s*cancel(?:l)?ed\)?$/i, "")];
        if (!rule) continue;
        const date = isoDay(year, index, summary(columns[2]));
        if (cancelled) { cancellations.add(rule[0] + ":" + date); continue; }
        const value = summary(columns[0]);
        if (!value || /^(?:TBD|TBA|—)$/i.test(value)) {
            events.push({ type: rule[0], name: rule[1], date });
            partial = true;
            continue;
        }
        const clock = /^(\d{1,2}):([0-5]\d) ([ap])\.m\.$/i.exec(value);
        if (!clock || +clock[1] < 1 || +clock[1] > 12) throw new Error("Invalid FOMC time");
        const instant = zonedInstant(date, +clock[1] % 12 + (clock[3].toLowerCase() === "p" ? 12 : 0), +clock[2], ET);
        events.push({ type: rule[0], name: rule[1], date, instant });
    }
    return { events: uniqueEvents(events), cancellations, partial };
}
function parseFedYear(html, range) {
    const wantedYears = new Set(rangeMonths(range).map(month => month.slice(0, 4)));
    const panels = elements(parseDocument(html).children, node => hasClass(node, "panel-default"));
    const years = new Set(), events = [];
    let partial = false;
    for (const panel of panels) {
        const heading = childTags(panel).find(node => hasClass(node, "panel-heading"));
        const year = heading && /^(\d{4}) FOMC Meetings$/.exec(summary(heading))?.[1];
        if (!wantedYears.has(year)) continue;
        const rows = childTags(panel).filter(node => hasClass(node, "fomc-meeting"));
        if (!rows.length) continue;
        years.add(year);
        for (const row of rows) {
            const children = childTags(row);
            const month = children.find(node => hasClass(node, "fomc-meeting__month"));
            const dates = children.find(node => hasClass(node, "fomc-meeting__date"));
            const date = dates && /^(?:\d{1,2}\s*[-–]\s*)?(\d{1,2})\*?$/.exec(summary(dates));
            const index = month ? MONTHS.indexOf(summary(month)) : -1;
            if (!date || index < 0) { partial = true; continue; }
            const day = isoDay(year, index + 1, date[1]);
            if (within(day, range)) events.push({ type: "fomcDecision", name: fedTypes["FOMC Meeting"][1], date: day });
        }
    }
    if (!years.size) throw new Error("Missing Federal Reserve annual calendar");
    return { events, partial: partial || years.size !== wantedYears.size };
}

async function readFed(request, range) {
    const months = rangeMonths(range);
    const [annualResult, ...monthlyResults] = await Promise.allSettled([
        request(FED).then(html => parseFedYear(html, range)),
        ...months.map(month => request(fedMonthlyUrl(month)).then(html => parseFedMonth(html, month)))
    ]);
    const results = [annualResult, ...monthlyResults];
    rejectUnexpected(results);
    if (results.every(result => result.status === "rejected"))
        throw new SourceUnavailable("Federal Reserve annual and monthly calendars unavailable");
    const cancellations = new Set(monthlyResults.flatMap(result => [...(result.value?.cancellations || [])]));
    const active = event => !cancellations.has(event.type + ":" + event.date);
    const events = monthlyResults.flatMap(result => result.value?.events || [])
        .filter(event => within(event.date, range) && active(event));
    let partial = results.some(result => result.status === "rejected" || result.value.partial);
    for (const event of annualResult.value?.events || []) {
        if (!active(event)) continue;
        if (!events.some(row => row.type === event.type && row.date === event.date)) {
            // A published monthly decision on a different date supersedes the tentative annual date.
            if (!events.some(row => row.type === event.type && row.date.slice(0, 7) === event.date.slice(0, 7)))
                events.push(event);
            partial = true;
        }
    }
    return { events, partial };
}

const ecbTypes = {
    ecbDecision: "EBC – decyzja monetarna",
    ecbConference: "EBC – konferencja prasowa"
};
function datePairs(html) {
    const lists = elements(parseDocument(html).children, node => node.name === "dl");
    return lists.flatMap(list => {
        const nodes = childTags(list);
        return nodes.flatMap((node, index) => node.name === "dt" && nodes[index + 1]?.name === "dd"
            ? [[summary(node), DomUtils.getText(nodes[index + 1]).replace(/\s+/g, " ").trim()]] : []);
    });
}
function parseEcbAnnual(html, range) {
    const rows = datePairs(html);
    if (!rows.some(([date, title]) => /^\d{2}\/\d{2}\/\d{4}$/.test(date) && /Governing Council of the ECB/.test(title)))
        throw new Error("Missing ECB meetings calendar");
    const events = [];
    for (const [value, title] of rows) {
        if (!/monetary policy meeting.*(?:\(Day 2\)|followed by press conference)/i.test(title) ||
            /non-monetary|cancelled|canceled/i.test(title)) continue;
        const match = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(value);
        if (!match) throw new Error("Invalid ECB meeting date");
        const date = isoDay(match[3], match[2], match[1]);
        if (!within(date, range)) continue;
        events.push({ type: "ecbDecision", name: ecbTypes.ecbDecision, date });
        if (/followed by press conference/i.test(title))
            events.push({ type: "ecbConference", name: ecbTypes.ecbConference, date });
    }
    return uniqueEvents(events);
}
function parseEcbWeekly(html, range) {
    const rows = datePairs(html);
    if (!rows.some(([value, details]) => /^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday),/.test(value) &&
        /(?:Event|Time|Board member):/.test(details))) throw new Error("Missing ECB weekly calendar");
    const events = [], cancellations = new Set();
    let partial = false;
    for (const [value, details] of rows) {
        const title = /\bEvent:\s*(.*?)(?=\s\b(?:Time|Contact number|Notes|Last modified):|$)/i.exec(details)?.[1];
        if (!title) continue;
        const type = /^(?:ECB )?(?:monetary policy decisions?)(?: press release)?\b/i.test(title) ? "ecbDecision"
            : /\bpress conference\b.*\b(?:monetary policy|Governing Council)\b|^(?:ECB )?monetary policy press conference\b/i.test(title)
                ? "ecbConference" : null;
        if (!type) continue;
        const match = /^\w+, (\d{1,2}) (\w+) (\d{4})$/.exec(value);
        const month = match ? MONTHS.indexOf(match[2]) + 1 : 0;
        if (!month) { partial = true; continue; }
        const date = isoDay(match[3], month, match[1]);
        if (!within(date, range)) continue;
        if (/cancelled|canceled/i.test(title)) { cancellations.add(type + ":" + date); continue; }
        const clock = /\bTime:\s*([01]\d|2[0-3]):([0-5]\d)/.exec(details);
        const event = { type, name: ecbTypes[type], date };
        if (clock) event.instant = zonedInstant(date, +clock[1], +clock[2], "Europe/Berlin");
        events.push(event);
    }
    return { events: uniqueEvents(events), cancellations, partial };
}
async function readEcb(request, range) {
    const [annual, weekly] = await Promise.allSettled([
        request(ECB).then(html => parseEcbAnnual(html, range)),
        request(ECB_WEEKLY).then(html => parseEcbWeekly(html, range))
    ]);
    rejectUnexpected([annual, weekly]);
    if (annual.status === "rejected" && weekly.status === "rejected")
        throw new SourceUnavailable("ECB annual and weekly calendars unavailable");
    const cancelled = weekly.value?.cancellations || new Set();
    const details = (weekly.value?.events || []).filter(event => !cancelled.has(event.type + ":" + event.date));
    const dates = (annual.value || []).filter(event => !cancelled.has(event.type + ":" + event.date) &&
        !details.some(row => row.type === event.type && row.date === event.date));
    return { events: details.concat(dates),
        partial: annual.status === "rejected" || weekly.status === "rejected" || weekly.value.partial };
}

module.exports = { BLS, BEA, BEA_CONTROL, EUROSTAT, FED, ECB, ECB_WEEKLY, parseScheduleIcs, checkBea,
    readFed, parseFedMonth, parseFedYear, readEcb, parseEcbAnnual, parseEcbWeekly, within, isoDay };

"use strict";

// No dependencies: run with `node --test tests/calendar.test.js`.
// This harness exercises the real browser script with a minimal DOM, fake clock,
// controlled fetch and timers. It does not claim to test browser layout or CORS.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const modelSource = fs.readFileSync(path.join(__dirname, "../js/calendar-model.js"), "utf8");
const policySource = fs.readFileSync(path.join(__dirname, "../js/macro-policy.js"), "utf8");
const treasurySource = fs.readFileSync(path.join(__dirname, "../js/treasury-model.js"), "utf8");
const source = fs.readFileSync(path.join(__dirname, "../js/calendar.js"), "utf8");

class Element {
    constructor(tag) {
        this.tagName = tag;
        this.className = "";
        this.children = [];
        this.attributes = new Map();
        this.text = "";
    }
    set innerHTML(_) { throw new Error("Unsafe HTML rendering"); }
    set textContent(value) { this.text = String(value); this.children = []; }
    get textContent() { return this.text + this.children.map(child => child.textContent).join(""); }
    set title(value) { this.setAttribute("title", value); }
    get title() { return this.attributes.get("title") || ""; }
    setAttribute(key, value) { this.attributes.set(key, String(value)); }
    getAttribute(key) { return this.attributes.get(key) ?? null; }
    removeAttribute(key) { this.attributes.delete(key); }
    appendChild(child) {
        if (child.tagName === "#fragment") {
            this.children.push(...child.children);
            child.children = [];
        } else this.children.push(child);
        return child;
    }
    append(...children) { children.forEach(child => this.appendChild(child)); }
    replaceChildren(...children) { this.children = []; this.text = ""; this.append(...children); }
}

function harness(options = {}) {
    let now = Date.parse(options.now || "2026-10-08T10:00:00Z");
    const container = new Element("div");
    const officialStatus = new Element("div");
    officialStatus.firstElementChild = new Element("span");
    const intervals = [];
    const timers = new Map();
    const requests = [];
    const warnings = [];
    const snapshotRequests = [];
    let timerId = 0;
    class Clock extends Date {
        constructor(...args) { super(...(args.length ? args : [now])); }
        static now() { return now; }
    }
    const context = vm.createContext({
        Date: Clock, Intl, AbortController,
        document: {
            getElementById: id => id === "macro-calendar-status" ? officialStatus :
                id === "calendar-events" && !options.missingContainer ? container : null,
            createElement: tag => new Element(tag),
            createDocumentFragment: () => new Element("#fragment")
        },
        fetch: async (url, request) => {
            if (url === "./data/macro-calendar.json") {
                snapshotRequests.push({ url, ...request });
                if (!Object.hasOwn(options, "snapshot")) throw new Error("File missing");
                const payload = typeof options.snapshot === "function"
                    ? await options.snapshot(request.signal) : options.snapshot;
                return { ok: true, json: async () => structuredClone(payload) };
            }
            requests.push({ url, ...request });
            throw new Error("Unexpected network request");
        },
        console: { warn: (...args) => warnings.push(args) },
        setTimeout: (callback, ms) => { timers.set(++timerId, { callback, ms }); return timerId; },
        clearTimeout: id => timers.delete(id),
        setInterval: (callback, ms) => { intervals.push({ callback, ms }); return intervals.length; }
    });
    vm.runInContext(policySource, context, { filename: "macro-policy.js" });
    vm.runInContext(treasurySource, context, { filename: "treasury-model.js" });
    vm.runInContext(modelSource, context, { filename: "calendar-model.js" });
    vm.runInContext(source, context, { filename: "calendar.js" });
    const flush = () => new Promise(resolve => setImmediate(resolve));
    return {
        container, intervals, timers, requests, snapshotRequests, warnings, flush, officialStatus,
        setNow: value => { now = Date.parse(value); },
        refresh: async () => { await intervals[0].callback(); await flush(); }
    };
}

test("official mode renders verified and date-only releases and never calls the transitional feed", async () => {
    const macro = require("../js/calendar-model.js");
    const now = Date.parse("2026-11-28T12:00:00Z");
    const stamp = new Date(now).toISOString();
    const sources = macro.initialOfficialSources();
    sources.BLS = { status: "fresh", coverage: "complete", checkedAt: stamp, lastSuccessAt: stamp };
    sources.Eurostat = { ...sources.BLS };
    const rows = [
        macro.officialEvent("BLS", { type: "cpi", name: "CPI", date: "2026-12-10",
            instant: Date.parse("2026-12-10T13:30:00Z") }),
        macro.officialEvent("Eurostat", { type: "hicp", name: "HICP", date: "2026-12-01" })
    ];
    const snapshot = macro.buildOfficialSnapshot(rows, sources, now);
    let response = snapshot;
    const h = harness({ now: new Date(now).toISOString(), snapshot: () => {
        if (!response) throw new Error("network");
        return response;
    } });
    await h.flush();
    assert.deepEqual(names(h), ["HICP", "CPI"]);
    assert.equal(time(h).textContent, "—");
    assert.equal(time(h, 1).textContent, "14:30");
    assert.match(h.officialStatus.firstElementChild.textContent, /BEA niedostępne/);
    response = null;
    await h.refresh();
    assert.match(h.officialStatus.firstElementChild.textContent, /BLS nieaktualne/);
    assert.equal(h.container.children[1].getAttribute("data-stale"), "true");
    assert.equal(h.requests.length, 0);
});

test("official mode distinguishes a verified empty window from unavailable and expired calendars", async () => {
    const macro = require("../js/calendar-model.js");
    const now = Date.parse("2026-11-28T12:00:00Z");
    const stamp = new Date(now).toISOString();
    const sources = macro.initialOfficialSources();
    for (const name of Object.keys(sources))
        sources[name] = { status: "fresh", coverage: "complete", checkedAt: stamp, lastSuccessAt: stamp };
    let snapshot = macro.buildOfficialSnapshot([], sources, now);
    const h = harness({ now: stamp, snapshot: () => snapshot });
    await h.flush();
    assert.match(h.container.textContent, /brak nadchodzących wydarzeń/);
    assert.equal(h.officialStatus.hidden, true);
    const partial = { ...sources, TreasuryDirect: { ...sources.TreasuryDirect, coverage: "limited", status: "partial" } };
    snapshot = macro.buildOfficialSnapshot([], partial, now);
    await h.refresh();
    assert.match(h.container.textContent, /brak potwierdzonych wydarzeń/);
    assert.match(h.officialStatus.firstElementChild.textContent, /niepełne dane/);
    snapshot = macro.buildOfficialSnapshot([], macro.initialOfficialSources(), now);
    await h.refresh();
    assert.match(h.container.textContent, /kalendarz niedostępny/);
    assert.match(h.officialStatus.firstElementChild.textContent, /BLS tymczasowo wstrzymane|BLS niedostępne/);
    h.setNow("2026-12-14T10:00:00Z");
    await h.refresh();
    assert.match(h.container.textContent, /kalendarz niedostępny/);
    assert.equal(h.requests.length, 0);
});

function names(h) { return h.container.children.map(row => row.children[1].children[0].textContent); }
function time(h, index = 0) { return h.container.children[index].children[0].children[1]; }

test("official panel reads only the snapshot and sorts future releases before the five-row cap", async () => {
    const macro = require("../js/calendar-model.js");
    const now = Date.parse("2026-11-28T12:00:00Z");
    const stamp = new Date(now).toISOString();
    const sources = macro.initialOfficialSources();
    sources.Eurostat = { status: "fresh", coverage: "complete", checkedAt: stamp, lastSuccessAt: stamp };
    const official = [7, 2, 5, 4, 6, 1, 3].map(i => macro.officialEvent("Eurostat", {
        type: i % 2 ? "ppi" : "hicp", name: i === 1 ? "<b>literal</b>" : "Release " + i,
        date: "2026-12-01", instant: Date.parse("2026-12-01T09:00:00Z") + i * 60_000
    }));
    const h = harness({ now: stamp, snapshot: macro.buildOfficialSnapshot(official, sources, now) });
    await h.flush();
    assert.deepEqual(names(h), ["<b>literal</b>", "Release 2", "Release 3", "Release 4", "Release 5"]);
    assert.equal(h.container.children[0].children[1].children[0].tagName, "strong");
    assert.equal(h.snapshotRequests[0].url, "./data/macro-calendar.json");
    assert.equal(h.snapshotRequests[0].cache, "no-store");
    assert.equal(h.requests.length, 0);
});

test("the official panel aborts a hung snapshot request without starting an overlapping refresh", async () => {
    const h = harness({ snapshot: signal => new Promise((_, reject) =>
        signal.addEventListener("abort", () => reject(new Error("timeout")), { once: true })) });
    await h.flush();
    await h.refresh();
    assert.equal(h.snapshotRequests.length, 1);
    const [timer] = h.timers.values();
    assert.equal(timer.ms, 15000);
    timer.callback();
    await h.flush();
    assert.equal(h.container.getAttribute("aria-busy"), "false");
    assert.equal(h.requests.length, 0);
});

test("the production markup loads one calendar panel and its policy and validators in order", () => {
    const html = fs.readFileSync(path.join(__dirname, "../index.html"), "utf8");
    assert.equal((html.match(/src="js\/calendar\.js"/g) || []).length, 1);
    const order = ["macro-policy.js", "treasury-model.js", "calendar-model.js", "calendar.js"]
        .map(name => html.indexOf('src="js/' + name + '"'));
    assert.ok(order.every((offset, index) => offset >= 0 && (!index || offset > order[index - 1])));
    assert.equal((html.match(/id="calendar-events"/g) || []).length, 1);
});

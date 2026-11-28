"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const samples = require("./fixtures/treasury-samples.json");
const live = require("./fixtures/treasury-upcoming.json");
const { normalizeTreasury, validateEvent, validCusip } = require("../js/treasury-model.js");
const now = Date.parse("2026-10-08T10:00:00Z");
const bond = samples[0];

test("official fixtures select nominal 2Y/5Y/10Y/30Y by original term; exclude TIPS/FRN/bills/3Y/7Y/20Y", () => {
    const events = normalizeTreasury(samples, now);
    assert.deepEqual(events.map(e => e.originalTerm), ["30-Year", "2-Year", "5-Year", "10-Year"]);
    assert.deepEqual(events.map(e => e.impact), ["high", "medium", "medium", "high"]);
    assert.equal(events[0].remainingTerm, "29-Year 10-Month");
    assert.equal(events[3].remainingTerm, "9-Year 10-Month");
    assert.equal(events[0].reopening, true);
    assert.equal(events[1].reopening, false);
    assert.equal(normalizeTreasury(live, now).length, 1);
});

test("live 30Y fixture has confirmed auction date, CUSIP, settlement and competitive close, without confusing settlement with auction", () => {
    const e = normalizeTreasury([bond], now)[0];
    assert.equal(e.cusip, "912810UW6");
    assert.equal(e.auctionDate, "2026-10-08");
    assert.equal(e.settlementDate, "2026-10-15");
    assert.equal(e.confirmation, "announced");
    assert.equal(e.sortAt, Date.parse("2026-10-08T17:00:00Z"));
    assert.equal(e.timeBasis, "competitive-bid-close");
    assert.equal(e.timeZone, "America/New_York");
    assert.equal(e.competitiveClose, "13:00");
    assert.equal(e.noncompetitiveClose, "12:00");
    assert.equal(e.expiresAt, e.sortAt);
    assert.deepEqual(validateEvent(e, now), e);
    assert.equal(validCusip(e.cusip), true);
    assert.equal(validCusip("912810UW7"), false);
});

test("Treasury deduplication ignores object order and irrelevant provider fields, keeps separate auctions of the same CUSIP, rejects conflicts", () => {
    const reversed = Object.fromEntries(Object.entries(bond).reverse());
    assert.equal(normalizeTreasury([bond, reversed, { ...bond, updatedTimestamp: "other" }], now).length, 1);
    assert.equal(normalizeTreasury([bond, { ...bond, auctionDate: "2026-10-09T00:00:00" }], now).length, 2);
    assert.throws(() => normalizeTreasury([bond, { ...bond, closingTimeCompetitive: "02:00 PM" }], now), /Conflicting/);
});

test("bad envelopes, identities, nominal flags, terms, civil dates, confirmation and deadlines are rejected", () => {
    for (const payload of [null, {}, { data: [] }, [null], new Array(1001).fill(bond)]) {
        assert.throws(() => normalizeTreasury(payload, now));
    }
    for (const extra of [
        { securityType: "Unknown" }, { cusip: "912810UW7" }, { cusip: "bad" },
        { originalSecurityTerm: "" }, { originalSecurityTerm: "29-Year 10-Month" },
        { term: "10-Year" }, { securityType: "Note" }, { securityTerm: "bad" },
        { tips: "" }, { floatingRate: "false" }, { reopening: "true" },
        { auctionDate: "2026-02-30T00:00:00" }, { auctionDate: "2026-10-08T17:00:00Z" },
        { issueDate: "2026-10-07T00:00:00" }, { announcementDate: "2026-10-09T00:00:00" },
        { maturityDate: "2026-10-10T00:00:00" }, { closingTimeCompetitive: "13:00 PM" },
        { closingTimeCompetitive: "01:60 PM" }, { closingTimeNoncompetitive: "02:00 PM" },
        { offeringAmount: "0" }, { offeringAmount: 22000000000 },
        { pdfFilenameAnnouncement: "../../fake.pdf" }, { pdfFilenameAnnouncement: "" },
        { pdfFilenameAnnouncement: "A_20261002_4.pdf" }
    ]) assert.throws(() => normalizeTreasury([{ ...bond, ...extra }], now), JSON.stringify(extra));
});

test("competitive times follow New York DST; Warsaw presentation handles weeks with different change dates", () => {
    for (const [date, expectedUtcHour, warsawTime] of [
        ["2026-01-09", 18, "19:00"], ["2026-03-13", 17, "18:00"],
        ["2026-03-30", 17, "19:00"], ["2026-10-23", 17, "19:00"],
        ["2026-10-30", 17, "18:00"], ["2026-11-06", 18, "19:00"]
    ]) {
        const announced = new Date(Date.parse(date + "T00:00:00Z") - 7 * 86400000).toISOString().slice(0, 10);
        const e = normalizeTreasury([{ ...bond, auctionDate: date, issueDate: date,
            announcementDate: announced, pdfFilenameAnnouncement: "A_" + announced.replaceAll("-", "") + "_4.pdf"
        }], Date.parse(date + "T10:00:00Z"))[0];
        assert.equal(e.sortAt, Date.parse(date + "T" + expectedUtcHour + ":00:00Z"));
        assert.equal(new Intl.DateTimeFormat("en-GB", {
            timeZone: "Europe/Warsaw", hour: "2-digit", minute: "2-digit"
        }).format(e.sortAt), warsawTime);
    }
});

test("tentative dates and missing hours stay unconfirmed, without inventing 13:00 or midnight as the auction hour", () => {
    const tentative = { ...bond, pdfFilenameAnnouncement: "", offeringAmount: "",
        announcementDate: "2026-10-08", maturityDate: "" };
    const e = normalizeTreasury([tentative], now)[0];
    assert.equal(e.confirmation, "tentative");
    assert.equal(e.kind, "unknown-time");
    assert.equal(e.competitiveClose, null);
    assert.equal(e.timeBasis, "unconfirmed");
    assert.equal(e.announcementUrl, null);
    assert.equal(e.sortAt, Date.parse("2026-10-07T22:00:00Z"));
    assert.equal(e.expiresAt, Date.parse("2026-10-08T22:00:00Z"));
    assert.deepEqual(validateEvent(e, now), e);
    assert.equal(normalizeTreasury([{ ...bond, closingTimeCompetitive: "" }], now)[0].kind, "unknown-time");
    assert.throws(() => normalizeTreasury([bond], Date.parse("2026-09-30T10:00:00Z")), /confirmation/);
});

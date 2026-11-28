"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
// Relevant fields from the official upcoming endpoint, retrieved 2026-11-05.
const current = require("./fixtures/treasury-upcoming-2026-11-05.json");
const { normalizeTreasury, validateEvent } = require("../js/treasury-model.js");
const now = Date.parse("2026-11-05T10:00:00Z");
test("November Treasury response restores 10Y/30Y dates, confirmation and Warsaw times", () => {
    const before = structuredClone(current);
    const events = normalizeTreasury(current, now);
    assert.deepEqual(events.map(e => [e.cusip, e.auctionDate, e.confirmation]), [
        ["91282CRX1", "2026-11-10", "announced"],
        ["912810UY2", "2026-11-12", "announced"]
    ]);
    for (const e of events) {
        assert.equal(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Warsaw",
            hour: "2-digit", minute: "2-digit" }).format(e.sortAt), "19:00");
        assert.equal(e.timeBasis, "competitive-bid-close");
        assert.deepEqual(validateEvent(e, now), e);
    }
    assert.deepEqual(current, before);
});

test("current fields retain nominal exclusions, tentative times and strict validation", () => {
    const row = current.find(r => r.originalSecurityTerm === "10-Year");
    for (const flag of ["inflationProtected", "floatingRate"]) {
        assert.deepEqual(normalizeTreasury([{ ...row, [flag]: "Yes" }], now), []);
        for (const value of [undefined, "", "false", null])
            assert.throws(() => normalizeTreasury([{ ...row, [flag]: value }], now), /nominal flags/);
    }
    const tentative = normalizeTreasury([{ ...row,
        treasuryOfferingAnnouncementPressReleaseFileName: "", offeringAmount: "" }], now)[0];
    assert.equal(tentative.confirmation, "tentative");
    assert.equal(tentative.kind, "unknown-time");
    assert.equal(tentative.competitiveClose, null);
    for (const extra of [
        { tips: "Yes" }, { auctionDate: "2026-11-11T00:00:00" },
        { closingTimeCompetitive: "02:00 PM" }, { closingTimeNoncompetitive: "11:00 AM" },
        { pdfFilenameAnnouncement: "A_20261104_99.pdf" },
        { noncompetitiveAuctionCloseDate: "2026-11-09T00:00:00" },
        { competitiveAuctionCloseTime: "bad" }, { competitiveAuctionCloseDate: "2026-02-30" },
        { treasuryOfferingAnnouncementPressReleaseFileName: "../fake.pdf" }
    ]) assert.throws(() => normalizeTreasury([{ ...row, ...extra }], now));
    assert.equal(normalizeTreasury([{ ...row, tips: "No" }], now).length, 1);
});

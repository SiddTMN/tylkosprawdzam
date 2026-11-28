(function (root, factory) {
    if (typeof module === "object" && module.exports) module.exports = factory();
    else root.MacroCalendarPolicy = factory();
})(typeof globalThis !== "undefined" ? globalThis : this, () => {
    "use strict";
    // Editorial policy of this site. None of these levels comes from a provider.
    const impact = Object.freeze({
        cpi: "high", hicp: "high", pce: "high", employment: "high",
        usGdp: "high", euroGdp: "high", fomcDecision: "high", fomcConference: "high",
        ecbDecision: "high", ecbConference: "high", treasury10: "high", treasury30: "high",
        ppi: "medium", jolts: "medium", usTrade: "medium", euroTrade: "medium",
        fomcMinutes: "medium", treasury2: "medium", treasury5: "medium"
    });
    const sources = Object.freeze({
        BLS: Object.freeze({ label: "BLS", url: "https://www.bls.gov/schedule/news_release/", types: ["cpi", "employment", "ppi", "jolts"] }),
        BEA: Object.freeze({ label: "BEA", url: "https://www.bea.gov/news/schedule", types: ["pce", "usGdp", "usTrade"] }),
        FederalReserve: Object.freeze({ label: "Fed", url: "https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm", types: ["fomcDecision", "fomcConference", "fomcMinutes"] }),
        TreasuryDirect: Object.freeze({ label: "U.S. Treasury", url: "https://www.treasurydirect.gov/auctions/auction-announcements/", types: ["treasury2", "treasury5", "treasury10", "treasury30"] }),
        Eurostat: Object.freeze({ label: "Eurostat", url: "https://ec.europa.eu/eurostat/news/euro-indicators/release-calendar", types: ["hicp", "euroGdp", "euroTrade", "ppi"] }),
        ECB: Object.freeze({ label: "EBC", url: "https://www.ecb.europa.eu/press/calendars/mgcgc/html/index.en.html", types: ["ecbDecision", "ecbConference"] })
    });
    // Temporary production policy. Re-enable automated BLS collection after issue #8.
    const disabledSources = Object.freeze(["BLS"]);
    return Object.freeze({ impact, sources, disabledSources });
});

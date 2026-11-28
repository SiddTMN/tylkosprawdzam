"use strict";
const treasury = require("../../js/treasury-model.js");
const { within, isoDay } = require("./schedules.cjs");
const { SourceUnavailable } = require("./availability.cjs");
const FISCAL = "https://api.fiscaldata.treasury.gov/services/api/fiscal_service/v1/accounting/od/";
const HISTORY = FISCAL + "treasury_securities_auctions_v2";
const UPCOMING = FISCAL + "upcoming_auctions_v2";
const fields = "cusip,security_type,original_security_term,inflation_protected,floating_rate,reopening,issue_date,comp_auction_close_date";

function historyRequest(cusips, page = 1) {
    const query = new URLSearchParams({ filter: "cusip:in:(" + cusips.join(",") + ")", fields,
        "page[size]": "100", "page[number]": String(page) });
    return HISTORY + "?" + query;
}

async function readHistory(request, cusips) {
    const rows = [];
    let totalPages = 1;
    for (let page = 1; page <= totalPages; page++) {
        const response = await request(historyRequest(cusips, page), "json");
        const pages = response?.meta?.["total-pages"];
        if (!Array.isArray(response?.data) || response.data.length > 100 ||
            !Number.isSafeInteger(pages) || pages < 0 || pages > 10 ||
            (page > 1 && pages !== totalPages)) throw new Error("Invalid Fiscal Data pagination");
        totalPages = pages;
        for (const row of response.data) {
            if (!cusips.includes(row?.cusip)) throw new Error("Unexpected CUSIP in Fiscal Data response");
            rows.push(row);
        }
    }
    return rows;
}

function originalTerm(record, history) {
    const currentAuction = record.competitiveAuctionCloseDate || record.auctionDate;
    const currentIssue = record.issueDate;
    const rows = history.filter(row => row.cusip === record.cusip);
    const validDay = value => {
        if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
        try { return isoDay(...value.split("-")) === value; } catch { return false; }
    };
    const matches = rows.filter(row => validDay(row.issue_date) && validDay(row.comp_auction_close_date) &&
        row.comp_auction_close_date <= row.issue_date &&
        row.comp_auction_close_date < currentAuction && row.issue_date < currentIssue);
    if (matches.some(row => row.security_type !== record.securityType ||
        row.inflation_protected !== "No" || row.floating_rate !== "No")) return null;
    const terms = new Set(matches.map(row => row.original_security_term));
    if (terms.size !== 1) return null;
    const term = [...terms][0];
    if (typeof term !== "string" || !/^\d+-Year$/.test(term)) return null;
    const original = matches.filter(row => row.reopening === "No")
        .sort((a, b) => a.issue_date.localeCompare(b.issue_date))[0];
    return original ? { term, issueDate: original.issue_date } : null;
}

async function readAuctions(request, range, now) {
    const payload = await request(treasury.ENDPOINT, "json");
    if (!Array.isArray(payload) || payload.length > 1000) throw new Error("Invalid TreasuryDirect response");
    const requiresHistory = row => ["Note", "Bond"].includes(row?.securityType) &&
        (row.originalSecurityTerm == null || row.originalSecurityTerm === "") &&
        (row.inflationProtected ?? row.tips) === "No" && row.floatingRate === "No";
    const cusips = [...new Set(payload.filter(row => requiresHistory(row) && row.reopening === "Yes" &&
        treasury.validCusip(row.cusip)).map(row => row.cusip))];
    let history = [], historyFailed = false;
    if (cusips.length) {
        try {
            if (cusips.length > 30) throw new Error("Too many Treasury history lookups");
            history = await readHistory(request, cusips);
        } catch (error) {
            if (!(error instanceof SourceUnavailable)) throw error;
            historyFailed = true;
        }
    }
    const records = [], evidence = new Map();
    let partial = historyFailed;
    for (const row of payload) {
        if (requiresHistory(row)) {
            const auctionDate = row.competitiveAuctionCloseDate || row.auctionDate;
            if (typeof auctionDate === "string" && /^\d{4}-\d{2}-\d{2}/.test(auctionDate) &&
                !within(auctionDate.slice(0, 10), range)) continue;
            const verified = row.reopening === "Yes" && originalTerm(row, history);
            if (!verified) { partial = true; continue; }
            records.push({ ...row, originalSecurityTerm: verified.term });
            const date = (row.competitiveAuctionCloseDate || row.auctionDate).slice(0, 10);
            evidence.set(treasury.SOURCE + ":" + row.cusip + ":" + date, verified.issueDate);
        } else {
            records.push(row);
        }
    }
    const events = treasury.normalizeTreasury(records, now)
        .filter(event => within(event.auctionDate, range))
        .map(event => ({ ...event, tenorEvidence: evidence.has(event.id) ? {
            source: "FiscalData", issueDate: evidence.get(event.id)
        } : null }));
    // Treasury only describes published or preliminary auctions and does not commit to 14 days of coverage.
    return { events, partial, coverage: "limited", diagnostic: historyFailed ? "Fiscal Data tenor lookup failed" : null };
}

module.exports = { FISCAL, HISTORY, UPCOMING, readAuctions, originalTerm, historyRequest };

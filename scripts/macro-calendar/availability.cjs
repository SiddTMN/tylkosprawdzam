"use strict";

class SourceUnavailable extends Error {}

function rejectUnexpected(results) {
    for (const result of results) {
        if (result.status === "rejected" && !(result.reason instanceof SourceUnavailable)) throw result.reason;
    }
}

module.exports = { SourceUnavailable, rejectUnexpected };

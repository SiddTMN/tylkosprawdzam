(() => {
    "use strict";
    const container = document.getElementById("calendar-events");
    if (!container) return;
    const { selectUpcoming, parseOfficialSnapshot, officialSourceIsStale, sourceLabels } = MacroCalendarModel;
    const status = document.getElementById("macro-calendar-status");
    const TIME_ZONE = "Europe/Warsaw";
    const REFRESH_MS = 60 * 60 * 1000;
    const TIMEOUT_MS = 15000;
    const dateFormat = new Intl.DateTimeFormat("pl-PL", {
        day: "2-digit", month: "short", timeZone: TIME_ZONE
    });
    const timeFormat = new Intl.DateTimeFormat("pl-PL", {
        hour: "2-digit", minute: "2-digit", timeZone: TIME_ZONE
    });
    let refreshing = false;
    let lastResult = null;

    async function fetchJson(url) {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS);
        try {
            const response = await fetch(url, { signal: controller.signal, cache: "no-store" });
            if (!response.ok) throw new Error("Kalendarz HTTP " + response.status);
            return await response.json();
        } finally {
            clearTimeout(timeout);
        }
    }

    function element(tag, className, text) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined) node.textContent = text;
        return node;
    }

    function renderMessage(text) {
        container.replaceChildren(element("div", "calendar-loading", text));
    }

    function renderEvents(events, sources, allStale = false) {
        // Renderer consumes only the internal event model.
        // Source validation belongs to the shared adapter.
        if (!events.length) {
            renderMessage("brak nadchodzących wydarzeń");
            return;
        }
        const fragment = document.createDocumentFragment();
        events.forEach(event => {
            const row = element("div", "calendar-event");
            const date = element("div", "calendar-date");
            const time = element("strong", "", event.kind === "timed"
                ? timeFormat.format(event.sortAt) : "—");
            if (event.kind !== "timed") {
                const description = event.kind === "all-day" ? "wydarzenie całodniowe" : "godzina niepotwierdzona";
                time.title = description;
                time.setAttribute("aria-label", description);
            }
            date.append(element("span", "", dateFormat.format(event.sortAt).toUpperCase()), time);
            if (event.source === "TreasuryDirect") {
                const description = event.kind === "timed"
                    ? "Zamknięcie ofert konkurencyjnych (America/New_York), nie godzina publikacji wyników"
                    : "Godzina aukcji niepotwierdzona";
                time.title = description;
                time.setAttribute("aria-label", description);
                row.title = "CUSIP: " + event.cusip + "; rozliczenie: " + event.settlementDate +
                    "; pierwotny termin: " + event.originalTerm + "; pozostały: " + event.remainingTerm;
                if (event.tenorEvidence) row.title += "; tenor zweryfikowany w U.S. Treasury Fiscal Data";
            }
            const info = element("div", "calendar-info");
            info.append(element("strong", "", event.name), element("span", "", event.category));
            row.append(date, info, element("span", "calendar-impact " + event.impact, event.impact.toUpperCase()));
            if (event.source) row.setAttribute("data-source", event.source);
            if (sources?.[event.source] && (allStale || officialSourceIsStale(sources[event.source], Date.now()))) {
                row.setAttribute("data-stale", "true");
                row.title = (row.title ? row.title + "; " : "") + "Ostatnie poprawne pobranie: " +
                    new Date(sources[event.source].lastSuccessAt).toLocaleString("pl-PL", { timeZone: TIME_ZONE });
            }
            fragment.appendChild(row);
        });
        container.replaceChildren(fragment);
    }

    function showOfficialResult(result, requestFailed = false) {
        const now = Date.now();
        const events = selectUpcoming(result.events, now);
        const issues = [];
        for (const [id, source] of Object.entries(result.sources)) {
            const label = sourceLabels[id].label;
            if (source.status === "disabled") issues.push(label + " tymczasowo wstrzymane");
            else if (source.status === "unavailable") issues.push(label + " niedostępne");
            else if (requestFailed || officialSourceIsStale(source, now)) issues.push(label + " nieaktualne");
            else if (source.status === "partial") issues.push(label + " niepełne dane");
            else if (source.coverage === "limited") issues.push(label + " ograniczony horyzont");
        }
        if (requestFailed && !issues.length) issues.push("odświeżenie nie powiodło się");
        const uncertain = result.stale || !!issues.length;
        const hasCurrentSource = !requestFailed && Object.values(result.sources).some(source =>
            ["fresh", "partial"].includes(source.status) && !officialSourceIsStale(source, now));
        if (uncertain && !events.length)
            renderMessage(hasCurrentSource ? "brak potwierdzonych wydarzeń" : "kalendarz niedostępny");
        else renderEvents(events, result.sources, requestFailed);
        if (uncertain) {
            container.setAttribute("data-stale", "true");
            container.title = Object.entries(result.sources).map(([id, source]) => sourceLabels[id].label + ": " +
                (source.lastSuccessAt ? new Date(source.lastSuccessAt).toLocaleString("pl-PL", { timeZone: TIME_ZONE })
                    : "brak poprawnego pobrania")).join(" · ");
        } else {
            container.removeAttribute("data-stale");
            container.removeAttribute("title");
        }
        if (status) {
            status.hidden = !uncertain;
            status.firstElementChild.textContent = issues.join(" · ") || (uncertain ? "dane nieaktualne" : "");
        }
    }

    async function updateOfficialCalendar() {
        try {
            const result = parseOfficialSnapshot(await fetchJson("./data/macro-calendar.json"), Date.now());
            if (!lastResult || result.generatedAt >= lastResult.generatedAt) {
                lastResult = result;
                showOfficialResult(result);
            } else showOfficialResult(lastResult, true);
        } catch (error) {
            console.warn("Dane makro niedostępne:", error);
            if (lastResult) showOfficialResult(lastResult, true);
            else renderMessage("kalendarz niedostępny");
        }
    }

    async function updateCalendar() {
        if (refreshing) return;
        refreshing = true;
        container.setAttribute("aria-busy", "true");
        try { await updateOfficialCalendar(); }
        finally {
            refreshing = false;
            container.setAttribute("aria-busy", "false");
        }
    }

    updateCalendar();
    setInterval(updateCalendar, REFRESH_MS);
})();

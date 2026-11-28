# Migracja kalendarza makro

## Zakres i stan

Produkcja pobiera dane z pięciu niezależnych źródeł bez kluczy i abonamentów.
Panel zachowuje 14-dniowe okno, filtr HIGH/MEDIUM, chronologię, maksymalnie pięć wierszy
i format czasu Europe/Warsaw. Wspólna polityka ważności jest w `js/macro-policy.js`.
NFP i stopa bezrobocia mają jeden wiersz, ponieważ BLS publikuje je w jednym raporcie.
PCE pochodzi z wydania Personal Income and Outlays.

Oficjalny generator zapisuje snapshot v3. Tryb przejściowy został usunięty.
BLS ICS jest tymczasowo wstrzymany po HTTP 403 z runnera GitHub Actions.
Generator i test źródeł pomijają BLS. Panel pokazuje niepełne pokrycie oraz
stan wstrzymanego źródła. Dostęp do BLS jest śledzony w [zgłoszeniu #8](https://github.com/SiddTMN/tylkosprawdzam/issues/8).

## Źródła i zasady normalizacji

| Źródło | Użycie |
|---|---|
| [BLS ICS](https://www.bls.gov/schedule/news_release/bls.ics) | Wstrzymany. Adapter CPI, PPI, JOLTS i Employment Situation pozostaje objęty testami. [Prawa BLS](https://www.bls.gov/bls/linksite.htm) |
| [BEA ICS i kontrolny JSON](https://www.bea.gov/news/schedule/icalendar) | PCE, PKB i bilans handlu. Rozbieżność lub awaria źródła kontrolnego oznacza niepełne dane przy zachowaniu zwalidowanego ICS. [Prawa BEA](https://www.bea.gov/help/faq/145) |
| [Federal Reserve](https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm) | Harmonogram roczny oraz miesięczny dla decyzji, konferencji i protokołu. Godziny z miesięcznego HTML są interpretowane w America/New_York. [Prawa Fed](https://www.federalreserve.gov/disclaimer.htm) |
| [TreasuryDirect](https://www.treasurydirect.gov/TA_WS/securities/upcoming?format=json) i [Fiscal Data](https://fiscaldata.treasury.gov/datasets/treasury-securities-auctions-data/treasury-securities-auctions-data-updated/) | Daty aukcji 2Y, 5Y, 10Y i 30Y oraz uzupełnianie brakującego pierwotnego tenoru przy wznowieniach. Krótszy horyzont Treasury ma osobny status pokrycia. [Prawa Fiscal Data](https://fiscaldata.treasury.gov/api-documentation/) |
| [Eurostat Euro indicators ICS](https://ec.europa.eu/eurostat/o/calendars/eventsIcal?theme=0&category=2) | HICP, PPI, PKB i handel strefy euro. UID używa się tylko wewnątrz odpowiedzi. Date-only pozostaje bez godziny. [Prawa Eurostatu](https://ec.europa.eu/eurostat/help/copyright-notice) |
| [EBC, posiedzenia](https://www.ecb.europa.eu/press/calendars/mgcgc/html/index.en.html) i [plan tygodniowy](https://www.ecb.europa.eu/press/calendars/weekly/html/index.en.html) | Decyzja i konferencja Rady Prezesów. Godzina wymaga potwierdzenia w szczegółowym harmonogramie i jest interpretowana w Europe/Berlin. [Prawa EBC](https://www.ecb.europa.eu/services/using-our-site/disclaimer/html/index.en.html) |

Panel podaje źródła i informację o dostosowaniu danych. Do artefaktu trafiają wyłącznie
znormalizowane wydarzenia i ich metadane. Surowe odpowiedzi i zależności Node
nie są częścią publikowanych plików.

Fiscal Data potwierdza tylko tenor wznowienia, po dokładnym CUSIP-ie i zgodnych
wcześniejszych zapisach nominalnych. Przypadki audytowe `91282CRX1` i `912810UY2`
dają odpowiednio 10Y i 30Y, z datą pierwotnej emisji 16 listopada. Godziny
grudniowe pozostają niepotwierdzone. Wstępny rekord 3Y `91282CSB8` bez
potwierdzenia pierwotnego tenoru jest pomijany z oznaczeniem niepełnego pokrycia.

## Odświeżanie i publikacja

Oczekiwane awarie dostawców, takie jak HTTP 403, 429, 5xx i przekroczenia
limitu czasu, są ostrzeżeniami. Nawet gdy wszystkie włączone źródła zawiodą,
generator może zapisać zwalidowaną kopię z oryginalnymi czasami weryfikacji
albo jawny stan „kalendarz niedostępny”. Błędy kodu, walidacji, bezpieczeństwa
i zapisu zatrzymują publikację. Job pakowania Pages nadal wymaga przejścia
testów aktualnego main i sprawdzenia, czy skonfigurowano źródło GitHub Actions.
Wspólna grupa współbieżności serializuje produkcyjne
przebiegi. Push danych jest bez force i chroni przed nadpisaniem nowszego main.
Pull request buduje wyłącznie artefakt do przeglądu.

## Sprawdzenie draftu

```text
npm ci --prefix docs/crypto-calendar-stage1 --ignore-scripts --no-audit --no-fund
npm ci --prefix scripts/macro-calendar --ignore-scripts --no-audit --no-fund
node --test tests/*.test.js
node scripts/macro-calendar/check-live.cjs
```

Testy obejmują rewizje, anulowania, deduplikację i DST w ICS, zgodność BEA,
sporne lub brakujące dane Treasury, usterkę jednego i wszystkich źródeł oraz
pakowanie strony po awarii. Podgląd do pobrania jest w artefakcie GitHub Actions
`official-macro-preview`. Ten pakiet należy otworzyć przez lokalny serwer HTTP.
Test dostępności sprawdza tylko włączone źródła. Awarie dostawców są
adnotacjami ostrzegawczymi. Uszkodzony format danych i nieoczekiwane błędy
pozostają błędami testu.

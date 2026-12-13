# Changelog

All notable changes to `n8n-nodes-stocklake`. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[semantic versioning](https://semver.org/).

## [2.0.1] - unreleased

2.0.1 was prepared on 2026-12-09 but never reached npm (the publish run failed with
`E404` on the upload); 2.0.0 is still the latest release. Everything below ships in 2.0.1.

### Changed (December Stocklake release)

- **Free limit is 100 calls a day, not 200.** Updated in the README, the node and
  credential descriptions, the Trigger's call estimate (it now warns above 100 calls a
  day for a free account), the templates and the tests.
- **Free windows are 3 rows, not 5**, on Stock: Get News, Get Filings, Get Insider
  Activity and Earnings: Get Calendar. The text of the operations and the Insider Purchase
  event says so. A free key on Insider Purchase reads the 3 newest insider filings per
  stock (Pro 50), so with a busy stock it can miss a purchase that newer filings push out
  before the next check.
- Sign-in is described as an emailed link or a 6-digit code (it was "magic link" only).
- README: Stocklake now has 23 tools (13 free, 10 Pro). The node still exposes 25
  operations (22 of the tools and three combined ones). The 23rd tool, `update_watchlist`
  (Pro), is the only one that changes anything; the node does not offer it on purpose, so a
  workflow or an AI agent cannot change a watchlist through this node. A test pins this.
- Links use the canonical host `www.stocklake.dev`.

### Development

- Dev dependencies: `npm audit` findings 31 -> 4 (none in `--omit=dev`, the package has no
  runtime dependencies). `npm audit fix` without `--force`, `gulp` 4 -> 5 (it only copies
  icons; `dist/` is byte-identical) and `n8n-workflow` pinned to `^2.50.9` (it was `*`).
  The remaining 4 are dev-only, all through `zod` 3 pulled in by `n8n-workflow` and the
  `@n8n/eslint-plugin-community-nodes` lint plugin: the advisory covers `zod` below 4.6.6
  and `n8n-workflow` does not support `zod` 4.

### Fixed

- **Stocklake's new daily-limit reply.** A call over the daily limit is no longer answered
  with HTTP 429 but with a normal reply marked as an error (HTTP 200, `isError`, plain text,
  not billed). Before this version the node read that as a plain failure of one item.
  - `Daily limit reached (...)` ends the run like the old 429 did: no retry, no splitting of
    batches, the error says it resets at 00:00 UTC, and every later call of the run fails at
    once without a request. A Pro offer that the first such reply of a day may carry is not
    put into the node error.
  - `Not enough calls left today (...)` (a request that costs more than the calls left) is
    not retried and says to ask for fewer symbols or a lower Limit. Compare and Check
    Holdings no longer split the refused batch in halves down to single symbols (about 2N-1
    refused requests): they ask once more for as many symbols as there are calls left, read
    those and mark the rest of the symbols as failed with the same text.
  - 429 (pacing, a guest limit, a rejected key) and 401 behave as before. A limit refusal
    is not an HTTP error any more, so its error item (Continue On Fail) carries no
    `httpCode` of `429`.
  - Check Holdings and Compare keep the quotes already read when a later batch hits the
    daily limit; the symbols not read are listed as failed with the limit text.
  - The dropdown loaders (symbol picker with your watchlist, sectors, presets) treat a limit
    refusal as a failed load: the shipped lists are offered and the next try is after a
    minute, not after the 5 minutes of a good answer.
- Answers with fields that can now be null (insider counts and values, institutional
  ownership), a `coverage` / note field, a clamped `days` and an empty price history of a
  new listing are covered by tests; nothing in the node reads those fields as numbers.

### Changed

- Get Many: a ticker Stocklake does not know comes back as its own item
  (`found: false` with an `error`, paired with its input item), as in Compare. Before, it
  appeared only in `_meta.missing`, so a row could disappear unnoticed. It is still listed
  there and still counts as a call.
- Stocklake Trigger: the Insider Purchase option says it works on a free key (Free reads
  the newest filings per stock, 3 since December; Pro 50).
- README: Insider Purchase is a free event; a free key on a Pro event fails when the
  workflow is activated, not in an execution.

## [2.0.0] - 2026-11-07

The node is rebuilt to behave like a native n8n node. Workflows saved with 0.1.x keep
running unchanged: they stay on **node version 1**, which has the same parameters and
the same output as 0.1.1. New nodes default to **version 2**. Nothing is converted
automatically; to move a node, open its settings and pick the new version.

### Added

- **Stocklake Trigger**, a new polling node that starts a workflow when something
  happens. Six events: New Signal (Pro), Earnings Coming Up, New SEC Filing, Insider
  Purchase, RSI Crossing and Price Move. It keeps what it has sent in the workflow's
  static data, so each event fires once. The first check after activation records the
  current situation and starts nothing (turn on *Fire on Existing Items* to change
  that). **Fetch Test Event** returns the latest matching event without touching the
  saved state. *Minimum Minutes Between Checks* (60 by default) throttles n8n's
  Poll Times, and *Estimated Calls per Day* with a warning under 15 minutes shows what
  a setting costs.
- **Eight operations**, taking the node from 17 to 25 (16 free, 9 Pro):
  Stock: Get Financials, Get Filings, Get Activity, Get Analyst Trend; Market: Get
  Economic Calendar; and three that combine several calls inside n8n: Stock: Compare,
  Stock: Snapshot and Portfolio: Check Holdings.
- **One item per row** for every operation that returns a list, with *Simplify*,
  *Return All / Limit* (paging, batches of 25 symbols) and *Include Response Metadata*.
  Every output item is paired with the input item that produced it.
- **Symbol Source** on Stock: Get Many and Earnings: Get Calendar: a typed list, the
  tickers of the input items, or your Stocklake watchlist (Pro). Lists are cleaned,
  de-duplicated and sent in batches; one bad ticker comes back as its own item
  instead of stopping the run. An estimate of the calls is shown before a long run.
- **Dropdowns loaded from Stocklake**: sector, screener preset, signal source and
  direction, activity types, and the symbol picker (which lists your watchlist).
  Loading them does not use up the daily allowance.
- **Reliability**: automatic retries on 429 that follow `Retry-After` (or back off),
  a clean stop on a used-up daily allowance, *Include Remaining Calls*, a request
  timeout, plan hints for free and guest credentials, and error messages that say what
  to do. With *Continue On Fail* a failed item is paired with its input item.
- **AI agent support**: a Tool Description written for a model on every operation,
  `$fromAI()` defaults for ticker, days and limit, and a **Toolkit** resource that
  gives an agent one tool with an operation filter (it only sees the operations you
  switch on, and cannot run any other).
- **CSV export** (*Options > Download as CSV*) on the list operations: one binary
  file with a header row, a byte order mark for Excel and protection against spreadsheet
  formulas.
- **Five workflow templates** in [`templates/`](./templates) (daily briefing to Slack,
  earnings alert by Gmail, oversold and overbought digest by email, holdings log in
  Google Sheets, AI agent), and six examples in [`examples/`](./examples).
- A codex file (categories, aliases) and per-operation documentation links.

### Changed

- The README is rewritten, with screenshots, a plan and limits table, trigger events
  and templates.
- All wording now says quotes are delayed about 15 minutes (the earlier text described
  them as current). The Free and Pro tier tables match what Stocklake serves, including that
  Insider Activity is free and Pro adds the AI read.
- On n8n Cloud the credential field recommends connecting a free account: a guest's 25
  calls a day are shared with other users of the same network address there. A rejected
  key, a guest limit, a Pro call without a Pro credential and a daily limit each get
  their own message instead of "Authorization failed".
- Requests carry the `User-Agent` `n8n-nodes-stocklake`.
- Signal Source no longer offers "Social" in version 2: the API has no such source.

## [0.1.1] - 2026-09-01

- Fixed 17 violations reported by n8n's community-package scanner and lint with the
  plugin the scanner uses.
- Fixed the node icon and added the brand assets and three example workflows.

## [0.1.0] - 2026-09-01

- First release: 17 operations on the Stocklake MCP endpoint, OAuth2 (dynamic client
  registration) and API key credentials, a guest mode without a credential.

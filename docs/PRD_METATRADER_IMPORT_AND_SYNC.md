# Product Requirements Document: MetaTrader (MT4/MT5) Trade Import and Sync

**Product:** Zenlot
**Document status:** Draft — product decisions confirmed, open questions in §17
**Last updated:** 2026-12-05
**Repos affected:** `zenlot-server` (NestJS), `Zenlot` (Expo / React Native)
**Related documents:**
- [PRD: Multi-Broker Trading with Shared Risk Policies](./PRD_MULTI_BROKER_SHARED_RISK.md) (proposed, not built)
- [TRD: Nx NestJS Microservice Backend and Multi-Broker Architecture](./TRD_NX_MICROSERVICES_MULTI_BROKER.md) (proposed, not built)

---

## 1. Summary

Traders keep their real trading history in MetaTrader 4 or MetaTrader 5. Today Zenlot only knows about trades the user logs by hand, so a new user starts with an empty journal and an existing user's stats drift from reality whenever they forget to log a trade.

This feature lets a user **connect one or more MT4/MT5 accounts** to Zenlot and:

1. **Import their past trades**, either during onboarding (new users) or from Profile at any time (existing users).
2. **Keep the account in sync** afterwards, so a trade opened on MetaTrader appears in Zenlot even if the user never logged it.

Imported trades keep their **original open and close timestamps** and go through the **same Zenlot metrics** as a manually logged trade (pips, R:R, risk, R-multiple, capital exposure %, P&L). They are adapted only where a calculation depends on "right now", as §9 sets out.

The work also lays the **broker-agnostic foundation** (`brokerConnection`, `tradingAccount`, adapter interface) that the proposed multi-broker PRD needs. MT4/MT5 is the first provider, and adding cTrader, TradeLocker, DXtrade, OANDA and others later should mean writing a new adapter, not a new feature.

### 1.1 Confirmed product decisions

| # | Decision | Choice |
| - | -------- | ------ |
| D1 | How Zenlot connects | **Hosted cloud bridge** (read-only investor password) as the main path, plus **file upload** of the MT history report as a fallback |
| D2 | A trade opened on MT but not logged in Zenlot | **Auto-add it and flag it "needs review"**, then push a notification so the user can journal it |
| D3 | Source of P&L for imported trades | **Broker P&L is the truth** (profit + commission + swap). Zenlot formulas compute pips, R:R, R-multiple and risk % |
| D4 | Post-close pipeline for historical imports | **Metrics only**: no execution grade, verdict, AI coaching or notifications for history. Trades synced live after connecting get the normal pipeline |
| D5 | Possible duplicate of a manually logged trade | **Suggest a merge; the user confirms** |
| D6 | Balance and drawdown | **Adopt the broker's current balance.** Rebuild the historical balance curve for analytics only. Never trip or notify past drawdown breakers |
| D7 | Multiple MT accounts | **Yes. Introduce `tradingAccount` now**, read-only. Each MT login is its own account with its own balance and stats |
| D8 | v1 scope beyond closed trades | **Live open positions** (with SL/TP changes) and **non-forex instruments** (indices, stocks) using broker contract specs |
| D9 | Onboarding | **New optional step after the risk persona step.** The import runs in the background |
| D10 | History depth | **All history by default.** The user can limit it to the last 3, 6 or 12 months |
| D11 | Cost gating | **Free during rollout** behind the entitlements seam, with a per-user account cap and a feature flag. File upload is always free |
| D12 | Trades logged in advance (e.g. planned over the weekend) | New **Planned** trade state, available to **every** user, with or without a connected account (§6.8) |
| D13 | Planned trade later placed on MT | **Auto-link** when the MT position clearly matches a Planned trade, with an Undo push. Matches with trades already marked as placed, and unclear matches, still need confirmation (D5) |
| D14 | Planned trade never placed | After **5 trading days** with no match, ask "Did you take this trade?". With no answer, mark it **Not taken**. It stays in the journal and is excluded from P&L and win rate |

---

## 2. Problem statement

### 2.1 User problems

- **New users** arrive with months or years of MT history. An empty Zenlot shows no analytics, coaching or patterns until they have logged dozens of new trades, which is the moment they are most likely to churn.
- **Existing users** miss trades. Every unlogged trade makes win rate, P&L, balance, drawdown and exposure wrong.
- Manually re-typing entry, SL, TP, lot and close for each trade is slow and error-prone.

### 2.2 Current system constraints (from code review)

These are facts in the code today that shape the requirements:

| Area | Current behaviour | Why it matters |
| ---- | ----------------- | -------------- |
| Open timestamp | There is no `openedAt` column. `trade.createdAt` is the open time everywhere: date-range queries (`src/trade/trade.service.ts:121`), grading and behavioral reports (`openedAt: t.createdAt`), and the app's week/month analysis (`Zenlot/providers/TradeProvider.tsx:294`). | Imported trades must set `createdAt` to the broker open time or every stat is wrong (see §8.3). |
| Close timestamp | Both close paths set `closedAt: new Date()` (`src/risk/trade-log.service.ts:325`). | Import needs its own settlement path that accepts the historical close time. |
| Exchange rate | `RateResolverService` returns only the **live** quote→account rate (`src/risk/rate-resolver.service.ts:72`). | Historical trades need a historical rate (§9.3). |
| Sizing | `RiskCalculationService` refuses to compute when the account balance is 0 (`src/risk/risk-calculation.service.ts:110`) and always uses the **current** balance. | Risk % for an old trade must use the balance **at the time** (§9.2). |
| Instruments | Any symbol that isn't a known metal, energy or crypto is treated as **forex** with a 100,000 contract size (`src/risk/engine/instruments.ts:73`). | `US30`, `NAS100`, `GER40` and stocks would get wildly wrong numbers. Broker symbol suffixes (`EURUSD.m`, `EURUSDpro`) also need normalising (§10). |
| Account model | One user = one account: `riskProfile`, `drawdownState` and every trade are keyed by `userId` only. | D7 requires a `tradingAccount` layer (§8.1). |
| Auto-close | `TradeAutoCloseService` scans **every** open trade every 5 minutes and closes it when the market touches TP/SL (`src/trade/trade-auto-close.service.ts:82`). | Broker-linked open trades must be excluded, because the broker decides when they close. |
| Close side effects | Closing settles P&L into balance and drawdown, may push drawdown-breach notifications, emits a socket event, and runs post-trade grading and AI coaching. | Historical imports must do none of these (D4, D6). |
| Behavioral reports | Count only closed trades that have a pre-trade evaluation, an execution grade **and** a verdict (`src/evaluation/behavioral-report.service.ts:185`). | With D4, imported history **will not appear in behavioral patterns**. This is accepted for v1 (see §17 Q1). |
| App trade list | `GET /trade?userId=` returns **all** trades unpaginated (`Zenlot/api/trade.ts:20`), and the app computes analytics on the device. | An import of thousands of trades needs pagination or server-side aggregates (§13). |
| No "planned" state | `logTrade` always writes `status: 'open'` with `createdAt = now`. A trade logged on Saturday to plan Monday counts toward exposure all weekend, can be auto-closed by market prices before the user enters it, and keeps Saturday as its open date. A `pending` status exists in the DTO and Zod enums and the History filter, but nothing writes it. | Without a Planned state and match rules that don't depend on time, the weekend trade and Monday's MT position become **two trades** (§6.8, §11.3). |
| App analysis filter | Weekly and monthly analysis count every trade whose status is not `'open'` (`Zenlot/providers/TradeProvider.tsx:308`). | Planned and Not-taken trades would be counted as closed. The filter must become an explicit list of closed statuses. |
| Onboarding | 4 steps: welcome, persona, TP/SL, legal (`Zenlot/app/(protected)/onboarding.tsx:31`). It is reached only straight after signup (`Zenlot/providers/AuthProvider.tsx:555`). | The new step is inserted into this flow (§6.1). |

---

## 3. Goals and non-goals

### 3.1 Goals

1. A user can connect an MT4 or MT5 account read-only in under 2 minutes, from mobile, without a desktop.
2. A user can import their full closed-trade history with original open and close times.
3. Imported trades show the same metrics as manually logged trades and appear in history, calendar and analytics.
4. After connecting, new MT trades (open and closed) appear in Zenlot automatically, within minutes.
5. A user who logged a trade by hand doesn't end up with duplicates.
6. A user can import from a file without sharing credentials.
7. Adding a second broker platform later means implementing a new adapter only, with no change to the import pipeline, trade model or UI flow.

### 3.2 Non-goals (v1)

- **Placing, modifying or closing trades on MT from Zenlot.** The connection is strictly read-only (investor password). Execution belongs to the multi-broker PRD.
- **Partial closes as multi-exit trades** (not selected in D8). A v1 fallback is defined in §10.4.
- **Pending, cancelled and expired orders** (not selected in D8). Only filled positions are imported.
- Execution grades, verdicts or AI coaching for **historical** trades (D4).
- Replaying historical drawdown or governance breaches (D6).
- Per-account risk *policies*. The user's single `riskProfile` acts as one shared policy across accounts, which matches the multi-broker PRD's "shared rules, isolated state" principle.
- Copy trading, or social/leaderboard features.
- Billing (D11).

---

## 4. Users and scenarios

| Persona | Scenario |
| ------- | -------- |
| **New trader, 2 years on MT5** | Signs up, connects MT5 in onboarding, finishes onboarding while the import runs, and lands on a home screen with 2 years of history, a real balance and analytics. |
| **Existing Zenlot user** | Has logged 60 trades by hand. Connects MT4 from Profile. Zenlot imports 400 trades, finds 52 likely matches with manual trades, and the user confirms the merges. The journals on those 52 trades are kept. |
| **Prop-firm trader** | Connects a personal live account and two prop challenge accounts. Each has its own balance, stats and drawdown. Risk rules are shared. |
| **Privacy-conscious trader** | Won't share any password. Exports the history report from the MT desktop terminal and uploads it. No ongoing sync. |
| **Forgetful trader** | Opens a GBPJPY trade on the MT mobile app. Within minutes Zenlot shows it in Active Trades flagged "From MT5 · needs review", and sends a push: "New GBPJPY trade synced — add your notes." |

---

## 5. Concepts and terminology

| Term | Definition |
| ---- | ---------- |
| **Provider** | A platform family Zenlot can read from (`mt4`, `mt5`; later `ctrader`, …). |
| **Integration method** | How data reaches Zenlot for a provider: `cloud_bridge` or `file_upload`. |
| **Broker connection** | One authenticated link: user + provider + broker server + login. |
| **Trading account** | The account behind a connection, with its own currency, balance and stats. Every user also gets a default `manual` account. |
| **Import job** | One run that pulls history (initial or re-import) into a trading account. It has progress, counts and errors. |
| **Sync** | Ongoing incremental reading of positions and deals after the initial import. |
| **Broker trade** | A normalised, provider-agnostic record of one position (open → close) as the broker reports it. |
| **Trade source** | Where a Zenlot trade came from: `manual`, `broker_import` (history), `broker_sync` (live after connect), `file_import`. |
| **Planned trade** | A trade the user has logged in Zenlot but not yet placed with the broker (status `pending`, shown as "Planned"). It has no exposure, auto-close or balance effects. |
| **Not taken** | A Planned trade the user didn't place (status `not_taken`). Kept as a journal record. Excluded from P&L, win rate and exposure. |
| **Broker-owned fields** | Fields the broker is authoritative for: symbol, side, volume, open/close time and price, SL/TP, commission, swap, profit. Read-only in Zenlot for broker-linked trades. |
| **User-owned fields** | Journal, tags, pre-trade checklist, setup pattern, notes. Always editable. |

---

## 6. User experience

### 6.1 New user: onboarding

The onboarding flow becomes 5 steps:

1. Welcome
2. Risk persona
3. **Connect your trading account (new, optional)**
4. TP/SL defaults
5. Legal (mandatory)

**Step 3: Connect your trading account**

- Title: "Bring your trading history". Subtitle: "Import past trades so your stats start from day one."
- Options:
  - **Connect MT4 / MT5** (primary)
  - **Upload a history file** (secondary)
  - **Skip for now**
- Connect form fields:
  - Platform: MT4 or MT5
  - Broker server, as a searchable list with free text allowed (e.g. `ICMarketsSC-Live07`)
  - Account number
  - **Investor (read-only) password**, with inline help: "This is MetaTrader's read-only password. Zenlot can see your trades but can never place or close one." Link to "How to find your investor password".
  - History range: All history (default), Last 12 months, Last 6 months, Last 3 months (D10)
- On submit, the server validates the credentials **synchronously**, waiting at most ~20s:
  - Success: show "Connected: ICMarkets · 1234•••• · USD · Balance $12,430.55", then continue.
  - Failure: show a specific, actionable error (§12) and stay on the step.
- The **history import then runs in the background**. The user continues to TP/SL and Legal. A small progress chip ("Importing 312 / 1,204 trades…") shows on the remaining steps and on the home screen.
- **Balance pre-fill:** if connected, the risk profile's account balance is set from the broker balance, and the persona step's balance field (if shown) is pre-filled. See §9.2 for multi-account behaviour.
- If the import finds no trades, show "No closed trades found in this range" on home. This is not an error.
- Analytics: `onboarding_broker_step_viewed`, `broker_connect_started`, `broker_connect_succeeded`/`failed` (with a reason code), `broker_step_skipped`, `file_upload_started`.

### 6.2 Existing user: Profile → Connected accounts

A new Profile entry, **Connected accounts**, appears alongside Risk profile, Portfolio, Drawdown and the others.

- Lists every trading account:
  - Default **Manual** account, always present
  - Each connected account: platform icon, broker, masked login, currency, balance, last synced time, and a status chip (Active, Syncing, Needs re-auth, Error, Disconnected)
- **+ Connect account**: the same form as onboarding.
- **Import from file**: the file flow (§6.4).
- Account detail screen:
  - Display name, which can be edited (e.g. "FTMO 100k challenge")
  - Sync now
  - Re-import history (re-runs import idempotently; useful after widening the history range)
  - Update password (re-auth)
  - Pause sync, or Disconnect (§6.7)
  - Import history: past import jobs with counts (imported, merged, skipped, failed)

The home screen and History tab get an empty-state or banner CTA for users with no connected accounts: "Connect MT4/MT5 to import your trades."

### 6.3 Import progress and results

- Progress is visible in Connected accounts and in a home-screen chip. It is pushed over Socket.IO, with polling as a fallback.
- When the import finishes, one summary push: "Imported 1,204 trades from MT5 · 52 possible duplicates to review". One push per job, never one per trade.
- Results screen:
  - Counts: imported, merged, needs review (possible duplicates), skipped, with reasons such as unsupported instrument or zero volume
  - **Review duplicates**, which opens §6.5
  - **Review unknown symbols**, if any (§10.2)

### 6.4 File upload fallback

- Accepted formats: the history report exported from the MT4 or MT5 **desktop terminal** as **HTML**, and for MT5 also **XLSX**. Exact supported variants are fixed by the fixture set (§17 Q6).
- In-app guide with screenshots: "MT4: Account History tab → right-click → All History → Save as Report". "MT5: History tab → right-click → Report → HTML/Open XML".
- The user picks the platform. The parser auto-detects the format and rejects anything unrecognised with a clear message.
- **Server time zone:** MT reports show times in the **broker server's time zone**, not UTC. The user confirms the server's UTC offset. Zenlot pre-selects the most common value (GMT+2 in winter / GMT+3 in summer) and shows a preview of 3 trades with converted local times so they can check. The chosen offset is stored on the account.
- The user chooses which trading account to import into: an existing file-based account, or a new one (name and currency).
- File imports **do not sync**. Re-uploading a newer report is idempotent and adds only new positions (§11.2).
- Size limit: 20 MB. The file is parsed server-side and deleted after the import job completes. Only parsed records are kept.

### 6.5 Duplicate review (D5)

Shown after an import, and whenever sync finds a candidate match.

- Each card shows the Zenlot manual trade and the broker trade side by side: symbol, side, lot, open time, entry, SL/TP, close, P&L. Fields that differ are highlighted.
- Actions:
  - **Merge** (recommended): one trade remains. It keeps all user-owned data (journal, tags, checklist, setup pattern, governance log, evaluation, grade, verdict) and adopts the broker-owned fields (§11.3).
  - **Keep both**: imported as a separate trade.
  - **Skip the broker trade**: the broker trade is ignored, and remembered so it isn't suggested again.
- "Merge all high-confidence matches" bulk action.
- Unreviewed candidates stay in a "Needs review" list. They don't block the rest of the import.

### 6.6 Synced trades in the app (D2)

- A trade opened on MT after connecting appears automatically:
  - In **Active Trades**, with a platform badge ("MT5") and a **Needs review** chip
  - In History once closed
- One push per new position, respecting the `notificationPreference` category and quiet hours: "New EURUSD buy synced from MT5 — add your notes."
- Tapping it opens the trade with broker-owned fields read-only and a prompt to add a journal entry, tags and (optionally) a retroactive pre-trade checklist. Saving or dismissing clears "Needs review".
- The Zenlot **close** action is hidden for broker-linked trades: "This trade is managed by MT5." An SL/TP change on MT shows as a stop adjustment entry ("Changed in MT5").
- Deleting a broker-linked trade **hides** it, with the option to show hidden trades. Otherwise the next sync would bring it back.

### 6.7 Disconnect, pause and re-auth

- **Pause sync**: keeps the account and its trades and stops polling.
- **Disconnect**: revokes and deletes the stored credential and stops sync. The user chooses **Keep imported trades** (default; the trades become read-only history) or **Delete this account's trades**. Deleting needs a typed confirmation and does not affect the Manual account.
- **Needs re-auth** (password changed, broker server moved, investor access revoked): the account is flagged, the user gets one push and an in-app banner, and sync stops until they update the password. No trades are deleted.

### 6.8 Planned trades (D12–D14)

**Scenario:** on Saturday the user logs a EURUSD buy in Zenlot to plan the week. On Monday at 08:05 they place it on MT4. Zenlot must end up with **one** trade, opened Monday at 08:05, that still carries Saturday's journal and checklist. Nothing is ever pushed back to MT: the connection is read-only.

**Logging**
- The trade entry form gains a choice: **"I've placed it"** or **"I'm planning it"**.
- "Planning" is pre-selected when the market for the symbol is closed (the quote's `isMarketOpen` is false) or the entry is more than X pips from the current price. Otherwise "Placed" is pre-selected. The user can always change it.
- A Planned trade still runs the full risk preview (lot sizing, governance, checklist) so the user can plan with real numbers. Governance warnings are shown but **not** recorded as an override. Planning breaks no rule.
- Planned trades are listed in a **Planned** section on Home, above Active Trades, and under the History filter (which already has a `pending` option).

**Status value vs label**
- **Stored value: reuse `pending`. No new status is added for Planned.** `pending` is already accepted end to end:
  - server DTOs (`src/trade/dto/create-trade.dto.ts`, `multiple-properties.dto.ts`);
  - app Zod schema and types (`validations/trade.ts`, `types/forex.ts`);
  - the History filter (`HistoryPage.tsx`);
  - translations in en, fr and es.

  Only the `logTrade` path needs to start writing it.
- **Displayed label: "Planned", never "Pending".** In MetaTrader, a *pending order* is a limit or stop order already placed at the broker. Showing a Zenlot plan as "Pending" would suggest it exists on MT. Change the existing `pending` translation strings to "Planned" / "Planifié" / "Planificado" (copy to be confirmed by the localisation owner). Keep the stored value unchanged so existing data and API clients aren't affected.
- **Why not reuse another status:**
  - `open` counts toward exposure, is scanned by auto-close and treats the log time as the open time.
  - `close`/`closed` are counted as closed trades in behavioral reports and app stats.
  - The win/loss statuses settle P&L.
- **`not_taken` is the only new status value.** Add it to the server DTO enums, the app Zod schema and `TradeStatus` type, the History filter and the three translation files. Display label: "Not taken".

**While planned**
- Not counted in portfolio exposure or the open-trade count. (`PortfolioService` already counts only `status: 'open'`.)
- Ignored by auto-close. No P&L, balance or drawdown effect.
- Not counted in the app's analysis cards.

**Becoming placed. Exactly one of three things happens:**

1. **Linked to a broker position (MT-connected users).** Sync matches the new MT position to the Planned trade (§11.3).
   - Clear match: linked automatically and the user gets a push: "Linked to your planned EURUSD buy · Undo".
   - Unclear match: a merge suggestion the user confirms.
   - The linked trade takes the broker's open time, entry, lot, SL and TP. Saturday's time is kept as `plannedAt`, and the planned values are snapshotted (§8.2).
2. **Marked placed manually (users without MT, or trades placed elsewhere).**
   - The user taps **Mark as placed** and confirms the fill time (default now) and the actual entry and lot.
   - This re-runs the existing `logTrade` sizing and governance against the **current** state, including the existing override dialog if a rule now blocks.
   - The trade becomes `open` with `createdAt` set to the fill time.
3. **Not taken.**
   - After **5 trading days** with no match, the user gets a push and an in-app prompt: "Did you take your EURUSD buy?", with options **Yes, mark placed** / **No, not taken** / **Keep planning**.
   - With no answer within 48 h, the trade becomes `not_taken`. The user can also mark it Not taken at any time.
   - Not-taken trades remain as journal entries with their plan and notes, and are excluded from P&L, win rate, pips and exposure.

**Plan vs execution insight**

On linked or placed trades, the detail screen shows the difference between plan and fill, e.g. "Planned 0.50 lots @ 1.0850, SL 1.0820 → placed 1.00 lots @ 1.0862, SL 1.0820". Entry slippage and lot deviation are stored for future behavioral analysis (§17 Q10).

---

## 7. Functional requirements

### 7.1 Connection

- **CN-001** A user can connect MT4 and MT5 accounts with platform, broker server, login and investor password.
- **CN-002** Zenlot accepts only read-only access. If the provider can tell that a **master** (trading) password was used, Zenlot rejects it: "Please use your investor (read-only) password."
- **CN-003** The credential is validated before the connection is saved, with a timeout of about 20s.
- **CN-004** Uniqueness is `(userId, provider, brokerServer, login)`. Connecting the same account again offers "Update password" instead.
- **CN-005** The same MT login cannot be connected by two Zenlot users at once. If it is, show a neutral error and write an audit entry. (Prevents someone importing an account they read about but don't own.)
- **CN-006** The per-user cap on cloud-bridge connections is configurable, default 2 (D11). File-based accounts don't count toward it.
- **CN-007** Connections and their status are visible in Profile → Connected accounts.
- **CN-008** Behind feature flag `broker_import_enabled`, plus a provider-level flag (`provider_mt4_enabled`, `provider_mt5_enabled`).

### 7.2 Historical import

- **IM-001** An initial import job starts automatically after a successful connection.
- **IM-002** Imports every **closed position** in the chosen range. Balance, deposit, withdrawal and credit operations are imported into the account ledger (§8.2), not as trades.
- **IM-003** Each imported trade keeps the broker's **open time as `createdAt`** and the **close time as `closedAt`**, in UTC.
- **IM-004** Idempotent: re-running the import never creates duplicates. The dedupe key is `(tradingAccountId, externalPositionId)`.
- **IM-005** Resumable: a failed or interrupted job resumes from its last checkpoint without reprocessing committed trades.
- **IM-006** Runs in the background on a dedicated BullMQ queue and never blocks a request thread.
- **IM-007** Progress is emitted over Socket.IO to `user_{userId}`.
- **IM-008** Each trade goes through the import metrics pipeline (§9). If one trade fails, it is recorded as skipped with a reason and the job continues.
- **IM-009** Historical imports send **no** per-trade notifications, do **not** settle into drawdown, do **not** run grading or AI coaching, and do **not** fire journal reminders (D4, D6).
- **IM-010** Duplicate detection against manual trades runs during import (§11.3).
- **IM-011** One summary push and one `broker_import_completed` analytics event per job.

### 7.3 Sync

- **SY-001** After the initial import, connected cloud-bridge accounts sync incrementally: via the provider's streaming or webhook mechanism where the bridge offers one, otherwise by polling.
- **SY-002** Freshness targets:
  - New and closed positions appear within **2 minutes** (p95) while the provider is healthy.
  - Account balance and equity are refreshed at least every **5 minutes**.
- **SY-003** A newly opened position creates a Zenlot trade with `source = broker_sync`, `status = open` and `needsReview = true`. It goes through the live open pipeline (§9.5).
- **SY-004** SL/TP changes on an open position append to `stopAdjustments` with reason `"Changed in MT4/MT5"` and update the active SL/TP.
- **SY-005** A position closed on MT is settled with the broker close price, close time and P&L through the **live** close pipeline: balance and drawdown settlement, breach notifications, grading and coaching (§9.5).
- **SY-006** A periodic **reconciliation** pass (default hourly) compares broker history with Zenlot for the last 7 days and repairs missed events idempotently.
- **SY-007** `TradeAutoCloseService` **must exclude** trades with a broker link. Zenlot never closes a broker-linked trade from market prices.
- **SY-008** Zenlot's manual close and status-change paths are refused server-side for broker-linked trades (HTTP 409 "Managed by broker").
- **SY-009** Sync errors are classified (auth, rate limit, provider outage, unknown). Auth errors set `needs_reauth`. Transient errors retry with backoff and never mark the account as failed on a single error.
- **SY-010** Sync pauses for accounts whose user is pending deletion. Account deletion revokes credentials first (§14).

### 7.4 Manual trades vs synced trades

- **MS-001** Users can still log trades manually. They go to the **Manual** account by default. If the user has connected accounts, the trade entry form shows an account picker.
- **MS-002** When sync sees a new broker position, it looks for a matching **unlinked Zenlot trade** (Planned or open, manual source) on the same account, symbol and direction (§11.3).
  - Timing **is not a gate**: a trade planned days earlier must still match.
  - A clear match with a **Planned** trade is auto-linked (D13).
  - Any other candidate becomes a merge suggestion with a push: "Is this the GBPJPY trade you logged?"
  - Until a suggestion is resolved, the **manual** trade is excluded from portfolio exposure and open-trade counts, so the trade is never counted twice.
- **MS-003** Pre-trade checklists, evaluations and journals on the Zenlot trade carry over when it is linked or merged.
- **MS-004** Planned trades (status `pending`) never count toward exposure, open-trade count, auto-close, P&L, balance, drawdown or analysis, and are never sent to grading. (§6.8)
- **MS-005** A Planned trade becomes `open` only by being linked to a broker position or marked placed manually. It becomes `not_taken` by user action or by the unanswered 5-trading-day prompt (D14).
- **MS-006** Auto-linking is reversible. **Undo** within 7 days restores the Planned trade and keeps the broker position as a separate synced trade. The undo is audited.
- **MS-007** One Planned trade links to at most one broker position, and one broker position to at most one Zenlot trade. If two Planned trades match one position equally well, nothing auto-links and the user picks.
- **MS-008** The app's analysis cards and any server aggregates count only **closed** statuses (`closed`, `closed_in_profit`, `closed_in_loss`, `reached_tp`, `reached_sl`), replacing today's `status !== 'open'` filter.

---

## 8. Data model changes (`zenlot-server`, Prisma)

These are conceptual. Names follow the TRD §8.1 where possible so the multi-broker work can build on them.

### 8.1 New models

```text
brokerConnection
- id                 uuid
- userId             → user
- provider           'mt4' | 'mt5'                 (extensible enum/string)
- method             'cloud_bridge' | 'file_upload'
- brokerServer       string?                        (null for file imports when unknown)
- loginFingerprint   string                         (HMAC of login; for uniqueness without plaintext)
- loginMasked        string                         ("1234••••")
- credentialRef      string?                        (secret-manager or encrypted ref; never returned)
- providerAccountRef string?                        (bridge vendor's account id)
- status             'pending' | 'active' | 'syncing' | 'needs_reauth' | 'error' | 'paused' | 'disconnected'
- lastSyncAt / lastHealthyAt / lastErrorCode / lastErrorAt
- historyFrom        DateTime?                      (D10 range)
- serverUtcOffsetMin Int?                           (file imports, §6.4)
- createdAt / updatedAt / disconnectedAt
  @@unique([userId, provider, brokerServer, loginFingerprint])

tradingAccount
- id                 uuid
- userId             → user
- connectionId       → brokerConnection?           (null for the default Manual account)
- kind               'manual' | 'broker'
- displayName        string
- currency           ISO-4217
- accountType        'live' | 'demo' | 'prop' | 'unknown'
- leverage           Int?
- isDefault          Boolean                        (exactly one per user)
- status             'active' | 'read_only' | 'hidden'
- createdAt / updatedAt

accountBalanceSnapshot
- id, tradingAccountId, balance Decimal, equity Decimal?, margin Decimal?, observedAt, source ('bridge'|'file'|'reconcile')

accountLedgerEntry                                    (deposits/withdrawals/credits/trade P&L)
- id, tradingAccountId, type ('deposit'|'withdrawal'|'credit'|'trade_pnl'|'adjustment'),
  amount Decimal, occurredAt, externalId?, tradeId?
  @@unique([tradingAccountId, externalId])

importJob
- id, userId, tradingAccountId, kind ('initial'|'reimport'|'file'|'reconcile'),
  status ('queued'|'running'|'completed'|'failed'|'cancelled'),
  rangeFrom, rangeTo, cursor Json, totals Json (fetched/imported/merged/needsReview/skipped/failed),
  errorCode?, startedAt, finishedAt

brokerTradeLink                                       (1:1 with trade for broker-linked trades)
- tradeId            → trade @unique
- tradingAccountId
- externalPositionId string                         (MT4 ticket / MT5 position id)
- externalDeals      Json                           (raw normalised deals, for audit & re-derivation)
- brokerSymbol       string                         ("EURUSD.m")
- contractSize, digits, point  (snapshot of broker symbol spec)
- commission, swap, brokerProfit  Decimal
- slSource           'at_open' | 'final' | 'none'   (§9.4)
- lastSyncedAt
  @@unique([tradingAccountId, externalPositionId])

mergeCandidate
- id, userId, manualTradeId, brokerTradeId | pendingExternalPositionId, score, reasons Json,
  status ('pending'|'merged'|'kept_both'|'skipped'), resolvedAt
```

### 8.2 Changes to existing models

- `trade`:
  - add `tradingAccountId` (nullable during migration, then required)
  - add `source` (`manual`|`broker_import`|`broker_sync`|`file_import`, default `manual`)
  - add `needsReview` (Boolean, default false)
  - add `hidden` (Boolean, default false)
  - add `importedAt` (DateTime?)
  - add `plannedAt` (DateTime?): when the user logged a Planned trade. `createdAt` becomes the real fill time once placed
  - add `plannedSnapshot` (Json?): planned entry, lot, SL, TP, suggested lot and governance at planning time, for plan-vs-execution analysis
  - `status` gains `not_taken`. `pending` (already in the DTO and Zod enums) is used for Planned trades. Before launch, check production for existing `pending` rows written by the legacy `POST /trade` path, and migrate or relabel them
  - add `@@index([tradingAccountId, createdAt])`, and `@@index([userId, status, symbol])` for matching
- `drawdownState`: becomes **per trading account**. Account state is isolated (multi-broker PRD RP-006). The `userId`-keyed row migrates to the user's default account.
- `riskProfile.accountBalance`: becomes the Manual account's balance. Broker accounts take their balance from `accountBalanceSnapshot`. `riskProfile` rule fields (max risk %, drawdown limits, etc.) stay per user and act as one shared policy.
- `governanceLog`: add `source` (`user`|`broker_sync`).

### 8.3 Decision: original open date is stored in `createdAt`

The codebase uses `createdAt` as the trade's open time everywhere (§2.2). Rather than adding `openedAt` and rewriting every query in both repos, imported and synced trades **set `createdAt` explicitly to the broker open time (UTC)**. When the row was actually written is kept in `importedAt`. Manual trades are unchanged. This is the smallest change that keeps history, calendar, date-range filters, grading and reports correct.

### 8.4 Migration

1. Create the new tables.
2. Create one `manual` `tradingAccount` per existing user, in `user.accountCurrency`, with `isDefault = true`.
3. Backfill `trade.tradingAccountId` to that account in bounded, resumable batches.
4. Re-key `drawdownState` to the default account.
5. Make `trade.tradingAccountId` required.
6. The existing `/trade` and `/risk` endpoints keep working with an implicit default account, so older app versions aren't broken.

---

## 9. Calculation rules for imported and synced trades

The requirement is that **imported trades get the same calculations as a new Zenlot trade**. The table below lists every field Zenlot computes for a manual trade today and how each is filled for broker trades.

### 9.1 Field-by-field

| Field | Manual trade today | Historical import (`broker_import` / `file_import`) | Live sync (`broker_sync`) |
| ----- | ------------------ | --------------------------------------------------- | ------------------------- |
| `createdAt` (open time) | now | **Broker open time (UTC)** | Broker open time |
| `closedAt` | now at close | **Broker close time (UTC)** | Broker close time |
| `symbol` | user input | Normalised symbol (§10) | Same |
| `execution` | user | Broker side (buy/sell) | Same |
| `entry` | user | Broker open price | Same |
| `lot` | sized/rounded by engine | Broker volume (lots). **Not re-rounded.** | Same |
| `suggestedLot` | engine | Engine output using the **balance at open** and the risk profile. Kept for inconsistent-sizing analytics | Engine output using the current balance |
| `stopLoss {value, pips}` | user + engine pips | Broker SL (see §9.4) + engine pips | SL at open + engine pips |
| `takeProfit {value, pips}` | user + engine pips | Broker TP + engine pips. `{0,0}` if none | Same |
| `pips` (pip size) | engine | Engine, from the broker's `digits`/`point` when available | Same |
| `exchangeRate` | live quote→account rate | **Historical** rate at open (§9.3) | Live rate |
| `risk` / `capitalExposure` | engine | Engine: SL distance × contract size × lot × rate at open. Null when there is no SL | Same, live |
| `capitalExposurePct` | engine, current balance | Risk ÷ **balance at open** (§9.2) | Risk ÷ current account balance |
| `reward` / `rr` | engine | Engine, from TP. `rr = 0` when there is no TP (same as today) | Same |
| `closedPrice` | user/TP/SL | Broker close price (volume-weighted if partial, §10.4) | Same |
| `closedExchangeRate` | live at close | Historical rate at close (§9.3) | Live |
| `pnl` | Zenlot formula | **Broker net P&L = profit + commission + swap**, in account currency (D3) | Same |
| `rMultiple` | engine | Engine from entry, close and SL. **Null** if no SL, or if SL is at or beyond entry (same rule as `settleManualClose`) | Same |
| `status` | profit/loss/tp/sl | `reached_tp` / `reached_sl` when the broker close reason says so (MT5 deal reason, or MT4 `[tp]`/`[sl]` comment). Otherwise `closed_in_profit` / `closed_in_loss` by P&L sign | Same |
| `closedReason` | manual/take_profit/stop_loss | `broker_tp` / `broker_sl` / `broker_manual` / `broker_stopout` | Same |
| `governanceStatus` / governance log | evaluated, may need override | **Not evaluated.** Stored as `not_evaluated`. No governance log | Evaluated against current state. Logged with `source = broker_sync`. **Never** asks for acknowledgement (the trade is already placed). A block or warning sends the existing governance-violation push. `overridden = false` |
| pre-trade checklist | linked or marked skipped | **Neither.** Historical trades are not marked "skipped", so they don't look like impulsive entries | Marked skipped unless the user adds a retroactive checklist or merges with a manual trade that has one |
| `stopAdjustments` | user | `[]` (history doesn't hold modifications reliably) | Each broker SL change appended |
| Execution grade / verdict / AI coaching | on close | **Not run** (D4) | Run on close as today |
| Balance and drawdown settlement | on close | **Not settled** (D6). A `trade_pnl` ledger entry is written for the historical balance curve | Settled into the account's balance and drawdown on close |
| Notifications | trade closed, breach | **None** (one job summary only) | New-position push, trade-closed, drawdown breach |

The broker's own figures (`commission`, `swap`, `brokerProfit`, `contractSize`) are kept on `brokerTradeLink`. The trade detail screen shows Gross P&L, Commission, Swap and **Net P&L**.

### 9.2 Balance at the time of the trade

- On import, Zenlot rebuilds a per-account balance timeline from the ledger: deposits, withdrawals, credits and each closed trade's net P&L, ordered by time and anchored to the broker's **current** balance.
- `capitalExposurePct` and `suggestedLot` for a historical trade use the timeline balance at its open time.
- If the history range doesn't reach the first deposit, the timeline is computed **backwards** from the current balance, and the earliest point is marked as estimated.
- The account's **current balance** comes from the broker (D6) and is what sizing uses from then on.
- **Multi-account and the Manual account:** a broker account's balance never changes `riskProfile.accountBalance` (the Manual account's balance). The one exception is onboarding: if the user connects in onboarding and has no Manual-account balance yet, the broker balance pre-fills it (§6.1).

### 9.3 Historical exchange rates

For non-account-currency quote pairs, the open-time and close-time rate is resolved in this order:

1. The **implied close rate** from the broker's own profit: `rate = brokerProfit / (priceDiff × contractSize × lot)`. Used for `closedExchangeRate` when `priceDiff ≠ 0`.
2. The **daily close** of the conversion pair from Zenlot's candle cache and providers (`src/candle`), on the open or close date.
3. If both fail, the implied rate from step 1 is used for open as well, and the trade is flagged `rateEstimated`.

A trade is never rejected because a rate is missing: that would lose history. Its risk-based fields are left null instead.

### 9.4 Stop-loss quality for history

MetaTrader history often holds only the **last** SL on a position, not the one placed at open. A stop moved to breakeven would make history look like a zero-risk trade.

- `slSource` records where the SL came from: `at_open` (the provider gives the original order SL), `final`, or `none`.
- When `slSource = final` and the SL is at or beyond entry, `risk`, `capitalExposurePct` and `rMultiple` are left **null** rather than wrong, and the UI shows "Original stop unknown".
- Live-synced trades always capture the SL at open (`at_open`) and record later changes in `stopAdjustments`.

### 9.5 Live pipeline for synced trades

- **Open:** the trade is written in one transaction with its `brokerTradeLink` and governance log. Coaching for governance results is enqueued as today. The new-position push is sent.
- **Close:** reuses the `settleManualClose` transaction, extended to accept `closedAt`, `pnl` and an optional pre-resolved exchange rate. It settles balance and drawdown on the trade's **account**, emits `trade_closed`, then runs post-trade grading as today.

This means `TradeLogService` gains an internal "broker" entry point. The existing user-facing endpoints are unchanged.

---

## 10. Instruments and symbols

### 10.1 Symbol normalisation

- Broker symbols are mapped to Zenlot canonical symbols:
  - Strip known suffixes and prefixes (`.m`, `.pro`, `m`, `-ecn`, `.raw`, `#`, `_i` …).
  - Map index and commodity aliases (`US30`/`DJ30`/`WS30` → `US30`; `NAS100`/`USTEC` → `NAS100`; `XAUUSD`/`GOLD` → `XAUUSD`; `USOIL`/`WTI` → `WTI`; …).
- The raw broker symbol is kept on `brokerTradeLink.brokerSymbol`.

### 10.2 Contract specs (D8: non-forex)

- **Cloud bridge:** contract size, digits and point come from the broker's symbol specification and are snapshotted per trade. Engine calculations use the **broker contract size** for that trade instead of `CONTRACT_SIZE`.
- **File import:** specs aren't in the report. Zenlot uses its own instrument table, extended with indices, plus a user-confirmable contract size for unknown symbols ("Review unknown symbols"). Until the user confirms, risk-based fields for those trades stay null and P&L still comes from the broker.
- `src/risk/engine/instruments.ts` must stop defaulting unknown symbols to forex for broker trades. Unknown means "use the spec, or leave null", never 100,000.
- New instrument classes: `index`, `stock`, `other`. The app's symbol pickers and chart screen must handle them gracefully. The chart is hidden when no candle source exists for the symbol.

### 10.3 Unsupported records

These are skipped with a reason and listed in the job result:
- Zero-volume positions
- Positions with no close price
- Symbols that can't be parsed

### 10.4 Partial closes (v1 fallback; full support out of scope)

- **MT5:** all deals of one position id are folded into **one** Zenlot trade:
  - `lot` = total volume opened
  - `closedPrice` = volume-weighted average exit
  - `closedAt` = last exit deal
  - `pnl` = sum of deal net P&L
  - Raw deals are kept in `externalDeals`. A "Partially closed (3 exits)" label is shown.
- **MT4:** a partial close creates a new ticket that references the original (`from #123` in the comment). Zenlot folds linked tickets into one trade the same way.
- Live sync: the trade stays `open` with a reduced remaining volume until the last exit.

---

## 11. Integration architecture

### 11.1 Provider adapter

Defined in `zenlot-server` as a module (`src/broker`) in the current monolith. It is deliberately compatible with TRD §12 so it can move into the future Broker Account Service unchanged.

```ts
interface BrokerImportAdapter {
  readonly provider: BrokerProvider;              // 'mt4' | 'mt5' | ...
  readonly method: 'cloud_bridge' | 'file_upload';
  capabilities(): ImportCapabilities;             // supportsSync, supportsSlAtOpen, supportsSymbolSpecs, ...

  connect(input: ConnectInput): Promise<ConnectResult>;                 // validate + provision
  getAccountInfo(handle: CredentialHandle): Promise<BrokerAccountInfo>; // currency, balance, equity, leverage, type
  listClosedPositions(handle: CredentialHandle, range: TimeRange, cursor?: string)
    : Promise<Page<BrokerPosition>>;
  listBalanceOperations(handle: CredentialHandle, range: TimeRange): Promise<BrokerLedgerOp[]>;
  listOpenPositions(handle: CredentialHandle): Promise<BrokerPosition[]>;
  getSymbolSpecs(handle: CredentialHandle, symbols: string[]): Promise<BrokerSymbolSpec[]>;
  subscribe?(handle: CredentialHandle, onEvent: (e: BrokerEvent) => void): Promise<Unsubscribe>;
  disconnect(handle: CredentialHandle): Promise<void>;                  // revoke / deprovision
}

interface FileImportParser {
  readonly provider: BrokerProvider;
  detect(file: Buffer, filename: string): boolean;
  parse(file: Buffer, opts: { serverUtcOffsetMin: number }): Promise<ParsedHistory>; // positions + ledger ops
}
```

- Adapters return **normalised** `BrokerPosition`s: UTC timestamps, decimal strings, a provider-agnostic side and close reason, and raw deals attached.
- Everything after the adapter is shared across providers: normalisation, metrics (§9), dedupe (§11.3), persistence, sync orchestration and the UI. **Adding a provider means one adapter (and optionally one parser) plus a provider entry in `GET /brokers/providers`.**
- The app renders the connect form from provider metadata (fields, help links, supported methods) returned by the server. A new provider shouldn't need an app release for its form.

### 11.2 Cloud bridge vendor

- MetaTrader has no official public REST API for reading a retail account, so the cloud bridge is a **third-party hosted service** that logs into the broker's server with the investor password. **MetaApi** (metaapi.cloud) is the leading candidate. Final vendor selection is a time-boxed spike (§17 Q5) assessing:
  - MT4 and MT5 coverage
  - Broker-server coverage
  - History depth
  - Whether SL-at-open is available
  - Streaming vs polling
  - Data residency
  - Per-account cost and deprovisioning
- The vendor sits behind the adapter interface. Vendor types must not leak outside `src/broker/providers/<vendor>`.
- **Cost control:**
  - Vendor accounts are deprovisioned or undeployed when a connection is paused or disconnected, or has been inactive for N days (default 30, configurable). They are redeployed on the next app open or sync.
  - A per-user cap applies (CN-006).

### 11.3 Duplicate detection (D5)

Matching is **attribute-based, not time-window-based**. A trade planned on Saturday and placed on Monday must match, so time is only a scoring signal, not a gate.

**Candidate pool.** These must all hold:
- same user, and the broker position's trading account or the Manual account;
- same canonical symbol and same side;
- the Zenlot trade is **unlinked** (no `brokerTradeLink`), `source = manual`, and its status is `pending` (Planned) or `open`. For historical imports, closed manual trades are also candidates;
- the Zenlot trade was logged **before** the broker position opened (with 10 min tolerance for clock skew) and **no more than 7 days earlier** for Planned or open trades. Historical imports use ±12 h around the manual open, because old manual trades were often entered after the fact.

**Scoring signals** (score 0–1):

| Signal | Weight | Notes |
| ------ | ------ | ----- |
| Entry price proximity | high | Within 0.1% or 10 pips scores high. Planned limit/stop entries are often filled exactly, or with small slippage |
| SL and TP equality | high | The same SL/TP levels are a strong fingerprint. Ignored when either side has none |
| Lot proximity | medium | ±10% scores high. A different lot lowers the score but doesn't exclude (users often resize at placement) |
| Status | medium | A Planned trade gets a bonus. It is *expected* to show up on the broker |
| Time gap | low | A shorter gap scores slightly higher. Never excludes within the window |

**Thresholds:**
- **Planned trade, score ≥ 0.85, single best candidate (runner-up at least 0.15 lower):** auto-link with an Undo push (D13).
- **Any other candidate ≥ 0.60:** merge suggestion, confirmed by the user (D5). High-confidence ones are offered for bulk merge after historical imports.
- **Below 0.60:** no suggestion. The broker position is imported as its own trade.

Each Zenlot trade matches at most one broker position and vice versa. Ties are always shown to the user.

Merge or link result:
- One trade row remains: the **manual trade's id**, so journals, checklists, evaluations and verdicts stay linked.
- If it was Planned:
  - `plannedAt` keeps the original log time and `plannedSnapshot` keeps the planned values;
  - `createdAt` becomes the broker open time and the status becomes `open` (or the broker close status if the position is already closed);
  - the live open pipeline runs, so governance is evaluated against current state and logged with `source = broker_sync`. The planning-time checklist link is kept.
- Its broker-owned fields are overwritten from the broker, and `tradingAccountId` moves to the broker account.
- A `brokerTradeLink` is created and `source` becomes `broker_import` or `broker_sync`.
- If the manual trade had settled P&L into the Manual account, that settlement is **reversed** using the same logic as `deleteTrade`, so P&L isn't counted twice across accounts.
- An audit entry records the before and after values.

### 11.4 Background work

New BullMQ queues:
- `broker-import`: initial, re-import and file jobs. Concurrency is limited per vendor rate limits.
- `broker-sync`: per-account incremental sync and hourly reconciliation.

Jobs are idempotent, checkpointed via `importJob.cursor`, and use the existing Sentry and logging patterns. A dead-letter or visible failed state is required (PRODUCTION_READINESS already flags this gap).

### 11.5 API (new, `zenlot-server`)

```text
GET    /brokers/providers                          provider metadata for dynamic forms
POST   /broker-connections                         connect (validates synchronously, enqueues import)
GET    /broker-connections
PATCH  /broker-connections/:id                     rename / pause / resume / update password
DELETE /broker-connections/:id?deleteTrades=bool   disconnect
POST   /broker-connections/:id/sync                manual sync now
POST   /broker-connections/:id/imports             re-import with range
POST   /imports/file                               multipart upload → returns preview
POST   /imports/file/:previewId/confirm            confirm offset/account → enqueue
GET    /imports/:jobId                             progress + totals
GET    /trading-accounts                           incl. Manual; balance, status, freshness
PATCH  /trading-accounts/:id                       display name
GET    /merge-candidates?status=pending
POST   /merge-candidates/:id/resolve               { action: merge | keep_both | skip }
POST   /merge-candidates/resolve-bulk              high-confidence merge
```

Existing trade endpoints:
- accept an optional `tradingAccountId` filter;
- add **cursor pagination** to `GET /trade` (§13);
- return `source`, `needsReview`, `tradingAccountId` and the broker summary (platform, commission, swap).

Socket.IO events on `user_{userId}`: `import_progress`, `import_completed`, `broker_trade_opened`, `broker_trade_updated`, plus the existing `trade_closed`, and `connection_status_changed`.

---

## 12. Errors (user-facing)

| Code | Message |
| ---- | ------- |
| `invalid_credentials` | "Login or investor password is incorrect for this server." |
| `server_not_found` | "We couldn't reach that broker server. Check the exact server name in MT4/MT5 (File → Login)." |
| `master_password_rejected` | "Please use your investor (read-only) password — Zenlot never needs trading access." |
| `already_connected_other_user` | "This account can't be connected. Contact support if you think this is wrong." |
| `connection_limit` | "You can connect up to {n} accounts." |
| `provider_unavailable` | "MT sync is temporarily unavailable. We'll retry automatically." |
| `file_unrecognised` | "This doesn't look like an MT4/MT5 history report. Export it as described in the guide." |
| `needs_reauth` | "Your MT password changed. Update it to resume sync." |

No raw vendor error text, credential or full account number is ever shown, logged or sent to Sentry or Mixpanel.

---

## 13. App changes (`Zenlot`)

- **Onboarding:** new step component (`OnboardingBrokerStep`). `TOTAL_STEPS` becomes 5. "Skip" still fast-forwards to Legal.
- **Profile → Connected accounts:** list, detail, connect form, file upload (via `expo-document-picker`), import history, duplicate review, unknown-symbol review.
- **Trade cards and detail:**
  - Platform badge and "Needs review" chip
  - Broker-owned fields read-only
  - Commission, swap and net P&L rows
  - "Original stop unknown" state
  - "Managed by MT5" in place of close actions
- **Trade entry form:** account picker when more than one account exists, and the "I've placed it / I'm planning it" choice (§6.8).
- **Planned trades:** Planned section on Home, "Mark as placed" sheet, Not-taken prompt, auto-link Undo, and the plan-vs-execution row on trade detail. The analysis filter changes per MS-008.
- **Account filter** on Home analytics and History: All accounts / per account. The default is **All accounts** for history and **per account** for balance, drawdown, exposure and portfolio, which can't be meaningfully pooled.
- **Performance:** `TradeProvider` currently loads all trades and computes analytics on the device. It must switch to:
  - paginated history (cursor);
  - server-side aggregates for the analysis cards (or a capped, windowed fetch);
  - virtualised lists (already `FlatList`/`FlashList`-based; verify).

  A user importing 5,000 trades must not freeze app start.
- **Localization:** all new strings in en, fr and es.
- **Analytics (Mixpanel):**
  - `broker_connect_*`, `broker_import_completed` (counts, duration), `merge_resolved`, `synced_trade_reviewed`, `broker_disconnected`
  - Do **not** reuse `account_created` (the multi-broker PRD §10.10 already flags this).
- **Maestro E2E:** onboarding connect (mocked server), skip path, file import preview, duplicate merge, synced-trade review.

---

## 14. Security and privacy

- The investor password is sent once over TLS. It is **never stored in Zenlot's database in plaintext**:
  - It is handed to the bridge vendor at provisioning time.
  - If Zenlot must keep it for re-provisioning, it is encrypted with a managed key (KMS or secret manager), referenced by `credentialRef`, and covered by a key version.
- The MT login is stored as an HMAC fingerprint plus a masked display value.
- Credentials and tokens are excluded from logs, Sentry breadcrumbs, BullMQ job payloads (jobs carry `connectionId` only), audit `changes`, and analytics.
- Stricter rate limits apply to `POST /broker-connections` and to file upload.
- Uploaded files are virus/size checked, parsed in a sandboxed worker with a strict HTML/XLSX parser (no script execution, no external entity resolution), and deleted after parsing.
- **Account deletion:** the existing deletion processor must revoke and deprovision every bridge account and delete credentials **before** deleting user rows.
- **Privacy policy and Terms:** add the third-party bridge as a sub-processor, explain read-only access, and explain retention of imported trade data. Legal review is needed before launch.
- Audit entries: connection created, updated, paused, disconnected and re-authed; import job started and finished; merges resolved; bulk deletes.

---

## 15. Success metrics

| Metric | Target (first 90 days after GA) |
| ------ | ------------------------------- |
| % of new signups who connect or upload during onboarding | ≥ 35% |
| Connect success rate (valid attempt → active) | ≥ 85% |
| Initial import completion rate | ≥ 98% of jobs |
| p95 initial import time for ≤ 1,000 trades | ≤ 3 min |
| p95 sync latency (MT open → Zenlot visible) | ≤ 2 min |
| Duplicate trades created by Zenlot (user-reported or audit) | ~0 |
| D30 retention, connected vs not-connected new users | Connected ≥ +15 pts |
| % of synced trades reviewed (journal or tags added) within 24 h | ≥ 40% |
| Reconciliation discrepancies auto-healed | ≥ 99% |

---

## 16. Rollout plan

1. **Foundation (no UI):**
   - `tradingAccount` and `brokerConnection` models, default Manual account migration, per-account drawdown
   - `trade.tradingAccountId`, `source` and `needsReview`
   - Paginated `GET /trade`
   - Auto-close exclusion
   - **Planned trades** (§6.8) for all users: placed/planning choice, Mark as placed, Not-taken prompt, and the analysis-filter fix. This ships on its own and fixes today's weekend-planning problem before any MT work.
2. **File import (free, no credentials):** MT4 and MT5 parsers with a fixture suite, import pipeline, metrics (§9), dedupe and merge UI, Connected accounts screen. Internal, then beta.
3. **Cloud bridge, history only:** vendor adapter, connect flow, onboarding step, background import. Feature-flagged beta.
4. **Live sync:** open positions, SL/TP changes, live close pipeline, notifications, reconciliation.
5. **GA:** remove the beta flag, keep the per-provider kill switches, and set up dashboards for vendor errors, queue lag, sync staleness and per-account cost.
6. **Next providers:** cTrader, TradeLocker, DXtrade and others, each as one adapter.

Each phase is independently shippable, and later phases can be turned off without data loss.

---

## 17. Open questions

1. **Behavioral reports and imported history.** Reports require a pre-eval, a grade **and** a verdict per trade, so "metrics only" history won't feed behavioral patterns. Should a later phase add a lightweight "history-only" pattern pass (e.g. overtrading, revenge trading and session patterns from timestamps and P&L, without verdicts)?
2. **Retroactive checklist.** Should users be able to fill in a pre-trade checklist on a synced trade after the fact? If so, should it count toward grading and verdicts like a real pre-trade checklist, or be labelled "retroactive" and weighted less?
3. **Governance on synced trades.** Is a push for every rule-breaking synced trade wanted, or only a daily digest? (The default in this PRD is a real-time push, which reuses the existing category and toggle.)
4. **Merge window for historical imports.** Is ±12 h right for matching old manual trades, given users often logged them late?
5. **Vendor spike.** Confirm the bridge vendor, its SL-at-open availability, history depth limits and per-account cost before Phase 3 sizing.
6. **File formats.** Collect real MT4 and MT5 report exports from at least 5 brokers (different languages and locales: decimal commas, date formats) to fix the supported parser variants.
7. **Prop-firm accounts.** Should Zenlot detect prop accounts (e.g. by server name) and offer that firm's drawdown rules as a separate policy? This depends on per-account policies from the multi-broker PRD.
8. **Account-level stats default.** On Home, should "All accounts" pool demo and live? (The suggested default excludes demo accounts from pooled stats, with a toggle.)
9. **Data retention after disconnect.** How long are kept-but-disconnected trades and raw `externalDeals` retained?
10. **Plan-vs-execution and Not-taken as behavioral signals.** Should entry slippage, lot changes at placement, and a high Not-taken rate feed behavioral reports (e.g. "you size up at placement")?
11. **"Planning" default heuristic.** What pip distance X pre-selects "Planning" when the market is open? Does the 5-trading-day Not-taken prompt suit swing traders who plan further ahead?

---

## 18. Acceptance criteria (v1 GA)

- [ ] A new user can connect MT4 or MT5 during onboarding, skip, or upload a file. Onboarding never blocks on the import.
- [ ] An existing user can connect, re-import or upload from Profile → Connected accounts.
- [ ] Every imported trade has `createdAt` = broker open time and `closedAt` = broker close time (UTC). History, calendar and date filters show it on the correct day in the user's timezone.
- [ ] Imported trades carry broker net P&L, plus Zenlot-computed pips, R:R, risk, risk % (at the then-balance) and R-multiple, with nulls where the inputs aren't trustworthy.
- [ ] Historical imports send no per-trade pushes, don't change drawdown or breakers, and don't run grading or coaching.
- [ ] Re-running an import or re-uploading a file creates zero duplicates.
- [ ] Likely duplicates of manual trades are offered for merge. Merging keeps journals, checklists and verdicts, and doesn't double-count P&L.
- [ ] A position opened on MT appears in Active Trades within 2 min (p95), flagged "needs review", with one push. Its close settles the account balance and drawdown and triggers grading.
- [ ] Zenlot's auto-close never touches a broker-linked trade, and Zenlot's close endpoints refuse them.
- [ ] A trade planned in Zenlot on Saturday and placed on MT on Monday results in **one** trade: opened at Monday's fill time, with Saturday kept as `plannedAt`, the journal and checklist kept, and an Undo available.
- [ ] Planned trades never affect exposure, auto-close, balance, drawdown or analysis. Unplaced ones are prompted after 5 trading days and become Not taken.
- [ ] Indices and stocks use broker contract specs, and no unknown symbol is sized as forex.
- [ ] Each connected account has its own balance and drawdown. The Manual account is unaffected by broker trades.
- [ ] Credentials never appear in DB plaintext, logs, Sentry, queues or analytics. Account deletion deprovisions bridge accounts first.
- [ ] The app stays responsive with 5,000+ trades.
- [ ] All new strings are localised (en, fr, es). Maestro flows cover connect, skip, file import, merge and synced-trade review.

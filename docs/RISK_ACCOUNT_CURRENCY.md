# Account currency and risk history

Account currency is the denomination of the risk profile's balance, drawdown
state and trade monetary values. Changing it through **Edit profile** is allowed
before the account has any trades or non-zero risk or drawdown amounts. Saving
other profile fields with the existing currency, regardless of letter casing,
continues to work. A blocked change returns HTTP 409 with
`ACCOUNT_CURRENCY_LOCKED`; it does not alter the profile or monetary history.

Balance and trade writes share a per-user transaction lock with the currency
edit. A write that sees the account currency change after the request started
returns 409 `ACCOUNT_CURRENCY_CHANGED`; refresh before retrying. Clients should
send `expectedAccountCurrency` with `accountBalance`, using the currency from
the risk profile when the balance draft was entered. This prevents stale forms
from writing a balance after the user switched currency on another device.
Clients should also send `expectedAccountBalance`, the saved balance shown when
the draft was started. If a trade has settled since, the write returns 409
`ACCOUNT_BALANCE_CHANGED` instead of erasing its P&L. After either 409, refresh
and have the user enter or confirm the amount again; never retry automatically
or without the preconditions. Edits to other risk settings should send neither
`accountBalance` nor the preconditions.

Older accounts can already have open exposure recorded under a different
denomination. Editing the stop or size of such a trade keeps its amounts in the
opening currency and converts the current balance to that currency for the
exposure percentage. If no conversion rate is available, or the balance is
zero, the edit is still saved and `capitalExposurePct` is stored as null, which
means unverified. Rather than reporting a mixed amount as one currency, the
portfolio and prospective sizing return 409 `PORTFOLIO_CURRENCY_MISMATCH`.
This change does not retroactively convert balances, settled P&L, or trades.
Any historical correction needs an explicit reconciliation with the original
denomination and conversion basis; do not change the currency in the database
as a shortcut.

## Rollout

1. The migration `20261214172400_trade_balance_review` adds
   `trade.balanceReviewRequired` (`NOT NULL DEFAULT false`). It only adds a
   column, so the running version keeps working. Apply it before starting this
   version, and confirm the column exists in staging before going further.
2. Deploy this API before an app build that sends the preconditions. An older
   API rejects the new fields.
3. Installed app versions that omit `expectedAccountCurrency` or
   `expectedAccountBalance` keep working, but each omitted field leaves its
   check out: a stale-currency draft, or the P&L of a trade that just settled,
   is not caught. Each such balance write logs a warning starting with
   `Balance written without` and naming the missing fields.
4. Once warnings for **both** fields are rare enough, set
   `RISK_BALANCE_PRECONDITION_REQUIRED=true`. A balance write missing either
   field then returns 428 `ACCOUNT_BALANCE_PRECONDITION_REQUIRED`. A saved
   balance of zero is a valid `expectedAccountBalance`. Older versions show
   their generic save error, so ask users to update first. Unset the variable
   to go back.

## Tests

Run the concurrency tests against a disposable local PostgreSQL database:

```sh
ACCOUNT_CURRENCY_TEST_DATABASE_URL='<local test database only>' \
  yarn test --runInBand src/risk/account-currency-integrity.spec.ts
```

The tests create and drop an isolated schema. They are skipped when the test
database variable is absent.

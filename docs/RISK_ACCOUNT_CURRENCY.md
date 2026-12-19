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
The field is optional for older clients, which retain only the request-time
currency check.

Older accounts can already have open exposure recorded under a different
denomination. Rather than reporting a mixed amount as one currency, the
portfolio and prospective sizing return 409 `PORTFOLIO_CURRENCY_MISMATCH`.
This change does not retroactively convert balances, settled P&L, or trades.
Any historical correction needs an explicit reconciliation with the original
denomination and conversion basis; do not change the currency in the database
as a shortcut.

Run the concurrency tests against a disposable local PostgreSQL database:

```sh
ACCOUNT_CURRENCY_TEST_DATABASE_URL='<local test database only>' \
  yarn test --runInBand src/risk/account-currency-integrity.spec.ts
```

The tests create and drop an isolated schema. They are skipped when the test
database variable is absent.

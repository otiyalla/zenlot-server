# Verified account recovery

This adds a support-assisted path for a trader with a saved Zenlot recovery
code who cannot sign in. It does not let an operator directly edit a login.

## Enrollment

New and existing traders can find Recovery code directly in Profile. On the
first eligible sign-in, the app may offer optional setup if no active recovery
code exists and this account has not already dismissed the prompt. Choosing
either setup or Not now records a dismissal for that account across devices.
It never blocks onboarding or trading.

Signup welcome emails mention setup only when recovery is enabled and
configured. Verification emails are unchanged; there is no bulk email to
existing traders.

Enrollment requires a verified current sign-in address. A signed-in trader
whose inbox is not verified first requests a code using their current
password, then confirms the six-digit code sent to the stored address.
This does not change their email, password or session and does not add
verification to signup. If the trader cannot access that inbox, current
inbox verification cannot be used to enroll. The code expires in 10
minutes, is limited to five guesses, and cannot be requested again while
an unexpired code is pending.

A candidate recovery code lasts 15 minutes. It does not replace the saved
code or cancel a case until the user explicitly confirms saving it and
activates it. A lost activation response can be retried using the same code.
The previous code remains valid if preparation is abandoned or expires.

## Support checklist

1. If the user knows their password and can sign in, direct them to **Profile →
   Change sign-in email**. They do not need access to the old inbox.
2. For a locked-out user, take the current account email and requested new
   address in the support ticket. Ask if they saved a Zenlot recovery code
   before losing access. Never request the value, passwords, one-time codes,
   identification, screenshots, statements, or trade details.
3. Search for the account in the correct environment. Choose **Recover**, check
   the exact current email and new address, then re-enter your admin password.
   Send only the case reference to the user. It expires after 30 minutes.
   The same authorized operator can retry the exact request without creating
   a duplicate or changing its original expiry.
4. The user opens **Recover your account** at sign-in. They enter the
   reference and their saved code. Zenlot verifies it before mailing a code
   to the new address. If a send is still in progress, retry shortly instead
   of assuming it was delivered. They enter the inbox code and choose a new password.
   Verify the case outcome through the audit log (`ACCOUNT_RECOVERY_COMPLETED`).
5. No pre-enrolled code, no recovery. Do not edit the database or use a legacy
   profile endpoint. An ID or screenshot is not proof of Zenlot account ownership.
   Privileged accounts are excluded from this flow.
6. For disputed changes, handle the case via the support contact listed in the
   notice. Never reverse the email on the basis of an email reply alone.

No code or password belongs in a ticket, audit log, URL, or messages to support.
The old inbox receives a masked destination and no requester metadata. The new,
verified inbox gets the full change details plus verified proxy metadata when
available. The app confirms the account change independently of notification
delivery; mail is best-effort. Old sessions, reset tokens and device pushes
are revoked. The case and saved code are consumed, and the user can enroll again.

## Support reply template

> Open Zenlot and select **Recover your account** on the sign-in screen.
> Enter case reference **[reference]** and the recovery code you previously
> saved. Zenlot will then email a code to the new address you gave us.
> Enter that code in the app and choose a new password. This case expires
> at **[time and timezone]**. Please do not reply with any codes or passwords.

## Deployment and sign-off

- Depends on verified email change and its migration. Apply the additive
  recovery migrations (including the setup preference table) before enabling
  routes. Enable only after the matching client is available. Default is disabled; configure
  `ACCOUNT_RECOVERY_ENABLED=true` only on the selected environment.
- Generate a dedicated secret with `openssl rand -hex 32` and inject it via
  managed secrets, shared by all replicas in that environment. Never print,
  commit, or reuse it across environments. Rotation invalidates saved codes
  and existing email challenges; plan a re-enrollment rollout before rotation.
- `ACCOUNT_RECOVERY_ADMIN_IDS` is a separate comma-separated UUID allowlist.
  Each operator must also be in `ADMIN_USER_MANAGEMENT_ADMIN_IDS` and have
  the active admin role. Operators cannot recover admins or their own account.
- Run staging sign-off using disposable accounts and private Mailpit: enroll,
  open case, reject a role-only operator and wrong proof, deliver the new-inbox
  code, allow only one completion, sign in with the new password, and confirm
  that the old session and login no longer work. Check both notices and the
  audit record. Also try an expired case, an already-used code, and an
  existing account's email. Confirm the feature stays disabled on production
  until explicitly approved.

# Verified account email changes

Run the additive database migration before enabling the updated app workflow.
The authenticated request and confirm routes accept the current password and a
single-use eight-digit code, respectively. The code expires in 15 minutes. A
new request cannot replace a still-active challenge; attempts are capped per
account in PostgreSQL. The old email stays active until confirmation succeeds.
After confirmation, the app must clear its locally stored session and prompt
the user to sign in with the new address. Sessions and outstanding reset links
are invalidated by the same transaction, which also removes device push
registrations so signed-out devices stop receiving account reminders. Old app builds can still save regular
profile changes, but cannot change email through the generic profile route.

The verification email goes to the proposed address and contains only the
verification code and expiry. Upon completing the change, Zenlot attempts two
separate completion messages, one to each address, with both addresses, request
IP and approximate request location if trusted, and the UTC completion time.
These notices are best effort; a mail-provider failure cannot revert a completed
change. There is no durable notification outbox in this change.

## Optional trusted metadata

By default both request IP and location are displayed as unavailable. Do not
use arbitrary forward headers or the general Fastify `request.ip` for this.
Configure `EMAIL_CHANGE_METADATA_PROXY_IP` only after verifying the immediate
proxy IP and that the app is not reachable by untrusted peers through it.
The configured proxy must strip any client-supplied
`X-Zenlot-Client-IP` and `X-Zenlot-Client-Location` headers and overwrite them
from independently trusted edge data only. Use one canonical IPv4/IPv6 address
for the IP and coarse location text (city, region, country only) for location.
If the trusted edge does not know these values, leave them unset. This feature
does not call an external IP geolocation service. Verify rejection of spoofed
metadata and successful email delivery with disposable staging accounts before
enabling metadata in production.

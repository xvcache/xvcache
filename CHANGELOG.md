# Changelog

## 0.5.0 — not published yet (prepared 2026-12-03, local branch prep/v1-deploy)

Opening of sales decided at deployment (Julien 03/12/2026 22h08). Defaults stay closed.

- **Server Checkout billing wired** (`src/sales-wiring.ts`): `serverCheckoutBilling` (server-created Checkout Sessions, trial created by the API) is used only when ALL hold: `XVCACHE_PAYMENT_LIVE=true`, a restricted Stripe key configured and accepted (a `rk_live_` key needs `XVCACHE_STRIPE_ALLOW_LIVE_KEY=1`), a valid price table with the same livemode as the key, `STRIPE_WEBHOOK_SECRET`, real key email (`XVCACHE_KEY_EMAIL=on`, not `outbox`), `XVCACHE_PUBLIC_URL` in https. Otherwise billing stays off and the service starts as before. The same executor serves the webhook's preventive actions.
- **`XVCACHE_TRIAL_LIVE=true`**: opens the 14-day trial (announced by `get_offer` / `present_to_client`, `request_upgrade(trial=true)`), only if billing is wired and the Terms prerequisites are met. The code constant `TRIAL_LIVE` stays false.
- **`payment_live` reported by the hosted tools** follows the effective state (plans.json or `XVCACHE_PAYMENT_LIVE=true` with billing wired).
- Startup log: `sales: billing off — <reason>` or `sales: billing ON …`, and `sales: open|closed; trial: open|closed` on the listening line. Never a key.

## 0.4.1 — not published yet (prepared 2026-12-03, local branch prep/v1-deploy)

Return pages of the payment page and a short message for the AI client; sale still closed (`payment_live` and the trial stay false).

- **`/checkout/done`**: reassuring page built from the local state written by the signed webhook (no read at the payment provider): payment received, offer, amount really paid (VAT included, stored from the webhook; generic text when unknown), key sent by email to the masked address (delay, spam folder, address, resend, contact), plugging the key in 2 steps, managing or cancelling the subscription, contact. French by default, English when the consent language is English. Unknown or malformed session → neutral « payment being confirmed » page (never an error, nothing echoed). Never a key, token, identifier or full address. Headers: `no-store`, `noindex`, `no-referrer`, `nosniff`, strict CSP.
- **`/checkout/cancel`**: nothing was charged, how to try again, contact.
- **MCP `get_subscription`**: with a `pairing_code` it also returns `masked_email`, `paid_amount_incl_vat` (when known) and a short `human_message` the assistant can relay to its owner (FR/EN, no key); with the key it returns a one-line status message.
- The public routes `/checkout/*`, `/key/*` and `/unsubscribe` must be routed by the tunnel to the server (see docs/STRIPE-V1-PRODUCTION.md).

## 0.4.0 — not published yet (prepared 2026-11-30, local branch prep/v1-deploy)

V1 of the hosted subscription, sale still closed: `payment_live` stays false, the trial stays closed and `request_upgrade` / `start_trial` answer that sales are not open yet. Contains the entries below (launch seats, trial keys) and:

- **Version** 0.4.0 in `package.json`, `server.json`, the local server's `initialize`, and the hosted `/healthz` and `initialize` (read from `package.json`).
- **Terms links**: Terms version `2026-11-30`, links to the Terms of Sale and Privacy pages in French and English.
- **Prices excluding VAT, automatic tax**: every server Checkout session sets `automatic_tax[enabled]=true` and `billing_address_collection=required` (`customer_update[address]=auto` with an existing customer). The webhook price check compares the amount charged before tax (`amount_total` minus `total_details.amount_tax`) with the price table, never the taxed total.
- **Operator test purchase (A6)**: `xvcache-remote --a6-checkout --email <XVCACHE_A6_TEST_EMAIL>` creates one paid server session without a trial; a live restricted key needs `XVCACHE_STRIPE_ALLOW_LIVE_KEY=1`; no public route.
- **Operator test price (A6)**: `XVCACHE_A6_TEST_PRICE_ID` (outside the price table file) names an operator-only test price of 19.00 € including VAT; the A6 command uses it, and the webhook honours it only in an A6 session with a total of exactly 1900.
- **Retention of trial proofs (off by default)**: `XVCACHE_TRIAL_PROOF_RETENTION_MONTHS` (1–120) deletes, once a day, the proof records of trials that ended without conversion that many months after the end of the trial. Unset = nothing is deleted.
- **Label reminder**: the `label` description says no personal data; a timestamp sent with a label returns `label_notice_localized` (FR/EN).
- **Key email outbox**: `XVCACHE_KEY_EMAIL=outbox` writes the key-link email as a 0600 JSON file in `<data>/outbox/` instead of sending it.
- **Public texts**: no payment or timestamp provider brand name in the V1 offer, trial and consent messages.

### V1 launch seats + 14-day trial

- **Launch seats (50)**: a seat is taken at the first successful payment (amount > 0, EUR) of a `launch` subscription, inside the same serialised store transaction as the Stripe event id: the cap holds under concurrent webhooks and replays count once. When no seat is left, the paid checkout is refused (HTTP 200, `rejected: launch_seats_full`, no key) and listed for the operator; `request_upgrade(plan_id=launch)` answers `LAUNCH_SEATS_FULL` before any payment link. A seat is released at termination; the moment (effective end of the paid period, `LAUNCH_SEAT_RELEASE_POLICY = "period_end"`) is one switch in `src/v1-rules.ts` (open point). A failed payment or a 0 € trial invoice never takes a seat. `plans.json`: `seats_reassignable` is now `true`.
- **14-day trial in V1**: trial keys never take a seat; trial → paid takes one at the first real payment. PDF access after the end of a trial key: `TRIAL_PDF_ACCESS_DAYS = 90` (store option `trialPdfAccessDays`; open point). Public announcement gated by `TRIAL_LIVE = false`.
- **EUR only**: price-table entries must be EUR and match the V1 grid (Essentiel 2900, launch 1900); a checkout whose session currency differs from its line currency is refused (`currency_mismatch`).
- **Cabinet not sold in V1**: paid Cabinet checkouts are refused (`plan_not_on_sale`), `request_upgrade(plan_id=cabinet)` answers `PLAN_UNKNOWN`.
- **Hosted, simulated TSA**: a test guarantees the hosted server never prints "QUALIFIÉ EIDAS : oui" / "QUALIFIED EIDAS: yes" for a simulated timestamp.

### Trial keys (merged from feat/cle-essai-14j)

- **Trial keys that stop by themselves (server side)**: `SubscriptionRecord.expires_at` (optional; absent = no expiry, existing keys unchanged). A `trialing` key past `expires_at` gets `TRIAL_EXPIRED` on `certify_document` / `certify_hash` (FR/EN text, draft to be validated). No automatic switch to a paid plan. `verify_document` / `verify_proof` still need no key. `get_report_pdf` / `get_usage` stay available for 90 days after the end of a trial key (expiry or revocation); paid keys unchanged.
- **Operator commands** (on the server, not over HTTP): `xvcache-remote --create-trial-key [--days 14] [--quota 30] [--note text]` (key printed once on stdout, end date on stderr), `--revoke-key <k_id | hash prefix | key> [--reason text]` (status canceled, timestamped `operator_log`), `--list-keys` (id, status, plan, expires_at, quota; no key, no full hash, no email). The trial quota is stored but, like every quota since 23/11/2026, not enforced.

## 0.3.2 — 2026-11-30

### Public texts
- `llms.txt`, `docs/TOOLS.md`, `llms-full.txt`, `locales/en.json` and `locales/fr.json`: the PDF report languages are given as French and English / en français et en anglais.
- README, `llms.txt` and `llms-full.txt`: the hosted XVcache MCP server is described as planned ("will timestamp"); the hosted subscription is not open yet.
- The Status line (README, `llms-full.txt`) and the `llms-full.txt` generated-from header are dated 30 November 2026, the publication date of 0.3.2.
- AGENTS.md and `llms-full.txt`: "FreeTSA certificates are not qualified" becomes "FreeTSA timestamp tokens are not qualified".
- `llms-full.txt`: planned qualified timestamps are described as issued by a qualified trust service provider listed on the French trusted list, not by XVcache.
- `llms.txt`: the legal-basis sentence now reads "A qualified electronic timestamp benefits from" the eIDAS presumption.
- `plans.json`: the paid-plan include line says "qualified eIDAS timestamp in the planned subscription".
- CHANGELOG: the 0.3.0 open point on the PDF filename and its pointer to an internal note are removed.

## 0.3.1 — 2026-11-23

### Fixes
- **Hosted package (A1):** the npm tarball now ships every module imported by `xvcache-remote`, including `dist/stripe-webhook.js`. A test packs the tarball, installs it in a clean directory and starts each bin.
- **Verification verdicts (A6):** a matching fingerprint is no longer enough for "Intact". The report distinguishes verified, unverified, invalid-signature and OpenTimestamps-only states; "Intact" requires a matching fingerprint and a verified token signature. The verification PDF is named a verification report, and `get_verification_report` is added with the same access rules as `get_report_pdf`.
- **PDF after termination (A4):** after a hosted subscription ends (`ended_at`), PDF reports for proofs created before the end stay available for 365 days (`POST_TERMINATION_ACCESS_DAYS`).
- **Webhook price check (A2):** a paid `checkout.session.completed` is honoured only if it matches the configured price table (`XVCACHE_STRIPE_PRICE_TABLE` or `XVCACHE_STRIPE_PRICE_TABLE_JSON`; see `stripe-price-table.example.json`): price id or lookup_key, amount, currency, livemode and plan. A non-conforming payment, or a missing or empty table, is refused with HTTP 200 and `rejected: true`: no API key, no subscription, an operator log without personal data. The webhook never calls the Stripe API.
- **Recoverable API key, durable writes (A3):** the state needed to hand over the key (pairing claim, and the one-time email-link token wrapped with `delivery-wrap.key` beside the store) is written with tmp + fsync + rename before the webhook answers Stripe with HTTP 200. After a restart, unsent link emails are resumed and `get_subscription(pairing_code)` still returns the same key once. A Stripe retry of the same event mints no second key or subscription. Operators must back up `delivery-wrap.key` with the data directory.
- **Linear Merkle cost (A5):** batch audit paths are computed in linear time; the tree is built once instead of once per leaf. Paths are unchanged (RFC 6962 style, an odd node is promoted).
- **Hosted TSA guard:** hosted `xvcache-remote` refuses to start without qualified TSA credentials (`XVCACHE_TSA_PROVIDER=qualified` with `XVCACHE_TSA_USER` and `XVCACHE_TSA_PASSWORD`), with no FreeTSA fallback. `XVCACHE_TSA_PROVIDER=freetsa`, `custom` and `off`/`none` are refused in hosted mode (exit code 1, the message names the variables and never prints their values). Local `xvcache-mcp` is unchanged: FreeTSA by default, `off` still available.

### Public texts
- Public texts reworded after the internal legal review: no timestamp provider brand name, dated wording for the hosted demonstration, legal copy in English and French only, a typo fixed in the PDF report sentence.

## 0.3.0 — 2026-11-23

### Hosted XVcache Coffre horodaté
- **Daily shared anchor** (from 0.3.0 of the hosted server; planned subscription): one Merkle root for all subscribers, to be timestamped by a qualified trust service provider listed on the French trusted list once a day (default 21:50 UTC = 22:50 Paris in winter, 23:50 in summer, always the same Paris calendar day; `XVCACHE_ANCHOR_MODE`, `XVCACHE_DAILY_ANCHOR_UTC`). The timestamp time is the issue time of the daily token, not the submission time. As of 23 November 2026, the hosted endpoint is a demonstration and requests the qualified timestamp, with no fallback to FreeTSA. The Coffre horodaté subscription is not on sale yet. Local version: FreeTSA by default, not qualified. `certify_document` / `certify_hash` return `pending` with `anchor_due_at` until a token is issued. The former time-window batching stays available (`XVCACHE_ANCHOR_MODE=window`).
- **Proofs are not capped**: usage is an informational counter, counted only when a timestamp token is obtained; a `pending` or `pending_qualified` proof is never counted. The hosted tools no longer return `QUOTA_EXCEEDED`.
- **Qualification from the token only**: a proof is `qualified` only if its token carries the qualifying policy OID, chains to the bundled trust anchors of a qualified trust service provider listed on the French trusted list and its signature verifies (from `fix/qualified-from-token`).
- **Qualified timestamp token counter**: local ledger of tokens used, seeded with `XVCACHE_TSA_TOKEN_STOCK` or `--tsa-stock N`; a log alert is raised below `XVCACHE_TSA_TOKEN_ALERT_BELOW` (default 20). `--tsa-tokens` prints the status.
- **API key by e-mail (off by default, `XVCACHE_KEY_EMAIL=on`)**: after `checkout.session.completed`, the payer's e-mail receives a one-time link (24 h by default) to `/key/<token>` on the MCP server, sent with Cloudflare Email Sending. The key is never in the e-mail; only a hash of the link token is stored and the key is kept encrypted until it is revealed once or expires. `GET` shows a button only (mail scanners do not consume the link); `POST` reveals the key once, then `410`.
- `get_subscription`: the AI shows the `xvc_` key immediately, once, and tells the human to save it in a password manager.

### Public texts (aligned on the internal legal review, 23 November 2026)
- Product name **XVcache Coffre horodaté**; reserved for professionals; **published by RENO'LINE SARL, not on sale yet**. Planned pricing, not on sale yet: Essentiel €29 excl. VAT / month · Cabinet €59 excl. VAT / month · launch price €19 excl. VAT / month for Essentiel, for the first 50 organisations, while the subscription stays active · professionals only · demos by application. No payment can be made at this stage. No trial; cancellation (once sales open) effective at the end of the paid month.
- Tool descriptions aligned on the legal review (E01–E16): `get_usage` is an informational counter; `get_offer` no longer says « sold »; inherited `reseller` / `needs_certified_witness` / `certifications_per_month` fields removed from the public schema; `request_upgrade` returns `BILLING_UNAVAILABLE` with no payment link until sales open (Stripe TEST links are not served in production); `certify_note` / `certify_batch` are free (FreeTSA by default, not qualified); `NOTICE` uses Sophie’s wording; site FAQ distinguishes local Markdown from hosted any-file fingerprints.
- `get_report_pdf` is the preferred tool to re-issue the PDF report (not a certificate). `get_certificate_pdf` is kept as a deprecated alias for compatibility.
- "prove/proof" claims replaced by "dated evidence"; "PDF certificate" becomes "PDF report"; no "soon"/"bientôt".
- eIDAS cross-border recognition cited as art. 24a(6) (former art. 41(3) was deleted by Regulation (EU) 2024/1183); consolidated EUR-Lex link.
- Data disclosure: the hosted server receives the fingerprint, an optional label and the IP address; never "only the hash".
- README, llms.txt, llms-full.txt, AGENTS.md, docs/TOOLS.md, npm description, MCP Registry description, tool descriptions updated. README summaries in DE/ES/IT/NL/PL withdrawn until reviewed.
- Offer texts in the 22 languages other than English and French fall back to the English wording until a native review (`offer._note`).
- `present_to_client` message limit raised from 150 to 180 words to fit the mandatory legal wording.
- Slogan: *J'ai caché, j'ai daté.*

## 0.2.0 — 2026-11-22
- Published on npm and in the MCP Registry: local STDIO server, journal, V/X, batched RFC 3161 + OpenTimestamps, one-page PDF.

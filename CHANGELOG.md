# Changelog

## 0.3.2 (not published)

### Public texts
- `llms.txt`, `docs/TOOLS.md`, `llms-full.txt`, `locales/en.json` and `locales/fr.json`: the PDF report languages are given as French and English / en français et en anglais.
- README, `llms.txt` and `llms-full.txt`: the hosted XVcache MCP server is described as planned ("will timestamp"); the hosted subscription is not open yet.
- The Status line (README, `llms-full.txt`) and the `llms-full.txt` generated-from header use the `PUBLICATION_DATE` marker until publication; they do not present 0.3.2 as already published.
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

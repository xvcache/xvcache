#!/usr/bin/env node
import path from "node:path";
import os from "node:os";
import { loadLocalEnv } from "./env.js";
import { resolveHostedTsaProvider } from "./tsa.js";
import { DEFAULT_CALENDARS } from "./ots.js";
import { SubscriptionStore, KEY_DELIVERY_TTL_MS } from "./subscriptions.js";
import { HostedWitness, DEFAULT_DAILY_ANCHOR_UTC, type AnchorMode } from "./witness.js";
import { TsaTokenLedger, DEFAULT_TOKEN_ALERT_BELOW } from "./tsa-tokens.js";
import { KeyDeliveryService, cloudflareMailer, outboxMailer, keyEmailStartupDiagnostic } from "./key-delivery.js";
import { startRemoteServer } from "./remote.js";
import { isTestPaymentLink } from "./stripe-webhook.js";
import type { Billing } from "./plans.js";
import { loadStripePriceTableFromEnv, priceTableStartupMessage } from "./stripe-price-table.js";
import { runOperatorCommand } from "./operator-keys.js";
import { stripeKeyStartupCheck, resolveStripeKey, stripeHttpServerApi } from "./stripe-key-config.js";
import { parseTrialProofRetention } from "./trial-proof-retention.js";
import { parseA6Args, createA6TestCheckout } from "./a6-test-checkout.js";
import { resolveSalesWiring } from "./sales-wiring.js";

/**
 * Hosted XVcache MCP server (Streamable HTTP, hash-only). Local use only for now (L3):
 * no deployment, no domain (L5/L7), no billing (L4: request_upgrade answers BILLING_UNAVAILABLE).
 * Env: XVCACHE_REMOTE_HOST (127.0.0.1), XVCACHE_REMOTE_PORT (0 = free port), XVCACHE_REMOTE_DATA
 * (~/.xvcache-remote), XVCACHE_PUBLIC_URL, XVCACHE_BATCH_WINDOW_MS (2000), XVCACHE_RETRY_MS (300000),
 * XVCACHE_OTS (on/off), TSA: qualified credentials required (XVCACHE_TSA_USER, XVCACHE_TSA_PASSWORD); no FreeTSA fallback. XVCACHE_TSA_PROVIDER=freetsa, custom and off/none are refused (exit 1).
 * L4 billing: STRIPE_WEBHOOK_SECRET (webhook on POST /stripe/webhook). Since the Oracle arbitrages (Julien 24/11 14h02) a
 *   Payment Link is no longer a sales channel: only Checkout Sessions created by the server (restricted key, design only,
 *   docs/STRIPE-V1-PRODUCTION.md) — not wired in V1, so billing stays off and XVCACHE_STRIPE_PAYMENT_LINK_URL is ignored.
 *   Price table (required to honour paid checkouts): XVCACHE_STRIPE_PRICE_TABLE (JSON file path) or
 *   XVCACHE_STRIPE_PRICE_TABLE_JSON; see stripe-price-table.example.json (fake ids only). Missing/empty = refuse all paid checkouts.
 * 0.3.0 anchoring: XVCACHE_ANCHOR_MODE (daily | window; default daily = ONE shared Merkle root stamped per day),
 *   XVCACHE_DAILY_ANCHOR_UTC (HH:MM UTC, default 21:50 = 22:50 Paris in winter / 23:50 in summer, always the same Paris day;
 *   avoid values after 21:59 UTC, which cross midnight in Paris in summer).
 * 0.3.0 token stock: XVCACHE_TSA_TOKEN_STOCK (tokens left on the provider account, seeds the local ledger once),
 *   XVCACHE_TSA_TOKEN_ALERT_BELOW (default 20). `xvcache-remote --tsa-stock <n>` resets the stock; `--tsa-tokens` shows it.
 * 0.3.0 key email (OFF by default): XVCACHE_KEY_EMAIL=on, XVCACHE_PUBLIC_URL (https), XVCACHE_EMAIL_FROM (address on a
 *   domain onboarded to Cloudflare Email Sending), XVCACHE_EMAIL_FROM_NAME, XVCACHE_EMAIL_REPLY_TO, CLOUDFLARE_ACCOUNT_ID,
 *   CLOUDFLARE_EMAIL_API_TOKEN ("Email Sending: Edit"), XVCACHE_KEY_LINK_TTL_HOURS (default 24).
 *   Plan B without mail DNS: XVCACHE_KEY_EMAIL=outbox writes each key-link email (never the key) to <data>/outbox/ (0600).
 * Test A6 (Julien 30/11 16h36): `xvcache-remote --a6-checkout --email <XVCACHE_A6_TEST_EMAIL> [--plan launch]` (see a6-test-checkout.ts);
 *   a live restricted key needs XVCACHE_STRIPE_ALLOW_LIVE_KEY=1. The public sale stays closed (no billing wired, payment_live=false).
 * Operator: `xvcache-remote --create-key [quota]` prints a test API key once.
 * Trial keys (see operator-keys.ts): `--create-trial-key [--days 14] [--quota 30] [--note text]`, `--revoke-key <id>`, `--list-keys`; billing actions (recette fixes 2–4): `--billing-actions`, `--mark-billing-action <act_…> [--failed text]`.
 */
loadLocalEnv();
// Julien 17h27: restricted Stripe key — refuse an ambiguous configuration or a full key in restricted mode (never shown).
{
  const k = stripeKeyStartupCheck(process.env);
  for (const l of k.lines) process.stderr.write(l + "\n");
  if (k.exit_code !== null) process.exit(k.exit_code);
}
const env = process.env;
const dataDir = path.resolve(env.XVCACHE_REMOTE_DATA || path.join(os.homedir(), ".xvcache-remote"));
const operatorAlert = (m: string) => process.stderr.write(`[xvcache][operator-alert] ${new Date().toISOString()} ${m}\n`);

const emailOutbox = (env.XVCACHE_KEY_EMAIL || "").trim().toLowerCase() === "outbox";
const emailOn = emailOutbox || /^(on|1|true|yes)$/i.test(env.XVCACHE_KEY_EMAIL || "");
const ttlHours = Number(env.XVCACHE_KEY_LINK_TTL_HOURS || 24);
const linkTtlMs = Number.isFinite(ttlHours) && ttlHours > 0 && ttlHours <= 72 ? ttlHours * 3600e3 : KEY_DELIVERY_TTL_MS;
const emailMissing = emailOn ? (emailOutbox ? (["XVCACHE_PUBLIC_URL"] as const) : (["XVCACHE_PUBLIC_URL", "XVCACHE_EMAIL_FROM", "CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_EMAIL_API_TOKEN"] as const)).filter((k) => !env[k]?.trim()) : [];
if (emailOn && env.XVCACHE_PUBLIC_URL && !/^https:\/\//.test(env.XVCACHE_PUBLIC_URL)) emailMissing.push("XVCACHE_PUBLIC_URL" as never);
const keyEmail = emailOn && !emailMissing.length;
if (emailOn && !keyEmail) operatorAlert(`key email requested but disabled: missing or invalid ${emailMissing.join(", ")}`);

const store = new SubscriptionStore(path.join(dataDir, "subscriptions.json"), undefined, {
  ...(keyEmail ? { keyDeliveryTtlMs: linkTtlMs } : {}),
  operatorOwner: env.XVCACHE_OPERATOR_OWNER?.trim() || undefined,
});

if (process.argv[2] === "--create-key") {
  const quota = process.argv[3] ? Number(process.argv[3]) : null;
  const { api_key } = await store.createApiKey({ plan_id: "coffre-horodate", quota: Number.isFinite(quota) ? quota : null, status: "active" });
  process.stdout.write(api_key + "\n");
  process.exit(0);
}

{
  const a6 = parseA6Args(process.argv.slice(2));
  if (a6) {
    const k = resolveStripeKey(env);
    const pt = loadStripePriceTableFromEnv();
    const r = await createA6TestCheckout({
      args: a6, env, store, priceTable: pt.ok ? pt.table : undefined, publicBaseUrl: env.XVCACHE_PUBLIC_URL || "",
      api: k.ok && k.mode === "restricted" ? stripeHttpServerApi({ key: k.key, live: k.livemode }) : undefined,
      keyLivemode: k.ok && k.mode === "restricted" ? k.livemode : undefined,
    });
    if (!r.ok) { process.stderr.write(`xvcache-remote --a6-checkout: ${r.error}\n`); process.exit(1); }
    process.stdout.write(JSON.stringify({ checkout_url: r.checkout_url, expires_at: r.expires_at, pairing_code: r.pairing_code, plan_id: r.plan_id, livemode: r.livemode }, null, 2) + "\n");
    process.exit(0);
  }
}

{
  const code = await runOperatorCommand(process.argv.slice(2), store, { out: (t) => process.stdout.write(t), err: (t) => process.stderr.write(t) });
  if (code !== null) process.exit(code);
}

const tsa = resolveHostedTsaProvider(env);
if (tsa && "error" in tsa) {
  process.stderr.write(`xvcache-remote: ${tsa.error}\n`);
  process.exit(1);
}
const stockEnv = env.XVCACHE_TSA_TOKEN_STOCK?.trim() ? Number(env.XVCACHE_TSA_TOKEN_STOCK) : null;
const alertBelow = env.XVCACHE_TSA_TOKEN_ALERT_BELOW?.trim() ? Number(env.XVCACHE_TSA_TOKEN_ALERT_BELOW) : DEFAULT_TOKEN_ALERT_BELOW;
const ledger = tsa ? new TsaTokenLedger(path.join(dataDir, "hosted", "tsa-tokens.json"), {
  provider: tsa.id, alertBelow, initialStock: Number.isInteger(stockEnv) ? stockEnv : null, onAlert: operatorAlert,
}) : undefined;

if (process.argv[2] === "--tsa-stock" || process.argv[2] === "--tsa-tokens") {
  if (!ledger) { process.stderr.write("xvcache-remote: no TSA configured\n"); process.exit(1); }
  const v = process.argv[2] === "--tsa-stock" ? await ledger.setStock(Number(process.argv[3])) : await ledger.status();
  process.stdout.write(JSON.stringify(v, null, 2) + "\n");
  process.exit(0);
}
const anchorMode: AnchorMode = (env.XVCACHE_ANCHOR_MODE || "daily").toLowerCase() === "window" ? "window" : "daily";
const otsOff = (env.XVCACHE_OTS || "").toLowerCase();
const witness = new HostedWitness({
  dataDir,
  tsa,
  ots: { enabled: !(otsOff === "off" || otsOff === "0" || otsOff === "false"), calendars: DEFAULT_CALENDARS },
  batchWindowMs: Number(env.XVCACHE_BATCH_WINDOW_MS || 2000),
  retryIntervalMs: Number(env.XVCACHE_RETRY_MS || 300000),
  anchorMode,
  dailyAnchorUtc: env.XVCACHE_DAILY_ANCHOR_UTC || DEFAULT_DAILY_ANCHOR_UTC,
  tokenLedger: ledger,
});
let publicBase = env.XVCACHE_PUBLIC_URL || "";
const keyDelivery = keyEmail ? new KeyDeliveryService({
  store,
  mailer: emailOutbox ? outboxMailer(path.join(dataDir, "outbox")) : cloudflareMailer({
    accountId: env.CLOUDFLARE_ACCOUNT_ID!.trim(),
    apiToken: env.CLOUDFLARE_EMAIL_API_TOKEN!.trim(),
    from: env.XVCACHE_EMAIL_FROM!.trim(),
    fromName: env.XVCACHE_EMAIL_FROM_NAME?.trim() || "XVcache",
    replyTo: env.XVCACHE_EMAIL_REPLY_TO?.trim() || undefined,
  }),
  publicBaseUrl: () => publicBase,
}) : undefined;
const webhookSecret = env.STRIPE_WEBHOOK_SECRET?.trim() || undefined;
const linkUrl = env.XVCACHE_STRIPE_PAYMENT_LINK_URL?.trim() || undefined;
const salesOpen = env.XVCACHE_SALES_OPEN === "1";
const allowTestCheckout = env.XVCACHE_STRIPE_ALLOW_TEST_CHECKOUT === "1";
const testLink = isTestPaymentLink(linkUrl);
// Until sales open, request_upgrade must return BILLING_UNAVAILABLE with no payment link.
// A Stripe TEST link is never served in production unless XVCACHE_STRIPE_ALLOW_TEST_CHECKOUT=1 (local tests only).
// Julien 24/11: the key is delivered ONLY by the one-time email link → no sale can open without the key email.
const linkSalesRequested = Boolean(webhookSecret && salesOpen && linkUrl && keyEmail && (!testLink || allowTestCheckout));
// Arbitrages (a)(b)(d): the store refuses every checkout the server did not create (checkoutOrigin server_session_only), so a
// Payment Link would only collect money to refund by hand.
// 0.5.0 (Julien 03/12/2026 22h08): the server Checkout billing (restricted key) is wired ONLY when XVCACHE_PAYMENT_LIVE=true and
// every condition holds (key, price table, webhook secret, real key email, https public URL); otherwise billing stays off.
const priceTable = loadStripePriceTableFromEnv();
const sales = resolveSalesWiring({
  env, store, priceTable, webhookSecret, keyEmailReal: keyEmail && !emailOutbox, publicBaseUrl: env.XVCACHE_PUBLIC_URL || "", onOperatorAlert: operatorAlert,
});
for (const l of sales.lines) process.stderr.write(`xvcache-remote: ${l}\n`);
const billing: Billing | undefined = sales.billing;
if (linkSalesRequested) operatorAlert("sales NOT opened: V1 sells only through server Checkout Sessions (restricted key, not wired); the payment link is ignored");
if (webhookSecret && salesOpen && linkUrl && !keyEmail) operatorAlert("sales NOT opened: the API key is only delivered by the one-time email link (XVCACHE_KEY_EMAIL=on and its settings are required)");
// Oracle phase 3 (point 6): clear start-up diagnostic of the key email, with backlog and recovery procedure.
{
  const diag = await keyEmailStartupDiagnostic(store, { configured: keyEmail, requested: emailOn, missing: emailMissing });
  for (const l of diag.lines) process.stderr.write(`xvcache-remote: ${l}\n`);
  if (!diag.ok && webhookSecret) operatorAlert(diag.lines[0]);
}
process.stderr.write(priceTableStartupMessage(priceTable) + "\n");
if (!priceTable.ok) operatorAlert(priceTableStartupMessage(priceTable));
const trialProofRetention = parseTrialProofRetention(env);
process.stderr.write(`xvcache-remote: ${trialProofRetention.message}\n`);
const srv = await startRemoteServer({
  store,
  witness,
  trialProofRetentionMonths: trialProofRetention.months,
  dataDir,
  billing,
  stripeWebhookSecret: webhookSecret,
  billingTestMode: Boolean(billing) && testLink && allowTestCheckout,
  host: env.XVCACHE_REMOTE_HOST || "127.0.0.1",
  port: Number(env.XVCACHE_REMOTE_PORT || 0),
  publicBaseUrl: env.XVCACHE_PUBLIC_URL || undefined,
  keyDelivery,
  stripePriceTable: priceTable,
  // Recette fixes 2–4: money received without key/seat → operator alert + queued action (no Stripe key here: no executor, no line-items fetcher).
  onOperatorAlert: operatorAlert,
  // 0.5.0: the same restricted-key executor for the webhook's preventive actions, only when sales are wired.
  ...(sales.stripeServerApi ? { stripeServerApi: sales.stripeServerApi } : {}),
  trialLive: sales.trialLive,
  // 0.6.0: browser origins allowed to call POST /trial/start (https only; default xvcache.com and www.xvcache.com).
  ...(env.XVCACHE_WEB_TRIAL_ORIGINS ? { webTrialOrigins: env.XVCACHE_WEB_TRIAL_ORIGINS.split(",").map((x) => x.trim().replace(/\/$/, "")).filter((x) => /^https:\/\/[a-z0-9.-]+(:\d+)?$/i.test(x)) } : {}),
});
publicBase ||= srv.url.replace(/\/mcp$/, "");
void store.purgeExpiredPersonalData().catch((e) => process.stderr.write(`xvcache-remote: personal-data purge error: ${e instanceof Error ? e.message : String(e)}\n`));
process.stderr.write(`xvcache-remote listening on ${srv.url} (TSA: ${tsa ? `${tsa.id}${tsa.qualified ? ", qualified" : ", NOT qualified"}` : "off"}; billing: ${billing ? (sales.livemode ? "Stripe LIVE (server Checkout)" : "Stripe TEST (server Checkout)") : "off"}; sales: ${sales.paymentLive ? "open" : "closed"}; trial: ${sales.trialLive ? "open" : "closed"}; webhook: ${webhookSecret ? "on" : "off"}; anchor: ${anchorMode === "daily" ? `daily ${env.XVCACHE_DAILY_ANCHOR_UTC || DEFAULT_DAILY_ANCHOR_UTC} UTC` : "window"}; key email: ${keyEmail ? (emailOutbox ? "outbox" : "on") : "off"})\n`);
if (ledger) void ledger.status().then((v) => process.stderr.write(`xvcache-remote: TSA tokens consumed ${v.consumed_total}; remaining ${v.remaining ?? "unknown (set XVCACHE_TSA_TOKEN_STOCK)"}; alert below ${v.alert_below}\n`));
const stop = () => { void srv.close().then(() => process.exit(0)); };
process.on("SIGINT", stop);
process.on("SIGTERM", stop);

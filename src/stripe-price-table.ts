import { existsSync, readFileSync } from "node:fs";
import type { SubscriptionStore } from "./subscriptions.js";
import { EXPECTED_CURRENCY, V1_PLAN_PRICES, PRICE_INTERVAL_DEFAULT } from "./v1-rules.js";

/**
 * A2 — correspondence table used by the Stripe webhook to check that a paid
 * checkout matches the expected plan *before* any API key is minted.
 *
 * Configure with:
 * - `XVCACHE_STRIPE_PRICE_TABLE` = path to a JSON file, or
 * - `XVCACHE_STRIPE_PRICE_TABLE_JSON` = the JSON itself, or
 * - the `stripePriceTable` option of the hosted server (tests).
 *
 * Copy `stripe-price-table.example.json` and replace the identifiers with the
 * operator's own Stripe values. The example file uses fake `price_EXAMPLE_*`
 * ids only — never invent or commit live Stripe price ids.
 *
 * If the table is missing, empty or invalid, paid checkouts are refused
 * (no key, no subscription). The webhook never calls the Stripe API: when
 * `line_items` is absent from the event, only `metadata`, `amount_total`,
 * `currency` and `livemode` are used (see `checkPaidCheckout`).
 */

export const STRIPE_PRICE_TABLE_PATH_ENV = "XVCACHE_STRIPE_PRICE_TABLE";
export const STRIPE_PRICE_TABLE_JSON_ENV = "XVCACHE_STRIPE_PRICE_TABLE_JSON";

export type PriceTableEntry = {
  plan_id: string;
  price_id?: string;
  lookup_key?: string;
  /** Smallest currency unit (e.g. 2900 = 29.00 EUR). */
  amount: number;
  currency: string;
  /** Arbitrage (d): recurrence of the Stripe price (default "month"). */
  interval?: "month" | "year";
};

export type PriceTable = {
  /** Expected `event.livemode` (false = Stripe test, true = live). */
  livemode: boolean;
  entries: PriceTableEntry[];
  /**
   * Test A6 (Julien 30/11 17h07): operator-only test price, 19.00 € incl. VAT (tax behaviour "inclusive"), created by
   * Julien, NEVER in the table file nor in a public link. Read from XVCACHE_A6_TEST_PRICE_ID. Only the A6 operator command
   * uses it, and the webhook honours it only for a session marked xvcache_test=a6 whose total is exactly 1900 (no tax on top).
   */
  operator_test?: OperatorTestPrice;
};

export const A6_TEST_PRICE_ENV = "XVCACHE_A6_TEST_PRICE_ID";
export type OperatorTestPrice = { price_id: string; plan_id: "launch"; amount_total: 1900; currency: "eur" };

/** Adds the operator test price from the environment (absent = none). An invalid id or an id of the table is refused. */
export function withOperatorTestPrice(load: PriceTableLoad, env: Record<string, string | undefined>): PriceTableLoad {
  const id = (env[A6_TEST_PRICE_ENV] ?? "").trim();
  if (!id || !load.ok) return load;
  if (!/^price_[A-Za-z0-9]+$/.test(id)) return { ok: false, reason: "price_table_invalid", message: `${A6_TEST_PRICE_ENV} must be a price id (price_…)`, source: load.source };
  if (load.table.entries.some((e) => e.price_id === id)) return { ok: false, reason: "price_table_invalid", message: `${A6_TEST_PRICE_ENV} must not be a price of the public table`, source: load.source };
  return { ...load, table: { ...load.table, operator_test: { price_id: id, plan_id: "launch", amount_total: 1900, currency: "eur" } } };
}

export type PriceCheckReason =
  | "price_table_missing"
  | "price_table_empty"
  | "price_table_invalid"
  | "unknown_price"
  | "amount_mismatch"
  | "currency_mismatch"
  | "livemode_mismatch"
  | "plan_mismatch"
  | "ambiguous_line_items"
  | "ambiguous_amount"
  | "plan_not_on_sale"
  /** Trial checkout (0 €, no line_items) without any price id yet: wait for customer.subscription.* (Stripe retries). */
  | "price_pending"
  /** The session's price (metadata / line) is not the price of its Stripe subscription items. */
  | "price_mismatch_subscription"
  /** Operator test price (A6) used outside an A6 session, or charged with tax on top (total ≠ 19.00 €). */
  | "operator_test_price";

export type PriceTableLoad =
  | { ok: true; table: PriceTable; source: string }
  | { ok: false; reason: "price_table_missing" | "price_table_empty" | "price_table_invalid"; message: string; source?: string };

export type PriceCheckOk = { ok: true; plan_id: string; price_id?: string; lookup_key?: string; amount: number; currency: string; /** Stripe trial checkout: 0 € now, price of the plan from metadata / subscription items. */ trial?: boolean };
export type PriceCheckFail = { ok: false; reason: PriceCheckReason; price_id?: string; lookup_key?: string; amount?: number; currency?: string; expected_plan?: string; pairing_plan?: string; metadata_plan?: string };
export type PriceCheck = PriceCheckOk | PriceCheckFail;

/** Fake identifiers for tests and the example file — not real Stripe prices. */
export const EXAMPLE_PRICE_ESSENTIEL = "price_EXAMPLE_essentiel_monthly";
export const EXAMPLE_PRICE_CABINET = "price_EXAMPLE_cabinet_monthly";
export const EXAMPLE_PRICE_LAUNCH = "price_EXAMPLE_launch_monthly";
export const EXAMPLE_LOOKUP_ESSENTIEL = "exemple_essentiel_mensuel";
export const EXAMPLE_LOOKUP_CABINET = "exemple_cabinet_mensuel";
export const EXAMPLE_LOOKUP_LAUNCH = "exemple_lancement_mensuel";

export const EXAMPLE_PRICE_TABLE: PriceTable = {
  livemode: false,
  entries: [
    { plan_id: "essentiel", price_id: EXAMPLE_PRICE_ESSENTIEL, lookup_key: EXAMPLE_LOOKUP_ESSENTIEL, amount: 2900, currency: "eur" },
    { plan_id: "cabinet", price_id: EXAMPLE_PRICE_CABINET, lookup_key: EXAMPLE_LOOKUP_CABINET, amount: 5900, currency: "eur" },
    { plan_id: "launch", price_id: EXAMPLE_PRICE_LAUNCH, lookup_key: EXAMPLE_LOOKUP_LAUNCH, amount: 1900, currency: "eur" },
  ],
};

/** Fields to spread into a local `checkout.session.completed` object in tests. */
export function exampleCheckoutPayment(plan_id: "essentiel" | "cabinet" | "launch" = "essentiel"): Record<string, unknown> {
  const e = EXAMPLE_PRICE_TABLE.entries.find((x) => x.plan_id === plan_id)!;
  return {
    amount_total: e.amount,
    currency: e.currency,
    // Lot CGV 29/11 : the session requires acceptance of the terms (consent_collection[terms_of_service]=required).
    consent: { promotions: null, terms_of_service: "accepted" },
    metadata: { plan_id: e.plan_id, price_id: e.price_id, lookup_key: e.lookup_key },
    line_items: {
      object: "list",
      data: [{
        amount_subtotal: e.amount,
        amount_total: e.amount,
        currency: e.currency,
        quantity: 1,
        price: { id: e.price_id, lookup_key: e.lookup_key, unit_amount: e.amount, currency: e.currency },
      }],
    },
  };
}

export function priceTableStartupMessage(load: PriceTableLoad): string {
  if (load.ok) {
    return `xvcache-billing: Stripe price table loaded (${load.table.entries.length} plan entries, livemode=${load.table.livemode}, source=${load.source})${load.table.operator_test ? "; operator test price (A6) configured: remove XVCACHE_A6_TEST_PRICE_ID after the test" : ""}.`;
  }
  const impact = "Paid checkouts will be refused: no API key will be issued and no subscription will be created or activated until a valid table is configured. See stripe-price-table.example.json.";
  if (load.reason === "price_table_missing") {
    return `xvcache-billing: Stripe price table is missing (set ${STRIPE_PRICE_TABLE_PATH_ENV} to a JSON file, or ${STRIPE_PRICE_TABLE_JSON_ENV}). ${impact}`;
  }
  if (load.reason === "price_table_empty") {
    return `xvcache-billing: Stripe price table is empty (no entries${load.source ? `, source=${load.source}` : ""}). ${impact}`;
  }
  return `xvcache-billing: Stripe price table is invalid${load.source ? ` (${load.source})` : ""}: ${load.message}. ${impact}`;
}

export function loadStripePriceTableFromEnv(explicitPath?: string): PriceTableLoad {
  const path = explicitPath?.trim() || process.env[STRIPE_PRICE_TABLE_PATH_ENV]?.trim();
  if (path) return withOperatorTestPrice(loadStripePriceTableFile(path), process.env);
  const raw = process.env[STRIPE_PRICE_TABLE_JSON_ENV]?.trim();
  if (raw) return withOperatorTestPrice(parseStripePriceTable(raw, "env:JSON"), process.env);
  return { ok: false, reason: "price_table_missing", message: "no price table configured" };
}

export function loadStripePriceTableFile(filePath: string): PriceTableLoad {
  if (!existsSync(filePath)) {
    return { ok: false, reason: "price_table_missing", message: "price table file not found", source: filePath };
  }
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (e) {
    return { ok: false, reason: "price_table_invalid", message: e instanceof Error ? e.message : String(e), source: filePath };
  }
  return parseStripePriceTable(raw, filePath);
}

export function parseStripePriceTable(raw: string, source: string): PriceTableLoad {
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch (e) {
    return { ok: false, reason: "price_table_invalid", message: e instanceof Error ? e.message : "invalid JSON", source };
  }
  return validateStripePriceTable(v, source);
}

export function validateStripePriceTable(v: unknown, source = "option"): PriceTableLoad {
  if (!v || typeof v !== "object" || Array.isArray(v)) {
    return { ok: false, reason: "price_table_invalid", message: "table must be a JSON object", source };
  }
  const o = v as Record<string, unknown>;
  if (typeof o.livemode !== "boolean") {
    return { ok: false, reason: "price_table_invalid", message: "livemode must be a boolean", source };
  }
  if (!Array.isArray(o.entries)) {
    return { ok: false, reason: "price_table_invalid", message: "entries must be an array", source };
  }
  if (o.entries.length === 0) {
    return { ok: false, reason: "price_table_empty", message: "entries is empty", source };
  }
  const entries: PriceTableEntry[] = [];
  const priceIds = new Set<string>();
  const lookups = new Set<string>();
  for (let i = 0; i < o.entries.length; i++) {
    const e = o.entries[i];
    if (!e || typeof e !== "object" || Array.isArray(e)) {
      return { ok: false, reason: "price_table_invalid", message: `entries[${i}] must be an object`, source };
    }
    const row = e as Record<string, unknown>;
    const plan_id = typeof row.plan_id === "string" ? row.plan_id.trim() : "";
    const price_id = typeof row.price_id === "string" && row.price_id.trim() ? row.price_id.trim() : undefined;
    const lookup_key = typeof row.lookup_key === "string" && row.lookup_key.trim() ? row.lookup_key.trim() : undefined;
    const amount = row.amount;
    const currency = typeof row.currency === "string" ? row.currency.trim().toLowerCase() : "";
    if (!plan_id) return { ok: false, reason: "price_table_invalid", message: `entries[${i}].plan_id is required`, source };
    if (!price_id && !lookup_key) return { ok: false, reason: "price_table_invalid", message: `entries[${i}] needs price_id or lookup_key`, source };
    if (!Number.isInteger(amount) || (amount as number) < 0) return { ok: false, reason: "price_table_invalid", message: `entries[${i}].amount must be a non-negative integer (minor units)`, source };
    if (!/^[a-z]{3}$/.test(currency)) return { ok: false, reason: "price_table_invalid", message: `entries[${i}].currency must be a 3-letter code`, source };
    // V1: EUR only, and the V1 grid (Essentiel 2900, launch 1900) cannot be mistyped in the table.
    if (currency !== EXPECTED_CURRENCY) return { ok: false, reason: "price_table_invalid", message: `entries[${i}].currency must be ${EXPECTED_CURRENCY}`, source };
    const v1 = V1_PLAN_PRICES[plan_id];
    if (v1 && amount !== v1.amount) return { ok: false, reason: "price_table_invalid", message: `entries[${i}].amount must be ${v1.amount} for plan ${plan_id} (V1 grid)`, source };
    if (price_id) {
      if (priceIds.has(price_id)) return { ok: false, reason: "price_table_invalid", message: `duplicate price_id ${price_id}`, source };
      priceIds.add(price_id);
    }
    if (lookup_key) {
      if (lookups.has(lookup_key)) return { ok: false, reason: "price_table_invalid", message: `duplicate lookup_key ${lookup_key}`, source };
      lookups.add(lookup_key);
    }
    const interval = row.interval === undefined ? undefined : row.interval;
    // Arbitrage (d): V1 prices are monthly; anything else in the table is refused.
    if (interval !== undefined && interval !== PRICE_INTERVAL_DEFAULT) return { ok: false, reason: "price_table_invalid", message: `entries[${i}].interval must be ${PRICE_INTERVAL_DEFAULT}`, source };
    entries.push({ plan_id, price_id, lookup_key, amount: amount as number, currency, ...(interval ? { interval } : {}) });
  }
  return { ok: true, table: { livemode: o.livemode, entries }, source };
}

type Obj = Record<string, any>;

function asLines(session: Obj): Obj[] | undefined {
  const li = session.line_items;
  if (li == null) return undefined;
  if (Array.isArray(li)) return li;
  if (li && typeof li === "object" && Array.isArray(li.data)) return li.data;
  return undefined;
}

function lineAmount(line: Obj): number | undefined {
  const unit = line.price && typeof line.price === "object" ? line.price.unit_amount : undefined;
  const qty = Number.isInteger(line.quantity) ? line.quantity : 1;
  if (Number.isInteger(unit)) return unit * qty;
  if (Number.isInteger(line.amount_subtotal)) return line.amount_subtotal;
  if (Number.isInteger(line.amount_total)) return line.amount_total;
  return undefined;
}

function lineCurrency(line: Obj): string | undefined {
  const c = (line.price && typeof line.price === "object" ? line.price.currency : undefined) ?? line.currency;
  return typeof c === "string" ? c.trim().toLowerCase() : undefined;
}

function linePriceId(line: Obj): string | undefined {
  if (typeof line.price === "string") return line.price;
  if (line.price && typeof line.price === "object" && typeof line.price.id === "string") return line.price.id;
  return undefined;
}

function lineLookup(line: Obj): string | undefined {
  if (line.price && typeof line.price === "object" && typeof line.price.lookup_key === "string" && line.price.lookup_key) return line.price.lookup_key;
  return undefined;
}

function findEntry(table: PriceTable, price_id?: string, lookup_key?: string): PriceTableEntry | undefined {
  if (price_id) {
    const byId = table.entries.find((e) => e.price_id === price_id);
    if (byId) return byId;
  }
  if (lookup_key) {
    const byKey = table.entries.find((e) => e.lookup_key === lookup_key);
    if (byKey) return byKey;
  }
  return undefined;
}

function compareMoney(entry: PriceTableEntry, amount: number | undefined, currency: string | undefined): PriceCheckFail | undefined {
  if (currency && currency !== entry.currency) {
    return { ok: false, reason: "currency_mismatch", price_id: entry.price_id, lookup_key: entry.lookup_key, amount, currency, expected_plan: entry.plan_id };
  }
  if (amount !== undefined && amount !== entry.amount) {
    return { ok: false, reason: "amount_mismatch", price_id: entry.price_id, lookup_key: entry.lookup_key, amount, currency, expected_plan: entry.plan_id };
  }
  if (!currency) return { ok: false, reason: "currency_mismatch", price_id: entry.price_id, lookup_key: entry.lookup_key, amount, expected_plan: entry.plan_id };
  if (amount === undefined) return { ok: false, reason: "amount_mismatch", price_id: entry.price_id, lookup_key: entry.lookup_key, currency, expected_plan: entry.plan_id };
  return undefined;
}

/**
 * Check a verified `checkout.session.completed` event against the price table.
 * Never calls the Stripe API. When `line_items` is missing, matching uses
 * `metadata.price_id` / `metadata.lookup_key` if present, otherwise
 * the amount charged before tax (`amount_total` minus
 * `total_details.amount_tax`) + `currency` (the table lists prices excl. VAT;
 * two plans with the same amount and currency cannot be distinguished without
 * a price id).
 */
export function checkPaidCheckout(evt: Obj, load: PriceTableLoad, o: { pairingPlan?: string; /** price ids of the session's subscription, from customer.subscription.* already received */ subscriptionPriceIds?: string[] } = {}): PriceCheck {
  if (!load.ok) return { ok: false, reason: load.reason };
  const table = load.table;
  const livemode = evt.livemode === true;
  if (livemode !== table.livemode) {
    return { ok: false, reason: "livemode_mismatch", currency: typeof evt.data?.object?.currency === "string" ? evt.data.object.currency : undefined, amount: evt.data?.object?.amount_total };
  }
  const session: Obj = evt.data?.object ?? {};
  const meta: Obj = session.metadata && typeof session.metadata === "object" ? session.metadata : {};
  const metadataPlan = typeof meta.plan_id === "string" && meta.plan_id.trim() ? meta.plan_id.trim() : undefined;
  const metaPrice = typeof meta.price_id === "string" && meta.price_id.trim() ? meta.price_id.trim() : undefined;
  const metaLookup = typeof meta.lookup_key === "string" && meta.lookup_key.trim() ? meta.lookup_key.trim() : undefined;
  const amountTotal = Number.isInteger(session.amount_total) ? session.amount_total as number : undefined;
  // Julien 30/11 17h01: prices excl. VAT + automatic tax. The table holds the price BEFORE tax, so a paid session is
  // compared on the amount actually charged excluding tax: amount_total minus total_details.amount_tax (a discount stays
  // deducted, so a 100 % discount is still an amount_mismatch). Never on the taxed total.
  const amountTax = Number.isInteger(session.total_details?.amount_tax) ? session.total_details.amount_tax as number : 0;
  const amountExclTax = amountTotal !== undefined ? amountTotal - amountTax : undefined;
  const currency = typeof session.currency === "string" ? session.currency.trim().toLowerCase() : undefined;

  const lines = asLines(session);
  // Test A6 (Julien 30/11 17h07): the operator test price, 19.00 € incl. VAT, honoured only in an A6 session and only if
  // the total is exactly 1900 (an "inclusive" price with automatic tax: the VAT is inside, nothing is added).
  const op = table.operator_test;
  const sessionPrice = lines?.length === 1 ? linePriceId(lines[0]) ?? metaPrice : metaPrice;
  if (op && (sessionPrice === op.price_id || metaPrice === op.price_id)) {
    if (meta.xvcache_test !== "a6" || meta.xvcache_origin !== "server") return { ok: false, reason: "operator_test_price", price_id: op.price_id, amount: amountTotal, currency };
    if (currency !== op.currency) return { ok: false, reason: "currency_mismatch", price_id: op.price_id, amount: amountTotal, currency, expected_plan: op.plan_id };
    if (amountTotal !== op.amount_total) return { ok: false, reason: "operator_test_price", price_id: op.price_id, amount: amountTotal, currency, expected_plan: op.plan_id };
    if ((o.pairingPlan && o.pairingPlan !== op.plan_id) || (metadataPlan && metadataPlan !== op.plan_id)) {
      return { ok: false, reason: "plan_mismatch", price_id: op.price_id, amount: amountTotal, currency, expected_plan: op.plan_id, pairing_plan: o.pairingPlan, metadata_plan: metadataPlan };
    }
    const sp = o.subscriptionPriceIds?.filter((x) => typeof x === "string" && x) ?? [];
    if (sp.length && !sp.includes(op.price_id)) return { ok: false, reason: "price_mismatch_subscription", price_id: op.price_id, amount: amountTotal, currency, expected_plan: op.plan_id };
    return { ok: true, plan_id: op.plan_id, price_id: op.price_id, amount: op.amount_total, currency: op.currency };
  }
  const subPrices = o.subscriptionPriceIds?.filter((x) => typeof x === "string" && x) ?? [];
  const planChecks = (entry: PriceTableEntry, amount: number | undefined, curr: string | undefined): PriceCheckFail | undefined => {
    if (subPrices.length && entry.price_id && !subPrices.includes(entry.price_id)) {
      return { ok: false, reason: "price_mismatch_subscription", price_id: entry.price_id, lookup_key: entry.lookup_key, amount, currency: curr, expected_plan: entry.plan_id };
    }
    if ((o.pairingPlan && o.pairingPlan !== entry.plan_id) || (metadataPlan && metadataPlan !== entry.plan_id)) {
      return { ok: false, reason: "plan_mismatch", price_id: entry.price_id, lookup_key: entry.lookup_key, amount, currency: curr, expected_plan: entry.plan_id, pairing_plan: o.pairingPlan, metadata_plan: metadataPlan };
    }
    return undefined;
  };

  // Sandbox recette 24/11/2026: a Stripe trial checkout is `paid` at 0 € (amount_subtotal 0, no discount) and carries
  // NO line_items. The plan comes from the price id (session metadata, fetched line, or subscription items) and only
  // the currency can be checked; the plan amount is checked on the first real invoice.
  const subId = typeof session.subscription === "string" ? session.subscription : (session.subscription && typeof session.subscription.id === "string" ? session.subscription.id : undefined);
  const discount = Number(session.total_details?.amount_discount ?? 0);
  const isTrial = amountTotal === 0 && session.amount_subtotal === 0 && session.mode === "subscription" && !!subId && !(discount > 0);
  if (isTrial) {
    if (lines && lines.length > 1) return { ok: false, reason: "ambiguous_line_items", amount: 0, currency };
    let tPrice = lines?.length === 1 ? linePriceId(lines[0]) ?? metaPrice : metaPrice;
    const tLookup = lines?.length === 1 ? lineLookup(lines[0]) ?? metaLookup : metaLookup;
    if (!tPrice && !tLookup) {
      if (subPrices.length > 1) return { ok: false, reason: "ambiguous_line_items", amount: 0, currency };
      if (!subPrices.length) return { ok: false, reason: "price_pending", amount: 0, currency };
      tPrice = subPrices[0];
    }
    const e = findEntry(table, tPrice, tLookup);
    if (!e) return { ok: false, reason: "unknown_price", price_id: tPrice, lookup_key: tLookup, amount: 0, currency };
    if (!currency || currency !== e.currency) return { ok: false, reason: "currency_mismatch", price_id: e.price_id, lookup_key: e.lookup_key, amount: 0, currency, expected_plan: e.plan_id };
    const bad = planChecks(e, 0, currency);
    if (bad) return bad;
    return { ok: true, plan_id: e.plan_id, price_id: e.price_id, lookup_key: e.lookup_key, amount: 0, currency, trial: true };
  }

  let entry: PriceTableEntry | undefined;
  let amount: number | undefined;
  let curr: string | undefined;
  let price_id: string | undefined;
  let lookup_key: string | undefined;

  if (lines && lines.length > 1) {
    return { ok: false, reason: "ambiguous_line_items", amount: amountTotal, currency };
  }

  if (lines && lines.length === 1) {
    const line = lines[0];
    price_id = linePriceId(line) ?? metaPrice;
    lookup_key = lineLookup(line) ?? metaLookup;
    amount = lineAmount(line) ?? amountExclTax;
    curr = lineCurrency(line) ?? currency;
    // S1.e: the session currency must agree with the line currency (no silent precedence of the line).
    if (currency && curr && currency !== curr) {
      return { ok: false, reason: "currency_mismatch", price_id, lookup_key, amount, currency };
    }
    entry = findEntry(table, price_id, lookup_key);
    if (!entry) return { ok: false, reason: "unknown_price", price_id, lookup_key, amount, currency: curr };
    const money = compareMoney(entry, amount, curr);
    if (money) return money;
  } else {
    // No line_items in the event — do not call the Stripe API.
    price_id = metaPrice;
    lookup_key = metaLookup;
    amount = amountExclTax;
    curr = currency;
    if (price_id || lookup_key) {
      entry = findEntry(table, price_id, lookup_key);
      if (!entry) return { ok: false, reason: "unknown_price", price_id, lookup_key, amount, currency: curr };
      const money = compareMoney(entry, amount, curr);
      if (money) return money;
    } else {
      const byMoney = table.entries.filter((e) => (amount === undefined || e.amount === amount) && (curr === undefined || e.currency === curr));
      const sameCurrency = curr ? table.entries.filter((e) => e.currency === curr) : [];
      const sameAmount = amount !== undefined ? table.entries.filter((e) => e.amount === amount) : [];
      if (byMoney.length > 1) return { ok: false, reason: "ambiguous_amount", amount, currency: curr };
      if (byMoney.length === 1) {
        entry = byMoney[0];
      } else if (sameCurrency.length && amount !== undefined) {
        return { ok: false, reason: "amount_mismatch", amount, currency: curr };
      } else if (sameAmount.length && curr) {
        return { ok: false, reason: "currency_mismatch", amount, currency: curr };
      } else {
        return { ok: false, reason: "unknown_price", amount, currency: curr };
      }
    }
  }

  if (!entry) return { ok: false, reason: "unknown_price", price_id, lookup_key, amount, currency: curr };
  const bad = planChecks(entry, amount, curr);
  if (bad) return bad;
  return { ok: true, plan_id: entry.plan_id, price_id: entry.price_id, lookup_key: entry.lookup_key, amount: amount ?? entry.amount, currency: curr ?? entry.currency };
}

/** Safe log fields (ids, amounts, reasons — no email, name, or secret). */
export function priceCheckLogFields(check: PriceCheck): Record<string, unknown> {
  if (check.ok) {
    return { price_check: "accepted", plan_id: check.plan_id, price_id: check.price_id, lookup_key: check.lookup_key, amount: check.amount, currency: check.currency, ...(check.trial ? { trial: true } : {}) };
  }
  const out: Record<string, unknown> = { price_check: "rejected", reason: check.reason };
  for (const k of ["price_id", "lookup_key", "amount", "currency", "expected_plan", "pairing_plan", "metadata_plan"] as const) {
    if (check[k] !== undefined) out[k] = check[k];
  }
  return out;
}

export async function pairingPlanForEvent(store: SubscriptionStore, ref: string | null | undefined): Promise<string | undefined> {
  if (!ref || typeof store.pairingPlanForCheckoutRef !== "function") return undefined;
  return store.pairingPlanForCheckoutRef(ref);
}

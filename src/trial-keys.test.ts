import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { HostedWitness } from "./witness.js";
import { SubscriptionStore, hashSecret, keyIdOf } from "./subscriptions.js";
import { startRemoteServer } from "./remote.js";
import { runOperatorCommand } from "./operator-keys.js";
import { startFakeTsa, type FakeTsa } from "./test-tsa.js";
import { resolveTsaProvider, type TsaProvider } from "./tsa.js";

/** Trial keys (feat/cle-essai-14j): expiry on the server side, operator create / revoke / list. Clock injected in the store. */
let fake: FakeTsa;
let tmp: string;
before(async () => { fake = await startFakeTsa(); tmp = await fs.mkdtemp(path.join(os.tmpdir(), "xvcache-trial-")); });
after(async () => { await fake.close(); await fs.rm(tmp, { recursive: true, force: true }); });

const DAY = 86400e3;
const T0 = Date.parse("2026-11-23T10:00:00Z");
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
type ToolOut = { isError?: boolean; content: { type: string; text?: string }[] };
const body = (r: unknown): Record<string, any> => JSON.parse((r as ToolOut).content.find((c) => c.type === "text")?.text ?? "{}");
const freeTsa = (): TsaProvider => ({ id: "freetsa", label: "FreeTSA-like (test)", url: fake.url, qualified: false, qualifiedBasis: "test", caFile: fake.caFile });

async function connect(url: string, apiKey?: string): Promise<Client> {
  const c = new Client({ name: "trial-test", version: "0" });
  await c.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {} } }));
  return c;
}
async function setup(name: string) {
  const clock = { t: T0 };
  const dataDir = path.join(tmp, name);
  const store = new SubscriptionStore(path.join(dataDir, "subscriptions.json"), () => new Date(clock.t), { checkoutOrigin: "legacy_any" as const });
  const witness = new HostedWitness({ dataDir, tsa: freeTsa(), ots: { enabled: false, calendars: [] }, batchWindowMs: 30, anchorMode: "window", onAlert: () => {} });
  const srv = await startRemoteServer({ store, witness, dataDir, port: 0 });
  return { clock, store, srv, dataDir };
}
const io = () => { const o = { out: "", err: "" }; return { o, io: { out: (s: string) => { o.out += s; }, err: (s: string) => { o.err += s; } } }; };
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("trial key: certify OK before J+14; after J+14 certify / certify_hash refused (TRIAL_EXPIRED, FR/EN), no paid switch; verify still free; PDF for 90 days", async () => {
  const { clock, store, srv } = await setup("expiry");
  try {
    const t = await store.createTrialKey({ default_lang: "fr" });
    assert.equal(t.expires_at, new Date(T0 + 14 * DAY).toISOString());
    assert.equal(t.quota, 30);
    const c = await connect(srv.url, t.api_key);
    const h = sha("doc avant J+14");
    const r1 = body(await c.callTool({ name: "certify_document", arguments: { sha256: h, lang: "fr" } }));
    assert.equal(r1.ok, true);
    const pid = r1.results[0].proof_id;
    await wait(200);
    const sub = body(await c.callTool({ name: "get_subscription", arguments: {} }));
    assert.equal(sub.status, "trialing");
    assert.equal(sub.expires_at, t.expires_at);
    assert.equal(sub.trial_expired, false);

    clock.t = T0 + 14 * DAY - 1000; // one second before the end: still allowed
    assert.equal(body(await c.callTool({ name: "certify_hash", arguments: { items: [{ sha256: sha("last second") }] } })).ok, true);

    clock.t = T0 + 14 * DAY; // J+14 exactly
    const r2 = await c.callTool({ name: "certify_document", arguments: { sha256: sha("après"), lang: "fr" } });
    assert.equal(r2.isError, true);
    const e2 = body(r2);
    assert.equal(e2.code, "TRIAL_EXPIRED");
    assert.match(e2.message_localized, /^L'essai gratuit de 14 jours est terminé\. Cette clé ne permet plus d'horodater\. Les preuves déjà émises restent vérifiables/);
    assert.match(e2.message_en, /^The 14-day free trial has ended\. This key can no longer timestamp\./);
    assert.equal(e2.text_status, "draft, to be validated by Sophie");
    const r3 = await c.callTool({ name: "certify_hash", arguments: { items: [{ sha256: sha("batch") }], lang: "en" } });
    assert.equal(body(r3).code, "TRIAL_EXPIRED");
    assert.match(body(r3).message_localized, /^The 14-day free trial has ended/);
    // no automatic switch to a paid plan
    const rec = await store.authenticate(t.api_key);
    assert.equal(rec!.status, "trialing");
    assert.equal(rec!.plan_id, "essai");
    // old proofs: verification without key still V
    const anon = await connect(srv.url);
    assert.equal(body(await anon.callTool({ name: "verify_document", arguments: { sha256: h, proof_id: pid } })).verdict, "V");
    assert.equal(body(await anon.callTool({ name: "verify_proof", arguments: { sha256: h, proof_id: pid } })).verdict, "V");
    // PDF of a proof already issued: allowed 90 days after the end, not after
    clock.t = T0 + (14 + 89) * DAY;
    const pdf = body(await c.callTool({ name: "get_report_pdf", arguments: { proof_id: pid } }));
    assert.equal(pdf.ok, true);
    assert.equal(pdf.verdict, "V");
    clock.t = T0 + (14 + 90) * DAY;
    assert.equal(body(await c.callTool({ name: "get_report_pdf", arguments: { proof_id: pid } })).code, "TRIAL_EXPIRED");
    assert.equal(body(await anon.callTool({ name: "verify_document", arguments: { sha256: h, proof_id: pid } })).verdict, "V", "verification stays free");
  } finally { await srv.close(); }
});

test("operator CLI: create (key shown once, end date), list without secrets, revoke by id with a timestamped trace; revoked key refused; proofs still verifiable", async () => {
  const { clock, store, srv } = await setup("cli");
  try {
    const a = io();
    assert.equal(await runOperatorCommand(["--create-trial-key", "--days", "14", "--quota", "5", "--note", "Cabinet test\nligne 2"], store, a.io), 0);
    const key = a.o.out.trim();
    assert.match(key, /^xvc_[A-Za-z0-9_-]{40,}$/);
    assert.equal(a.o.out.split("\n").filter(Boolean).length, 1, "stdout = the key only");
    assert.match(a.o.err, /ends 2026-12-07T10:00:00\.000Z, quota 5/);
    assert.doesNotMatch(a.o.err, /xvc_/);
    const id = keyIdOf(hashSecret(key));

    const c = await connect(srv.url, key);
    const h = sha("preuve avant révocation");
    const pid = body(await c.callTool({ name: "certify_document", arguments: { sha256: h } })).results[0].proof_id;
    await wait(200);

    const l = io();
    assert.equal(await runOperatorCommand(["--list-keys"], store, l.io), 0);
    const list = JSON.parse(l.o.out);
    assert.deepEqual(list.map((k: any) => Object.keys(k).sort()), [["expires_at", "id", "note", "plan_id", "quota", "status"]]);
    assert.equal(list[0].id, id);
    assert.equal(list[0].note, "Cabinet test ligne 2");
    assert.ok(!l.o.out.includes(key) && !l.o.out.includes(hashSecret(key)) && !l.o.out.includes("key_hint"));

    clock.t = T0 + 3 * DAY;
    const r = io();
    assert.equal(await runOperatorCommand(["--revoke-key", id, "--reason", "fin de démo"], store, r.io), 0);
    const rv = JSON.parse(r.o.out);
    assert.deepEqual([rv.id, rv.previous_status, rv.status, rv.revoked_at], [id, "trialing", "canceled", new Date(T0 + 3 * DAY).toISOString()]);
    assert.ok(!r.o.out.includes(key) && !r.o.out.includes(hashSecret(key)));
    const log = await store.operatorLog();
    assert.deepEqual(log.map((x) => [x.action, x.id]), [["create_trial_key", id], ["revoke_key", id]]);
    assert.equal(log[1].at, new Date(T0 + 3 * DAY).toISOString());
    assert.ok(!JSON.stringify(log).includes(key));

    assert.equal(body(await c.callTool({ name: "certify_document", arguments: { sha256: sha("après révocation") } })).code, "TRIAL_EXPIRED");
    assert.equal(body(await (await connect(srv.url)).callTool({ name: "verify_document", arguments: { sha256: h, proof_id: pid } })).verdict, "V");
    // PDF: 90 days counted from the revocation (earlier than the expiry)
    clock.t = T0 + 92 * DAY;
    assert.equal(body(await c.callTool({ name: "get_report_pdf", arguments: { proof_id: pid } })).ok, true);
    clock.t = T0 + 93 * DAY;
    assert.equal(body(await c.callTool({ name: "get_report_pdf", arguments: { proof_id: pid } })).code, "TRIAL_EXPIRED");

    const again = io();
    assert.equal(await runOperatorCommand(["--revoke-key", id], store, again.io), 0);
    assert.match(again.o.err, /already_canceled/);
    const bad = io();
    assert.equal(await runOperatorCommand(["--revoke-key", "k_zz"], store, bad.io), 1);
    assert.equal(await runOperatorCommand(["--revoke-key"], store, io().io), 2);
    assert.equal(await runOperatorCommand(["--create-trial-key", "--days", "0"], store, io().io), 1);
    assert.equal(await runOperatorCommand(["--something-else"], store, io().io), null);
  } finally { await srv.close(); }
});

test("unchanged: active key, Stripe-style trialing key without expires_at, legacy records; FreeTSA / custom providers unchanged", async () => {
  const { clock, store, srv } = await setup("unchanged");
  try {
    const active = await store.createApiKey({ plan_id: "essentiel", quota: null, status: "active" });
    const stripeTrial = await store.createApiKey({ plan_id: "essentiel", quota: null, status: "trialing" });
    clock.t = T0 + 400 * DAY;
    for (const k of [active.api_key, stripeTrial.api_key]) {
      const c = await connect(srv.url, k);
      const r = body(await c.callTool({ name: "certify_document", arguments: { sha256: sha(k) } }));
      assert.equal(r.ok, true);
      const sub = body(await c.callTool({ name: "get_subscription", arguments: {} }));
      assert.equal(sub.expires_at, undefined);
      assert.equal(sub.trial_expired, undefined);
    }
    // a paid canceled key follows A4 (0.3.1): no new timestamp, but existing-proof PDFs stay reachable during the
    // post-termination window (here the proof id is unknown → PROOF_NOT_FOUND, not PAYMENT_REQUIRED).
    await store.revokeKey(active.api_key);
    const c = await connect(srv.url, active.api_key);
    assert.equal(body(await c.callTool({ name: "get_report_pdf", arguments: { proof_id: "xvh_x" } })).code, "PROOF_NOT_FOUND");
    assert.equal(body(await c.callTool({ name: "certify_document", arguments: { sha256: sha("after-revoke") } })).code, "PAYMENT_REQUIRED");
    // legacy store file (no expires_at, no operator_log) still loads
    const raw = JSON.parse(await fs.readFile(path.join(tmp, "unchanged", "subscriptions.json"), "utf8"));
    for (const s of raw.subscriptions) delete s.expires_at;
    delete raw.operator_log;
    await fs.writeFile(path.join(tmp, "unchanged", "subscriptions.json"), JSON.stringify(raw));
    assert.equal((await store.listKeys()).length, 2);
  } finally { await srv.close(); }
  const f = resolveTsaProvider({});
  assert.ok(f && !("error" in f) && f.id === "freetsa" && f.qualified === false);
  const custom = resolveTsaProvider({ XVCACHE_TSA_PROVIDER: "custom", XVCACHE_TSA_URL: "https://tsa.example.test/tsr" });
  assert.ok(custom && !("error" in custom) && custom.qualified === false);
});

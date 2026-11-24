/**
 * V1 rule (Julien, 24/11/2026; porte 2 finding S8): the HOSTED server must never print
 * « QUALIFIÉ EIDAS : oui » / "QUALIFIED EIDAS: yes" for a SIMULATED timestamp.
 * The hosted TSA comes from resolveHostedTsaProvider (env only): the qualification is always checked
 * against the bundled trust anchors, never against a chain given through the environment.
 * Worst case simulated here: a local OpenSSL TSA that even writes the qualified policy OID in its tokens,
 * with XVCACHE_TSA_URL and XVCACHE_TSA_CA_FILE pointing at it. Fake credentials, no real token, no network.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { startFakeTsa } from "./test-tsa.js";
import { resolveHostedTsaProvider, CERTIGNA_QUALIFIED_POLICY_OID, type TsaProvider } from "./tsa.js";
import { HostedWitness } from "./witness.js";
import { SubscriptionStore } from "./subscriptions.js";
import { startRemoteServer } from "./remote.js";
import { loadLocale } from "./i18n.js";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
type ToolOut = { content: { type: string; text?: string }[] };
const body = (r: unknown): Record<string, any> => JSON.parse((r as ToolOut).content.find((c) => c.type === "text")?.text ?? "{}");

/** « Qualifié eIDAS … oui » / "Qualified eIDAS … yes" in any case, with or without colon. */
function saysQualifiedYes(text: string): boolean {
  const fr = loadLocale("fr") as Record<string, any>;
  const en = loadLocale("en") as Record<string, any>;
  const pairs = [[fr.cert?.field_qualified ?? "Qualifié eIDAS", fr.cert?.yes ?? "oui"], [en.cert?.field_qualified ?? "Qualified eIDAS", en.cert?.yes ?? "yes"]];
  const norm = text.normalize("NFC");
  return pairs.some(([label, yes]) => new RegExp(`${label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*:?\\s*${yes}\\b`, "iu").test(norm))
    || /QUALIFI(É|E)\s*EIDAS\s*:?\s*(OUI|YES)\b/iu.test(norm) || /QUALIFIED\s*EIDAS\s*:?\s*YES\b/iu.test(norm);
}

async function run(name: string, tsa: TsaProvider) {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), `xvcache-nofake-${name}-`));
  const store = new SubscriptionStore(path.join(tmp, "subscriptions.json"));
  const witness = new HostedWitness({ dataDir: tmp, tsa, ots: { enabled: false, calendars: [] }, batchWindowMs: 30, anchorMode: "window", onAlert: () => {} });
  const srv = await startRemoteServer({ store, witness, dataDir: tmp, port: 0 });
  try {
    const { api_key } = await store.createApiKey({ plan_id: "essentiel", quota: null, status: "active", default_lang: "fr" });
    const c = new Client({ name: "nofake", version: "0" });
    await c.connect(new StreamableHTTPClientTransport(new URL(srv.url), { requestInit: { headers: { Authorization: `Bearer ${api_key}` } } }));
    const cert = body(await c.callTool({ name: "certify_hash", arguments: { items: [{ sha256: sha(`acte-${name}`), label: "Acte" }] } }));
    assert.equal(cert.ok, true, JSON.stringify(cert));
    const proof_id = cert.results[0].proof_id as string;
    const out: { certify: Record<string, any>; reports: Record<string, any>[]; lines: string[] } = { certify: cert, reports: [], lines: [] };
    for (const lang of ["fr", "en"]) {
      out.reports.push(body(await c.callTool({ name: "get_report_pdf", arguments: { proof_id, lang } })));
      const pdf = await witness.certificatePdf({ proof_id, lang });
      if (pdf) out.lines.push(...pdf.lines);
    }
    await c.close();
    return out;
  } finally {
    await srv.close();
    await fs.rm(tmp, { recursive: true, force: true });
  }
}

test("hosted: a simulated TSA (even with the qualified policy OID and its CA in XVCACHE_TSA_CA_FILE) never yields « QUALIFIÉ EIDAS : oui » / \"QUALIFIED EIDAS: yes\"", async () => {
  const fake = await startFakeTsa({ policy: CERTIGNA_QUALIFIED_POLICY_OID });
  try {
    const tsa = resolveHostedTsaProvider({
      XVCACHE_TSA_PROVIDER: "qualified", XVCACHE_TSA_USER: "fake-user", XVCACHE_TSA_PASSWORD: "fake-password-not-a-secret",
      XVCACHE_TSA_URL: fake.url, XVCACHE_TSA_CA_FILE: fake.caFile,
    });
    assert.ok(tsa && !("error" in tsa));
    const hosted = tsa as TsaProvider;
    assert.equal(hosted.qualifiedTrust, undefined, "the hosted provider never carries an injected trust chain");
    const r = await run("hosted", hosted);
    assert.ok(fake.requests > 0, "the simulated TSA was really used");
    const results = r.certify.results as Record<string, any>[];
    for (const x of results) assert.notEqual(x.qualified, true, JSON.stringify(x));
    for (const rep of r.reports) {
      if (rep.ok) assert.equal(rep.qualified, false, JSON.stringify(rep));
    }
    assert.ok(r.lines.length > 0, "a PDF report was produced");
    assert.equal(saysQualifiedYes(r.lines.join("\n")), false, r.lines.filter((l) => /eidas/i.test(l)).join(" | "));
  } finally { await fake.close(); }
});

test("control: the detector does catch « Qualifié eIDAS : oui » when a test injects the simulated chain (in-process only, impossible through the hosted env)", async () => {
  const fake = await startFakeTsa({ policy: CERTIGNA_QUALIFIED_POLICY_OID });
  try {
    const injected: TsaProvider = {
      id: "certigna", label: "TSA simulée", url: fake.url, qualified: true, qualifiedBasis: "test", caFile: fake.caFile,
      qualifiedTrust: { name: "simulée", policyOids: [CERTIGNA_QUALIFIED_POLICY_OID], caFile: fake.caFile },
    };
    const r = await run("control", injected);
    assert.equal(saysQualifiedYes(r.lines.join("\n")), true, "detector must see the qualified line in the injected case");
  } finally { await fake.close(); }
});

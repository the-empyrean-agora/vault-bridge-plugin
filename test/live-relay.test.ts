/**
 * The real sync engine against a real relay, over real HTTP. Skipped unless
 * VB_LIVE_RELAY and VB_LIVE_TOKEN are set, so the normal test run never
 * touches a server.
 *
 *   VB_LIVE_RELAY=https://relay.example VB_LIVE_TOKEN=<a TEST vault's token> \
 *     npx vitest run test/live-relay.test.ts
 *
 * Use a test vault's token. The engines here are scoped to the folder
 * `engine-check/`, so nothing else in that vault is read or changed, and the
 * folder is emptied again at the end. Only Obsidian's own file and network
 * calls are stood in for; everything between them and the relay is real.
 */
import { afterAll, describe, expect, it } from "vitest";
import { SyncEngine, type VaultIndex } from "../src/sync";
import { setRequestHandler } from "./obsidian-stub";
import { fakeApp, readAsText, type Stored } from "./fakes";

const RELAY = (process.env.VB_LIVE_RELAY ?? "").replace(/\/+$/, "");
const TOKEN = process.env.VB_LIVE_TOKEN ?? "";
const DIR = "engine-check";

const settings = {
  token: TOKEN,
  relayUrl: RELAY,
  excludedFolders: [],
  scopedFolders: [DIR],
  enabled: true,
  largeSyncThreshold: 0,
} as any;

function random(n: number, head: number[]): Uint8Array {
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i += 65536) crypto.getRandomValues(out.subarray(i, Math.min(n, i + 65536)));
  out.set(head);
  return out;
}
const JPEG_HEAD = [0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46];
const PDF_HEAD = [0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x0a, 0xe2, 0xe3, 0xcf, 0xd3];

/** One device: an in-memory vault with its own sync history. */
function device(files: Record<string, Stored> = {}) {
  const fake = fakeApp(files);
  let known: VaultIndex = { version: 1, files: {}, lastUpdated: "" };
  const engine = new SyncEngine(
    fake.app,
    settings,
    () => {},
    async () => known,
    async (i) => void (known = i),
    () => false
  );
  const bytes = (path: string) => {
    const v = fake.store.get(path);
    return v === undefined ? undefined : typeof v === "string" ? new TextEncoder().encode(v) : v;
  };
  return { ...fake, bytes, sync: () => engine.sync({ confirmFirstSync: async () => true }) };
}

const auth = { Authorization: `Bearer ${TOKEN}`, "X-Vault-Bridge-Binary": "1" };
const url = (path: string) => `${RELAY}/sync/files/${path.split("/").map(encodeURIComponent).join("/")}`;
async function remoteFiles(): Promise<Record<string, { hash: string }>> {
  const all = ((await (await fetch(`${RELAY}/sync/index`, { headers: auth })).json()) as any).files;
  return Object.fromEntries(Object.entries(all).filter(([p]) => p.startsWith(`${DIR}/`))) as any;
}
async function remoteBytes(path: string): Promise<Uint8Array> {
  return new Uint8Array(await (await fetch(url(path), { headers: auth })).arrayBuffer());
}
async function emptyRemoteFolder(): Promise<void> {
  for (const [path, entry] of Object.entries(await remoteFiles())) {
    await fetch(url(path), { method: "DELETE", headers: { ...auth, "If-Match": entry.hash } });
  }
}

describe.skipIf(!RELAY || !TOKEN)("the sync engine against a live relay", { timeout: 180_000 }, () => {
  setRequestHandler(async (req) => {
    const resp = await fetch(req.url, { method: req.method, headers: req.headers, body: req.body as any });
    const arrayBuffer = await resp.arrayBuffer();
    const text = new TextDecoder().decode(arrayBuffer);
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    return { status: resp.status, text, json, headers: Object.fromEntries(resp.headers), arrayBuffer };
  });

  const photo = random(3_000_000, JPEG_HEAD);
  const photo2 = random(1_200_000, JPEG_HEAD);
  const bill = random(200_000, PDF_HEAD);
  const billA = random(210_000, PDF_HEAD);
  const billB = random(190_000, PDF_HEAD);
  const before = random(400_000, JPEG_HEAD);
  // A bank export in Windows-1252: "Café Zoë,£12.50". Not valid UTF-8.
  const csv = new Uint8Array([...new TextEncoder().encode("Date,Payee,Amount\r\n01/12/2026,Caf"), 0xe9, 0x20, 0x5a, 0x6f, 0xeb, 0x2c, 0xa3, 0x31, 0x32, 0x2e, 0x35, 0x30, 0x0d, 0x0a]);
  const note = "---\ntags: [check]\n---\n# Café — engine check\n\nSafe to delete.\n";

  const a = device({
    [`${DIR}/photo.jpg`]: photo,
    [`${DIR}/bill.pdf`]: bill,
    [`${DIR}/bank.csv`]: csv,
    [`${DIR}/note.md`]: note,
  });
  const b = device();

  afterAll(emptyRemoteFolder);

  it("starts from an empty folder on the relay", async () => {
    await emptyRemoteFolder();
    expect(Object.keys(await remoteFiles())).toEqual([]);
  });

  it("uploads attachments and a note from one device", async () => {
    expect(await a.sync()).toMatchObject({ pushed: 4, errors: [] });
    expect(await remoteBytes(`${DIR}/photo.jpg`)).toEqual(photo);
    expect(await remoteBytes(`${DIR}/bank.csv`)).toEqual(csv);
  });

  it("downloads them byte for byte on a second device", async () => {
    expect(await b.sync()).toMatchObject({ pulled: 4, errors: [] });
    expect(b.bytes(`${DIR}/photo.jpg`)).toEqual(photo);
    expect(b.bytes(`${DIR}/bill.pdf`)).toEqual(bill);
    expect(b.bytes(`${DIR}/bank.csv`)).toEqual(csv);
    expect(b.store.get(`${DIR}/note.md`)).toBe(note);
  });

  it("settles: a further sync on either device changes nothing", async () => {
    expect(await a.sync()).toMatchObject({ pushed: 0, pulled: 0, conflicts: 0, errors: [] });
    expect(await b.sync()).toMatchObject({ pushed: 0, pulled: 0, conflicts: 0, errors: [] });
  });

  it("carries a changed attachment back the other way", async () => {
    b.write(`${DIR}/photo.jpg`, photo2);
    expect(await b.sync()).toMatchObject({ pushed: 1, errors: [] });
    expect(await a.sync()).toMatchObject({ pulled: 1, errors: [] });
    expect(a.bytes(`${DIR}/photo.jpg`)).toEqual(photo2);
  });

  it("keeps both versions when an attachment changes on both devices", async () => {
    a.write(`${DIR}/bill.pdf`, billA);
    b.write(`${DIR}/bill.pdf`, billB);
    expect(await a.sync()).toMatchObject({ pushed: 1, errors: [] });
    expect(await b.sync()).toMatchObject({ conflicts: 1, errors: [] });
    expect(b.bytes(`${DIR}/bill.pdf`)).toEqual(billA);
    expect(b.bytes(`${DIR}/bill.conflict.pdf`)).toEqual(billB);
    await b.sync(); // sends the conflict copy if the first pass didn't
    await a.sync();
    expect(a.bytes(`${DIR}/bill.conflict.pdf`)).toEqual(billB);
  });

  it("repairs a file an older plugin uploaded as text", async () => {
    // What 0.10 and earlier did: read the picture as text and send that.
    const ruined = new TextEncoder().encode(readAsText(before));
    const put = await fetch(url(`${DIR}/before.jpg`), {
      method: "PUT",
      headers: { Authorization: `Bearer ${TOKEN}`, "If-None-Match": "*", "Content-Type": "text/markdown" },
      body: ruined,
    });
    expect(put.status).toBe(200);

    a.write(`${DIR}/before.jpg`, before); // this device still has the real picture
    expect(await a.sync()).toMatchObject({ errors: [] });
    expect(await remoteBytes(`${DIR}/before.jpg`)).toEqual(before);
    expect([...a.store.keys()].filter((p) => p.includes("before") && p.includes("conflict"))).toEqual([]);

    expect(await b.sync()).toMatchObject({ errors: [] });
    expect(b.bytes(`${DIR}/before.jpg`)).toEqual(before);
  });

  it("refuses an older plugin the repaired file", async () => {
    const old = await fetch(url(`${DIR}/before.jpg`), { headers: { Authorization: `Bearer ${TOKEN}` } });
    expect(old.status).toBe(415);
  });

  it("deletes everywhere", async () => {
    const paths = [...a.store.keys()].filter((p) => p.startsWith(`${DIR}/`));
    for (const p of paths) a.store.delete(p);
    expect(await a.sync()).toMatchObject({ deletedRemote: paths.length, errors: [] });
    expect(Object.keys(await remoteFiles())).toEqual([]);
    expect(await b.sync()).toMatchObject({ deletedLocal: paths.length, errors: [] });
    expect([...b.store.keys()].filter((p) => p.startsWith(`${DIR}/`))).toEqual([]);
  });
});

/**
 * Attachments sync as bytes (release 0.11.0). Versions before this read every
 * file as text and uploaded that, which ruins anything that isn't text.
 */
import { describe, expect, it } from "vitest";
import { SyncEngine, type VaultIndex } from "../src/sync";
import { MAX_FILE_BYTES, conflictCopyPath, isTextPath, isTextReadingOf } from "../src/file-kind";
import { largeSyncExplanation, pausedSyncNotice } from "../src/large-sync-text";
import { fakeApp, installRelay, readAsText, sha256, type Stored } from "./fakes";

const settings = {
  token: "tok-a",
  relayUrl: "https://relay.example",
  excludedFolders: [],
  scopedFolders: [],
  enabled: true,
  largeSyncThreshold: 0,
} as any;

/** The start of a JPEG: not valid text. */
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x80, 0xc3, 0x28]);
const JPEG_2 = new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0x00, 0x99, 0x45, 0x78, 0x69, 0x66, 0xfe]);
const JPEG_3 = new Uint8Array([0xff, 0xd8, 0xff, 0xdb, 0x00, 0x43, 0x01, 0xfd]);
/** The same picture as an older plugin left it in the cloud, or on a second device. */
const RUINED = readAsText(JPEG);
const RUINED_BYTES = new TextEncoder().encode(RUINED);

/** `note.md` is in the vault, the cloud and the history, so no test here is a first sync. */
const NOTE = { "note.md": "n" };

async function setup(opts: {
  local?: Record<string, Stored>;
  remote?: Record<string, Stored>;
  /** What the last sync on this device recorded, by an older plugin unless `byteHash` is set. */
  history?: Record<string, Stored>;
  oldRelay?: boolean;
  /** Large-sync confirmation threshold; 0 (the default here) switches the check off. */
  threshold?: number;
}) {
  const relay = installRelay({ ...NOTE, ...opts.remote });
  relay.binary = !opts.oldRelay;
  const fake = fakeApp({ ...NOTE, ...opts.local });
  const inUse = new Set<string>();
  let known: VaultIndex = { version: 1, files: {}, lastUpdated: "" };
  for (const [p, c] of Object.entries({ ...NOTE, ...opts.history })) {
    known.files[p] = { hash: await sha256(c), modified: "", size: 0 } as any;
  }
  const own = { ...settings, largeSyncThreshold: opts.threshold ?? 0 };
  const engine = new SyncEngine(
    fake.app,
    own,
    () => {},
    async () => known,
    async (i) => void (known = i),
    (p) => inUse.has(p)
  );
  return { relay, ...fake, inUse, engine, settings: own, sync: () => engine.sync(), known: () => known };
}

describe("an attachment", () => {
  it("is uploaded byte for byte, with its type", async () => {
    const t = await setup({ local: { "img/photo.jpg": JPEG } });
    expect(await t.sync()).toMatchObject({ pushed: 1, errors: [] });
    expect(t.relay.files.get("img/photo.jpg")).toEqual(JPEG);
    expect(t.relay.puts).toEqual([{ path: "img/photo.jpg", ifNoneMatch: "*", contentType: "image/jpeg" }]);
  });

  it("is downloaded byte for byte", async () => {
    const t = await setup({ remote: { "docs/bill.pdf": JPEG } });
    expect(await t.sync()).toMatchObject({ pulled: 1, errors: [] });
    expect(t.store.get("docs/bill.pdf")).toEqual(JPEG);
  });

  it("round-trips a change in each direction", async () => {
    const t = await setup({ local: { "a.png": JPEG } });
    await t.sync();
    t.write("a.png", JPEG_2);
    expect(await t.sync()).toMatchObject({ pushed: 1 });
    expect(t.relay.files.get("a.png")).toEqual(JPEG_2);

    t.relay.files.set("a.png", JPEG_3);
    expect(await t.sync()).toMatchObject({ pulled: 1, conflicts: 0 });
    expect(t.store.get("a.png")).toEqual(JPEG_3);
    expect(await t.sync()).toMatchObject({ pulled: 0, pushed: 0 });
  });

  it("is deleted in the cloud when deleted here, and here when deleted in the cloud", async () => {
    const t = await setup({ local: { "a.png": JPEG, "b.png": JPEG_2 } });
    await t.sync();
    t.store.delete("a.png");
    t.relay.files.delete("b.png");
    expect(await t.sync()).toMatchObject({ deletedRemote: 1, deletedLocal: 1 });
    expect(t.relay.files.has("a.png")).toBe(false);
    expect(t.store.has("b.png")).toBe(false);
  });

  it("isn't read again while its size and modified time are unchanged", async () => {
    const t = await setup({ local: { "a.png": JPEG } });
    await t.sync();
    expect(t.binaryReads).toContain("a.png");
    t.binaryReads.length = 0;
    expect(await t.sync()).toMatchObject({ pushed: 0, pulled: 0 });
    expect(t.binaryReads).toEqual([]);

    t.write("a.png", JPEG_2);
    expect(await t.sync()).toMatchObject({ pushed: 1 });
  });

  it("that is text in an old encoding isn't altered", async () => {
    const latin1 = new Uint8Array([0x63, 0x61, 0x66, 0xe9, 0x2c, 0x31, 0x0d, 0x0a]); // "café,1" in Windows-1252
    const t = await setup({ local: { "bank.csv": latin1 } });
    await t.sync();
    expect(t.relay.files.get("bank.csv")).toEqual(latin1);
  });

  it("that is plain text carries on from an older version's history without a re-sync", async () => {
    const t = await setup({
      local: { "data.json": '{"a":1}' },
      remote: { "data.json": '{"a":1}' },
      history: { "data.json": '{"a":1}' },
    });
    expect(await t.sync()).toMatchObject({ pushed: 0, pulled: 0, conflicts: 0 });
    expect(t.relay.puts).toEqual([]);
  });

  it("is uploaded by Initial upload byte for byte", async () => {
    const relay = installRelay({});
    const fake = fakeApp({ "a.md": "note", "img/photo.jpg": JPEG });
    const engine = new SyncEngine(fake.app, settings, () => {}, async () => ({ version: 1, files: {}, lastUpdated: "" }), async () => {});
    expect(await engine.initialUpload()).toMatchObject({ pushed: 2, errors: [] });
    expect(relay.files.get("img/photo.jpg")).toEqual(JPEG);
    expect(relay.files.get("a.md")).toBe("note");
  });
});

describe("an attachment that an older version ruined", () => {
  it("is repaired in the cloud from the device that still has the real file", async () => {
    const t = await setup({ local: { "photo.jpg": JPEG }, remote: { "photo.jpg": RUINED }, history: { "photo.jpg": RUINED } });
    expect(await t.sync()).toMatchObject({ pushed: 1, conflicts: 0, errors: [] });
    expect(t.relay.files.get("photo.jpg")).toEqual(JPEG);
    expect(t.store.get("photo.jpg")).toEqual(JPEG);
  });

  it("is left alone on a device holding the ruined copy, then replaced once the cloud is repaired", async () => {
    const t = await setup({ local: { "photo.jpg": RUINED_BYTES }, remote: { "photo.jpg": RUINED }, history: { "photo.jpg": RUINED } });
    expect(await t.sync()).toMatchObject({ pushed: 0, pulled: 0 });

    t.relay.files.set("photo.jpg", JPEG); // another device repaired it
    expect(await t.sync()).toMatchObject({ pulled: 1, conflicts: 0 });
    expect(t.store.get("photo.jpg")).toEqual(JPEG);
  });

  it("is repaired when this device has no history, without a conflict copy", async () => {
    const t = await setup({ local: { "photo.jpg": JPEG }, remote: { "photo.jpg": RUINED } });
    expect(await t.sync()).toMatchObject({ pushed: 1, conflicts: 0, errors: [] });
    expect(t.relay.files.get("photo.jpg")).toEqual(JPEG);
    expect([...t.store.keys()].sort()).toEqual(["note.md", "photo.jpg"]);
  });

  it("is replaced by the real file when this device has no history, without a conflict copy", async () => {
    const t = await setup({ local: { "photo.jpg": RUINED_BYTES }, remote: { "photo.jpg": JPEG } });
    expect(await t.sync()).toMatchObject({ pulled: 1, conflicts: 0, errors: [] });
    expect(t.store.get("photo.jpg")).toEqual(JPEG);
    expect([...t.store.keys()].sort()).toEqual(["note.md", "photo.jpg"]);
  });
});

describe("the large-sync check on the first sync after updating", () => {
  const three = { "a.jpg": JPEG, "b.jpg": JPEG_2, "c.jpg": JPEG_3 };
  const ruined = Object.fromEntries(Object.entries(three).map(([p, bytes]) => [p, readAsText(bytes)]));

  it("counts attachments being sent again apart from other changes", async () => {
    const t = await setup({
      threshold: 3,
      local: { ...three, "edited.md": "new" },
      remote: { ...ruined, "edited.md": "old" },
      history: { ...ruined, "edited.md": "old" },
    });
    expect(await t.sync()).toMatchObject({
      aborted: true,
      planned: { pushes: 4, mutations: 4, attachmentReuploads: 3 },
    });
    expect(t.relay.puts).toEqual([]);
  });

  it("doesn't count an ordinary change to an attachment", async () => {
    const t = await setup({ local: three });
    await t.sync();
    t.write("a.jpg", JPEG_3);
    t.write("b.jpg", JPEG);
    t.write("c.jpg", JPEG_2);
    t.settings.largeSyncThreshold = 2;
    expect(await t.sync()).toMatchObject({ aborted: true, planned: { pushes: 3, attachmentReuploads: 0 } });
  });

  const summary = (over: Record<string, number>) => ({
    pulls: 0,
    pushes: 0,
    deletesLocal: 0,
    deletesRemote: 0,
    conflicts: 0,
    mutations: 0,
    attachmentReuploads: 0,
    ...over,
  });

  it("explains a sync that is only attachments being sent again", () => {
    const text = largeSyncExplanation(summary({ pushes: 40, mutations: 40, attachmentReuploads: 40 }), 25).join(" ");
    expect(text).toContain("40 attachments");
    expect(text).toContain("once after updating");
    expect(text).not.toContain("folder reorg");
  });

  it("keeps the warning when other changes are mixed in", () => {
    const text = largeSyncExplanation(
      summary({ pushes: 30, deletesRemote: 5, mutations: 35, attachmentReuploads: 1 }),
      25
    ).join(" ");
    expect(text).toContain("folder reorg");
    expect(text).toContain("1 attachment being sent again");
  });

  it("is unchanged when no attachments are involved", () => {
    const text = largeSyncExplanation(summary({ pushes: 30, mutations: 30 }), 25).join(" ");
    expect(text).toContain("folder reorg");
    expect(text).not.toContain("attachment");
  });

  it("says so in the background notice too", () => {
    expect(pausedSyncNotice(summary({ pushes: 30, mutations: 30, attachmentReuploads: 28 }))).toContain(
      "28 attachments"
    );
    expect(pausedSyncNotice(summary({ pushes: 30, mutations: 30 }))).not.toContain("attachment");
  });
});

describe("an attachment changed in both places", () => {
  it("takes the cloud's and keeps this device's beside it, with its extension", async () => {
    const t = await setup({ local: { "img/photo.jpg": JPEG_2 }, remote: { "img/photo.jpg": JPEG_3 }, history: { "img/photo.jpg": JPEG } });
    expect(await t.sync()).toMatchObject({ conflicts: 1, errors: [] });
    expect(t.store.get("img/photo.jpg")).toEqual(JPEG_3);
    expect(t.store.get("img/photo.conflict.jpg")).toEqual(JPEG_2);
  });

  it("doesn't overwrite an earlier conflict copy", async () => {
    const t = await setup({
      local: { "photo.jpg": JPEG_2, "photo.conflict.jpg": JPEG },
      remote: { "photo.jpg": JPEG_3 },
      history: { "photo.jpg": new Uint8Array([1]) },
    });
    await t.sync();
    expect(t.store.get("photo.conflict.jpg")).toEqual(JPEG);
    expect(t.store.get("photo.2.conflict.jpg")).toEqual(JPEG_2);
  });

  it("isn't replaced if it changes while the sync runs", async () => {
    const t = await setup({ local: { "a.png": JPEG }, remote: { "a.png": JPEG_2 }, history: { "a.png": JPEG } });
    await t.sync(); // settle onto byte hashes
    t.relay.files.set("a.png", JPEG_3);
    t.relay.before = (method) => void (method === "GET" && t.write("a.png", JPEG));
    expect(await t.sync()).toMatchObject({ held: 1, pulled: 0 });
    expect(t.store.get("a.png")).toEqual(JPEG);
  });
});

describe("a relay from before binary sync", () => {
  it("gets no attachments, and none are taken from it or deleted", async () => {
    const t = await setup({
      oldRelay: true,
      local: { "new.jpg": JPEG, "gone-from-cloud.jpg": JPEG_2, "note2.md": "text" },
      remote: { "cloud-only.pdf": RUINED, "gone-here.jpg": RUINED },
      history: { "gone-from-cloud.jpg": readAsText(JPEG_2), "gone-here.jpg": RUINED },
    });
    const before = t.known().files["gone-here.jpg"];
    expect(await t.sync()).toMatchObject({ pushed: 1, pulled: 0, deletedLocal: 0, deletedRemote: 0, attachmentsSkipped: 4 });
    expect(t.relay.puts.map((p) => p.path)).toEqual(["note2.md"]);
    expect(t.relay.gets).toEqual([]);
    expect(t.store.get("gone-from-cloud.jpg")).toEqual(JPEG_2);
    expect(t.relay.files.has("gone-here.jpg")).toBe(true);
    expect(t.known().files["gone-here.jpg"]).toBe(before); // history kept for when the relay is updated
  });

  it("is repaired from this device's history once the relay is updated", async () => {
    const t = await setup({ oldRelay: true, local: { "photo.jpg": JPEG }, remote: { "photo.jpg": RUINED }, history: { "photo.jpg": RUINED } });
    await t.sync();
    t.relay.binary = true;
    expect(await t.sync()).toMatchObject({ pushed: 1, conflicts: 0 });
    expect(t.relay.files.get("photo.jpg")).toEqual(JPEG);
  });
});

describe("a file over the size limit", () => {
  it("isn't uploaded, downloaded or deleted", async () => {
    const big = new Uint8Array(MAX_FILE_BYTES + 1);
    const t = await setup({ local: { "video.mp4": big, "small.png": JPEG } });
    expect(await t.sync()).toMatchObject({ pushed: 1, tooLarge: 1, errors: [] });
    expect(t.relay.puts.map((p) => p.path)).toEqual(["small.png"]);

    t.relay.files.set("cloud.mov", big);
    expect(await t.sync()).toMatchObject({ pulled: 0, tooLarge: 2 });
    expect(t.store.has("cloud.mov")).toBe(false);
  });
});

describe("file kinds", () => {
  it("treats notes as text and everything else as bytes", () => {
    expect(["a.md", "b/c.canvas", "views/x.base", "UPPER.MD"].map(isTextPath)).toEqual([true, true, true, true]);
    expect(["a.pdf", "a.json", "a.txt", "LICENSE", ".gitignore", "a.md.png"].map(isTextPath)).toEqual(Array(6).fill(false));
  });

  it("names conflict copies so they still open", () => {
    expect(conflictCopyPath("n/a.md", 1)).toBe("n/a.md.conflict.md");
    expect(conflictCopyPath("n/a.md", 2)).toBe("n/a.md.2.conflict.md");
    expect(conflictCopyPath("img/Photo.JPG", 1)).toBe("img/Photo.conflict.JPG");
    expect(conflictCopyPath("img/photo.jpg", 3)).toBe("img/photo.3.conflict.jpg");
    expect(conflictCopyPath("LICENSE", 1)).toBe("LICENSE.conflict");
  });

  it("recognises a ruined copy of a file, however the device counted the bad bytes", () => {
    const buf = (b: Uint8Array) => b.slice().buffer as ArrayBuffer;
    expect(isTextReadingOf(buf(RUINED_BYTES), buf(JPEG))).toBe(true);
    const oneMarkPerRun = new TextEncoder().encode(RUINED.replace(/�+/g, "�"));
    expect(isTextReadingOf(buf(oneMarkPerRun), buf(JPEG))).toBe(true);
    expect(isTextReadingOf(buf(JPEG), buf(RUINED_BYTES))).toBe(false);
    expect(isTextReadingOf(buf(new TextEncoder().encode(readAsText(JPEG_2))), buf(JPEG))).toBe(false);
    const text = new TextEncoder().encode("plain text");
    expect(isTextReadingOf(buf(text), buf(text))).toBe(false);
  });
});

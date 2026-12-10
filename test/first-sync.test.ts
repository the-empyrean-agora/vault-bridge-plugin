/**
 * First-sync safety (release 0.10.0): a vault is never merged into, deleted
 * against, or uploaded over another token's cloud vault without asking.
 * The real SyncEngine runs against a fake vault and an in-memory relay.
 */
import { describe, expect, it } from "vitest";
import { describeFirstSync, historyBinding, historyStillValid, needsFirstSyncCheck } from "../src/first-sync";
import { SyncEngine, type VaultIndex } from "../src/sync";
import { fakeApp, installRelay, sha256 } from "./fakes";

const settings = {
  token: "tok-a",
  relayUrl: "https://relay.example",
  syncIntervalSeconds: 180,
  excludedFolders: [],
  scopedFolders: [],
  enabled: true,
  largeSyncThreshold: 0,
} as any;

const EMPTY: VaultIndex = { version: 1, files: {}, lastUpdated: new Date(0).toISOString() };

function engine(app: any, lastKnown: VaultIndex = EMPTY) {
  let saved = lastKnown;
  const e = new SyncEngine(app, settings, () => {}, async () => saved, async (i) => void (saved = i));
  return { e, saved: () => saved };
}

async function historyOf(files: Record<string, string>): Promise<VaultIndex> {
  const out: VaultIndex = { version: 1, files: {}, lastUpdated: "2026-11-01T00:00:00.000Z" };
  for (const [p, c] of Object.entries(files)) out.files[p] = { hash: await sha256(c), modified: "", size: c.length } as any;
  return out;
}

describe("pure rules", () => {
  it("binds history to relay + token, not the raw token", async () => {
    const a = await historyBinding("https://relay.example/", "tok-a");
    expect(a).toBe(await historyBinding("https://relay.example", " tok-a "));
    expect(a).not.toBe(await historyBinding("https://relay.example", "tok-b"));
    expect(a).not.toContain("tok-a");
  });

  it("trusts pre-0.10 history once, then requires a match", () => {
    expect(historyStillValid(undefined, "x")).toBe(true);
    expect(historyStillValid("x", "x")).toBe(true);
    expect(historyStillValid("x", "y")).toBe(false);
  });

  it("checks only a first sync into a non-empty cloud", () => {
    expect(needsFirstSyncCheck({}, { a: 1 })).toBe(true);
    expect(needsFirstSyncCheck({}, {})).toBe(false);
    expect(needsFirstSyncCheck({ a: 1 }, { a: 1 })).toBe(false);
  });

  it("summarises the cloud vault so it can be recognised", () => {
    const info = describeFirstSync(
      {
        "Work/a.md": { modified: "2026-03-01T00:00:00Z" },
        "Work/b.md": { modified: "2026-05-02T00:00:00Z" },
        "Recipes/c.md": { modified: "2026-01-01T00:00:00Z" },
        "_config/x.md": { modified: "2026-01-01T00:00:00Z" },
        "Home.md": { modified: "bad" },
      },
      7
    );
    expect(info).toEqual({ remoteFiles: 5, localFiles: 7, lastChanged: "2026-05-02T00:00:00Z", topFolders: ["Work", "Recipes"] });
  });
});

describe("first sync into a cloud vault that has files", () => {
  it("applies nothing without confirmation (background sync)", async () => {
    const relay = installRelay({ "Johns/notes.md": "john's note", "Home.md": "john's home" });
    const { app, store } = fakeApp({ "Home.md": "starter home", "Welcome.md": "hi" });
    const { e, saved } = engine(app);
    const r = await e.sync();
    expect(r.aborted).toBe(true);
    expect(r.firstSyncBlocked).toMatchObject({ remoteFiles: 2, localFiles: 2 });
    expect(relay.puts).toEqual([]);
    expect(relay.files.get("Home.md")).toBe("john's home");
    expect(store.get("Home.md")).toBe("starter home");
    expect(store.has("Johns/notes.md")).toBe(false);
    expect(saved()).toBe(EMPTY);
  });

  it("applies nothing when the person says it's the wrong token", async () => {
    const relay = installRelay({ "Home.md": "john's home" });
    const { app } = fakeApp({ "Welcome.md": "hi" });
    const r = await engine(app).e.sync({ confirmFirstSync: async () => false });
    expect(r.aborted).toBe(true);
    expect(relay.puts).toEqual([]);
  });

  it("combines without deleting anything once confirmed", async () => {
    const relay = installRelay({ "Johns/notes.md": "john's note", "Home.md": "john's home" });
    const { app, store, trashed } = fakeApp({ "Home.md": "starter home", "Welcome.md": "hi" });
    const seen: unknown[] = [];
    const r = await engine(app).e.sync({ confirmFirstSync: async (info) => (seen.push(info), true) });
    expect(seen).toHaveLength(1);
    expect(r.aborted).toBe(false);
    expect(r.deletedLocal + r.deletedRemote).toBe(0);
    expect(trashed).toEqual([]);
    expect(relay.deletes).toEqual([]);
    expect(store.get("Johns/notes.md")).toBe("john's note"); // pulled
    expect(relay.files.get("Welcome.md")).toBe("hi"); // pushed
    expect(store.get("Home.md")).toBe("john's home"); // conflict: cloud wins...
    expect(store.get("Home.md.conflict.md")).toBe("starter home"); // ...local kept
  });

  it("doesn't ask when the cloud vault is empty (a brand-new person)", async () => {
    const relay = installRelay({});
    const { app } = fakeApp({ "Welcome.md": "hi" });
    let asked = false;
    const r = await engine(app).e.sync({ confirmFirstSync: async () => (asked = true) });
    expect(asked).toBe(false);
    expect(r.pushed).toBe(1);
    expect(relay.files.get("Welcome.md")).toBe("hi");
  });

  it("doesn't ask on a normal sync with history", async () => {
    installRelay({ "a.md": "same" });
    const { app } = fakeApp({ "a.md": "same" });
    let asked = false;
    const r = await engine(app, await historyOf({ "a.md": "same" })).e.sync({ confirmFirstSync: async () => (asked = true) });
    expect(asked).toBe(false);
    expect(r.aborted).toBe(false);
  });
});

describe("why history must follow the token", () => {
  it("stale history from another vault would delete local files (the bug 0.10 prevents)", async () => {
    // Old vault's history says these were synced; the new token's cloud doesn't have them.
    installRelay({ "other.md": "x" });
    const { app, trashed } = fakeApp({ "mine.md": "keep me" });
    const r = await engine(app, await historyOf({ "mine.md": "keep me" })).e.sync();
    expect(trashed).toEqual(["mine.md"]);
    expect(r.deletedLocal).toBe(1);
  });

  it("with history cleared (as main.ts does on a token change) it asks instead", async () => {
    installRelay({ "other.md": "x" });
    const { app, trashed } = fakeApp({ "mine.md": "keep me" });
    const r = await engine(app, EMPTY).e.sync();
    expect(r.firstSyncBlocked).toBeTruthy();
    expect(trashed).toEqual([]);
  });
});

describe("initial upload", () => {
  it("refuses when the cloud vault already has files", async () => {
    const relay = installRelay({ "Home.md": "john's home" });
    const { app } = fakeApp({ "Home.md": "starter home" });
    await expect(engine(app).e.initialUpload()).rejects.toThrow(/already has 1 files/);
    expect(relay.puts).toEqual([]);
    expect(relay.files.get("Home.md")).toBe("john's home");
  });

  it("uploads to an empty cloud vault, create-only", async () => {
    const relay = installRelay({});
    const { app } = fakeApp({ "a.md": "1", "b.md": "2" });
    const { e, saved } = engine(app);
    const r = await e.initialUpload();
    expect(r.pushed).toBe(2);
    expect(relay.puts.every((p) => p.ifNoneMatch === "*")).toBe(true);
    expect(Object.keys(saved().files).sort()).toEqual(["a.md", "b.md"]);
  });
});

/**
 * A sync never overwrites or deletes a note the person is working on
 * (release 0.10.0). Engine-level: plan, then things change, then apply.
 */
import { describe, expect, it } from "vitest";
import { SyncEngine, type VaultIndex } from "../src/sync";
import { fakeApp, installRelay, sha256 } from "./fakes";

const settings = {
  token: "tok-a",
  relayUrl: "https://relay.example",
  excludedFolders: [],
  scopedFolders: [],
  enabled: true,
  largeSyncThreshold: 0,
} as any;

async function setup(opts: {
  local: Record<string, string>;
  remote: Record<string, string>;
  history: Record<string, string>;
}) {
  const relay = installRelay(opts.remote);
  const fake = fakeApp(opts.local);
  const inUse = new Set<string>();
  // "other.md" keeps history and cloud non-empty, so this is never a first sync.
  let known: VaultIndex = { version: 1, files: {}, lastUpdated: "" };
  for (const [p, c] of Object.entries(opts.history)) known.files[p] = { hash: await sha256(c), modified: "", size: c.length } as any;
  const engine = new SyncEngine(
    fake.app,
    settings,
    () => {},
    async () => known,
    async (i) => void (known = i),
    (p) => inUse.has(p)
  );
  return { relay, ...fake, inUse, sync: () => engine.sync(), known: () => known };
}

describe("a note being typed in", () => {
  it("isn't overwritten by a cloud change, and gets it once typing stops", async () => {
    const t = await setup({ local: { "a.md": "v1" }, remote: { "a.md": "v2" }, history: { "a.md": "v1" } });
    t.inUse.add("a.md");
    expect(await t.sync()).toMatchObject({ held: 1, pulled: 0, errors: [] });
    expect(t.store.get("a.md")).toBe("v1");

    t.inUse.clear();
    expect(await t.sync()).toMatchObject({ held: 0, pulled: 1 });
    expect(t.store.get("a.md")).toBe("v2");
  });

  it("isn't replaced in a conflict, and no conflict file appears", async () => {
    const t = await setup({ local: { "a.md": "mine" }, remote: { "a.md": "theirs" }, history: { "a.md": "v1" } });
    t.inUse.add("a.md");
    expect(await t.sync()).toMatchObject({ held: 1, conflicts: 0 });
    expect([...t.store]).toEqual([["a.md", "mine"]]);
    expect(t.relay.files.get("a.md")).toBe("theirs"); // the cloud's isn't lost either

    t.inUse.clear();
    expect(await t.sync()).toMatchObject({ held: 0, conflicts: 1 });
    expect(t.store.get("a.md")).toBe("theirs");
    expect(t.store.get("a.md.conflict.md")).toBe("mine");
  });

  it("isn't deleted when the cloud deletes it", async () => {
    const t = await setup({ local: { "a.md": "v1", "other.md": "o" }, remote: { "other.md": "o" }, history: { "a.md": "v1", "other.md": "o" } });
    t.inUse.add("a.md");
    expect(await t.sync()).toMatchObject({ held: 1, deletedLocal: 0 });
    expect(t.store.has("a.md")).toBe(true);

    t.inUse.clear();
    expect(await t.sync()).toMatchObject({ held: 0, deletedLocal: 1 });
  });

  it("isn't replaced when Claude writes it mid-push", async () => {
    const t = await setup({ local: { "a.md": "v1 and more" }, remote: { "a.md": "v1" }, history: { "a.md": "v1" } });
    t.inUse.add("a.md");
    t.relay.before = (method) => void (method === "PUT" && t.relay.files.set("a.md", "claude's"));
    expect(await t.sync()).toMatchObject({ held: 1, pushed: 0, conflicts: 0 });
    expect(t.store.get("a.md")).toBe("v1 and more");
    expect(t.relay.files.get("a.md")).toBe("claude's");
  });

  it("is still pushed", async () => {
    const t = await setup({ local: { "a.md": "v2" }, remote: { "a.md": "v1" }, history: { "a.md": "v1" } });
    t.inUse.add("a.md");
    expect(await t.sync()).toMatchObject({ held: 0, pushed: 1 });
    expect(t.relay.files.get("a.md")).toBe("v2");
  });

  it("doesn't hold up other notes", async () => {
    const t = await setup({
      local: { "a.md": "v1", "b.md": "v1" },
      remote: { "a.md": "v2", "b.md": "v2" },
      history: { "a.md": "v1", "b.md": "v1" },
    });
    t.inUse.add("a.md");
    expect(await t.sync()).toMatchObject({ held: 1, pulled: 1 });
    expect(t.store.get("b.md")).toBe("v2");
  });
});

describe("a second conflict on the same note", () => {
  it("keeps the first conflict copy and adds a numbered one", async () => {
    const t = await setup({
      local: { "a.md": "mine again", "a.md.conflict.md": "mine first" },
      remote: { "a.md": "theirs", "a.md.conflict.md": "mine first" },
      history: { "a.md": "v1", "a.md.conflict.md": "mine first" },
    });
    expect(await t.sync()).toMatchObject({ conflicts: 1, errors: [] });
    expect(t.store.get("a.md")).toBe("theirs");
    expect(t.store.get("a.md.conflict.md")).toBe("mine first");
    expect(t.store.get("a.md.2.conflict.md")).toBe("mine again");
  });

  it("keeps counting up", async () => {
    const t = await setup({
      local: { "a.md": "third", "a.md.conflict.md": "first", "a.md.2.conflict.md": "second" },
      remote: { "a.md": "theirs" },
      history: { "a.md": "v1" },
    });
    expect(await t.sync()).toMatchObject({ conflicts: 1 });
    expect(t.store.get("a.md.conflict.md")).toBe("first");
    expect(t.store.get("a.md.2.conflict.md")).toBe("second");
    expect(t.store.get("a.md.3.conflict.md")).toBe("third");
  });

  it("doesn't save the same text twice", async () => {
    const t = await setup({
      local: { "a.md": "mine", "a.md.conflict.md": "mine" },
      remote: { "a.md": "theirs" },
      history: { "a.md": "v1" },
    });
    expect(await t.sync()).toMatchObject({ conflicts: 1 });
    expect(t.store.get("a.md")).toBe("theirs");
    expect(t.store.has("a.md.2.conflict.md")).toBe(false);
  });

  it("isn't blocked by typing in an older conflict copy", async () => {
    const t = await setup({
      local: { "a.md": "mine again", "a.md.conflict.md": "mine first, being merged" },
      remote: { "a.md": "theirs" },
      history: { "a.md": "v1" },
    });
    t.inUse.add("a.md.conflict.md");
    expect(await t.sync()).toMatchObject({ conflicts: 1 });
    expect(t.store.get("a.md.conflict.md")).toBe("mine first, being merged");
    expect(t.store.get("a.md.2.conflict.md")).toBe("mine again");
  });
});

describe("a note that changes while the sync runs", () => {
  it("keeps the new text when a pull was planned (was lost with no conflict file)", async () => {
    const t = await setup({ local: { "a.md": "v1" }, remote: { "a.md": "v2" }, history: { "a.md": "v1" } });
    t.relay.before = () => void t.store.set("a.md", "v1 plus typing");
    expect(await t.sync()).toMatchObject({ held: 1, pulled: 0 });
    expect(t.store.get("a.md")).toBe("v1 plus typing");

    t.relay.before = undefined;
    expect(await t.sync()).toMatchObject({ conflicts: 1 }); // now a visible conflict
    expect(t.store.get("a.md.conflict.md")).toBe("v1 plus typing");
  });

  it("saves the newest text when a conflict was planned", async () => {
    const t = await setup({ local: { "a.md": "mine" }, remote: { "a.md": "theirs" }, history: { "a.md": "v1" } });
    t.relay.before = () => void t.store.set("a.md", "mine plus typing");
    expect(await t.sync()).toMatchObject({ conflicts: 1 });
    expect(t.store.get("a.md.conflict.md")).toBe("mine plus typing");
  });

  it("isn't overwritten if it changes at the moment of writing", async () => {
    const t = await setup({ local: { "a.md": "v1" }, remote: { "a.md": "v2" }, history: { "a.md": "v1" } });
    const real = t.app.vault.process;
    t.app.vault.process = async (f: any, fn: any) => {
      t.store.set("a.md", "v1 last-moment");
      return real(f, fn);
    };
    expect(await t.sync()).toMatchObject({ held: 1, pulled: 0 });
    expect(t.store.get("a.md")).toBe("v1 last-moment");
  });

  it("isn't overwritten if it's created where a new cloud note was going", async () => {
    const t = await setup({ local: { "other.md": "o" }, remote: { "other.md": "o", "new.md": "cloud" }, history: { "other.md": "o" } });
    t.relay.before = () => void t.store.set("new.md", "mine");
    expect(await t.sync()).toMatchObject({ held: 1, pulled: 0 });
    expect(t.store.get("new.md")).toBe("mine");
  });
});

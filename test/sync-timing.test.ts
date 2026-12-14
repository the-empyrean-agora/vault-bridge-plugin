/** When the plugin syncs: the interval, the delay after editing, and retries. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Notice, TFile } from "obsidian";
import VaultBridgePlugin from "../src/main";
import { fakeApp, installRelay, sha256 } from "./fakes";

let plugin: any;
let relay: ReturnType<typeof installRelay>;

async function start(settings: Record<string, unknown> = {}) {
  relay = installRelay({ "a.md": "v1" });
  const fake = fakeApp({ "a.md": "v1" });
  const handlers: Record<string, (...args: any[]) => void> = {};
  const on = (name: string, fn: any) => void (handlers[name] = fn);
  Object.assign(fake.app.vault, { on });
  fake.app.workspace = { on, onLayoutReady() {} };
  plugin = new (VaultBridgePlugin as any)(fake.app, {
    settings: { token: "t", relayUrl: "https://relay.example", syncIntervalSeconds: 6000, excludedFolders: [], ...settings },
    lastKnownIndex: { version: 1, files: { "a.md": { hash: await sha256("v1") } }, lastUpdated: "" },
  });
  await plugin.onload();
  return {
    ...fake,
    type: () => handlers["editor-change"]({}, { file: { path: "a.md" } }),
    save: () => handlers["modify"](new TFile("a.md", { mtime: 0, size: 1 })),
    rename: (from: string, to: string) => handlers["rename"](new TFile(to, { mtime: 0, size: 1 }), from),
  };
}
// A sync does real async work (hashing), so let it finish after the fake clock moves.
const settle = async () => {
  do await new Promise((r) => setImmediate(r));
  while (plugin.syncInProgress);
  await new Promise((r) => setImmediate(r));
};
const wait = async (seconds: number) => {
  await vi.advanceTimersByTimeAsync(seconds * 1000);
  await settle();
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  vi.stubGlobal("window", globalThis);
  Notice.shown.length = 0;
});
afterEach(() => {
  plugin?.onunload();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("sync after editing", () => {
  it("waits the chosen delay, restarting with each edit", async () => {
    const t = await start({ editSyncDelaySeconds: 30 });
    t.save();
    await wait(20);
    t.save();
    await wait(20);
    expect(relay.indexFetches).toBe(0);
    await wait(11);
    expect(relay.indexFetches).toBe(1);
  });

  it("defaults to 5 seconds for settings saved by an older version", async () => {
    const t = await start();
    t.save();
    await wait(4);
    expect(relay.indexFetches).toBe(0);
    await wait(2);
    expect(relay.indexFetches).toBe(1);
  });

  it("at 0, leaves it to the interval", async () => {
    const t = await start({ editSyncDelaySeconds: 0 });
    t.save();
    await wait(5990);
    expect(relay.indexFetches).toBe(0);
    await wait(20);
    expect(relay.indexFetches).toBe(1);
  });

  it("does nothing, quietly, if sync is turned off during the wait", async () => {
    const t = await start();
    t.save();
    plugin.settings.enabled = false;
    await wait(10);
    expect(relay.indexFetches).toBe(0);
    expect(Notice.shown).toEqual([]);
  });

  it("stops when the plugin unloads", async () => {
    const t = await start();
    t.save();
    plugin.onunload();
    await wait(10);
    expect(relay.indexFetches).toBe(0);
  });
});

describe("a note left alone while typing", () => {
  it("is updated about a minute after typing stops, not a whole interval later", async () => {
    const t = await start();
    relay.files.set("a.md", "claude's");
    t.type();
    t.save();
    await wait(6);
    expect(relay.indexFetches).toBe(1);
    expect(t.store.get("a.md")).toBe("v1");
    await wait(62);
    expect(t.store.get("a.md")).toBe("claude's");
  });

  it("stays protected for as long as typing goes on", async () => {
    const t = await start();
    relay.files.set("a.md", "claude's");
    for (let i = 0; i < 20; i++) {
      t.type();
      t.save();
      await wait(12);
    }
    expect(relay.indexFetches).toBeGreaterThan(10);
    expect(t.store.get("a.md")).toBe("v1");
  });

  it("stays protected through a rename", async () => {
    const t = await start();
    t.type();
    t.rename("a.md", "b.md");
    expect(plugin.noteActivity.inUse("b.md")).toBe(true);
    expect(plugin.noteActivity.inUse("a.md")).toBe(false);
  });

  it("doesn't retry after unload", async () => {
    const t = await start();
    relay.files.set("a.md", "claude's");
    t.type();
    t.save();
    await wait(6);
    plugin.onunload();
    await wait(120);
    expect(relay.indexFetches).toBe(1);
  });
});

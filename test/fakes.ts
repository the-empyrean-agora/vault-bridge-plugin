/** A fake vault (Obsidian App) and an in-memory relay for driving SyncEngine. */
import { TFile, setRequestHandler } from "obsidian";

export async function sha256(content: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(content));
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, "0")).join("");
}

export function fakeApp(files: Record<string, string>) {
  const store = new Map(Object.entries(files));
  const trashed: string[] = [];
  const file = (path: string) => new TFile(path, { mtime: Date.parse("2026-12-01"), size: store.get(path)!.length });
  const app = {
    vault: {
      getFiles: () => [...store.keys()].map(file),
      read: async (f: TFile) => store.get(f.path)!,
      getAbstractFileByPath: (p: string) => (store.has(p) ? file(p) : null),
      createFolder: async () => {},
      modify: async (f: TFile, c: string) => void store.set(f.path, c),
      process: async (f: TFile, fn: (c: string) => string) => {
        const next = fn(store.get(f.path)!);
        store.set(f.path, next);
        return next;
      },
      create: async (p: string, c: string) => void store.set(p, c),
      trash: async (f: TFile) => {
        trashed.push(f.path);
        store.delete(f.path);
      },
    },
  };
  return { app: app as any, store, trashed };
}

export interface FakeRelay {
  files: Map<string, string>;
  puts: { path: string; ifNoneMatch?: string }[];
  deletes: string[];
  indexFetches: number;
  /** Runs just before the relay answers: a test's chance to change things mid-sync. */
  before?: (method: string, path: string) => void;
}

/** In-memory relay honouring If-None-Match: * and If-Match like the real one. */
export function installRelay(initial: Record<string, string>): FakeRelay {
  const relay: FakeRelay = { files: new Map(Object.entries(initial)), puts: [], deletes: [], indexFetches: 0 };
  setRequestHandler(async ({ url, method, headers = {}, body }) => {
    const u = new URL(url);
    const ok = (json: unknown, text = "") => ({ status: 200, json, text, headers: {} });
    if (u.pathname === "/sync/index") {
      relay.indexFetches++;
      const files: Record<string, unknown> = {};
      for (const [p, c] of relay.files) files[p] = { hash: await sha256(c), modified: "2026-11-30T10:00:00.000Z", size: c.length };
      return ok({ version: 1, files, lastUpdated: "2026-11-30T10:00:00.000Z" });
    }
    const path = decodeURI(u.pathname.replace("/sync/files/", ""));
    relay.before?.(method, path);
    if (method === "GET") return ok(null, relay.files.get(path) ?? "");
    if (method === "PUT") {
      relay.puts.push({ path, ifNoneMatch: headers["If-None-Match"] });
      if (headers["If-None-Match"] === "*" && relay.files.has(path)) return { status: 412, json: null, text: "", headers: {} };
      const base = headers["If-Match"];
      if (base && base !== (await sha256(relay.files.get(path) ?? ""))) return { status: 412, json: null, text: "", headers: {} };
      relay.files.set(path, body ?? "");
      return ok({ ok: true });
    }
    if (method === "DELETE") {
      relay.deletes.push(path);
      relay.files.delete(path);
      return ok({ ok: true });
    }
    throw new Error(`unexpected ${method} ${url}`);
  });
  return relay;
}

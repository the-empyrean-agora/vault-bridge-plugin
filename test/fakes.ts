/** A fake vault (Obsidian App) and an in-memory relay for driving SyncEngine. */
import { TFile, setRequestHandler } from "obsidian";

/** A file's content in the fakes: a string for text, bytes for anything else. */
export type Stored = string | Uint8Array;

const toBytes = (v: Stored | ArrayBuffer): Uint8Array =>
  typeof v === "string" ? new TextEncoder().encode(v) : v instanceof Uint8Array ? v : new Uint8Array(v);
const copy = (v: Uint8Array | ArrayBuffer): ArrayBuffer => toBytes(v).slice().buffer as ArrayBuffer;

export async function sha256(content: Stored): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", toBytes(content));
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** What reading these bytes as text gives: how Obsidian's `vault.read` treats a binary file. */
export function readAsText(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

export function fakeApp(files: Record<string, Stored>) {
  const store = new Map<string, Stored>(Object.entries(files));
  const trashed: string[] = [];
  /** Paths read with readBinary, in order: shows which files a sync opened. */
  const binaryReads: string[] = [];
  const mtimes = new Map<string, number>();
  let tick = 0;
  /** Give a file a new modified time, as any real write does. */
  const touch = (path: string) => void mtimes.set(path, Date.parse("2026-12-02") + ++tick * 1000);
  const file = (path: string) =>
    new TFile(path, { mtime: mtimes.get(path) ?? Date.parse("2026-12-01"), size: toBytes(store.get(path)!).length });
  const set = (path: string, content: Stored) => {
    store.set(path, content);
    touch(path);
  };
  const app = {
    vault: {
      getFiles: () => [...store.keys()].map(file),
      read: async (f: TFile) => {
        const v = store.get(f.path)!;
        return typeof v === "string" ? v : readAsText(v);
      },
      readBinary: async (f: TFile) => {
        binaryReads.push(f.path);
        return copy(toBytes(store.get(f.path)!));
      },
      getAbstractFileByPath: (p: string) => (store.has(p) ? file(p) : null),
      createFolder: async () => {},
      modify: async (f: TFile, c: string) => set(f.path, c),
      modifyBinary: async (f: TFile, c: ArrayBuffer) => set(f.path, toBytes(copy(c))),
      process: async (f: TFile, fn: (c: string) => string) => {
        const next = fn(store.get(f.path) as string);
        set(f.path, next);
        return next;
      },
      create: async (p: string, c: string) => set(p, c),
      createBinary: async (p: string, c: ArrayBuffer) => set(p, toBytes(copy(c))),
      trash: async (f: TFile) => {
        trashed.push(f.path);
        store.delete(f.path);
      },
    },
  };
  return { app: app as any, store, trashed, binaryReads, write: set };
}

export interface FakeRelay {
  files: Map<string, Stored>;
  puts: { path: string; ifNoneMatch?: string; contentType?: string }[];
  gets: string[];
  deletes: string[];
  indexFetches: number;
  /**
   * False makes this a relay from before binary sync: it doesn't announce
   * support, and it stores every upload as the text it decodes to.
   */
  binary: boolean;
  /** Runs just before the relay answers: a test's chance to change things mid-sync. */
  before?: (method: string, path: string) => void;
}

/** In-memory relay honouring If-None-Match: * and If-Match like the real one. */
export function installRelay(initial: Record<string, Stored>): FakeRelay {
  const relay: FakeRelay = {
    files: new Map(Object.entries(initial)),
    puts: [],
    gets: [],
    deletes: [],
    indexFetches: 0,
    binary: true,
  };
  setRequestHandler(async ({ url, method, headers = {}, body }) => {
    const u = new URL(url);
    const ok = (json: unknown, content: Stored = "") => ({
      status: 200,
      json,
      text: typeof content === "string" ? content : readAsText(content),
      arrayBuffer: copy(toBytes(content)),
      headers: {},
    });
    if (u.pathname === "/sync/index") {
      relay.indexFetches++;
      const files: Record<string, unknown> = {};
      for (const [p, c] of relay.files) {
        files[p] = { hash: await sha256(c), modified: "2026-11-30T10:00:00.000Z", size: toBytes(c).length };
      }
      return {
        ...ok({ version: 1, files, lastUpdated: "2026-11-30T10:00:00.000Z" }),
        headers: relay.binary ? { "x-vault-bridge-binary": "1" } : {},
      };
    }
    const path = decodeURI(u.pathname.replace("/sync/files/", ""));
    relay.before?.(method, path);
    if (method === "GET") {
      relay.gets.push(path);
      return ok(null, relay.files.get(path) ?? "");
    }
    if (method === "PUT") {
      relay.puts.push({ path, ifNoneMatch: headers["If-None-Match"], contentType: headers["Content-Type"] });
      if (headers["If-None-Match"] === "*" && relay.files.has(path)) return { status: 412, json: null, text: "", headers: {} };
      const base = headers["If-Match"];
      if (base && base !== (await sha256(relay.files.get(path) ?? ""))) return { status: 412, json: null, text: "", headers: {} };
      const sent: Stored = typeof body === "string" ? body : toBytes(copy(body ?? new ArrayBuffer(0)));
      relay.files.set(path, relay.binary || typeof sent === "string" ? sent : readAsText(sent));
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

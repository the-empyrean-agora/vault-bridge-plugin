/** Minimal stand-in for the parts of the Obsidian API the sync engine uses. */
export class TFile {
  constructor(
    public path: string,
    public stat: { mtime: number; size: number }
  ) {}
}
export class TFolder {
  constructor(public path: string) {}
}
export class Notice {
  static shown: string[] = [];
  constructor(message: string) {
    Notice.shown.push(message);
  }
}
export class Modal {}
export class Setting {}
export class PluginSettingTab {}
export class Plugin {
  saved: unknown;
  constructor(public app: any, public data: unknown) {}
  addStatusBarItem() {
    return { setText() {}, title: "" };
  }
  addSettingTab() {}
  addCommand() {}
  registerObsidianProtocolHandler() {}
  registerEvent() {}
  async loadData() {
    return this.data;
  }
  async saveData(d: unknown) {
    this.saved = d;
  }
}
export function debounce(fn: () => void, ms: number): () => void {
  let t: ReturnType<typeof setTimeout> | undefined;
  return () => {
    clearTimeout(t);
    t = setTimeout(fn, ms);
  };
}
export function normalizePath(p: string): string {
  return p.split("\\").join("/").replace(/\/+/g, "/").replace(/^\/|\/$/g, "");
}
type Req = { url: string; method: string; headers?: Record<string, string>; body?: string | ArrayBuffer };
type Resp = { status: number; text: string; json: unknown; headers: Record<string, string>; arrayBuffer?: ArrayBuffer };
let handler: (req: Req) => Promise<Resp> | Resp = () => {
  throw new Error("no relay handler installed");
};
export function setRequestHandler(h: typeof handler): void {
  handler = h;
}
export async function requestUrl(req: Req): Promise<Resp> {
  return handler(req);
}

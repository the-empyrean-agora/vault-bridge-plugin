/** Minimal stand-in for the parts of the Obsidian API the sync engine uses. */
export class TFile {
  constructor(
    public path: string,
    public stat: { mtime: number; size: number }
  ) {}
}
export function normalizePath(p: string): string {
  return p.split("\\").join("/").replace(/\/+/g, "/").replace(/^\/|\/$/g, "");
}
type Req = { url: string; method: string; headers?: Record<string, string>; body?: string };
type Resp = { status: number; text: string; json: unknown; headers: Record<string, string> };
let handler: (req: Req) => Promise<Resp> | Resp = () => {
  throw new Error("no relay handler installed");
};
export function setRequestHandler(h: typeof handler): void {
  handler = h;
}
export async function requestUrl(req: Req): Promise<Resp> {
  return handler(req);
}

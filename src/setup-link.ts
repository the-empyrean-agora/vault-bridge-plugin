/**
 * Setup links: obsidian://vault-bridge-setup?relay=<origin>&code=<code>
 *
 * Opened from the relay's /setup/<code> page. The plugin asks the person to
 * confirm (showing the relay's host), then swaps the single-use code for the
 * token at <relay>/setup/redeem and saves relay URL + token. The token never
 * travels in the link.
 *
 * Why the confirmation matters: anyone can craft such a link. A link pointing
 * at someone else's relay would hand this vault to a stranger's cloud on the
 * next sync, so the host is shown and nothing happens without "Connect".
 */

import { requestUrl } from "obsidian";

export const SETUP_ACTION = "vault-bridge-setup";
const CODE_RE = /^[A-Za-z0-9_-]{22,64}$/;

export interface SetupParams {
  relayUrl: string;
  host: string;
  code: string;
}

/** Validate link parameters. Relay must be https (http only for localhost). */
export function parseSetupParams(params: Record<string, string | undefined>): SetupParams | { error: string } {
  const code = params.code ?? "";
  if (!CODE_RE.test(code)) return { error: "This setup link is incomplete. Ask for a new one." };
  let url: URL;
  try {
    url = new URL(params.relay ?? "");
  } catch {
    return { error: "This setup link is incomplete. Ask for a new one." };
  }
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !(local && url.protocol === "http:")) {
    return { error: "This setup link doesn't point at a secure (https) address, so it was ignored." };
  }
  if (url.username || url.password) {
    return { error: "This setup link looks wrong, so it was ignored." };
  }
  return { relayUrl: url.origin, host: url.host, code };
}

/**
 * Setup codes: the same relay + code as a setup link, packed into one run of
 * lowercase letters and digits ("vb" + base36). Sent by email in place of a
 * link: mail apps don't turn it into a link, so there's no web page for a
 * browser to flag, and it survives a phone capitalising it. The relay is
 * stored as its host (https implied), or the full origin for http://localhost.
 */
const SETUP_CODE_PREFIX = "vb";

export function encodeSetupCode(relayUrl: string, code: string): string {
  const url = new URL(relayUrl);
  const where = url.protocol === "https:" ? url.host : url.origin;
  const bytes = [1, ...new TextEncoder().encode(`${where} ${code}`)]; // leading 1 keeps leading zeros
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  return SETUP_CODE_PREFIX + n.toString(36);
}

export function decodeSetupCode(text: string): { relay: string; code: string } | null {
  const s = text.replace(/\s+/g, "").toLowerCase();
  if (!s.startsWith(SETUP_CODE_PREFIX) || !/^[0-9a-z]+$/.test(s) || s.length > 400) return null;
  let n = 0n;
  for (const ch of s.slice(SETUP_CODE_PREFIX.length)) n = n * 36n + BigInt(parseInt(ch, 36));
  const bytes: number[] = [];
  while (n > 0n) {
    bytes.unshift(Number(n & 255n));
    n >>= 8n;
  }
  if (bytes[0] !== 1) return null;
  let decoded: string;
  try {
    decoded = new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array(bytes.slice(1)));
  } catch {
    return null;
  }
  const space = decoded.indexOf(" ");
  if (space < 1) return null;
  const where = decoded.slice(0, space);
  return { relay: where.startsWith("http://") ? where : `https://${where}`, code: decoded.slice(space + 1) };
}

/**
 * What someone pasted into settings: a setup code, the https setup link, or
 * the obsidian:// link. Same checks as a tapped link.
 */
export function parsePastedSetup(text: string): SetupParams | { error: string } {
  const trimmed = text.trim();
  if (!trimmed) return { error: "Paste the setup code you were sent first." };

  const fromCode = decodeSetupCode(trimmed);
  if (fromCode) return parseSetupParams(fromCode);

  let url: URL | null = null;
  try {
    url = new URL(trimmed);
  } catch {
    // not a link
  }
  if (url?.protocol === "obsidian:") {
    return parseSetupParams(Object.fromEntries(url.searchParams));
  }
  const page = url?.pathname.match(/^\/setup\/([^/]+)\/?$/);
  if (url && page) {
    return parseSetupParams({ relay: url.origin, code: page[1] });
  }
  return { error: "That doesn't look like a setup code. Copy the whole code from the message and try again." };
}

export type SetupSituation = "new" | "replace-same-relay" | "replace-other-relay";

/** How the link relates to what this vault is connected to now. */
export function setupSituation(current: { relayUrl: string; token: string }, relayUrl: string): SetupSituation {
  if (!current.token) return "new";
  let currentOrigin = "";
  try {
    currentOrigin = new URL(current.relayUrl).origin;
  } catch {
    // unset or invalid relay URL: treat as another relay
  }
  return currentOrigin === relayUrl ? "replace-same-relay" : "replace-other-relay";
}

export type RedeemOutcome = { ok: true; token: string; label: string } | { ok: false; message: string };

/** Swap the code for the token. The relay deletes the code, so this works once. */
export async function redeemSetupCode(relayUrl: string, code: string): Promise<RedeemOutcome> {
  let resp;
  try {
    resp = await requestUrl({
      url: `${relayUrl}/setup/redeem`,
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code }),
      throw: false,
    });
  } catch {
    return { ok: false, message: "Couldn't reach Vault Bridge. Check your internet connection and try again." };
  }
  let body: { token?: unknown; label?: unknown; message?: unknown } = {};
  try {
    body = resp.json ?? {};
  } catch {
    // non-JSON reply
  }
  if (resp.status === 200 && typeof body.token === "string" && body.token) {
    return { ok: true, token: body.token, label: typeof body.label === "string" ? body.label : "" };
  }
  return {
    ok: false,
    message: typeof body.message === "string" ? body.message : `Setup failed (error ${resp.status}). Ask for a new setup code.`,
  };
}

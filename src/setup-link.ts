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
    return { ok: false, message: "Couldn't reach Vault Bridge. Check your internet connection and tap the link again." };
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
    message: typeof body.message === "string" ? body.message : `Setup failed (error ${resp.status}). Ask for a new link.`,
  };
}

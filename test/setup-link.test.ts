/** Setup links: only well-formed https links are accepted, and the code is swapped once. */
import { describe, expect, it } from "vitest";
import { setRequestHandler } from "obsidian";
import {
  decodeSetupCode,
  encodeSetupCode,
  parsePastedSetup,
  parseSetupParams,
  redeemSetupCode,
  setupSituation,
} from "../src/setup-link";

const CODE = "AbCdEfGhIjKlMnOpQrStUvWxYz012345";
const RELAY = "https://vault-bridge.the-empyrean.com";

describe("parseSetupParams", () => {
  it("accepts an https relay and normalises it to its origin", () => {
    expect(parseSetupParams({ relay: `${RELAY}/setup/x?y=1`, code: CODE })).toEqual({
      relayUrl: RELAY,
      host: "vault-bridge.the-empyrean.com",
      code: CODE,
    });
  });

  it("allows http only for localhost", () => {
    expect(parseSetupParams({ relay: "http://localhost:8787", code: CODE })).toMatchObject({ relayUrl: "http://localhost:8787" });
    expect(parseSetupParams({ relay: "http://evil.example", code: CODE })).toHaveProperty("error");
  });

  it("rejects missing or odd pieces", () => {
    for (const p of [
      { code: CODE },
      { relay: RELAY },
      { relay: RELAY, code: "short" },
      { relay: "javascript:alert(1)", code: CODE },
      { relay: "https://user:pw@evil.example", code: CODE },
      { relay: "not a url", code: CODE },
    ]) {
      expect(parseSetupParams(p)).toHaveProperty("error");
    }
  });
});

describe("setupSituation", () => {
  it("tells a new connection from a replacement", () => {
    expect(setupSituation({ relayUrl: "", token: "" }, RELAY)).toBe("new");
    expect(setupSituation({ relayUrl: `${RELAY}/`, token: "t" }, RELAY)).toBe("replace-same-relay");
    expect(setupSituation({ relayUrl: "https://other.example", token: "t" }, RELAY)).toBe("replace-other-relay");
    expect(setupSituation({ relayUrl: "", token: "t" }, RELAY)).toBe("replace-other-relay");
  });
});

describe("redeemSetupCode", () => {
  it("posts the code and returns the token", async () => {
    const seen: any[] = [];
    setRequestHandler((req) => {
      seen.push(req);
      return { status: 200, json: { token: "tok-mum", label: "mum-r2" }, text: "", headers: {} };
    });
    expect(await redeemSetupCode(RELAY, CODE)).toEqual({ ok: true, token: "tok-mum", label: "mum-r2" });
    expect(seen[0]).toMatchObject({ url: `${RELAY}/setup/redeem`, method: "POST", body: JSON.stringify({ code: CODE }) });
  });

  it("passes on the relay's plain-words message", async () => {
    setRequestHandler(() => ({
      status: 404,
      json: { error: "invalid_code", message: "This setup link has already been used or has expired. Ask for a new one." },
      text: "",
      headers: {},
    }));
    expect(await redeemSetupCode(RELAY, CODE)).toEqual({
      ok: false,
      message: "This setup link has already been used or has expired. Ask for a new one.",
    });
  });

  it("copes with no connection", async () => {
    setRequestHandler(() => {
      throw new Error("offline");
    });
    const r = await redeemSetupCode(RELAY, CODE);
    expect(r.ok).toBe(false);
  });
});

// Shared with the relay's tokens-cli test: both sides must agree on this.
const SAMPLE_SETUP_CODE =
  "vb16dv5q22ei69u86cfa3639ldg9wrh1ii54c4j96ufu9845u87y9x8h5tpkn4crg5por2y2k4xisl2lse5ue0ihfncoqq7u88l";

describe("setup codes", () => {
  it("packs relay + code into letters and digits, and back", () => {
    expect(encodeSetupCode(RELAY, CODE)).toBe(SAMPLE_SETUP_CODE);
    expect(decodeSetupCode(SAMPLE_SETUP_CODE)).toEqual({ relay: RELAY, code: CODE });
  });

  it("survives capitals, spaces and line breaks from a mail or phone app", () => {
    const mangled = ` ${SAMPLE_SETUP_CODE.slice(0, 40).toUpperCase()}\n${SAMPLE_SETUP_CODE.slice(40)} `;
    expect(decodeSetupCode(mangled)).toEqual({ relay: RELAY, code: CODE });
  });

  it("keeps http only for a localhost relay", () => {
    expect(decodeSetupCode(encodeSetupCode("http://localhost:8787", CODE))).toEqual({ relay: "http://localhost:8787", code: CODE });
  });

  it("rejects text that isn't a setup code", () => {
    for (const t of ["", "hello", "vb", "vb!!", SAMPLE_SETUP_CODE.slice(0, -1) + "-"]) {
      expect(decodeSetupCode(t)).toBeNull();
    }
  });
});

describe("parsePastedSetup", () => {
  const expected = { relayUrl: RELAY, host: "vault-bridge.the-empyrean.com", code: CODE };

  it("accepts a setup code, the https link, or the obsidian:// link", () => {
    expect(parsePastedSetup(SAMPLE_SETUP_CODE)).toEqual(expected);
    expect(parsePastedSetup(`  ${RELAY}/setup/${CODE}  `)).toEqual(expected);
    const obsidian = `obsidian://vault-bridge-setup?relay=${encodeURIComponent(RELAY)}&code=${CODE}`;
    expect(parsePastedSetup(obsidian)).toEqual(expected);
  });

  it("runs pasted codes through the same checks as a tapped link", () => {
    expect(parsePastedSetup(encodeSetupCode("http://evil.example", CODE))).toHaveProperty("error");
    expect(parsePastedSetup(encodeSetupCode(RELAY, "short"))).toHaveProperty("error");
    expect(parsePastedSetup(`http://evil.example/setup/${CODE}`)).toHaveProperty("error");
  });

  it("explains what to do with empty or unrelated text", () => {
    expect(parsePastedSetup("")).toHaveProperty("error");
    expect(parsePastedSetup("my password")).toHaveProperty("error");
    expect(parsePastedSetup(`${RELAY}/mcp`)).toHaveProperty("error");
  });
});

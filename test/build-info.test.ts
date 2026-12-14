/**
 * The version line on the settings screen. It reports what the running
 * main.js was built from, because files get swapped by hand when testing and
 * manifest.json can then say something else.
 */
import { describe, expect, it } from "vitest";
import { versionLine } from "../src/build-info";

describe("the version line in settings", () => {
  it("shows the version and when it was built", () => {
    const line = versionLine({ version: "0.10.0", built: new Date(2026, 11, 14, 21, 32).toISOString() }, "0.10.0");
    expect(line).toBe("Version 0.10.0, built 14/12/2026 21:32");
  });

  it("points out a manifest.json from a different version", () => {
    const line = versionLine({ version: "0.10.0", built: new Date(2026, 11, 14, 9, 5).toISOString() }, "0.9.0");
    expect(line).toBe(
      "Version 0.10.0, built 14/12/2026 09:05 (manifest.json says 0.9.0: the two files are from different versions)"
    );
  });

  it("falls back to the manifest when the build carries no stamp", () => {
    expect(versionLine({ version: "", built: "" }, "0.10.0")).toBe("Version 0.10.0");
  });
});

/**
 * What this main.js was built from. esbuild fills these in at build time
 * (see esbuild.config.mjs); under the test runner they are absent.
 */
declare const __VB_VERSION__: string | undefined;
declare const __VB_BUILT__: string | undefined;

export interface BuildInfo {
  /** manifest.json version at build time; "" when not stamped. */
  version: string;
  /** ISO time of the build; "" when not stamped. */
  built: string;
}

export const BUILD: BuildInfo = {
  version: typeof __VB_VERSION__ === "string" ? __VB_VERSION__ : "",
  built: typeof __VB_BUILT__ === "string" ? __VB_BUILT__ : "",
};

const two = (n: number): string => String(n).padStart(2, "0");

/**
 * The line shown at the top of the settings screen. The version comes from
 * the code that is running, not from manifest.json: when files are copied in
 * by hand the two can differ, and this says so.
 */
export function versionLine(build: BuildInfo, manifestVersion: string): string {
  if (!build.version) return `Version ${manifestVersion}`;
  let line = `Version ${build.version}`;
  const at = new Date(build.built);
  if (build.built && !Number.isNaN(at.getTime())) {
    line += `, built ${two(at.getDate())}/${two(at.getMonth() + 1)}/${at.getFullYear()} ${two(at.getHours())}:${two(at.getMinutes())}`;
  }
  if (manifestVersion && manifestVersion !== build.version) {
    line += ` (manifest.json says ${manifestVersion}: the two files are from different versions)`;
  }
  return line;
}

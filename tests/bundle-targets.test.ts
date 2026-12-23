// bundle-targets.test.ts — task 6.15. `tauri build` makes the installers this list names (those the
// host can build), so the list is PRD §4's packaging row (macOS `.dmg`, Linux `.AppImage` + `.deb`,
// Windows `.msi`) plus `app`, which ci.yml's tauri-build job reads from `bundle/macos/*.app`.
// Since task 6.21 also where each system's bundle keeps pandoc and typst (DECISIONS #075, #076).
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

describe("bundle targets", () => {
  const { bundle } = JSON.parse(
    readFileSync(join(root, "apps/desktop/src-tauri/tauri.conf.json"), "utf8"),
  ) as { bundle: { targets: string[] } };

  it("are PRD §4's installers plus app", () => {
    expect([...bundle.targets].sort()).toEqual(["app", "appimage", "deb", "dmg", "msi"]);
  });

  it("leave out rpm and nsis", () => {
    expect(bundle.targets).not.toContain("rpm");
    expect(bundle.targets).not.toContain("nsis");
  });
});

describe("the bundled pandoc and typst", () => {
  const folder = join(root, "apps/desktop/src-tauri");
  type Files = { files?: Record<string, string> };
  type Bundle = {
    externalBin?: string[];
    resources?: unknown;
    linux?: { deb?: Files; appimage?: Files };
  };
  const bundleOf = (file: string) =>
    (JSON.parse(readFileSync(join(folder, file), "utf8")) as { bundle: Bundle }).bundle;

  it("are externalBin on macOS and Windows, whose config is tauri.conf.json alone", () => {
    const { externalBin, resources } = bundleOf("tauri.conf.json");
    expect(externalBin).toEqual(["binaries/pandoc", "binaries/typst"]);
    expect(resources).toBeUndefined();
    const platformFiles = readdirSync(folder).filter((name) =>
      /^tauri\..+\.conf\.json$/.test(name),
    );
    expect(platformFiles).toEqual(["tauri.linux.conf.json"]);
  });

  // Tauri merges the file over tauri.conf.json by JSON Merge Patch: an array replaces an array.
  it("are neither externalBin nor resources on Linux", () => {
    const { externalBin, resources } = bundleOf("tauri.linux.conf.json");
    expect(externalBin).toEqual([]);
    expect(resources).toBeUndefined();
  });

  // The AppImage step does not read the .deb's list. linuxdeploy rewrites programs under usr/bin and
  // usr/lib, and not under usr/libexec.
  it.each(["deb", "appimage"] as const)("are in usr/libexec/essay-down in the .%s", (kind) => {
    expect(bundleOf("tauri.linux.conf.json").linux?.[kind]?.files).toEqual({
      "/usr/libexec/essay-down/pandoc": "tools/pandoc",
      "/usr/libexec/essay-down/typst": "tools/typst",
    });
  });
});

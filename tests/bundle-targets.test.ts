// bundle-targets.test.ts — task 6.15. `tauri build` makes the installers this list names (those the
// host can build), so the list is PRD §4's packaging row (macOS `.dmg`, Linux `.AppImage` + `.deb`,
// Windows `.msi`) plus `app`, which ci.yml's tauri-build job reads from `bundle/macos/*.app`.
import { readFileSync } from "node:fs";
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

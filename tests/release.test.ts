// release.test.ts — task 6.1. The scripts the release workflows run: installer names and checksums
// (scripts/installers.ts), the .dmg architecture check and the launch check (both run here against
// stand-ins for hdiutil, lipo and the app), and what the two workflows and INSTALL.md must hold.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { collect, releaseName, writeSums } from "../scripts/installers.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "essaydown-release-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function file(path: string, content = "x"): string {
  const full = join(dir, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
  return full;
}

describe("installer names", () => {
  it("hold no space and carry the app's version", () => {
    expect(releaseName("Essay Down_0.1.0-rc1_universal.dmg", "0.1.0-rc1")).toBe(
      "Essay-Down_0.1.0-rc1_universal.dmg",
    );
    expect(releaseName("Essay Down_0.1.0_x64_en-US.msi", "0.1.0-rc1")).toBe("Essay-Down_0.1.0-rc1_x64_en-US.msi");
    expect(releaseName("Essay Down_0.1.0_amd64.deb", "0.1.0")).toBe("Essay-Down_0.1.0_amd64.deb");
  });

  it("refuse another build's file", () => {
    expect(() => releaseName("Essay Down_0.1.0_amd64.deb", "0.1.0-rc1")).toThrow("not a build of version");
    expect(() => releaseName("Essay Down_0.1.0-rc1_amd64.deb", "0.1.0-rc2")).toThrow("not a build of version");
    expect(() => releaseName("Essay Down_0.0.9_x64_en-US.msi", "0.1.0-rc1")).toThrow("not a build of version");
    expect(() => releaseName("notes.txt", "0.1.0")).toThrow("not an installer name");
  });

  it("are given to the one installer of each kind", () => {
    file("bundle/appimage/Essay Down_0.1.0-rc1_amd64.AppImage");
    file("bundle/appimage/Essay Down.AppDir/inner.AppImage");
    file("bundle/deb/Essay Down_0.1.0-rc1_amd64.deb");
    expect(collect(join(dir, "bundle"), join(dir, "out"), ["appimage", "deb"], "0.1.0-rc1")).toEqual([
      "Essay-Down_0.1.0-rc1_amd64.AppImage",
      "Essay-Down_0.1.0-rc1_amd64.deb",
    ]);
    expect(readFileSync(join(dir, "out/Essay-Down_0.1.0-rc1_amd64.deb"), "utf8")).toBe("x");
  });

  it("need exactly one installer of a kind", () => {
    mkdirSync(join(dir, "bundle/dmg"), { recursive: true });
    const gather = () => collect(join(dir, "bundle"), join(dir, "out"), ["dmg"], "0.1.0");
    expect(gather).toThrow("found 0");
    file("bundle/dmg/Essay Down_0.1.0_universal.dmg");
    file("bundle/dmg/Essay Down_0.0.9_universal.dmg");
    expect(gather).toThrow("found 2");
  });
});

describe("SHA256SUMS.txt", () => {
  const sha = (text: string) => createHash("sha256").update(text).digest("hex");

  it("lists every file in the folder, and not itself on a second run", () => {
    file("b.msi", "two");
    file("a.dmg", "one");
    const expected = `${sha("one")}  a.dmg\n${sha("two")}  b.msi\n`;
    expect(writeSums(dir)).toBe(expected);
    expect(writeSums(dir)).toBe(expected);
    expect(readFileSync(join(dir, "SHA256SUMS.txt"), "utf8")).toBe(expected);
  });

  it("is not written for an empty folder", () => {
    expect(() => writeSums(dir)).toThrow("nothing to sum");
  });
});

// The two shell scripts run on macOS and Linux only.
describe.skipIf(process.platform === "win32")("release shell scripts", () => {
  function program(path: string, body: string): string {
    const full = file(path, `#!/usr/bin/env bash\n${body}\n`);
    chmodSync(full, 0o755);
    return full;
  }

  /** verify-dmg-arches.sh with `hdiutil attach` standing up an app of these programs and `lipo`
   * answering each with the architectures given. */
  function verify(programs: Record<string, string>): { status: number | null; stderr: string } {
    const make = Object.entries(programs)
      .map(([name, archs]) => `echo "${archs}" > "$mount/Essay Down.app/Contents/MacOS/${name}"`)
      .join("\n");
    program(
      "bin/hdiutil",
      `[ "$1" = attach ] || exit 0\nmount="\${@: -1}"\nmkdir -p "$mount/Essay Down.app/Contents/MacOS"\n${make}`,
    );
    // lipo's two wordings; the path holds an architecture name, which must not count.
    program(
      "bin/lipo",
      `a="$(cat "$2")"\ncase "$a" in *" "*) echo "Architectures in the fat file: $2/arm64 x86_64 are: $a " ;; *) echo "Non-fat file: $2/arm64 x86_64 is architecture: $a" ;; esac`,
    );
    return spawnSync("bash", [join(root, "scripts/verify-dmg-arches.sh"), "x.dmg"], {
      env: { ...process.env, PATH: `${join(dir, "bin")}:${process.env.PATH}`, TMPDIR: dir },
      encoding: "utf8",
    });
  }

  const both = "x86_64 arm64";

  it("passes an app whose three programs hold both architectures", () => {
    expect(verify({ desktop: both, pandoc: both, typst: both }).status).toBe(0);
  });

  it.each([
    ["desktop", "arm64"],
    ["desktop", "x86_64"],
    ["pandoc", "arm64"],
    ["typst", "x86_64"],
  ])("fails when %s holds only %s", (name, arch) => {
    const result = verify({ desktop: both, pandoc: both, typst: both, [name]: arch });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`missing ${arch === "arm64" ? "x86_64" : "arm64"}: ${name}`);
  });

  it.each(["pandoc", "typst"])("fails when the app holds no %s", (missing) => {
    const programs: Record<string, string> = { desktop: both, pandoc: both, typst: both };
    delete programs[missing];
    const result = verify(programs);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`missing from the app: ${missing}`);
  });

  it("fails when the app holds only its two sidecars", () => {
    expect(verify({ pandoc: both, typst: both }).status).toBe(1);
  });

  function launch(app: string) {
    return spawnSync(
      "bash",
      [join(root, "scripts/launch-smoke.sh"), join(dir, "marker"), "1.2.3", program("app", app)],
      { env: { ...process.env, LAUNCH_SECONDS: "3" }, encoding: "utf8" },
    );
  }

  it("passes a launch that writes the version to the marker, and stops the app", () => {
    const result = launch(`[ "$1" = --launch-marker ] && printf 1.2.3 > "$2"\nsleep 60`);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("launched and wrote its marker (1.2.3)");
  });

  it("fails a launch that writes no marker", () => {
    expect(launch("exit 0").status).toBe(1);
  });

  it("fails a launch whose marker names another version", () => {
    expect(launch(`printf 0.0.1 > "$2"`).status).toBe(1);
  });

  it("does not take a marker left by an earlier launch", () => {
    file("marker", "1.2.3");
    expect(launch("exit 0").status).toBe(1);
  });
});

describe("release workflows", () => {
  const candidate = read(".github/workflows/release-candidate.yml");
  const release = read(".github/workflows/release.yml");
  const build = read(".github/workflows/build-installers.yml");

  it("run on a ci ref and on a release tag, and only the second publishes", () => {
    expect(candidate).toMatch(/branches:\s+- 'ci\/\*\*'/);
    expect(release).toMatch(/tags:\s+- 'v\*'/);
    expect(release).toContain("gh release create");
    expect(candidate).not.toContain("gh release");
    expect(candidate).not.toContain("contents: write");
  });

  it("build with the same workflow", () => {
    const call = "uses: ./.github/workflows/build-installers.yml";
    expect(candidate).toContain(call);
    expect(release).toContain(call);
  });

  it("build the universal .dmg, and each Linux bundle in its own command of 540 seconds", () => {
    expect(build).toContain("tauri build --target universal-apple-darwin --bundles dmg");
    expect(build).toContain("run: timeout 540 pnpm tauri build --bundles deb\n");
    expect(build).toContain("run: timeout 540 pnpm tauri build --bundles appimage\n");
  });

  it("check the finished .dmg's architectures", () => {
    expect(candidate).toContain("bash scripts/verify-dmg-arches.sh dist/*.dmg");
    expect(release).toContain("bash scripts/verify-dmg-arches.sh dist/*.dmg");
  });

  it("upload the two artifacts the CI gate fetches", () => {
    expect(candidate).toContain("name: installers\n");
    expect(candidate).toContain("name: SHA256SUMS.txt\n");
  });
});

describe("docs/INSTALL.md", () => {
  const text = read("docs/INSTALL.md").replace(/\s+/g, " ");

  it("tells Windows testers to uninstall before a newer test build and before the release", () => {
    expect(text).toContain("uninstall an earlier test build before you install a newer one");
    expect(text).toContain("uninstall any test build before you install the 0.1.0 release");
  });

  it.each(["xattr -dr com.apple.quarantine", "SmartScreen", "sudo pacman -S fuse2"])("holds %s", (note) => {
    expect(text).toContain(note);
  });
});

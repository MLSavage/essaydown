// version.test.ts — task 6.1. Every version field of the workspace is the same release version, and
// the Windows installer's version (an `.msi` version holds only numbers, DECISIONS #074) is the
// number part of the app version. The next test build and the release change VERSION and the files.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
const json = (path: string) => JSON.parse(read(path)) as { version?: string };

const VERSION = "0.1.0-rc1";

/** The root manifest and the manifest of every workspace member (pnpm-workspace.yaml's folders). */
const manifests = [
  "package.json",
  ...["apps", "packages", "e2e"].flatMap((folder) =>
    readdirSync(join(root, folder))
      .map((name) => `${folder}/${name}/package.json`)
      .filter((path) => existsSync(join(root, path))),
  ),
];

const tauri = JSON.parse(read("apps/desktop/src-tauri/tauri.conf.json")) as {
  version: string;
  bundle: { windows: { wix: { version: string } } };
};

describe("version fields", () => {
  it.each(manifests)("%s", (path) => {
    expect(json(path).version).toBe(VERSION);
  });

  it("covers the app and a library manifest", () => {
    expect(manifests).toContain("apps/desktop/package.json");
    expect(manifests).toContain("packages/core/package.json");
  });

  it("tauri.conf.json", () => {
    expect(tauri.version).toBe(VERSION);
  });

  it("Cargo.toml and Cargo.lock", () => {
    const toml = read("apps/desktop/src-tauri/Cargo.toml");
    expect(/^version = "([^"]+)"$/m.exec(toml)?.[1]).toBe(VERSION);
    expect(/^name = "desktop"\r?\nversion = "([^"]+)"$/m.exec(read("Cargo.lock"))?.[1]).toBe(VERSION);
  });

  it("bundle.windows.wix.version is the number part of the app version", () => {
    const numbers = /^\d+\.\d+\.\d+/.exec(tauri.version)?.[0];
    expect(numbers).toBeDefined();
    expect(tauri.bundle.windows.wix.version).toBe(numbers);
  });
});

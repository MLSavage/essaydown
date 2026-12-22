#!/usr/bin/env node
// installers.ts — task 6.1. Gathers the installers `tauri build` wrote into one folder under the
// names a release publishes, and writes their SHA256SUMS.txt.
//
//   node scripts/installers.ts collect <bundle dir> <out dir> <kind>...   (dmg appimage deb msi)
//   node scripts/installers.ts sums <dir> [<sums file>]
//
// A published asset's name cannot hold a space (GitHub rewrites it, and SHA256SUMS.txt would name a
// file nobody downloads), and an `.msi` may be named after its numbers-only WiX version, which rc1,
// rc2 and the release share. So each name is rebuilt with `-` for spaces and the app's own version.
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isMainModule } from "./fetch-sidecars.ts";

const EXTENSIONS = { dmg: ".dmg", appimage: ".AppImage", deb: ".deb", msi: ".msi" } as const;
export type Kind = keyof typeof EXTENSIONS;

export const SUMS = "SHA256SUMS.txt";

/** `Essay Down_0.1.0_x64_en-US.msi` → `Essay-Down_0.1.0-rc1_x64_en-US.msi` for app version
 * `0.1.0-rc1`. A name carrying any other version is an earlier build's file and is refused. */
export function releaseName(fileName: string, version: string): string {
  const parts = /^(.+?)_(\d+\.\d+\.\d+[^_]*)_(.+)$/.exec(fileName);
  if (!parts) throw new Error(`not an installer name: ${fileName}`);
  const [, product, found, rest] = parts;
  const numbers = version.split("-")[0];
  if (found !== version && !(fileName.endsWith(EXTENSIONS.msi) && found === numbers)) {
    throw new Error(`${fileName} is not a build of version ${version}`);
  }
  return `${product.replaceAll(" ", "-")}_${version}_${rest}`;
}

/** Copies the one installer of each kind from `<bundleDir>/<kind>/` into `outDir`. */
export function collect(bundleDir: string, outDir: string, kinds: Kind[], version: string): string[] {
  if (kinds.length === 0) throw new Error("no installer kind named");
  mkdirSync(outDir, { recursive: true });
  return kinds.map((kind) => {
    const extension = EXTENSIONS[kind];
    if (extension === undefined) throw new Error(`unknown installer kind: ${kind}`);
    const dir = join(bundleDir, kind);
    const found = readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(extension))
      .map((entry) => entry.name);
    if (found.length !== 1) {
      throw new Error(`expected one ${extension} in ${dir}, found ${found.length}: ${found.join(", ")}`);
    }
    const name = releaseName(found[0], version);
    copyFileSync(join(dir, found[0]), join(outDir, name));
    return name;
  });
}

/** Writes `<hex>  <name>` lines (what `sha256sum -c` and `shasum -a 256 -c` read) for every file
 * in `dir` but the sums file itself. */
export function writeSums(dir: string, sumsFile: string = join(dir, SUMS)): string {
  const names = readdirSync(dir)
    .filter((name) => name !== basename(sumsFile))
    .sort();
  if (names.length === 0) throw new Error(`nothing to sum in ${dir}`);
  const text = names
    .map((name) => `${createHash("sha256").update(readFileSync(join(dir, name))).digest("hex")}  ${name}\n`)
    .join("");
  writeFileSync(sumsFile, text);
  return text;
}

function main(args: string[]): void {
  const [command, first, second, ...rest] = args;
  if (command === "collect" && first && second) {
    const conf = join(dirname(fileURLToPath(import.meta.url)), "../apps/desktop/src-tauri/tauri.conf.json");
    const { version } = JSON.parse(readFileSync(conf, "utf8")) as { version: string };
    for (const name of collect(first, second, rest as Kind[], version)) console.log(name);
  } else if (command === "sums" && first) {
    process.stdout.write(writeSums(first, second));
  } else {
    throw new Error("usage: installers.ts collect <bundle dir> <out dir> <kind>... | sums <dir> [<sums file>]");
  }
}

if (isMainModule(import.meta.url, process.argv[1])) {
  try {
    main(process.argv.slice(2));
  } catch (err) {
    console.error(`installers: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

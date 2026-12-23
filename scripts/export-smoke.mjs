#!/usr/bin/env node
// export-smoke.mjs <new folder> <command>... — task 6.21. Puts a small essay (an accented title, one
// image) in the folder, runs the command (an installed build) with `--export-check <folder>` added,
// waits for the app's export-check.txt, prints it, stops the app, and has pdftotext and pdfimages
// find the title, the text and the image in the PDF. EXPORT_SECONDS bounds the wait.
//
// The app's PATH holds neither pandoc nor typst, so an export that works used the app's own.
import { spawn, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const windows = process.platform === "win32";
const TOOLS = ["pandoc", "typst"].map((tool) => (windows ? `${tool}.exe` : tool));
const TITLE = "Élan à Zürich";
const BODY = "One sentence the reader must find.";
const ESSAY = `---\ntitle: ${TITLE}\n---\n\n${BODY}\n\n![A pen](pen.png)\n`;
const IMAGE = join(
  dirname(fileURLToPath(import.meta.url)),
  "../fixtures/markdown/assets/essay/pen-materials.png",
);

/** `path` without pandoc and typst. A folder that holds one is replaced by a folder of links to its
 * other files, because /usr/bin also holds what an AppImage's start script needs; on Windows, where
 * links need a privilege and nothing here is a script, it is left out. */
function pathWithoutTools(path, scratch) {
  return path
    .split(delimiter)
    .flatMap((folder, index) => {
      if (!folder || !TOOLS.some((tool) => existsSync(join(folder, tool))))
        return folder ? [folder] : [];
      if (windows) return [];
      const links = join(scratch, `path-${index}`);
      mkdirSync(links);
      for (const name of readdirSync(folder)) {
        if (!TOOLS.includes(name)) symlinkSync(join(resolve(folder), name), join(links, name));
      }
      return [links];
    })
    .join(delimiter);
}

function read(command, args) {
  const result = spawnSync(command, args, { encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`${command} failed: ${result.error?.message ?? result.stderr}`);
  }
  return result.stdout;
}

function checkPdf(pdf) {
  const text = read("pdftotext", ["-enc", "UTF-8", pdf, "-"]).normalize("NFC").replace(/\s+/g, " ");
  for (const expected of [TITLE, BODY]) {
    if (!text.includes(expected)) throw new Error(`the PDF does not hold "${expected}": ${text}`);
  }
  // Two header lines, then one line per image: page, number, type, … ("smask" is an image's mask).
  const rows = read("pdfimages", ["-list", pdf]).split("\n").slice(2);
  const images = rows.filter((row) => row.trim().split(/\s+/)[2] === "image").length;
  if (images !== 1) throw new Error(`expected 1 image in the PDF, found ${images}`);
}

function stop(app) {
  if (app.pid === undefined) return;
  if (windows) {
    spawnSync("taskkill", ["/T", "/F", "/PID", String(app.pid)]);
    return;
  }
  try {
    process.kill(-app.pid, "SIGKILL");
  } catch {
    // Already gone.
  }
}

async function main([folderArg, command, ...args]) {
  if (!command) throw new Error("usage: export-smoke.mjs <new folder> <command>...");
  const folder = resolve(folderArg);
  mkdirSync(folder);
  writeFileSync(join(folder, "essay.md"), ESSAY);
  copyFileSync(IMAGE, join(folder, "pen.png"));

  const scratch = mkdtempSync(join(tmpdir(), "essaydown-export-smoke-"));
  // Windows names the variable `Path`.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => name.toUpperCase() !== "PATH"),
  );
  env.PATH = pathWithoutTools(process.env.PATH ?? "", scratch);
  // `detached` gives the app its own process group, so what it starts can be stopped with it.
  const app = spawn(command, [...args, "--export-check", folder], {
    env,
    stdio: "inherit",
    detached: !windows,
  });
  let failure;
  app.on("error", (error) => (failure = error));
  const report = join(folder, "export-check.txt");
  const found = () => (existsSync(report) ? readFileSync(report, "utf8") : "");
  try {
    const seconds = Number(process.env.EXPORT_SECONDS ?? 120);
    for (const end = Date.now() + seconds * 1000; !found() && !failure && Date.now() < end;) {
      await new Promise((done) => setTimeout(done, 250));
    }
    if (failure) throw failure;
    if (!found()) throw new Error(`no export-check.txt after ${seconds} seconds`);
  } finally {
    stop(app);
    rmSync(scratch, { recursive: true, force: true });
  }
  console.log(`export-check.txt: ${found()}`);
  if (found() !== "ok") throw new Error("the app could not export");
  checkPdf(join(folder, "essay.pdf"));
  console.log("export-smoke: the PDF holds the title, the text and the image");
}

main(process.argv.slice(2)).catch((error) => {
  console.error(`export-smoke: ${error.message}`);
  process.exitCode = 1;
});

// ci-export-validation.test.ts — task 6.19 (DECISIONS #074). ci.yml's "Export validation" step runs
// the app's own export code, so the workflow writes no pandoc option of its own that could drift.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const workflow = readFileSync(join(root, ".github/workflows/ci.yml"), "utf8");

const OPTIONS = {
  "-f gfm": /(?<![\w-])(-f|--from)[\s=]*gfm/,
  "--standalone": /--standalone/,
  "--resource-path": /--resource-path/,
  "--pdf-engine": /--pdf-engine/,
  "--embed-resources": /--embed-resources/,
  "--metadata": /--metadata/,
  "-M": /(?<![\w-])-M/,
};

/** The pandoc export options `text` holds, comments included. */
function optionsIn(text: string): string[] {
  return Object.entries(OPTIONS).flatMap(([name, pattern]) => (pattern.test(text) ? [name] : []));
}

describe("ci.yml", () => {
  it("holds no pandoc export option", () => {
    expect(optionsIn(workflow)).toEqual([]);
  });

  it.each(Object.keys(OPTIONS))("would be refused with %s in it", (option) => {
    expect(optionsIn(`${workflow}\n          pandoc ${option} essay.md\n`)).toEqual([option]);
  });

  it("starts the export test by a name export.rs has, and refuses a run of no test", () => {
    const step = workflow.split("- name: Export validation")[1]?.split("- name: ")[0] ?? "";
    const name = /export::tests::(\w+)/.exec(step)?.[1];
    const source = readFileSync(join(root, "apps/desktop/src-tauri/src/export.rs"), "utf8");
    expect(name).toBeDefined();
    expect(source).toMatch(new RegExp(`#\\[test\\]\\s+#\\[ignore[^\\n]*\\]\\s+fn ${name}\\(`));
    expect(step).toContain('grep -F "test result: ok. 1 passed"');
  });
});

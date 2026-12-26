import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { segmentSentences } from "../../../packages/core/src/sentences.js";
import { writeResult } from "./out.js";

// Task 6.2: sentences.cases.json inside the real webview. What differs between webviews is
// `Intl.Segmenter` (each ships its own ICU), so that runs in the page; the §6.1 post-filter is the
// product's own `segmentSentences`, given the page's boundaries as its raw segmenter. A case that
// comes out differently is a result to record (6.2m reads it), not a failure of the run.
interface Case {
  id: string;
  text: string;
  sentences: string[];
}

const CASES = (
  JSON.parse(
    readFileSync(fileURLToPath(new URL("../../../packages/core/test/sentences.cases.json", import.meta.url)), "utf8"),
  ) as { cases: Case[] }
).cases;

describe("sentence segmentation in this webview (task 6.2)", () => {
  it("measures every case of sentences.cases.json", async () => {
    const page = await browser.execute((texts) => {
      return {
        userAgent: navigator.userAgent,
        boundaries: texts.map((text) =>
          Array.from(new Intl.Segmenter("en", { granularity: "sentence" }).segment(text), (part) => part.index),
        ),
      };
    }, CASES.map((one) => one.text));
    assert.equal(page.boundaries.length, CASES.length);

    const cases = CASES.map((one, at) => {
      const got = segmentSentences(one.text, () => page.boundaries[at]).map((range) => range.text);
      const pass = JSON.stringify(got) === JSON.stringify(one.sentences);
      return { id: one.id, raw: page.boundaries[at], expected: one.sentences, got, pass };
    });
    const failed = cases.filter((one) => !one.pass).map((one) => one.id);
    writeResult("segmenter.json", { userAgent: page.userAgent, total: cases.length, failed, cases });
    console.log(`[segmenter] ${cases.length - failed.length}/${cases.length} as specified; differ: ${failed.join(", ") || "none"}`);
  });
});

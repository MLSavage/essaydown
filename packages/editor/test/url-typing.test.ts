import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Nodes, Root } from "mdast";
import type { Node as PMNode } from "prosemirror-model";
import { EditorState } from "prosemirror-state";
import { describe, expect, it } from "vitest";
import { format } from "../../core/src/format.js";
import { parse } from "../../core/src/parse.js";
import { formatWithMap } from "../../core/src/positions.js";
import { mdastToPM, pmToMdast, schema } from "../src/schema.js";
import { Typing } from "./typing.js";

/**
 * URL-shaped text keeps the writer's bytes, through the editor (task 3.14, DECISIONS
 * #review-1-r6 L9). The representation, decided once: the parser marks a GFM autolink literal
 * (`data.autolinkLiteral`), the editor's link mark carries it (`literal`), and the formatter writes
 * a marked literal bare and a literal inside typed text unescaped, so text keeps no escapes and the
 * fixed point holds on the re-linked form — typed text comes back from `parse` as a literal link,
 * which is written as the same bytes.
 *
 * The corpus leg types a URL at the end of every textblock (fenced code aside) of every fixture
 * in index.json, three ways — the URL, the URL followed by `.`, and the URL inside emphasis — and
 * asserts that the copied bytes (`format ∘ pmToMdast`, what the copy button and the save write)
 * hold each URL exactly as typed, once per block typed in; that they are a fixed point of
 * parse∘format, and of the editor's own trip; that the parse holds one literal link per URL typed;
 * and that the position map of the editor's output reports nothing unresolved. A fourth,
 * destructive transaction deletes the space typed before the URL, so the URL is flush against
 * whatever the block ended with: the bytes are still a fixed point and the map still places every
 * node, whichever form the formatter had to take.
 */

const FIXTURES = fileURLToPath(new URL("../../../fixtures/markdown", import.meta.url));
const index = JSON.parse(readFileSync(`${FIXTURES}/index.json`, "utf8")) as Record<string, unknown>;
const names = Object.keys(index).sort();

const URL_TYPED = "https://example.com/a_b";

interface Variant {
  name: string;
  /** What the bytes hold, unescaped, for each block typed in. */
  bytes: string;
  /** Whether the URL is typed inside emphasis (and is then inside emphasis in the parse). */
  emphasis: boolean;
  /** What is typed after the URL, outside any mark. */
  after: string;
}

// The emphasis variant's bytes are the URL alone: a block that ends in emphasis takes the typed
// space into its own run (`insertText` keeps the inclusive mark), so the URL joins that run —
// `*(b) https://example.com/a_b*` — and the closing `*` is not always the URL's neighbour.
const VARIANTS: Variant[] = [
  { name: "the URL", bytes: URL_TYPED, emphasis: false, after: "" },
  { name: "the URL followed by `.`", bytes: `${URL_TYPED}.`, emphasis: false, after: "." },
  { name: "the URL inside emphasis", bytes: URL_TYPED, emphasis: true, after: "" },
];

/** The end of every textblock outside a fenced code block, in document order. */
function blockEnds(doc: PMNode): number[] {
  const out: number[] = [];
  doc.descendants((node, pos) => {
    if (node.type === schema.nodes.code_block) return false;
    if (node.isTextblock) {
      out.push(pos + 1 + node.content.size);
      return false;
    }
    return true;
  });
  return out;
}

/**
 * A typing-shaped transaction: at the end of every block, a space, then the URL (with the
 * emphasis mark when the variant asks), then `after`, applied back-to-front so each insertion
 * leaves the positions still to come unmoved. `insertText` is what `typing.ts` calls per key.
 * `spaces` is where each typed space sits in the changed document, for the destructive leg.
 */
function typeUrlAtEveryBlockEnd(
  doc: PMNode,
  variant: Variant,
): { doc: PMNode; blocks: number; spaces: number[] } {
  const ends = blockEnds(doc);
  let tr = EditorState.create({ doc }).tr;
  for (const pos of [...ends].reverse()) {
    tr = tr.insertText(" ", pos);
    tr = tr.insert(
      pos + 1,
      schema.text(URL_TYPED, variant.emphasis ? [schema.marks.emphasis.create()] : []),
    );
    if (variant.after !== "") tr = tr.insert(pos + 1 + URL_TYPED.length, schema.text(variant.after));
  }
  const typed = 1 + URL_TYPED.length + variant.after.length;
  return { doc: tr.doc, blocks: ends.length, spaces: ends.map((pos, k) => pos + k * typed) };
}

/** The destructive transaction: the space typed before each URL deleted again, back-to-front. */
function deleteSpaces(doc: PMNode, spaces: readonly number[]): PMNode {
  let tr = EditorState.create({ doc }).tr;
  for (const pos of [...spaces].reverse()) {
    expect(doc.textBetween(pos, pos + 1), `the typed space at ${pos}`).toBe(" ");
    tr = tr.delete(pos, pos + 1);
  }
  return tr.doc;
}

function count(haystack: string, needle: string): number {
  let n = 0;
  for (let at = haystack.indexOf(needle); at !== -1; at = haystack.indexOf(needle, at + needle.length)) n += 1;
  return n;
}

/** The literal links of a parsed tree whose url is the typed URL, and whether each is under emphasis. */
function typedLiterals(root: Root): boolean[] {
  const out: boolean[] = [];
  const walk = (node: Nodes, emphasised: boolean): void => {
    if (node.type === "link" && node.url === URL_TYPED && node.data?.autolinkLiteral === true) {
      out.push(emphasised);
    }
    const inside = emphasised || node.type === "emphasis";
    if ("children" in node) for (const child of node.children as Nodes[]) walk(child, inside);
  };
  walk(root, false);
  return out;
}

/** The bytes the editor writes for `doc`, and the same bytes after a load into the editor. */
function written(doc: PMNode, frontMatter: ReturnType<typeof mdastToPM>["frontMatter"]): { root: Root; bytes: string } {
  const root = pmToMdast({ doc, frontMatter });
  return { root, bytes: format(root) };
}

function reloaded(bytes: string): string {
  return format(pmToMdast(mdastToPM(parse(bytes))));
}

describe("URL-shaped text keeps the writer's bytes: a URL typed into every block of every fixture through the editor (task 3.14)", () => {
  let typedIn = 0;
  for (const variant of VARIANTS) {
    it.each(names)(`${variant.name}, typed at every block end, %s: the copied bytes hold it exactly as typed and are a fixed point`, (name) => {
      const editor = mdastToPM(parse(readFileSync(`${FIXTURES}/${name}`, "utf8")));
      const { doc, blocks } = typeUrlAtEveryBlockEnd(editor.doc, variant);
      const { root, bytes } = written(doc, editor.frontMatter);
      expect(count(bytes, variant.bytes), `${name}: the URL as typed, once per block`).toBe(blocks);
      expect(format(parse(bytes)), `${name}: parse∘format fixed point`).toBe(bytes);
      expect(reloaded(bytes), `${name}: the editor's own trip`).toBe(bytes);
      expect(typedLiterals(parse(bytes)), `${name}: one literal link per URL, emphasised as typed`).toEqual(
        Array.from({ length: blocks }, () => variant.emphasis),
      );
      const mapped = formatWithMap(root);
      expect(mapped.text, `${name}: the map is of the copied bytes`).toBe(bytes);
      expect(mapped.map.unresolved, `${name}: nothing unresolved`).toEqual([]);
      typedIn += blocks;
    });
  }

  it.each(names)("the destructive leg, %s: the space before every typed URL deleted, the bytes are still a fixed point and the map places every node", (name) => {
    const editor = mdastToPM(parse(readFileSync(`${FIXTURES}/${name}`, "utf8")));
    const typed = typeUrlAtEveryBlockEnd(editor.doc, VARIANTS[0]);
    const doc = deleteSpaces(typed.doc, typed.spaces);
    expect(doc.content.size, `${name}: one unit deleted per block`).toBe(typed.doc.content.size - typed.blocks);
    const { root, bytes } = written(doc, editor.frontMatter);
    expect(format(parse(bytes)), `${name}: parse∘format fixed point`).toBe(bytes);
    const mapped = formatWithMap(root);
    expect(mapped.text).toBe(bytes);
    expect(mapped.map.unresolved, `${name}: nothing unresolved`).toEqual([]);
  });

  it("typed into some block of the corpus", () => {
    expect(typedIn).toBeGreaterThan(names.length);
  });
});

describe("a loaded file holding a bare URL, an angle-bracket autolink and a `[text](url)` link saves byte-identical (task 3.14)", () => {
  const FILES = [
    "See https://example.com/a_b for details.\n",
    "See <https://example.com/a_b> for details.\n",
    "See [the essay](https://example.com/a_b) for details.\n",
    "See https://example.com/a_b, <https://example.com/a_b> and [the essay](https://example.com/a_b).\n",
  ];
  for (const file of FILES) {
    it(`${JSON.stringify(file)}: unedited and after the editor's trip, the save writes the file's bytes`, () => {
      expect(format(parse(file))).toBe(file);
      expect(reloaded(file)).toBe(file);
    });
  }

  it("the editor's link mark carries the literal flag for the bare URL only, and gives it back", () => {
    const { doc, frontMatter } = mdastToPM(parse(FILES[3]));
    const literals: boolean[] = [];
    doc.descendants((node) => {
      const link = schema.marks.link.isInSet(node.marks);
      if (link !== undefined) literals.push(link.attrs.literal as boolean);
      return true;
    });
    expect(literals).toEqual([true, false, false]);
    const links: (true | undefined)[] = [];
    const walk = (node: Nodes): void => {
      if (node.type === "link") links.push(node.data?.autolinkLiteral);
      if ("children" in node) for (const child of node.children as Nodes[]) walk(child);
    };
    walk(pmToMdast({ doc, frontMatter }));
    expect(links).toEqual([true, undefined, undefined]);
  });
});

describe("a literal link tied with a flanking mark nests inside it (task 3.14 guard: outermostMark)", () => {
  /** One paragraph holding `value` under `marks`, converted to mdast; the paragraph's one child. */
  function nested(value: string, literal: boolean): Nodes {
    const link = schema.marks.link.create({ url: value, title: null, literal });
    const doc = schema.nodes.doc.create(null, [
      schema.nodes.paragraph.create(null, [schema.text(value, [link, schema.marks.emphasis.create()])]),
    ]);
    const root = pmToMdast({ doc, frontMatter: null });
    return (root.children[0] as { children: Nodes[] }).children[0];
  }

  it("presence: a literal link under emphasis over the same run is emphasis around the link, written bare", () => {
    const node = nested("https://a.b", true);
    expect(node.type).toBe("emphasis");
    expect(format({ type: "root", children: [{ type: "paragraph", children: [node as never] }] })).toBe(
      "*https://a.b*\n",
    );
  });

  it("absence: a link that is not a literal, over a run with no edge whitespace, stays outermost", () => {
    expect(nested("https://a.b", false).type).toBe("link");
  });
});

/**
 * A URL holding `|` typed into a table cell keeps its row (task 3.27, DECISIONS #review-3-r1 C14).
 * The reproduction: typed after `c` in `| a | b |\n| - | - |\n| c | d |\n`, save 1 wrote the
 * escaped text `https\://a.b/x\|y`, which reloads as a literal link (the autolink-literal transform
 * reads the decoded text); save 2 wrote that link in the `<…>` form, whose emptied construct stack
 * hid the cell's `|`, so the row read back as three cells; save 3 widened the header.
 */
const PIPE_URL = "https://a.b/x|y";

/** Every table row of a parsed tree, as its cell count. */
function rowWidths(root: Root): number[] {
  const out: number[] = [];
  const walk = (node: Nodes): void => {
    if (node.type === "tableRow") out.push(node.children.length);
    if ("children" in node) for (const child of node.children as Nodes[]) walk(child);
  };
  walk(root);
  return out;
}

function nodeCount(node: Nodes): number {
  return 1 + ("children" in node ? (node.children as Nodes[]).reduce((n, child) => n + nodeCount(child), 0) : 0);
}

/** The cell-end positions of every table cell, in document order. */
function cellEnds(doc: PMNode): number[] {
  const out: number[] = [];
  doc.descendants((node, pos) => {
    if (node.type === schema.nodes.table_cell) {
      out.push(pos + 1 + node.content.size);
      return false;
    }
    return true;
  });
  return out;
}

/** The literal links of a parsed tree whose url is `url`. */
function literalsOf(root: Root, url: string): number {
  let n = 0;
  const walk = (node: Nodes): void => {
    if (node.type === "link" && node.url === url && node.data?.autolinkLiteral === true) n += 1;
    if ("children" in node) for (const child of node.children as Nodes[]) walk(child);
  };
  walk(root);
  return n;
}

/**
 * The probe typed through {@link Typing} over `editorPlugins()`: `| a | b |` and Enter make the
 * table (`tableFromRow`), `c` and `d` go into the body cells, and `typedUrl` is typed after `c`.
 */
function typedProbe(typedUrl: string): Typing {
  const typing = new Typing().type("| a | b |").press("Enter").type("c");
  typing.moveTo(cellEnds(typing.state.doc)[3]).type("d");
  return typing.moveTo(cellEnds(typing.state.doc)[2]).type(` ${typedUrl}`);
}

/** Three saves of `first` by `route`: each save loads the one before it. */
function threeSaves(first: string, route: (bytes: string) => string): string[] {
  const saves = [first];
  while (saves.length < 3) saves.push(route(saves[saves.length - 1]));
  return saves;
}

const ROUTES: [string, (bytes: string) => string][] = [
  ["the editor route", reloaded],
  ["the core route", (bytes) => format(parse(bytes))],
];

describe("a URL holding `|` typed into a table cell keeps its row on every save (task 3.27, DECISIONS #review-3-r1 C14)", () => {
  // Task 4.6 moved these bytes: save 1 writes the literal bare with its `|` as `\\|` (it was the
  // escaped text `https\\://a.b/x\\|y`), the loaded member's bytes, which `parse` reads as `x|y`.
  const PROBES: [string, string, string][] = [
    ["guard 1: the typed member `https://a.b/x|y`", PIPE_URL, "https://a.b/x\\|y"],
    ["guard 2: the astral member `https://a.b/x|𝒜`", "https://a.b/x|𝒜", "https://a.b/x\\|𝒜"],
  ];
  for (const [title, typedUrl, escaped] of PROBES) {
    for (const [routeName, route] of ROUTES) {
      it(`${title}, typed after \`c\` through Typing over editorPlugins(), saved three times by ${routeName}: every save a fixed point with two cells per row`, () => {
        const typing = typedProbe(typedUrl);
        const tree = pmToMdast({ doc: typing.state.doc, frontMatter: null });
        const saves = threeSaves(typing.markdown(), route);
        const width = "c ".length + escaped.length;
        expect(saves[0]).toBe(
          `| a${" ".repeat(width - 1)} | b |\n| ${"-".repeat(width)} | - |\n| c ${escaped} | d |\n`,
        );
        for (const [k, save] of saves.entries()) {
          expect(save, `save ${k + 1} is byte-identical to save 1`).toBe(saves[0]);
          expect(format(parse(save)), `save ${k + 1}: parse∘format fixed point`).toBe(save);
          expect(rowWidths(parse(save)), `save ${k + 1}: two cells in every row`).toEqual([2, 2]);
          const reparsed = parse(save);
          expect(nodeCount(parse(format(reparsed))), `save ${k + 1}: node count after parse(format(·))`).toBe(
            nodeCount(reparsed),
          );
          expect(literalsOf(reparsed, typedUrl), `save ${k + 1}: one literal link`).toBe(1);
        }
        // The editor's tree is one text node; the parse of save 1 re-links it (the literal tokenizer
        // since task 4.6, the transform before it), and the editor's tree of that parse is the same
        // tree, so save 2 has nothing new to write.
        const cell = (parse(saves[0]).children[0] as { children: { children: { children: Nodes[] }[] }[] })
          .children[1].children[0];
        expect(cell.children.map((node) => node.type)).toEqual(["text", "link"]);
        const editorTree = pmToMdast(mdastToPM(parse(saves[0])));
        expect(nodeCount(editorTree), "the editor's tree of save 1 is the parse's").toBe(nodeCount(parse(saves[0])));
        expect(nodeCount(tree)).toBe(nodeCount(editorTree) - 2);
      });
    }
  }
});

describe("the `|` URL typed into every table cell of every fixture holding a table (task 3.27 guard 6, CLAUDE.md M1: a link inside a cell)", () => {
  const withTables = names.filter((name) =>
    ((index[name] as { nodeTypes: string[] }).nodeTypes ?? []).includes("table"),
  );

  /** The fixture with the URL typed into every cell in one transaction, and what the editor writes for it. */
  function everyCellTyped(name: string): { source: string; cells: number; root: Root; bytes: string } {
    const source = readFileSync(`${FIXTURES}/${name}`, "utf8");
    const editor = mdastToPM(parse(source));
    const ends = cellEnds(editor.doc);
    let tr = EditorState.create({ doc: editor.doc }).tr;
    for (const pos of [...ends].reverse()) {
      const empty = editor.doc.resolve(pos).parent.content.size === 0;
      tr = tr.insert(pos, schema.text(empty ? PIPE_URL : ` ${PIPE_URL}`));
    }
    return { source, cells: ends.length, ...written(tr.doc, editor.frontMatter) };
  }

  // One test per assertion and fixture (task 6.8): the whole body in one test outran the default
  // budget on Windows. Each test types its own document and asserts on the whole of it.
  const CHECKS: [string, (typed: ReturnType<typeof everyCellTyped>, name: string) => void][] = [
    [
      "the bytes keep every row's width",
      ({ source, bytes }, name) => {
        expect(rowWidths(parse(bytes)), `${name}: every row keeps its width`).toEqual(rowWidths(parse(source)));
      },
    ],
    [
      "the bytes hold one literal per cell",
      ({ cells, bytes }, name) => {
        expect(literalsOf(parse(bytes), PIPE_URL), `${name}: one literal per cell`).toBe(cells);
      },
    ],
    [
      "the bytes are a parse∘format fixed point",
      ({ bytes }, name) => {
        expect(format(parse(bytes)), `${name}: parse∘format fixed point`).toBe(bytes);
      },
    ],
    [
      "the bytes survive the editor's own trip",
      ({ bytes }, name) => {
        expect(reloaded(bytes), `${name}: the editor's own trip`).toBe(bytes);
      },
    ],
    [
      "the third save writes the same bytes",
      ({ bytes }, name) => {
        expect(reloaded(reloaded(bytes)), `${name}: the third save`).toBe(bytes);
      },
    ],
    [
      "the map is of the bytes and places every node",
      ({ root, bytes }, name) => {
        const mapped = formatWithMap(root);
        expect(mapped.text, `${name}: the map is of the copied bytes`).toBe(bytes);
        expect(mapped.map.unresolved, `${name}: nothing unresolved`).toEqual([]);
      },
    ],
  ];
  const exercised = CHECKS.map(() => 0);

  for (const [k, [title, check]] of CHECKS.entries()) {
    it.each(withTables)(`%s: every cell typed, ${title}`, (name) => {
      check(everyCellTyped(name), name);
      exercised[k] += 1;
    });
  }

  it("every fixture index.json lists with a table was typed into, by every check", () => {
    expect(withTables.length).toBeGreaterThan(0);
    expect(exercised).toEqual(CHECKS.map(() => withTables.length));
  });
});

/**
 * A loaded url holding an already-escaped `\|` in a cell keeps its bytes through the editor (task
 * 3.28, DECISIONS #review-3-r2 C15): the GFM table tokenizer (`bodyRowEscape`) takes `\|` as cell
 * data, so the formatter writes the literal raw, not escaped a second time.
 */
describe("guard 6: a loaded url holding `\\|` in a table cell keeps its bytes by the editor route (task 3.28, DECISIONS #review-3-r2 C15)", () => {
  const LOADED: [string, string][] = [
    ["guard 1 by the editor route: `https://a.b/x\\|y`", "https://a.b/x\\|y"],
    ["guard 2 by the editor route: the astral member `https://a.b/x\\|𝒜`", "https://a.b/x\\|𝒜"],
  ];
  for (const [title, cell] of LOADED) {
    it(`${title}, saved three times as format(pmToMdast(mdastToPM(parse(·)))): byte-identical to the input, two cells, node count kept`, () => {
      const width = "c ".length + cell.length;
      const input = `| a${" ".repeat(width - 1)} | b |\n| ${"-".repeat(width)} | - |\n| c ${cell} | d |\n`;
      expect(reloaded(`| a | b |\n| - | - |\n| c ${cell} | d |\n`), "the unpadded probe's cell as it stands").toBe(input);
      const saves = threeSaves(reloaded(input), reloaded);
      for (const [k, save] of saves.entries()) {
        expect(save, `save ${k + 1} is byte-identical to the input`).toBe(input);
        expect(rowWidths(parse(save)), `save ${k + 1}: two cells in every row`).toEqual([2, 2]);
        const editorTree = pmToMdast(mdastToPM(parse(save)));
        expect(nodeCount(parse(format(editorTree))), `save ${k + 1}: node count after parse(format(·))`).toBe(
          nodeCount(editorTree),
        );
        // Task 4.6: `parse` reads the cell's `\\|` as `|`, as GFM §4.10 does (it kept the backslash).
        expect(literalsOf(parse(save), cell.replace("\\|", "|")), `save ${k + 1}: one literal link`).toBe(1);
      }
      expect(formatWithMap(pmToMdast(mdastToPM(parse(input)))).map.unresolved, "nothing unresolved").toEqual([]);
    });
  }
});

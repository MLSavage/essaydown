// workflow-yaml.ts — task 6.24. Reads the part of YAML the files in .github/workflows are written
// in: block mappings and sequences, `[a, b]` lists, quoted and plain one-line scalars, `|` and `>`
// blocks, comments. Every scalar stays a string. Anything else throws, so that a test reading a
// workflow never passes over a line it did not understand.
export type Yaml = null | string | Yaml[] | { [key: string]: Yaml };

export function parseYaml(text: string): Yaml {
  const lines = text.split(/\r?\n/);
  let at = 0;
  const indentOf = (line: string) => line.length - line.trimStart().length;
  const skip = () => {
    while (at < lines.length && /^\s*(#.*)?$/.test(lines[at])) at++;
  };
  const fail = (): never => {
    throw new Error(`workflow line ${at + 1} is not understood: ${lines[at]}`);
  };

  function scalar(raw: string): Yaml {
    const quoted = /^(?:'([^']*)'|"([^"\\]*)")(?:\s+#.*)?$/.exec(raw);
    if (quoted) return quoted[1] ?? quoted[2];
    const plain = raw.replace(/\s+#.*$/, "");
    const list = /^\[(.*)\]$/.exec(plain);
    if (list) return list[1].split(",").map((item) => scalar(item.trim()));
    if (/^['"[{&*]/.test(plain)) fail();
    return plain;
  }

  function block(): Yaml {
    const indent = indentOf(lines[at]);
    return lines[at].trimStart().startsWith("- ") ? sequence(indent) : mapping(indent);
  }

  /** True while the next line belongs to the collection at `indent`; a deeper one is an error. */
  function more(indent: number): boolean {
    skip();
    if (at >= lines.length) return false;
    if (indentOf(lines[at]) > indent) fail();
    return indentOf(lines[at]) === indent;
  }

  function sequence(indent: number): Yaml[] {
    const items: Yaml[] = [];
    while (more(indent) && lines[at].trimStart().startsWith("- ")) {
      const rest = lines[at].slice(indent + 2);
      if (/^[\w.-]+:(\s|$)/.test(rest)) {
        lines[at] = " ".repeat(indent + 2) + rest;
        items.push(mapping(indent + 2));
      } else {
        items.push(scalar(rest.trim()));
        at++;
      }
    }
    return items;
  }

  function mapping(indent: number): { [key: string]: Yaml } {
    const map: { [key: string]: Yaml } = {};
    while (more(indent) && !lines[at].trimStart().startsWith("- ")) {
      const entry = /^([\w.-]+):(?:\s+(.*))?$/.exec(lines[at].trim()) ?? fail();
      const [, key, raw = ""] = entry;
      const value = raw.startsWith("#") ? "" : raw.trim();
      if (value !== "" && !/^[|>][+-]?$/.test(value)) {
        map[key] = scalar(value);
        at++;
      } else if (value === "") {
        at++;
        skip();
        const next = at < lines.length ? lines[at] : "";
        const nested = indentOf(next) > indent || (indentOf(next) === indent && next.trimStart().startsWith("- "));
        map[key] = next !== "" && nested ? block() : null;
      } else {
        at++;
        const body: string[] = [];
        while (at < lines.length && (lines[at].trim() === "" || indentOf(lines[at]) > indent)) body.push(lines[at++]);
        const cut = Math.min(...body.filter((line) => line.trim() !== "").map(indentOf));
        map[key] = body.map((line) => line.slice(cut)).join("\n");
      }
    }
    return map;
  }

  skip();
  const document = block();
  skip();
  if (at < lines.length) fail();
  return document;
}

import * as React from "../apps/desktop/node_modules/react/index.js";

/**
 * A headless renderer for the mode panels (task 6.10). The panels' handlers are closures inside
 * React components, and this workspace has no DOM library (adding one is a new dependency), so a
 * panel is rendered here by calling its components with a small hook dispatcher: state and refs are
 * kept per component by tree path and key, as React keeps them, and an effect never runs. What comes
 * back is the host tree with its props, so a test calls the very `onClick`, `onKeyDown` or
 * `onDragEnd` the component made in its last render — with whatever that render closed over, which
 * is what the task is about.
 *
 * `render()` is explicit: a test re-renders where React would (after an event, after a store
 * change), so "the burst is still pending" and "the timer committed it" are two different calls.
 */

export interface HostNode {
  readonly type: string;
  readonly props: Record<string, unknown>;
  readonly children: readonly (HostNode | string)[];
}

type Component = (props: Record<string, unknown>) => unknown;

interface Element {
  readonly type: unknown;
  readonly key: string | null;
  readonly props: Record<string, unknown>;
}

interface Internals {
  H: unknown;
}

const internals = (React as unknown as Record<string, Internals>)
  .__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;

function isElement(node: unknown): node is Element {
  return typeof node === "object" && node !== null && "type" in node && "props" in node;
}

export class Panel {
  tree: readonly (HostNode | string)[] = [];
  /** Every function component rendered, by name, with its props, in order. */
  components: { readonly name: string; readonly props: Record<string, unknown> }[] = [];
  private cells = new Map<string, unknown[]>();
  private seen = new Set<string>();

  constructor(
    private readonly component: Component,
    private readonly props: Record<string, unknown>,
  ) {
    this.render();
  }

  render(): void {
    this.components = [];
    this.seen = new Set();
    this.tree = this.walk({ type: this.component, key: null, props: this.props }, "");
    // A component that is no longer rendered is unmounted, and its state goes with it.
    for (const path of this.cells.keys()) if (!this.seen.has(path)) this.cells.delete(path);
  }

  /** The host nodes carrying `data-testid={testid}`, in document order. */
  all(testid: string, within: readonly (HostNode | string)[] = this.tree): HostNode[] {
    return this.where((node) => node.props["data-testid"] === testid, within);
  }

  where(test: (node: HostNode) => boolean, within: readonly (HostNode | string)[] = this.tree): HostNode[] {
    return within.flatMap((node) =>
      typeof node === "string" ? [] : [...(test(node) ? [node] : []), ...this.where(test, node.children)],
    );
  }

  /** Call a handler of `node`, then re-render as React does once the event is over. */
  fire(node: HostNode, handler: string, event: Record<string, unknown> = {}): void {
    const run = node.props[handler];
    if (typeof run === "function") run({ preventDefault: () => undefined, ...event });
    this.render();
  }

  private walk(node: unknown, path: string): (HostNode | string)[] {
    if (node === null || node === undefined || typeof node === "boolean") return [];
    if (typeof node === "string" || typeof node === "number") return [String(node)];
    if (Array.isArray(node)) {
      return node.flatMap((child, index) =>
        this.walk(child, `${path}/${isElement(child) && child.key !== null ? `k:${child.key}` : index}`),
      );
    }
    if (!isElement(node)) throw new Error(`panel harness: unexpected child ${String(node)}`);
    if (typeof node.type === "string") {
      return [{ type: node.type, props: node.props, children: this.walk(node.props.children, `${path}/${node.type}`) }];
    }
    if (typeof node.type !== "function") throw new Error("panel harness: only host and function components");
    const component = node.type as Component;
    this.components.push({ name: component.name, props: node.props });
    const at = `${path}/${component.name}`;
    return this.walk(this.call(component, node.props, at), at);
  }

  private call(component: Component, props: Record<string, unknown>, path: string): unknown {
    this.seen.add(path);
    const cells = this.cells.get(path) ?? [];
    this.cells.set(path, cells);
    for (let pass = 0; pass < 10; pass += 1) {
      let index = 0;
      let rendering = true;
      let again = false;
      const cell = <T>(init: () => T): { value: T } => {
        const at = index;
        index += 1;
        cells[at] ??= { value: init() };
        return cells[at] as { value: T };
      };
      const previous = internals.H;
      internals.H = {
        useState: (init: unknown) => {
          const slot = cell(() => (typeof init === "function" ? (init as () => unknown)() : init));
          const set = (next: unknown): void => {
            const value = typeof next === "function" ? (next as (old: unknown) => unknown)(slot.value) : next;
            // Set while rendering: React renders the component again before its children.
            if (rendering && !Object.is(value, slot.value)) again = true;
            slot.value = value;
          };
          return [slot.value, set];
        },
        useRef: (init: unknown) => cell(() => ({ current: init })).value,
        useMemo: (make: () => unknown) => make(),
        useCallback: (run: unknown) => run,
        useEffect: () => undefined,
        useLayoutEffect: () => undefined,
        useSyncExternalStore: (_subscribe: unknown, read: () => unknown) => read(),
      };
      let out: unknown;
      try {
        out = component(props);
      } finally {
        internals.H = previous;
        rendering = false;
      }
      if (!again) return out;
    }
    throw new Error(`panel harness: ${component.name} never settled`);
  }
}

/** The text of a node, as `textContent` reads it. */
export function textOf(node: HostNode | string): string {
  return typeof node === "string" ? node : node.children.map(textOf).join("");
}

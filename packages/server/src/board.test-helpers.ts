import vm from "node:vm";
import { BOARD_HTML } from "./board.js";

/** As much of a browser as the board's script needs, so that tests can run it and tap things. */
export interface Node {
  tagName: string;
  className: string;
  children: Node[];
  textContent: string;
  value: string;
  hidden: boolean;
  disabled: boolean;
  attrs: Record<string, string>;
  appendChild(c: Node): Node;
  replaceChildren(...c: Node[]): void;
  setAttribute(k: string, v: string): void;
  getAttribute(k: string): string | null;
  focus(): void;
  blur(): void;
  addEventListener(type: string, run: (e: object) => void): void;
  contains(other: Node): boolean;
  fire(type: string): void;
  options: Node[];
}

export function makeNode(tag: string): Node {
  const listeners: Record<string, ((e: object) => void)[]> = {};
  const node = {
    tagName: tag,
    className: "",
    children: [] as Node[],
    _text: "",
    value: "",
    hidden: false,
    disabled: false,
    dataset: {},
    style: {},
    attrs: {} as Record<string, string>,
    get options(): Node[] {
      return this.children;
    },
    appendChild(c: Node) {
      this.children.push(c);
      return c;
    },
    replaceChildren(...c: Node[]) {
      this.children = c;
    },
    setAttribute(k: string, v: string) {
      this.attrs[k] = v;
    },
    getAttribute(k: string) {
      return this.attrs[k] ?? null;
    },
    focus() {},
    blur() {},
    addEventListener(type: string, run: (e: object) => void) {
      (listeners[type] ??= []).push(run);
    },
    fire(type: string) {
      if (type === "click" && this.disabled) return;
      for (const run of listeners[type] ?? []) run({ preventDefault() {} });
    },
    contains(other: Node): boolean {
      return (this as unknown as Node) === other || this.children.some((c) => c.contains(other));
    },
    scrollIntoView() {},
    get textContent(): string {
      return this._text || this.children.map((c) => c.textContent).join("");
    },
    set textContent(v: string) {
      this._text = String(v);
      this.children = [];
    },
  };
  return node as unknown as Node;
}

export interface Posted {
  path: string;
  body: Record<string, unknown>;
}

interface Answer {
  status: number;
  body: object;
}

export interface Board {
  byId: Record<string, Node>;
  /** What was sent to the server. */
  posted: Posted[];
  /** Show another snapshot, as the next poll does. */
  render(snapshot: Record<string, unknown>): void;
  /** Put the cursor somewhere. */
  focus(node: Node | null): void;
  focused(): Node | null;
  /** How often the page has been loaded again. */
  reloads(): number;
  /** The first element in `host` with this tag whose text or label has `text` in it. */
  find(host: string, tag: string, text: string): Node;
}

/** Load the page and show it a snapshot. `answer` is what the server says to a POST; when it
 * throws, the connection broke. */
export function openBoard(
  snapshot: Record<string, unknown>,
  answer: (p: Posted) => Answer | Promise<Answer> = () => ({ status: 200, body: {} }),
): Board {
  const byId: Record<string, Node> = {};
  const posted: Posted[] = [];
  let latest = snapshot;
  let reloads = 0;
  const focusable = (tag: string): Node => {
    const node = makeNode(tag);
    node.focus = () => void (document.activeElement = node);
    node.blur = () => void (document.activeElement = null);
    return node;
  };
  const document = {
    createElement: focusable,
    getElementById: (id: string) => (byId[id] ??= focusable("div")),
    addEventListener() {},
    querySelectorAll: () => [],
    querySelector: () => null,
    body: Object.assign(makeNode("body"), { contains: () => true }),
    activeElement: null as Node | null,
  };
  const ctx: Record<string, unknown> = {
    document,
    window: { addEventListener() {}, scrollTo() {}, matchMedia: () => ({ matches: false }) },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    fetch: async (path: string, init?: { method?: string; body?: string }) => {
      if (init?.method !== "POST") return { ok: true, status: 200, json: async () => latest };
      const sent = { path, body: JSON.parse(init.body!) as Record<string, unknown> };
      posted.push(sent);
      const { status, body } = await answer(sent);
      return { ok: status < 300, status, json: async () => body };
    },
    setInterval() {},
    setTimeout() {},
    clearInterval() {},
    clearTimeout() {},
    console,
    location: { origin: "http://x", href: "http://x", hash: "", reload: () => void reloads++ },
    navigator: {},
  };
  ctx.globalThis = ctx;
  ctx.self = ctx;
  vm.createContext(ctx);

  const script = /<script>([\s\S]*?)<\/script>/.exec(BOARD_HTML)?.[1] ?? "";
  // `render` is closure-scoped; expose a handle from inside the closure.
  const hooked = script.replace(
    "function render(data) {",
    "globalThis.__render = function (d) { return render(d); };\n  function render(data) {",
  );
  vm.runInContext(hooked, ctx);
  const render = (next: Record<string, unknown>): void => {
    latest = next;
    (ctx.__render as (d: unknown) => void)(next);
  };
  render(snapshot);

  const search = (node: Node, tag: string, text: string): Node | undefined => {
    const said = `${node.textContent} ${Object.values(node.attrs).join(" ")}`;
    if (node.tagName === tag && said.includes(text)) return node;
    for (const child of node.children) {
      const found = search(child, tag, text);
      if (found) return found;
    }
    return undefined;
  };
  return {
    byId,
    posted,
    render,
    focus: (node) => void (document.activeElement = node),
    focused: () => document.activeElement,
    reloads: () => reloads,
    find(host, tag, text) {
      const found = search(byId[host]!, tag, text);
      if (!found) throw new Error(`no <${tag}> with "${text}" in #${host}`);
      return found;
    },
  };
}

export const renderBoard = (snapshot: Record<string, unknown>): Record<string, Node> =>
  openBoard(snapshot).byId;

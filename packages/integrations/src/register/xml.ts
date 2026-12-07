/**
 * A small, strict XML reader for register files (no dependencies). It reads elements, attributes, text, CDATA and the
 * five standard entities plus numeric character references. It refuses DOCTYPE declarations (no entity expansion of
 * any kind), very large files, very deep nesting and very many elements. Namespace prefixes are dropped from names, so
 * `<gvr:Foo>` and `<Foo>` read the same.
 */
export interface XmlElement {
  readonly name: string;
  readonly attrs: Readonly<Record<string, string>>;
  readonly children: XmlElement[];
  text: string;
}

export class XmlError extends Error {}

const MAX_BYTES = 2_000_000, MAX_DEPTH = 64, MAX_ELEMENTS = 100_000;
const NAME = /^[A-Za-z_][\w.:-]*/u;

function local(name: string): string { const i = name.lastIndexOf(":"); return i < 0 ? name : name.slice(i + 1); }

function decode(raw: string): string {
  return raw.replace(/&(#x[0-9A-Fa-f]{1,6}|#[0-9]{1,7}|amp|lt|gt|quot|apos);/gu, (_m, e: string) => {
    if (e === "amp") return "&"; if (e === "lt") return "<"; if (e === "gt") return ">"; if (e === "quot") return "\""; if (e === "apos") return "'";
    const code = e.startsWith("#x") ? Number.parseInt(e.slice(2), 16) : Number.parseInt(e.slice(1), 10);
    if (!Number.isInteger(code) || code < 0x9 || code > 0x10ffff) throw new XmlError("Bad character reference.");
    return String.fromCodePoint(code);
  });
}

export function parseXml(input: string): XmlElement {
  if (input.length > MAX_BYTES) throw new XmlError("The file is too large.");
  let i = input.charCodeAt(0) === 0xfeff ? 1 : 0, count = 0;
  const stack: XmlElement[] = [];
  let root: XmlElement | null = null;
  const n = input.length;
  while (i < n) {
    const lt = input.indexOf("<", i);
    const text = lt < 0 ? input.slice(i) : input.slice(i, lt);
    if (text.length > 0) {
      const top = stack.at(-1);
      if (top !== undefined) top.text += decode(text);
      else if (text.trim() !== "") throw new XmlError("Text outside the document.");
    }
    if (lt < 0) break;
    if (input.startsWith("<?", lt)) { const e = input.indexOf("?>", lt + 2); if (e < 0) throw new XmlError("Unclosed declaration."); i = e + 2; continue; }
    if (input.startsWith("<!--", lt)) { const e = input.indexOf("-->", lt + 4); if (e < 0) throw new XmlError("Unclosed comment."); i = e + 3; continue; }
    if (input.startsWith("<![CDATA[", lt)) {
      const e = input.indexOf("]]>", lt + 9); if (e < 0) throw new XmlError("Unclosed CDATA.");
      const top = stack.at(-1); if (top === undefined) throw new XmlError("CDATA outside the document.");
      top.text += input.slice(lt + 9, e); i = e + 3; continue;
    }
    if (input.startsWith("<!", lt)) throw new XmlError("Declarations are not accepted.");
    const gt = input.indexOf(">", lt + 1);
    if (gt < 0) throw new XmlError("Unclosed tag.");
    const body = input.slice(lt + 1, gt);
    i = gt + 1;
    if (body.startsWith("/")) {
      const name = local(body.slice(1).trim());
      const top = stack.pop();
      if (top === undefined || top.name !== name) throw new XmlError("Tags do not match.");
      continue;
    }
    const selfClosing = body.endsWith("/");
    const inner = selfClosing ? body.slice(0, -1) : body;
    const m = NAME.exec(inner);
    if (m === null) throw new XmlError("Bad tag name.");
    const attrs: Record<string, string> = {};
    const attrText = inner.slice(m[0].length);
    const attrPattern = /\s+([A-Za-z_][\w.:-]*)\s*=\s*("([^"]*)"|'([^']*)')/gy;
    let pos = 0;
    while (pos < attrText.length) {
      if (/^\s*$/u.test(attrText.slice(pos))) break;
      attrPattern.lastIndex = pos;
      const a = attrPattern.exec(attrText);
      if (a === null) throw new XmlError("Bad attribute.");
      attrs[local(a[1] as string)] = decode(a[3] ?? a[4] ?? "");
      pos = attrPattern.lastIndex;
    }
    if (++count > MAX_ELEMENTS) throw new XmlError("The file has too many elements.");
    const element: XmlElement = { name: local(m[0]), attrs, children: [], text: "" };
    const parent = stack.at(-1);
    if (parent === undefined) { if (root !== null) throw new XmlError("More than one document element."); root = element; }
    else parent.children.push(element);
    if (!selfClosing) { stack.push(element); if (stack.length > MAX_DEPTH) throw new XmlError("The file is nested too deeply."); }
  }
  if (stack.length > 0 || root === null) throw new XmlError("The document is incomplete.");
  return root;
}

/** The first child with this local name (case-insensitive). */
export function child(e: XmlElement | undefined, name: string): XmlElement | undefined {
  const want = name.toLowerCase();
  return e?.children.find((c) => c.name.toLowerCase() === want);
}
export function children(e: XmlElement | undefined, name: string): XmlElement[] {
  const want = name.toLowerCase();
  return e === undefined ? [] : e.children.filter((c) => c.name.toLowerCase() === want);
}
/** Text of a path of children, trimmed; "" when missing. */
export function textAt(e: XmlElement | undefined, ...path: string[]): string {
  let cur = e;
  for (const p of path) cur = child(cur, p);
  return cur?.text.trim() ?? "";
}
/** Depth-first search for the first descendant with this name. */
export function find(e: XmlElement | undefined, name: string): XmlElement | undefined {
  if (e === undefined) return undefined;
  const want = name.toLowerCase();
  const queue = [...e.children];
  while (queue.length > 0) {
    const c = queue.shift() as XmlElement;
    if (c.name.toLowerCase() === want) return c;
    queue.push(...c.children);
  }
  return undefined;
}

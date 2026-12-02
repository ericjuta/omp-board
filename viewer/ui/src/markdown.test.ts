import assert from "node:assert/strict"
import { test } from "@effect/vitest"
import type { Html } from "@effect/ui/html"
import { markdownDocument, maxMarkdownLength, maxNodes, renderMarkdown } from "./markdown.ts"

/** A stand-in for `Html.H` that records the tree a view builds, without a DOM. */
interface Recorded {
  tag: string
  attrs: Record<string, string>
  children: Array<unknown>
}

interface Tree {
  tag: string
  attrs: Record<string, string>
  children: Array<Tree | string>
}

interface Builder {
  readonly node: Recorded
}

const isBuilder = (value: unknown): value is Builder => {
  if (typeof value !== "object" || value === null || !("node" in value)) return false
  const node = value.node
  return typeof node === "object" && node !== null && "tag" in node && "attrs" in node && "children" in node
}

function recorder() {
  const make = (tag: string) => {
    const node: Recorded = { tag, attrs: {}, children: [] }
    const builder: Record<string, unknown> = {
      node,
      class(value: string) { node.attrs.class = node.attrs.class ? `${node.attrs.class} ${value}` : value; return builder },
      id(value: string) { node.attrs.id = value; return builder },
      attr(name: string, value: string | undefined) { if (value !== undefined) node.attrs[name] = String(value); return builder },
      style(values: Record<string, string | undefined>) {
        for (const [key, value] of Object.entries(values)) if (value !== undefined) node.attrs[`style.${key}`] = value
        return builder
      },
      children(...inputs: Array<unknown>) {
        for (const input of inputs.flat(Infinity)) if (input !== null && input !== undefined && input !== false) node.children.push(input)
        return builder
      }
    }
    return builder
  }
  // The recorder has the builder methods these views use; it is not a real host.
  return new Proxy({}, { get: (_target, tag: string) => make(tag) }) as unknown as Html.H<never>
}

const tree = (value: unknown): Tree => {
  assert.ok(isBuilder(value), "expected a recorded element builder")
  const { node } = value
  return {
    tag: node.tag,
    attrs: node.attrs,
    children: node.children.map(child => typeof child === "string" ? child : tree(child))
  }
}

const render = (source: string, text: (value: string) => Array<string> = value => [value]) => {
  const document = markdownDocument(source)
  assert.ok(document, `expected ${JSON.stringify(source.slice(0, 40))} to parse`)
  return tree(renderMarkdown(recorder(), document, { text }))
}

const walk = (node: Tree, visit: (node: Tree) => void) => {
  visit(node)
  for (const child of node.children) if (typeof child !== "string") walk(child, visit)
}
const find = (node: Tree, tag: string) => {
  let found: Tree | undefined
  walk(node, candidate => { if (!found && candidate.tag === tag) found = candidate })
  return found
}
const flatten = (node: Tree): string => node.children.map(child => typeof child === "string" ? child : flatten(child)).join("")

test("only the safe CommonMark vocabulary parses; hostile or oversized sources stay plain", () => {
  assert.ok(markdownDocument("**bold** and _em_"))
  assert.equal(markdownDocument("<script>alert(1)</script>"), null, "raw HTML is not in the vocabulary")
  assert.equal(markdownDocument("[x](javascript:alert(1))"), null, "a script URL fails the parse")
  assert.equal(markdownDocument("[x](data:text/html,hi)"), null, "a data URL fails the parse")
  assert.equal(markdownDocument("x".repeat(maxMarkdownLength + 1)), null, "oversized sources stay plain")
})

test("prose references link, code and link labels do not", () => {
  const root = render("See #302 and `#302` and [label #302](https://example.test/path).", value => value.includes("#302") ? [`REF(${value})`] : [value])
  assert.equal(root.tag, "div")
  assert.match(flatten(root), /REF\(See #302 and \)/, "a prose reference goes through the linker")
  const code = find(root, "code")
  assert.deepEqual(code?.children, ["#302"], "an inline code span keeps its literal text")
  const link = find(root, "a")
  assert.equal(link?.attrs.href, "https://example.test/path")
  assert.equal(link?.attrs.rel, "nofollow noopener noreferrer")
  assert.equal(link?.attrs.target, "_blank")
  assert.deepEqual(link?.children, ["label #302"], "a link label is plain text, not a second link")
})

test("fenced code keeps references literal and names its language", () => {
  const root = render("```js\nconst id = '#302'\n```", value => [`REF(${value})`])
  const pre = find(root, "pre")
  const code = find(root, "code")
  // The code block keeps its semantic class and gains the compiled StyleX atoms.
  assert.match(pre?.attrs.class ?? "", /^md-code(?: |$)/)
  assert.equal(code?.attrs["data-language"], "js")
  assert.deepEqual(code?.children, ["const id = '#302'"])
  assert.doesNotMatch(flatten(root), /REF\(/, "nothing inside a code block is linked")
})

test("images render as their description and never as an element that loads", () => {
  const root = render("![a chart](https://evil.test/x.png) and ![plain](https://evil.test/y.png)")
  assert.equal(find(root, "img"), undefined, "no image element is built")
  const text = flatten(root)
  assert.match(text, /\[Image: a chart\]/)
  assert.match(text, /\[Image: plain\]/)
})

test("lists, blockquotes, headings and tables use semantic elements", () => {
  const root = render("# Title\n\n- one\n- two\n\n> quote\n\n| left | right |\n|:--|--:|\n| a | b |")
  assert.ok(find(root, "h1"))
  assert.equal(find(root, "ul")?.children.length, 2)
  assert.ok(find(root, "blockquote"))
  assert.equal(find(root, "table")?.children.length, 2)
  const cells = find(root, "tr")?.children
  assert.ok(Array.isArray(cells))
  const [first, second] = cells as Array<Tree>
  assert.equal(first?.attrs["style.textAlign"], "left")
  assert.equal(second?.attrs["style.textAlign"], "right")
})

test("the node budget cuts the tree and says so", () => {
  const source = Array.from({ length: 6_000 }, () => "*a*").join(" ")
  const root = render(source)
  let elements = 0
  walk(root, () => { elements += 1 })
  assert.ok(elements <= maxNodes + 8, `expected at most ${maxNodes + 8} elements, got ${elements}`)
  assert.match(flatten(root), /Message shortened for display\./)
})

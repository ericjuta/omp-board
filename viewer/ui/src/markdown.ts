import type { View } from "@effect/ui"
import type { Html, Markdown } from "@effect/ui/html"
import { MarkdownParser } from "@effect/ui/html"
import { Option } from "effect"
import { style } from "./styles.ts"

/**
 * Safe Markdown for Board text, rendered with the viewer's own Effect UI
 * vocabulary.
 *
 * Board text is written by peers and is untrusted. The parser is the pure-JS
 * CommonMark + GFM subset in `@effect/ui/html`: raw HTML is not in the
 * vocabulary and a link or image URL must be relative or use http, https,
 * mailto or tel, so both fail the parse and the caller falls back to plain
 * text. Nothing here fetches: images render as their description, links are
 * ordinary anchors, and the viewer's CSP allows no remote assets.
 *
 * Rendering is bounded: a source over `maxMarkdownLength` and a document over
 * `maxNodes` elements are not rendered in full.
 */

/** Longer sources stay plain text; the viewer must not build an unbounded tree. */
export const maxMarkdownLength = 32_768
/** Most elements one message may produce; the rest is replaced by a notice. */
export const maxNodes = 5_000

/** A parsed document, or null when the source is too long or outside the safe vocabulary. */
export function markdownDocument(text: string): Markdown.Document | null {
  if (text.length > maxMarkdownLength) return null
  try {
    return MarkdownParser.parseMarkdown(text)
  } catch {
    return null
  }
}

export interface MarkdownOptions<Msg> {
  /**
   * Renders one run of prose. The caller decides which known Board references
   * become links; code and link text never go through it.
   */
  readonly text: (value: string) => ReadonlyArray<View.Content<Msg> | string>
}

type Builder<Msg> = Html.Element<Msg, never, any, any, any>
type Child<Msg> = View.Content<Msg> | string

interface Budget {
  left: number
  cut: boolean
}

const headingTag = { 1: "h1", 2: "h2", 3: "h3", 4: "h4", 5: "h5", 6: "h6" } as const
const alignments = { None: undefined, Left: "left", Center: "center", Right: "right" } as const

const spend = (budget: Budget): boolean => {
  if (budget.left <= 0) {
    budget.cut = true
    return false
  }
  budget.left -= 1
  return true
}

const optional = <A>(option: Option.Option<A>): A | undefined => Option.isSome(option) ? option.value : undefined

/** The plain text of inline content, for link labels and image descriptions. */
function plainText(nodes: ReadonlyArray<Markdown.Inline>): string {
  return nodes.map(node => {
    switch (node._tag) {
      case "Text": case "InlineCode": return node.value
      case "HardBreak": return "\n"
      case "Image": return node.alt ? `[Image: ${node.alt}]` : "[Image]"
      default: return plainText(node.content)
    }
  }).join("")
}

function inline<Msg>(h: Html.H<Msg>, nodes: ReadonlyArray<Markdown.Inline>, options: MarkdownOptions<Msg>, budget: Budget, inLink: boolean): Array<Child<Msg>> {
  const out: Array<Child<Msg>> = []
  for (const node of nodes) {
    if (!spend(budget)) break
    switch (node._tag) {
      case "Text": out.push(...(inLink ? [node.value] : options.text(node.value))); break
      case "InlineCode": out.push(h.code.class(style("md-inline-code")).children(node.value)); break
      case "HardBreak": out.push(h.br); break
      case "Emphasis": out.push(h.em.children(inline(h, node.content, options, budget, inLink))); break
      case "Strong": out.push(h.strong.children(inline(h, node.content, options, budget, inLink))); break
      case "Strikethrough": out.push(h.del.children(inline(h, node.content, options, budget, inLink))); break
      // Link labels are plain text: a Board reference inside a link is not a second link.
      case "Link":
        out.push(h.a.class(style("md-link")).attr("href", node.url).attr("rel", "nofollow noopener noreferrer")
          .attr("target", "_blank").attr("title", optional(node.title)).children(plainText(node.content)))
        break
      // Never an <img>: a remote image would be a request the reader did not ask for.
      case "Image":
        out.push(h.span.class(style("md-image")).children(node.alt ? `[Image: ${node.alt}]` : "[Image]"))
        break
    }
  }
  return out
}

function blocks<Msg>(h: Html.H<Msg>, list: ReadonlyArray<Markdown.Block>, options: MarkdownOptions<Msg>, budget: Budget): Array<Child<Msg>> {
  const out: Array<Child<Msg>> = []
  for (const node of list) {
    if (!spend(budget)) break
    switch (node._tag) {
      case "Heading":
        out.push((h[headingTag[node.level]] as Builder<Msg>).class(style(`md-h${node.level}`))
          .children(inline(h, node.content, options, budget, false)))
        break
      case "Paragraph":
        out.push(h.p.class(style("md-p")).children(inline(h, node.content, options, budget, false)))
        break
      case "CodeBlock": {
        const language = optional(node.language)
        out.push(h.pre.class(style("md-code")).children(h.code.attr("data-language", language).children(node.value)))
        break
      }
      case "List": {
        const items = node.items.map(item => h.li.class(style("md-li")).children(blocks(h, item.blocks, options, budget)))
        if (!node.isOrdered) { out.push(h.ul.class(style("md-list")).children(items)); break }
        const start = optional(node.startNumber)
        out.push((start === undefined ? h.ol : h.ol.attr("start", String(start))).class(style("md-list")).children(items))
        break
      }
      case "Blockquote":
        out.push(h.blockquote.class(style("md-blockquote")).children(blocks(h, node.blocks, options, budget)))
        break
      case "ThematicBreak":
        out.push(h.hr.class(style("md-hr")))
        break
      case "Table": {
        const row = (cells: ReadonlyArray<Markdown.TableCell>, header: boolean) => h.tr.children(cells.map((cell, i) =>
          (header ? h.th : h.td).class(style(header ? "md-th" : "md-td")).style({ textAlign: alignments[node.alignments[i] ?? "None"] })
            .children(inline(h, cell.content, options, budget, false))))
        out.push(h.table.class(style("md-table")).children(
          h.thead.children(row(node.headerRow.cells, true)),
          h.tbody.children(node.bodyRows.map(body => row(body.cells, false)))))
        break
      }
      // Islands need a registered view; Board registers none, so they render nothing.
      case "Island":
        break
    }
  }
  return out
}

/**
 * Renders a parsed document in a `div`. The caller adds the container's id and
 * classes. A document cut by the node budget ends with a short notice instead
 * of more content.
 */
export function renderMarkdown<Msg>(h: Html.H<Msg>, document: Markdown.Document, options: MarkdownOptions<Msg>) {
  const budget: Budget = { left: maxNodes, cut: false }
  const children = blocks(h, document.blocks, options, budget)
  if (budget.cut) children.push(h.p.class(style("caption md-cut")).children("Message shortened for display."))
  return h.div.children(children)
}

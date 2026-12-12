import * as stylex from "@stylexjs/stylex"

/**
 * The viewer's component styles, compiled to static CSS by StyleX at build time.
 *
 * The theme tokens are the CSS custom properties in `global.css`: light/dark stays a
 * media query on `:root`, so no runtime theme object and no inline style is needed.
 * Keys are the semantic class tokens the DOM already uses; `style()` below keeps
 * those tokens on the element (tests, the page frame and the global element rules
 * read them) and adds the atomic classes each token compiles to.
 */
export const styles = stylex.create({
  // ---- page frame and header -------------------------------------------------
  shell: { display: "grid", gap: "clamp(.5rem, 1.2vw, 1rem)" },
  skip: {
    position: "absolute",
    insetBlockStart: ".65rem",
    insetInlineStart: ".75rem",
    paddingBlock: ".5rem",
    paddingInline: ".8rem",
    backgroundColor: "var(--text)",
    color: "var(--desk)",
    borderRadius: "var(--radius-small)",
    zIndex: 30,
    ":not(:focus)": {
      position: "absolute",
      inlineSize: 1,
      blockSize: 1,
      overflow: "clip",
      clipPath: "inset(50%)",
      whiteSpace: "nowrap"
    },
    "@media (prefers-reduced-motion: no-preference)": {
      transitionProperty: "transform, background-color, color, border-color",
      transitionDuration: "var(--press)",
      transitionTimingFunction: "var(--ease-out)"
    },
    "@media (prefers-reduced-motion: reduce)": { transitionProperty: "none", transform: "none" }
  },
  "visually-hidden": {
    position: "absolute",
    inlineSize: 1,
    blockSize: 1,
    overflow: "clip",
    clipPath: "inset(50%)",
    whiteSpace: "nowrap"
  },
  masthead: { display: "grid", gap: ".15rem" },
  "surface-id": { color: "var(--muted)", fontSize: "var(--small)" },
  "head-tools": { display: "flex", flexWrap: "wrap", alignItems: "baseline", gap: ".1rem 2.5ch" },
  freshness: { fontSize: "var(--small)", color: "var(--muted)" },
  status: { color: "var(--text)" },
  delta: { fontSize: "var(--small)" },
  channels: { display: "flex", flexWrap: "wrap", alignItems: "baseline", gap: ".15rem 1.25ch", fontSize: "var(--small)" },
  "channel-link": {
    display: "inline-flex", alignItems: "center", minBlockSize: 24, minInlineSize: 24, maxInlineSize: "100%",
    "@media (pointer: coarse)": { display: "inline-flex", alignItems: "center", minBlockSize: 44 },
    "@media (prefers-reduced-motion: no-preference)": {
      transitionProperty: "transform, background-color, color, border-color",
      transitionDuration: "var(--press)",
      transitionTimingFunction: "var(--ease-out)",
      ":active": { transform: "scale(.97)" }
    },
    "@media (prefers-reduced-motion: reduce)": { transitionProperty: "none", transform: "none" }
  },
  "channel-current": {
    paddingBlock: ".1rem",
    paddingInline: ".45rem",
    backgroundColor: "var(--hover)",
    color: "var(--text)",
    borderRadius: "var(--radius-small)",
    textDecoration: "none"
  },

  // ---- type utilities --------------------------------------------------------
  mono: {
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace',
    fontVariantLigatures: "none"
  },
  caption: { fontSize: "var(--small)", color: "var(--muted)" },
  empty: { fontSize: "var(--small)", color: "var(--muted)" },
  chip: { paddingInline: ".45ch", borderRadius: 4, fontSize: "var(--small)" },
  new: { backgroundColor: "var(--new-bg)", color: "var(--new-text)" },
  moved: { borderWidth: 1, borderStyle: "solid", borderColor: "var(--frame)", color: "var(--muted)" },
  "next-step": { fontSize: "var(--small)", color: "var(--muted)" },
  "section-heading": { display: "grid", gap: ".2rem" },
  "count-strip": { display: "grid", gap: ".2rem" },
  verified: { margin: 0, fontSize: "var(--small)", color: "var(--muted)" },
  process: { color: "var(--text)" },
  human: { color: "var(--text)" },
  "label-list": { color: "var(--muted)", fontSize: "var(--small)" },
  details: { display: "flex", flexWrap: "wrap", alignItems: "baseline", gap: ".15rem 1.25ch" },
  needs: { display: "flex", flexWrap: "wrap", alignItems: "baseline", gap: ".15rem 1.25ch", color: "var(--muted)", fontSize: "var(--small)" },
  meta: { display: "flex", flexWrap: "wrap", alignItems: "baseline", gap: ".15rem 1.25ch", color: "var(--muted)", fontSize: "var(--small)" },
  "meta-tight": { gap: ".15rem 1ch" },
  outcome: {
    paddingInlineStart: ".6ch",
    borderInlineStartWidth: 2,
    borderInlineStartStyle: "solid",
    borderInlineStartColor: "var(--border-subtle)",
    color: "var(--muted)"
  },
  "more-dependencies": { whiteSpace: "nowrap" },
  main: { minInlineSize: 0, paddingBlockStart: "clamp(.75rem, 1.5vw, 1.25rem)" },
  overview: { display: "grid", gap: "clamp(.75rem, 1.5vw, 1.25rem)" },
  "list-view": { display: "grid", gap: "clamp(.75rem, 1.5vw, 1.25rem)" },
  goal: { display: "grid", gap: "clamp(.75rem, 1.5vw, 1.25rem)" },

  // ---- search ----------------------------------------------------------------
  search: {
    display: "inline-flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: ".15rem .75ch",
    "@media (max-width: 32rem)": { flexBasis: "100%" }
  },
  "search-input": {
    minBlockSize: 24,
    fontFamily: "inherit",
    fontSize: "var(--small)",
    color: "var(--text)",
    backgroundColor: "var(--desk)",
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: "var(--frame)",
    borderRadius: "var(--radius-small)",
    inlineSize: "22ch",
    paddingBlock: 0,
    paddingInline: ".5rem",
    "::placeholder": { color: "var(--muted)", opacity: 1 },
    "@media (max-width: 32rem)": { inlineSize: "auto", flex: "1 1 12ch", minInlineSize: 0 },
    "@media (pointer: coarse)": { minBlockSize: 44 }
  },
  "search-button": {
    minBlockSize: 24,
    fontFamily: "inherit",
    fontSize: "var(--small)",
    color: "var(--text)",
    backgroundColor: "var(--desk)",
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: "var(--frame)",
    borderRadius: "var(--radius-small)",
    paddingBlock: 0,
    paddingInline: ".7rem",
    cursor: "pointer",
    "@media (hover: hover) and (pointer: fine)": { ":hover": { backgroundColor: "var(--hover)" } },
    "@media (pointer: coarse)": { minBlockSize: 44, paddingInline: "1rem" },
    "@media (prefers-reduced-motion: no-preference)": {
      transitionProperty: "transform, background-color, color, border-color",
      transitionDuration: "var(--press)",
      transitionTimingFunction: "var(--ease-out)",
      ":active": { transform: "scale(.97)" }
    },
    "@media (prefers-reduced-motion: reduce)": { transitionProperty: "none", transform: "none" }
  },
  "search-hint": {
    flexBasis: "100%",
    fontSize: "var(--small)",
    color: "var(--text)",
    ":empty": { display: "none" }
  },
  "search-results": {
    display: "grid",
    gap: ".5rem",
    padding: "var(--pad)",
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: "var(--frame)",
    borderRadius: "var(--radius)"
  },
  "search-results-rail": { borderWidth: 0, padding: 0 },
  "search-status": { fontSize: "var(--small)", color: "var(--text)" },
  results: { display: "grid", borderBlockStartWidth: 1, borderBlockStartStyle: "solid", borderBlockStartColor: "var(--frame)" },
  result: {
    display: "grid",
    gap: ".2rem",
    minInlineSize: 0,
    paddingBlock: ".5rem",
    paddingInline: 0,
    ":not(:first-child)": {
      borderBlockStartWidth: 1,
      borderBlockStartStyle: "solid",
      borderBlockStartColor: "var(--border-subtle)"
    }
  },
  "result-selected": {
    backgroundColor: "var(--selected-bg)",
    paddingInline: ".5rem",
    marginInline: "-.5rem"
  },
  "result-link": { color: "var(--title)", fontWeight: 600 },
  "result-mono": { color: "var(--link)", fontWeight: 400 },
  excerpt: { fontSize: "var(--small)", color: "var(--muted)" },
  "excerpt-mark": { backgroundColor: "var(--pick)", color: "var(--text)", borderRadius: 2, paddingInline: 1 },
  "search-actions": { display: "flex", flexWrap: "wrap", alignItems: "center", gap: ".5rem" },
  "search-action": {
    minBlockSize: 24,
    paddingBlock: 0,
    paddingInline: ".7rem",
    fontFamily: "inherit",
    fontSize: "var(--small)",
    color: "var(--text)",
    backgroundColor: "var(--desk)",
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: "var(--frame)",
    borderRadius: "var(--radius-small)",
    cursor: "pointer",
    ":disabled": { color: "var(--muted)", cursor: "default" },
    "@media (hover: hover) and (pointer: fine)": { ":hover:not(:disabled)": { backgroundColor: "var(--hover)" } },
    "@media (pointer: coarse)": { minBlockSize: 44, paddingInline: "1rem" },
    "@media (prefers-reduced-motion: no-preference)": {
      transitionProperty: "transform, background-color, color, border-color",
      transitionDuration: "var(--press)",
      transitionTimingFunction: "var(--ease-out)",
      ":active": { transform: "scale(.97)" }
    },
    "@media (prefers-reduced-motion: reduce)": { transitionProperty: "none", transform: "none" }
  },

  // ---- view tabs (the anchors inside the SDK's custom elements) ---------------
  "tab-link": {
    paddingBlock: ".45rem",
    paddingInline: ".7rem",
    color: "var(--muted)",
    textDecoration: "none",
    borderBlockEndWidth: 2,
    borderBlockEndStyle: "solid",
    borderBlockEndColor: "transparent",
    marginBlockEnd: -1,
    "@media (max-width: 26rem)": { paddingInline: ".3rem", fontSize: "var(--small)" },
    "[aria-selected=\"true\"]": { color: "var(--text)", borderBlockEndColor: "var(--text)" },
    ":focus-visible": { outlineWidth: 2, outlineStyle: "solid", outlineColor: "var(--link)", outlineOffset: -3 },
    "@media (hover: hover) and (pointer: fine)": { ":hover": { color: "var(--text)", textDecoration: "none" } },
    "@media (pointer: coarse)": { paddingBlock: ".7rem" },
    "@media (prefers-reduced-motion: no-preference)": {
      transitionProperty: "transform, background-color, color, border-color",
      transitionDuration: "var(--press)",
      transitionTimingFunction: "var(--ease-out)",
      ":active": { transform: "scale(.97)" }
    },
    "@media (prefers-reduced-motion: reduce)": { transitionProperty: "none", transform: "none" }
  },

  // ---- counts ----------------------------------------------------------------
  counts: {
    display: "grid",
    gridTemplateColumns: "repeat(10, minmax(0, 1fr))",
    gap: "0 .25rem",
    alignItems: "start",
    "@media (max-width: 47rem)": { gridTemplateColumns: "repeat(2, minmax(0, 1.4fr)) repeat(8, minmax(0, 1fr))" },
    "@container rail (max-width: 47rem)": { gridTemplateColumns: "repeat(2, minmax(0, 1.4fr)) repeat(8, minmax(0, 1fr))" }
  },
  count: { display: "contents" },
  "count-holds": { "--count-column": 1 },
  "count-leased": { "--count-column": 3 },
  "count-ready": { "--count-column": 5 },
  "count-waiting": { "--count-column": 7 },
  "count-settled": { "--count-column": 9 },
  "count-cell": { gridColumn: "var(--count-column) / span 2" },
  "count-dt": { gridRow: 1, color: "var(--muted)", fontSize: "var(--small)" },
  "count-dt-holds": { "@media (min-width: 20rem) and (max-width: 23rem)": { whiteSpace: "nowrap" } },
  "count-number": { gridRow: 2, fontSize: "1.35rem", fontWeight: 600, lineHeight: 1.2 },
  "count-detail": {
    gridRow: 3,
    color: "var(--muted)",
    fontSize: "var(--small)",
    "@media (max-width: 23rem)": { lineHeight: 1.3 }
  },
  "count-detail-leased": {
    "@media (max-width: 47rem)": { gridColumn: "1 / 5", gridRow: 4 },
    "@container rail (max-width: 47rem)": { gridColumn: "1 / 5", gridRow: 4 }
  },
  "count-detail-waiting": {
    "@media (max-width: 47rem)": { gridColumn: "5 / -1", gridRow: 4, justifySelf: "end" },
    "@container rail (max-width: 47rem)": { gridColumn: "5 / -1", gridRow: 4, justifySelf: "end" }
  },
  "count-detail-settled": {
    "@media (max-width: 47rem)": { gridColumn: "7 / -1", justifySelf: "end" },
    "@container rail (max-width: 47rem)": { gridColumn: "7 / -1", justifySelf: "end" }
  },

  // ---- lanes, groups and cards ----------------------------------------------
  lanes: {
    display: "grid",
    gap: "clamp(1.15rem, 2.2vw, 1.75rem) 1.25rem",
    alignItems: "start",
    "@media (min-width: 1100px)": { gridTemplateColumns: "repeat(6, minmax(0, 1fr))" },
    "@container rail (max-width: 52rem)": { gridTemplateColumns: "minmax(0, 1fr)" }
  },
  /* Overview lanes are hairline-separated sections, not boxed cards. */
  lane: {
    display: "grid",
    gap: ".45rem",
    minInlineSize: 0,
    padding: "var(--pad)",
    borderBlockStartWidth: 1,
    borderBlockStartStyle: "solid",
    borderBlockStartColor: "var(--frame)"
  },
  "lane-span": {
    "@media (min-width: 1100px)": { gridColumn: "span 2" },
    "@container rail (max-width: 52rem)": { gridColumn: "auto" }
  },
  "lane-span-wide": {
    "@media (min-width: 1100px)": { gridColumn: "span 3" },
    "@container rail (max-width: 52rem)": { gridColumn: "auto" }
  },
  "lane-title": { marginBlockEnd: ".35rem", textWrap: "balance" },
  "group-title": { marginBlockEnd: ".35rem" },
  "task-state-title": { marginBlockEnd: ".35rem" },
  group: {
    display: "grid",
    gap: ".45rem",
    minInlineSize: 0,
    padding: "var(--pad)",
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: "var(--frame)",
    borderRadius: "var(--radius)"
  },
  evidence: { display: "grid", gap: ".45rem", minInlineSize: 0 },
  cards: { display: "grid" },
  "cards-bleed": {
    marginBlockStart: 0,
    marginInline: "calc(-1 * var(--pad))",
    marginBlockEnd: "calc(-1 * var(--pad))"
  },
  "cards-frame": {
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: "var(--frame)",
    borderRadius: "var(--radius)"
  },
  card: {
    minInlineSize: 0,
    paddingBlock: ".5rem",
    paddingInline: "var(--pad)",
    display: "grid",
    gap: ".3rem",
    ":not(:first-child)": {
      borderBlockStartWidth: 1,
      borderBlockStartStyle: "solid",
      borderBlockStartColor: "var(--border-subtle)"
    }
  },
  "task-state": {
    padding: "var(--pad)",
    paddingBlockStart: "var(--pad)",
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: "var(--frame)",
    borderRadius: "var(--radius)"
  },
  gate: {
    backgroundColor: "var(--alert)",
    borderColor: "var(--alert-line)",
    "--muted": "var(--alert-muted)",
    "--link": "var(--alert-link)"
  },
  "gate-overview": {
    "@media (max-width: 32rem)": { paddingBlock: ".4rem" },
    "@media (max-width: 23rem)": { gap: ".16rem" }
  },
  "task-state-gate-title": { color: "var(--alert-line)" },
  hold: { display: "grid", gap: ".12rem" },
  "hold-kind": { color: "var(--muted)", fontSize: "var(--small)" },
  question: { lineHeight: 1.45 },
  "question-overview": { "@media (max-width: 23rem)": { lineHeight: 1.35 } },
  "board-text": { whiteSpace: "pre-wrap" },
  markdown: { whiteSpace: "normal", lineHeight: 1.6 },
  clamp: {
    display: "-webkit-box",
    WebkitBoxOrient: "vertical",
    WebkitLineClamp: 6,
    lineClamp: 6,
    overflow: "clip",
    ":focus-within": { display: "block", overflow: "visible" }
  },
  disclosure: {
    minInlineSize: 24,
    minBlockSize: 24,
    fontFamily: "inherit",
    fontSize: "var(--small)",
    color: "var(--link)",
    backgroundColor: "transparent",
    borderWidth: 0,
    padding: 0,
    cursor: "pointer",
    "@media (pointer: coarse)": { minBlockSize: 44 },
    "@media (prefers-reduced-motion: no-preference)": {
      transitionProperty: "transform, background-color, color, border-color",
      transitionDuration: "var(--press)",
      transitionTimingFunction: "var(--ease-out)",
      ":active": { transform: "scale(.97)" }
    },
    "@media (prefers-reduced-motion: reduce)": { transitionProperty: "none", transform: "none" }
  },
  "dep-toggle": {
    minInlineSize: 24,
    minBlockSize: 24,
    padding: 0,
    fontFamily: "inherit",
    fontSize: "var(--small)",
    color: "var(--link)",
    backgroundColor: "transparent",
    borderWidth: 0,
    cursor: "pointer",
    "@media (pointer: coarse)": { minBlockSize: 44, paddingBlock: ".6rem" },
    "@media (prefers-reduced-motion: no-preference)": {
      transitionProperty: "transform, background-color, color, border-color",
      transitionDuration: "var(--press)",
      transitionTimingFunction: "var(--ease-out)",
      ":active": { transform: "scale(.97)" }
    },
    "@media (prefers-reduced-motion: reduce)": { transitionProperty: "none", transform: "none" }
  },

  // ---- dependency tree -------------------------------------------------------
  "dep-tree": { flexBasis: "100%", display: "grid", gap: ".1rem", paddingBlockStart: ".1rem" },
  "dep-title": { fontSize: "var(--small)" },
  "dep-branch": {
    display: "grid",
    gap: ".1rem",
    marginInlineStart: ".75ch",
    paddingInlineStart: "1.1ch",
    borderInlineStartWidth: 1,
    borderInlineStartStyle: "solid",
    borderInlineStartColor: "var(--frame)"
  },
  "dep-node": { lineHeight: 1.5, overflowWrap: "anywhere" },
  stops: { color: "var(--muted)" },
  "dep-state": { color: "var(--muted)", fontSize: "var(--small)" },
  "dep-stop": { color: "var(--muted)", fontSize: "var(--small)", whiteSpace: "nowrap" },
  "dep-more": { color: "var(--muted)", fontSize: "var(--small)" },

  // ---- leases and filters ----------------------------------------------------
  lease: { display: "grid", gap: ".2rem", fontSize: "var(--small)" },
  "lease-scale": {
    display: "grid",
    gridTemplateColumns: "minmax(3rem, 1fr) auto",
    alignItems: "center",
    gap: ".15rem 1ch"
  },
  "lease-mono": { "@media (min-width: 100rem)": { fontSize: "1.6rem", lineHeight: 1.15 } },
  "lease-bar": {
    appearance: "none",
    inlineSize: "100%",
    blockSize: 4,
    borderWidth: 0,
    borderRadius: 999,
    backgroundColor: "var(--frame)",
    overflow: "hidden",
    "::-webkit-progress-bar": { backgroundColor: "var(--frame)" },
    "::-webkit-progress-value": { backgroundColor: "var(--text)", borderRadius: 999 },
    "::-moz-progress-bar": { backgroundColor: "var(--text)", borderRadius: 999 }
  },
  filter: {
    display: "flex",
    flexWrap: "wrap",
    gap: ".15rem 1.75ch",
    minInlineSize: 0,
    margin: 0,
    borderWidth: 0,
    padding: 0
  },
  "filter-label": {
    display: "inline-flex",
    alignItems: "center",
    minBlockSize: 24,
    gap: ".6ch",
    fontSize: "var(--small)",
    cursor: "pointer"
  },
  "filter-input": {
    appearance: "none",
    inlineSize: 24,
    blockSize: 24,
    margin: 0,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: "var(--frame)",
    borderRadius: 4,
    backgroundColor: "var(--desk)",
    cursor: "inherit",
    ":checked": { padding: 4, backgroundColor: "var(--text)", backgroundClip: "content-box" }
  },
  "filter-legend": { padding: 0, fontSize: "var(--small)", color: "var(--muted)" },

  // ---- activity --------------------------------------------------------------
  activity: {
    display: "grid",
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: "var(--frame)",
    borderRadius: "var(--radius)"
  },
  "activity-row": {
    display: "grid",
    gridTemplateColumns: "6rem minmax(0, 1fr)",
    gap: ".5rem",
    minInlineSize: 0,
    paddingBlock: ".5rem",
    paddingInline: "var(--pad)",
    ":not(:first-child)": {
      borderBlockStartWidth: 1,
      borderBlockStartStyle: "solid",
      borderBlockStartColor: "var(--border-subtle)"
    },
    "@media (max-width: 32rem)": { gridTemplateColumns: "minmax(0, 1fr)" },
    "@container rail (max-width: 32rem)": { gridTemplateColumns: "minmax(0, 1fr)" }
  },
  "activity-time": {
    display: "grid",
    alignContent: "start",
    gap: ".25rem",
    minInlineSize: 0,
    color: "var(--muted)",
    fontSize: "var(--small)",
    "@media (max-width: 32rem)": { display: "flex", flexWrap: "wrap", alignItems: "baseline", gap: ".15rem 1.5ch" },
    "@container rail (max-width: 32rem)": { display: "flex", flexWrap: "wrap", alignItems: "baseline", gap: ".15rem 1.5ch" }
  },
  "activity-time-mono": { color: "var(--text)" },
  "activity-body": {
    display: "grid",
    alignContent: "start",
    gap: ".25rem",
    minInlineSize: 0,
    gridTemplateColumns: "minmax(0, 1fr)"
  },
  "parent-preview": { color: "var(--muted)", fontSize: "var(--small)" },

  // ---- thread and discussion -------------------------------------------------
  thread: { maxInlineSize: "76ch", scrollMarginTop: "calc(var(--sticky-nav) + .25rem)" },
  "thread-back": {
    justifySelf: "start",
    "@media (pointer: coarse)": { display: "inline-flex", alignItems: "center", minBlockSize: 44 }
  },
  "thread-nav": {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "baseline",
    gap: ".15rem 1.25ch",
    justifyContent: "space-between",
    fontSize: "var(--small)"
  },
  "nav-link": {
    "@media (pointer: coarse)": { display: "inline-flex", alignItems: "center", minBlockSize: 44 },
    "@media (prefers-reduced-motion: no-preference)": {
      transitionProperty: "transform, background-color, color, border-color",
      transitionDuration: "var(--press)",
      transitionTimingFunction: "var(--ease-out)",
      ":active": { transform: "scale(.97)" }
    },
    "@media (prefers-reduced-motion: reduce)": { transitionProperty: "none", transform: "none" }
  },
  discussion: {
    display: "grid",
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: "var(--frame)",
    borderRadius: "var(--radius)"
  },
  "discussion-item": {
    display: "grid",
    gap: ".2rem",
    minInlineSize: 0,
    paddingBlock: ".5rem",
    paddingInline: "var(--pad)",
    scrollMarginTop: "calc(var(--sticky-nav) + .5rem)",
    ":not(:first-child)": {
      borderBlockStartWidth: 1,
      borderBlockStartStyle: "solid",
      borderBlockStartColor: "var(--border-subtle)"
    }
  },
  "discussion-author": { color: "var(--text)", fontWeight: 600 },
  marked: { backgroundColor: "var(--pick)", borderRadius: "var(--radius-small)" },
  date: { fontSize: "var(--small)", color: "var(--muted)" },

  // ---- workspace, panes and the running rail ---------------------------------
  workspace: {
    display: "block",
    minInlineSize: 0,
    overflowAnchor: "none",
    "@media (min-width: 46.875rem)": {
      display: "grid",
      gridTemplateColumns: "minmax(0, 1fr) minmax(0, 1.12fr)",
      alignItems: "start"
    }
  },
  "pane-list": {
    display: "none",
    minInlineSize: 0,
    "@media (min-width: 46.875rem)": {
      display: "block",
      paddingInlineEnd: "clamp(.75rem, 1.5vw, 1.25rem)",
      containerType: "inline-size",
      containerName: "rail"
    }
  },
  "pane-detail": {
    minInlineSize: 0,
    "@media (min-width: 46.875rem)": {
      position: "sticky",
      insetBlockStart: "var(--sticky-nav)",
      maxBlockSize: "calc(100dvh - var(--sticky-nav) - 1.25rem)",
      overflowY: "auto",
      overflowX: "hidden",
      overscrollBehavior: "contain",
      paddingInlineStart: "clamp(.75rem, 1.5vw, 1.25rem)",
      borderInlineStartWidth: 1,
      borderInlineStartStyle: "solid",
      borderInlineStartColor: "var(--border-subtle)"
    }
  },
  page: {
    display: "block",
    "@media (min-width: 71.25rem)": {
      display: "grid",
      gridTemplateColumns: "minmax(0, 1fr) minmax(16rem, 22rem)",
      gap: "clamp(1.15rem, 2.2vw, 1.75rem)",
      alignItems: "start"
    }
  },
  running: {
    display: "grid",
    gap: ".45rem",
    marginBlockStart: "clamp(1.15rem, 2.2vw, 1.75rem)",
    borderBlockStartWidth: 1,
    borderBlockStartStyle: "solid",
    borderBlockStartColor: "var(--frame)",
    paddingBlockStart: ".75rem",
    "@media (min-width: 71.25rem)": {
      marginBlockStart: "clamp(.75rem, 1.5vw, 1.25rem)",
      borderBlockStartWidth: 0,
      borderInlineStartWidth: 1,
      borderInlineStartStyle: "solid",
      borderInlineStartColor: "var(--border-subtle)",
      padding: 0,
      paddingInlineStart: "clamp(.75rem, 1.5vw, 1.25rem)"
    }
  },
  "running-columns": {
    display: "grid",
    gap: "1.25rem",
    alignItems: "start",
    "@media (min-width: 71.25rem)": { gridTemplateColumns: "minmax(0, 1fr)", gap: ".9rem" }
  },
  "running-column": { display: "grid", gap: ".3rem", minInlineSize: 0 },
  "running-column-title": { fontSize: "var(--small)" },
  "running-list": { display: "grid" },
  "running-row": {
    display: "grid",
    gap: ".1rem",
    minInlineSize: 0,
    paddingBlock: ".3rem",
    ":not(:first-child)": {
      borderBlockStartWidth: 1,
      borderBlockStartStyle: "solid",
      borderBlockStartColor: "var(--border-subtle)"
    }
  },
  "running-link": {
    color: "var(--title)",
    fontWeight: 600,
    overflowWrap: "anywhere",
    "@media (pointer: coarse)": { display: "inline-flex", alignItems: "center", minBlockSize: 44 }
  },
  "running-mono": { color: "var(--link)", fontWeight: 400 },
  "running-name": { color: "var(--text)", fontWeight: 600, overflowWrap: "anywhere" },
  "running-agent-head": {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "baseline",
    justifyContent: "space-between",
    gap: ".2rem .75ch"
  },
  "presence-badge": {
    display: "inline-flex",
    alignItems: "center",
    gap: ".45ch",
    fontSize: "var(--small)",
    color: "var(--muted)",
    whiteSpace: "nowrap"
  },
  "presence-live": { color: "var(--text)", fontWeight: 500 },
  "presence-dot": {
    display: "inline-block",
    inlineSize: 7,
    blockSize: 7,
    borderRadius: "50%",
    flexShrink: 0,
    backgroundColor: "var(--muted)"
  },
  "presence-dot-working": { backgroundColor: "var(--link)" },
  "presence-dot-done": { backgroundColor: "var(--border-strong)" },
  "running-model": { fontSize: "var(--small)", color: "var(--muted)", overflowWrap: "anywhere" },
  "running-note": { fontSize: "var(--small)", color: "var(--muted)", overflowWrap: "anywhere" },

  // ---- read-only stories strip, reader and archive ---------------------------
  "stories-strip": {
    display: "grid",
    gap: ".5rem",
    paddingBlockEnd: ".25rem"
  },
  "stories-head": {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "baseline",
    justifyContent: "space-between",
    gap: ".25rem 1ch"
  },
  "stories-row": {
    display: "grid",
    gridTemplateColumns: "repeat(auto-fill, minmax(min(100%, 15rem), 1fr))",
    gap: ".5rem"
  },
  "story-trigger": {
    display: "grid",
    gap: ".2rem",
    textAlign: "start",
    fontFamily: "inherit",
    fontSize: "var(--fs)",
    color: "var(--text)",
    backgroundColor: "var(--desk)",
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: "var(--frame)",
    borderRadius: "var(--radius)",
    paddingBlock: ".5rem",
    paddingInline: ".65rem",
    minBlockSize: 44,
    minInlineSize: 0,
    cursor: "pointer",
    "@media (hover: hover) and (pointer: fine)": { ":hover": { backgroundColor: "var(--hover)", borderColor: "var(--border-strong)" } },
    "@media (prefers-reduced-motion: no-preference)": {
      transitionProperty: "transform, background-color, color, border-color",
      transitionDuration: "var(--press)",
      transitionTimingFunction: "var(--ease-out)",
      ":active": { transform: "scale(.97)" }
    },
    "@media (prefers-reduced-motion: reduce)": { transitionProperty: "none", transform: "none" }
  },
  "story-title": {
    display: "flex",
    alignItems: "center",
    gap: ".5ch",
    fontWeight: 600,
    color: "var(--title)",
    overflowWrap: "anywhere"
  },
  "story-dot": {
    display: "inline-block",
    inlineSize: 7,
    blockSize: 7,
    borderRadius: "50%",
    flexShrink: 0,
    backgroundColor: "var(--link)"
  },
  "story-meta": { fontSize: "var(--small)", color: "var(--muted)" },
  "story-reader": {
    display: "grid",
    gap: ".75rem",
    scrollMarginBlockStart: "4.5rem",
    backgroundColor: "var(--desk)",
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: "var(--border-strong)",
    borderRadius: "var(--radius)",
    paddingBlock: ".85rem",
    paddingInline: "clamp(.75rem, 1.5vw, 1.15rem)",
    marginBlockEnd: "clamp(.75rem, 1.5vw, 1.25rem)"
  },
  "story-progress": {
    display: "flex",
    gap: ".3rem"
  },
  "story-segment": {
    flex: "1 1 0",
    blockSize: 3,
    borderRadius: 2,
    backgroundColor: "var(--frame)"
  },
  "story-segment-done": { backgroundColor: "var(--text)" },
  "story-reader-head": {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "flex-start",
    justifyContent: "space-between",
    gap: ".4rem 1rem"
  },
  "story-reader-heading": { display: "grid", gap: ".15rem", minInlineSize: 0 },
  "story-reader-title": { fontSize: "1.05rem", fontWeight: 600, color: "var(--title)" },
  "story-reader-body": {
    borderBlockStartWidth: 1,
    borderBlockStartStyle: "solid",
    borderBlockStartColor: "var(--border-subtle)",
    paddingBlockStart: ".7rem",
    minInlineSize: 0
  },
  "story-reader-foot": {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: ".5rem 1rem",
    borderBlockStartWidth: 1,
    borderBlockStartStyle: "solid",
    borderBlockStartColor: "var(--border-subtle)",
    paddingBlockStart: ".65rem"
  },
  "story-nav": { display: "flex", flexWrap: "wrap", alignItems: "center", gap: ".5rem" },
  "story-button": {
    minBlockSize: 28,
    minInlineSize: 28,
    scrollMarginBlockStart: "4.5rem",
    paddingBlock: ".2rem",
    paddingInline: ".7rem",
    fontFamily: "inherit",
    fontSize: "var(--small)",
    color: "var(--text)",
    backgroundColor: "var(--desk)",
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: "var(--frame)",
    borderRadius: "var(--radius-small)",
    cursor: "pointer",
    ":disabled": { color: "var(--muted)", cursor: "default" },
    "@media (hover: hover) and (pointer: fine)": { ":hover:not(:disabled)": { backgroundColor: "var(--hover)" } },
    "@media (pointer: coarse)": { minBlockSize: 44, paddingInline: "1rem" },
    "@media (prefers-reduced-motion: no-preference)": {
      transitionProperty: "transform, background-color, color, border-color",
      transitionDuration: "var(--press)",
      transitionTimingFunction: "var(--ease-out)",
      ":active": { transform: "scale(.97)" }
    },
    "@media (prefers-reduced-motion: reduce)": { transitionProperty: "none", transform: "none" }
  },
  "story-link": {
    display: "inline-flex",
    alignItems: "center",
    minBlockSize: 28,
    minInlineSize: 28,
    fontSize: "var(--small)",
    "@media (pointer: coarse)": { minBlockSize: 44 }
  },
  "story-archive": {
    display: "grid",
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: "var(--frame)",
    borderRadius: "var(--radius)"
  },
  "story-archive-item": {
    display: "grid",
    gap: ".35rem",
    paddingBlock: ".65rem",
    paddingInline: "var(--pad)",
    minInlineSize: 0,
    ":not(:first-child)": {
      borderBlockStartWidth: 1,
      borderBlockStartStyle: "solid",
      borderBlockStartColor: "var(--border-subtle)"
    }
  },
  "story-archive-title": { fontSize: "var(--fs)", fontWeight: 600, color: "var(--title)", overflowWrap: "anywhere" },
  "story-archive-actions": { display: "flex", flexWrap: "wrap", alignItems: "center", gap: ".5rem 1.25ch" },

  // ---- shared selection and press states -------------------------------------
  "is-selected": { boxShadow: "inset 2px 0 0 var(--selected-bar)" },
  "selected-surface": { backgroundColor: "var(--selected-bg)" },
  primary: {
    "@media (pointer: coarse)": { display: "inline-flex", alignItems: "center", minBlockSize: 44 },
    "@media (prefers-reduced-motion: no-preference)": {
      transitionProperty: "transform, background-color, color, border-color",
      transitionDuration: "var(--press)",
      transitionTimingFunction: "var(--ease-out)",
      ":active": { transform: "scale(.97)" }
    },
    "@media (prefers-reduced-motion: reduce)": { transitionProperty: "none", transform: "none" }
  }
})

/** Markdown body typography. The parser emits bare block elements, so each block
 *  carries its own atom instead of a descendant rule in a stylesheet. */
export const markdownStyles = stylex.create({
  "md-p": {
    marginBlockStart: ".45rem",
    marginBlockEnd: ".45rem",
    ":first-child": { marginBlockStart: 0 },
    ":last-child": { marginBlockEnd: 0 }
  },
  "md-list": {
    marginBlockStart: ".45rem",
    marginBlockEnd: ".45rem",
    paddingInlineStart: "1.4rem",
    ":first-child": { marginBlockStart: 0 },
    ":last-child": { marginBlockEnd: 0 }
  },
  "md-li": { ":not(:first-child)": { marginBlockStart: ".15rem" } },
  "md-h1": { marginBlockStart: ".65rem", marginBlockEnd: ".3rem", lineHeight: 1.25, fontSize: "1.35rem", ":first-child": { marginBlockStart: 0 }, ":last-child": { marginBlockEnd: 0 } },
  "md-h2": { marginBlockStart: ".65rem", marginBlockEnd: ".3rem", lineHeight: 1.25, fontSize: "1.2rem", ":first-child": { marginBlockStart: 0 }, ":last-child": { marginBlockEnd: 0 } },
  "md-h3": { marginBlockStart: ".65rem", marginBlockEnd: ".3rem", lineHeight: 1.25, fontSize: "1.1rem", ":first-child": { marginBlockStart: 0 }, ":last-child": { marginBlockEnd: 0 } },
  "md-h4": { marginBlockStart: ".65rem", marginBlockEnd: ".3rem", lineHeight: 1.25, fontSize: "1rem", ":first-child": { marginBlockStart: 0 }, ":last-child": { marginBlockEnd: 0 } },
  "md-h5": { marginBlockStart: ".65rem", marginBlockEnd: ".3rem", lineHeight: 1.25, fontSize: "1rem", ":first-child": { marginBlockStart: 0 }, ":last-child": { marginBlockEnd: 0 } },
  "md-h6": { marginBlockStart: ".65rem", marginBlockEnd: ".3rem", lineHeight: 1.25, fontSize: "1rem", ":first-child": { marginBlockStart: 0 }, ":last-child": { marginBlockEnd: 0 } },
  "md-code": {
    overflowX: "auto",
    marginBlockStart: ".45rem",
    marginBlockEnd: ".45rem",
    paddingBlock: ".4rem",
    paddingInline: ".6rem",
    backgroundColor: "var(--surface-subtle)",
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: "var(--border-subtle)",
    borderRadius: 4,
    whiteSpace: "pre",
    fontSize: "var(--small)",
    ":first-child": { marginBlockStart: 0 },
    ":last-child": { marginBlockEnd: 0 }
  },
  "md-inline-code": {
    paddingBlock: ".05rem",
    paddingInline: ".3rem",
    backgroundColor: "var(--surface-subtle)",
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: "var(--border-subtle)",
    borderRadius: 3,
    fontSize: ".95em"
  },
  "md-blockquote": {
    marginBlockStart: ".45rem",
    marginBlockEnd: ".45rem",
    paddingInlineStart: ".7rem",
    borderInlineStartWidth: 3,
    borderInlineStartStyle: "solid",
    borderInlineStartColor: "var(--border-strong)",
    color: "var(--muted)",
    ":first-child": { marginBlockStart: 0 },
    ":last-child": { marginBlockEnd: 0 }
  },
  "md-table": {
    marginBlockStart: ".45rem",
    marginBlockEnd: ".45rem",
    borderCollapse: "collapse",
    display: "block",
    overflowX: "auto",
    ":first-child": { marginBlockStart: 0 },
    ":last-child": { marginBlockEnd: 0 }
  },
  "md-th": {
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: "var(--border-subtle)",
    paddingBlock: ".2rem",
    paddingInline: ".45rem",
    textAlign: "start",
    backgroundColor: "var(--surface-subtle)"
  },
  "md-td": {
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: "var(--border-subtle)",
    paddingBlock: ".2rem",
    paddingInline: ".45rem",
    textAlign: "start"
  },
  "md-image": { color: "var(--muted)", fontSize: "var(--small)" },
  "md-hr": {
    borderWidth: 0,
    borderBlockStartWidth: 1,
    borderBlockStartStyle: "solid",
    borderBlockStartColor: "var(--border-subtle)",
    marginBlockStart: ".6rem",
    marginBlockEnd: ".6rem"
  },
  "md-link": { color: "var(--link)", textDecoration: "underline", textUnderlineOffset: 2 },
  "md-cut": { marginBlockStart: ".3rem" }
})

type Atom = Parameters<typeof stylex.props>[number]

const entries: Record<string, Atom> = styles as unknown as Record<string, Atom>
const markdownEntries: Record<string, Atom> = markdownStyles as unknown as Record<string, Atom>

/**
 * Appends the atomic classes for every semantic token on an element.
 *
 * The tokens themselves stay in the `class` attribute: the visual tests, the
 * `:where(...)` element rules in `global.css` and the DOM contract read them, while
 * the StyleX atoms carry the declarations. Unknown tokens pass through untouched, so
 * a class that is only a test hook costs nothing.
 */
export const style = (...tokens: ReadonlyArray<string | false | null | undefined>): string => {
  const names: Array<string> = []
  const atoms: Array<Atom> = []
  for (const token of tokens) {
    if (!token) continue
    for (const name of token.split(/\s+/)) {
      if (!name) continue
      names.push(name)
      const atom = entries[name] ?? markdownEntries[name]
      if (atom !== undefined) atoms.push(atom)
    }
  }
  const className = stylex.props(...atoms).className
  return className === undefined ? names.join(" ") : `${names.join(" ")} ${className}`
}

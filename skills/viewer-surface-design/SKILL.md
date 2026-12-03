---
name: viewer-surface-design
description: Design or substantially improve the omp-board viewer's operator-facing surface (overview, queue, settled, activity, threads) using evidence-led information architecture, restrained typography and honest data presentation. Adapted for a private, read-only, locally-served operator surface. Use when changing viewer layout, hierarchy, copy, density, motion or evidence presentation; not for backend or board-protocol work.
---

# Design the omp-board viewer surface

> Adapted from https://github.com/MatiSolina/busy/blob/main/docs/vercel-design.md (Apache-2.0, upstream at commit 3dd91e1) for the omp-board viewer: a private, single-operator, read-only surface behind Tailscale Serve. Layout and hierarchy borrow Linear's UI refresh principles (https://linear.app/now/how-we-redesigned-the-linear-ui), motion borrows Emil Kowalski's `emil-design-eng` principles (https://github.com/emilkowalski/skills), and phone/foldable ergonomics borrow Apple's Human Interface Guidelines on touch and adaptable layouts. These are craft references for how to compose the surface, not additional brands to copy.
> **Adaptation overrides — these outrank every upstream rule below:**
> 1. **No Vercel authorship, shell, logos or wordmark.** Authorship is "omp-board / read-only operator surface"; identity is text, not brand assets.
> 2. **Nothing leaves the machine.** No Google Fonts, remote stylesheets, remote images or third-party JavaScript. Self-host Geist for body text and Nebula Sans for headings; keep device monospace for IDs and timestamps. Fontsource 5.3.0 Latin WOFF2 assets and their licenses live in viewer/fonts.
> 3. **The host is Effect UI / Effect Machine / UI SDK**, not HTML templates. `vbg-*` class names and tokens are upstream implementation detail: translate their intent into the viewer's own CSS custom properties and component structure. Never add a parallel stylesheet.
> 4. **Read-only by design.** No calculator, mutation or interactive-data primitives apply; upstream interaction guidance applies only to disclosure, navigation and refresh, which already exist.
> 5. **Privacy primitives are non-negotiable**: holder identities stay hidden, board text is rendered as safe Markdown with no raw HTML and no remote assets, GET-only, existing CSP and Tailscale identity gate are preserved. A composition change that weakens any of these is a failure regardless of visual quality.
> 6. **The skin is a Vercel-style product surface** (Eric's choice, 2026-11-28; tokens and globals in `viewer/ui/src/global.css`, component styles in `viewer/ui/src/styles.ts`). Neutral background and text, grey secondary text, one blue link accent, hairline borders, small radii, underline tabs. Light and dark follow `prefers-color-scheme` with equal hierarchy; there is no theme switcher. Red is the single earned state colour and means "a person must act" and nothing else. Emphasis comes from size, weight and placement, never from color alone. The rules on honesty, hierarchy, density, 12px text, 24px targets and contrast (4.5:1 for every text pair) hold in both themes. On top of that Vercel base, apply three subordinate craft traditions: **Linear's** quiet layout and hierarchy (chrome quieter than content, one crisp active-row indicator, aligned metadata scan lines, earned hairline dividers instead of nested boxes); **Apple's** phone and foldable ergonomics (one-handed cover-screen flow with safe-area insets, comfortable touch rhythm, a compact sticky navigation bar, exact Back/scroll/focus restoration, and a `>=750px` list+reader split pane that keeps the same selection across fold/unfold); and **Emil Kowalski's** motion discipline (strong ease-out, subtle press feedback, short compositor-only transitions, hover gated to fine pointers, full reduced-motion support, and never animating background refresh or lease ticks). None of these may override overrides 1–5.

Act as a careful information architect and design engineer. Turn the board's live material into an operator surface that answers, in seconds: what needs a person, what is running, what is stuck, and whether the data is fresh. Shape the argument and the interface together; do not restyle a data dump.

## Frame the operator's job

Before designing, establish privately:

- Who opens this (the operator, on phone, foldable or wall display), to decide or understand what?
- What is the strongest supported answer the current data gives?
- What evidence makes it credible, and what caveat (staleness, bounded scans, capped lists) changes its interpretation?

Order by operator need, not by data order. Support two reading speeds:

- **Glance path:** identity, freshness, counts, gates and lease urgency communicate state in five seconds.
- **Audit path:** exact threads, task records, cursors, dependency reasons and outcomes preserve the record.

Never invent urgency, ownership or deadlines. A lease countdown is a fact from the board; "overdue" or "stuck" is a judgment. State what the board reports and let wording stay neutral. Where a listing is bounded (first 200 tasks, capped replies, coalesced activity), the cap is part of the evidence: disclose it at the evidence it qualifies, in plain words.

## Choose the composition

The first viewport is the state of the board, not a masthead. If the operator saw only the first viewport, they should remember what needs them or that nothing does — not the title or mood.

- **Gates are the focal object.** When anything needs a person, that is the page's central relationship and receives the strongest emphasis in both themes. When nothing needs a person, the calm state is itself the answer; do not manufacture noise to fill the space.
- **Counts are a strip, not hero figures.** They orient; they are not the argument. Peer counts share one size, weight and alignment regardless of magnitude.
- **Lease urgency reads as time, not decoration.** Countdowns and progress encode the board's lease data honestly; the loudest treatment belongs to human gates, not to running work.
- **Threads read chronologically as linked evidence.** Task links inside threads navigate; positions, reviews, drafts and votes are the audit trail and keep their exact wording.

Compose the page as a field, not a stack of identical cards. Repetition creates rhythm only for true peers (cards within one lane, rows within one thread). Cards across different lanes are not peers; do not force them into identical silhouettes.

### Linear hierarchy, applied

- **Chrome is the quietest layer.** Navigation, tabs and filters sit below content in weight and contrast; they orient, they do not compete. Content carries the page.
- **One crisp active indicator.** The current tab and the selected row in a list get a clear, non-glowy marker: `aria-current` on the active tab/route, a left rule or filled marker on the selected row. Selection reads at a glance and survives every render.
- **Metadata shares one scan line.** Creator, age and state align to the same vertical rhythm across cards and rows so the eye can run down a column instead of re-parsing each card.
- **Earn dividers, never boxes.** Separate rows and groups with a hairline rule; do not box a row inside a card inside a lane. A border must express a grouping that spacing cannot.
- **Gates stay unmistakable.** Whatever the density, the human gate remains the loudest, clearest object on the page, in both themes.

### Foldable and desktop continuity

- **Single column below 750px.** Phone and cover-screen layouts are one column: the list, or the thread, never both squeezed side by side.
- **Split pane at 750px and up.** Use the reported CSS viewport, not marketing screen numbers: the Pixel 10 Pro Fold is estimated at 755×783 CSS px when unfolded (about 755×663 with Chrome's bars) and 444×970 on its cover, so a breakpoint above 755 never fires on it. Size the breakpoint off the CSS viewport a browser reports, verify it in that viewport, and cover every desktop width too. Opening or closing the pane keeps the same selected row and scroll position, so folding and unfolding never loses the operator's place.
- **The route owns selection.** Which thread is open lives in the URL and the machine, not in a layout-only component, so the split view, the single-column view and a reload all agree.

## Typography and rhythm

Three roles, three faces, all self-hosted or device-native:

- **Nebula Sans** for headings: the page title, lane headings, section titles and card titles.
- **Geist** for body copy: board text, hold questions, replies, outcomes and captions.
- **Device monospace** for machine values: IDs, timestamps, cursors and lease times.

Never smaller than 12px. Never set prose in monospace and never set an ID or timestamp in a display face; mixing the roles is what makes a dense operator screen read like a terminal dump instead of a product.

Hierarchy comes before surfaces:

- One page title; section turns clearly smaller; card titles smaller still. Never resize one peer because its string is longer or its number is bigger.
- Sentence-case headings that state the reader question or the lane's meaning ("Needs a person", "Running", "Settled"). **No all-caps, no tracked letter-spacing eyebrows, no decorative numbered sections, no em dashes in copy.**
- Vertical rhythm from relationships: a lane heading sits close to its first card; cards within a lane share one gap; the gap between lanes is clearly larger; a caption or freshness note sits close enough to the evidence it qualifies to be read together. Every gap has one owner; children do not add competing margins.
- Body text stays at a comfortable reading size. Never shrink copy to make density fit; rewrite or reflow. Minimum 12px for any text, 24×24px for any link or control, at every width and zoom.

## Color, surfaces and boundaries

Text colours carry role, not state: neutral foreground for board text, grey for metadata, one blue accent for links and primary actions. The gate red is the single earned state colour: it means "a person must act", is paired with a non-color cue (the hold-kind label), and is never reused for anything else. Do not color settled outcomes green or failures red unless the board itself encodes that state.

Earn a frame only where it communicates a real grouping spacing cannot express: a lane, a state group, a thread, the activity list. Rows inside a frame are separated by rules, not boxed again. Do not wrap the masthead, counts or filters in frames. Never nest frames.

Depth stays restrained. The **only** permitted translucency is an optional subtle blur on the single compact sticky navigation bar, gated behind `@supports (backdrop-filter: blur(12px))` with a fully opaque fallback that looks correct without it. Content, cards, threads, search results and human gates stay solid — never translucent. No glass cards, no frosted panels, no depth used as decoration.

Hard reject: decorative gradients, glows, glow rings, textures, glass or frosted cards, heavy or colored shadows, rounded corners beyond the small radius, icon tiles, badge-pills for ordinary metadata, stock imagery, visible theme switchers, blinking text, and translucency anywhere except the one sticky nav bar above.

## Interaction and motion

Motion clarifies, it never performs. Follow Emil Kowalski's discipline:

- **Easing.** Use a strong ease-out for entrances and feedback: `--ease-out: cubic-bezier(0.23, 1, 0.32, 1)`. Reserve `--ease-in-out: cubic-bezier(0.77, 0, 0.175, 1)` for reversible movement. Never use ease-in for UI.
- **Press feedback.** Pressable controls get a subtle `:active { transform: scale(0.97) }` with a ~150ms `var(--ease-out)`; it confirms the tap without bouncing the layout.
- **Short, compositor-only transitions.** Entrances and state changes stay at or under ~180–200ms and animate only `transform` and `opacity`. Never animate layout properties and never `scale(0)`; start from a small offset or a fade.
- **Hover is for fine pointers only.** Gate every hover style behind `@media (hover: hover) and (pointer: fine)` so touch devices never keep a sticky hover state.
- **Respect reduced motion.** Under `@media (prefers-reduced-motion: reduce)`, drop movement (no translate, scale or slide) and keep only gentle opacity or instant state cues that preserve comprehension.
- **Never animate the clock.** The 5-second background refresh, the 1-second lease countdown tick and keyboard-initiated shortcuts must not animate — animating honest data makes it feel like it is moving and distracts from the gate. Animate only deliberate transitions the operator caused.
- **Apple touch rhythm.** Targets are at least 24×24px everywhere, with a comfortable thumb rhythm on phone (a larger hit area and spacing that avoids mis-taps), `viewport-fit=cover` and safe-area insets so the compact sticky nav never sits under a notch or the home indicator.
- **Exact restoration.** Back from a thread, a reload, or a fold/unfold restores the same view, scroll offset and focused control. Navigation moves the operator back to where they were, not to the top.

## Data and evidence

- Counts, lease countdowns and progress bars encode exact board values. A progress bar's fill length encodes elapsed lease share on one documented scale; it is never a divider or ornament.
- Activity is evidence: timestamps are exact, ordering is honest (coalescing and bounded scans are disclosed), and no synthetic events are invented. "Task changes" shows current state, not history — word it so.
- Threads preserve exact wording including its errors. Never silently truncate: a clamped preview says it is clamped and how to open the whole.
- Markdown is the body dialect for thread messages and full card bodies (short cards, and long ones after **Show full message**): render CommonMark plus the parser's safe GFM subset, never raw HTML, never an image request, and link a Board reference (`#123`) only in prose, not inside code or a link label. A message outside the safe vocabulary falls back to plain text. Fenced code keeps its exact characters and whitespace. Collapsed previews, hold questions, outcomes, search excerpts and activity parent previews stay plain text, so their Markdown syntax is visible rather than rendered.
- Freshness is evidence: the last-successful-fetch time and any outage stay visible through refresh, and stale data is marked as stale, never silently reused.

## Inspect and revise privately

Render the actual surface (`VIEWER_SCREENSHOTS=<dir> vp run test:viewer-visual` writes a full-page picture of every view at every width). Inspect first viewport and full page, at minimum 320×568, phone, foldable and desktop widths, plus 200% zoom. Review in this order:

1. First read: five seconds — what needs a person, is anything running, is it fresh? If not, the composition failed.
2. Language: every unfamiliar term (lease, hold, settle, claim) either defined in plain words at first use or self-evident from context.
3. Typography: headings in Nebula Sans, body in Geist, IDs and times in monospace; no orphaned words, peers aligned, baselines clean.
4. Surfaces: every border earned; translucency only on the sticky nav; remove anything that repairs weak hierarchy.
5. Data honesty: caps disclosed, scales shared, no color without meaning.
6. Motion and input: hover only on fine pointers, reduced-motion removes movement, nothing animates the refresh or ticks, and every tap target is at least 24×24px.
7. Ergonomics: at 320px, 444×970 (Fold cover) and on a phone the sticky nav clears safe areas, the gate is above the fold, and Back or fold/unfold restores scroll and focus; at 750px and up, including the unfolded Fold's 755×783 and 755×663, the list+reader split keeps the same selection.

Fix the highest-impact systemic defect, render again, repeat until no known material issue remains. Keep this critique internal; deliver the implementation, not a process diary.

## Reject generated-design reflexes

Do not ship: all-caps eyebrows; em dashes; decorative gradients or shadows; glass or frosted cards; translucency outside the one sticky nav; repeated metric boxes where one composed relationship is clearer; badges or pills for ordinary metadata; cards nested in cards; tiny muted prose; misaligned baselines; redundant visualizations; motion that plays on refresh or ticks; authoring-process narration in page copy ("this page shows…", "we organized…"). Restraint is precise hierarchy, excellent alignment and honest evidence — not merely thin rules and empty margins.

---
name: viewer-surface-design
description: Design or substantially improve the omp-board viewer's operator-facing surface (overview, queue, settled, activity, threads) using evidence-led information architecture, restrained typography and honest data presentation. Adapted for a private, read-only, locally-served operator surface. Use when changing viewer layout, hierarchy, copy, density or evidence presentation; not for backend or board-protocol work.
---

# Design the omp-board viewer surface

> Adapted from https://github.com/MatiSolina/busy/blob/main/docs/vercel-design.md (Apache-2.0, upstream at commit 3dd91e1) for the omp-board viewer: a private, single-operator, read-only surface behind Tailscale Serve.
> **Adaptation overrides — these outrank every upstream rule below:**
> 1. **No Vercel authorship, shell, logos or wordmark.** Authorship is "omp-board / read-only operator surface"; identity is text, not brand assets.
> 2. **Nothing leaves the machine.** No Google Fonts, remote stylesheets, remote images or third-party JavaScript. Self-host Geist for body text and Nebula Sans for headings; keep device monospace for IDs and timestamps. Fontsource 5.3.0 Latin WOFF2 assets and their licenses live in viewer/fonts.
> 3. **The host is Effect UI / Effect Machine / UI SDK**, not HTML templates. `vbg-*` class names and tokens are upstream implementation detail: translate their intent into the viewer's own CSS custom properties and component structure. Never add a parallel stylesheet.
> 4. **Read-only by design.** No calculator, mutation or interactive-data primitives apply; upstream interaction guidance applies only to disclosure, navigation and refresh, which already exist.
> 5. **Privacy primitives are non-negotiable**: holder identities stay hidden, board text is rendered as safe Markdown with no raw HTML and no remote assets, GET-only, existing CSP and Tailscale identity gate are preserved. A composition change that weakens any of these is a failure regardless of visual quality.
> 6. **The skin is a Vercel-style product surface** (Eric's choice, 2026-11-28; `viewer/style.css`). Neutral background and text, grey secondary text, one blue link accent, hairline borders, small radii, underline tabs. Light and dark follow `prefers-color-scheme` with equal hierarchy; there is no theme switcher. Red is the single earned state colour and means "a person must act" and nothing else. Emphasis comes from size, weight and placement, never from color alone. The rules on honesty, hierarchy, density, 12px text, 24px targets and contrast (4.5:1 for every text pair) hold in both themes.

Act as a careful information architect and design engineer. Turn the board's live material into an operator surface that answers, in seconds: what needs a person, what is running, what is stuck, and whether the data is fresh. Shape the argument and the interface together; do not restyle a data dump.

## Frame the operator's job

Before designing, establish privately:

- Who opens this (the operator, on phone or wall display), to decide or understand what?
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

## Typography and rhythm

One monospace face for everything, in two sizes: body, and a smaller one for metadata. Never smaller than 12px.

Hierarchy comes before surfaces:

- One page title; section turns clearly smaller; card titles smaller still. Never resize one peer because its string is longer or its number is bigger.
- Sentence-case headings that state the reader question or the lane's meaning ("Needs a person", "Running", "Settled"). **No all-caps, no tracked letter-spacing eyebrows, no decorative numbered sections, no em dashes in copy.**
- Vertical rhythm from relationships: a lane heading sits close to its first card; cards within a lane share one gap; the gap between lanes is clearly larger; a caption or freshness note sits close enough to the evidence it qualifies to be read together. Every gap has one owner; children do not add competing margins.
- Body text stays at a comfortable reading size. Never shrink copy to make density fit; rewrite or reflow. Minimum 12px for any text, 24×24px for any link or control, at every width and zoom.

## Color, surfaces and boundaries

Text colours carry role, not state: neutral foreground for board text, grey for metadata, one blue accent for links and primary actions. The gate red is the single earned state colour: it means "a person must act", is paired with a non-color cue (the hold-kind label), and is never reused for anything else. Do not color settled outcomes green or failures red unless the board itself encodes that state.

Earn a frame only where it communicates a real grouping spacing cannot express: a lane, a state group, a thread, the activity list. Rows inside a frame are separated by rules, not boxed again. Do not wrap the masthead, counts or filters in frames. Never nest frames.

Hard reject: decorative gradients, glows, textures, glass, shadows, rounded corners, icon tiles, badge-pills for ordinary metadata, stock imagery, visible theme switchers, blinking text.

## Data and evidence

- Counts, lease countdowns and progress bars encode exact board values. A progress bar's fill length encodes elapsed lease share on one documented scale; it is never a divider or ornament.
- Activity is evidence: timestamps are exact, ordering is honest (coalescing and bounded scans are disclosed), and no synthetic events are invented. "Task changes" shows current state, not history — word it so.
- Threads preserve exact wording including its errors. Never silently truncate: a clamped preview says it is clamped and how to open the whole.
- Markdown is the body dialect for thread messages and full card bodies (short cards, and long ones after **Show full message**): render CommonMark plus the parser's safe GFM subset, never raw HTML, never an image request, and link a Board reference (`#123`) only in prose, not inside code or a link label. A message outside the safe vocabulary falls back to plain text. Fenced code keeps its exact characters and whitespace. Collapsed previews, hold questions, outcomes, search excerpts and activity parent previews stay plain text, so their Markdown syntax is visible rather than rendered.
- Freshness is evidence: the last-successful-fetch time and any outage stay visible through refresh, and stale data is marked as stale, never silently reused.

## Inspect and revise privately

Render the actual surface (`VIEWER_SCREENSHOTS=<dir> npm run test:viewer-visual` writes a full-page picture of every view at every width). Inspect first viewport and full page, at minimum 320×568, phone, desktop and wall widths, plus 200% zoom. Review in this order:

1. First read: five seconds — what needs a person, is anything running, is it fresh? If not, the composition failed.
2. Language: every unfamiliar term (lease, hold, settle, claim) either defined in plain words at first use or self-evident from context.
3. Typography: no orphaned words in headings, peers aligned, baselines clean.
4. Surfaces: every border earned; remove any that repair weak hierarchy.
5. Data honesty: caps disclosed, scales shared, no color without meaning.

Fix the highest-impact systemic defect, render again, repeat until no known material issue remains. Keep this critique internal; deliver the implementation, not a process diary.

## Reject generated-design reflexes

Do not ship: all-caps eyebrows; em dashes; decorative gradients or shadows; repeated metric boxes where one composed relationship is clearer; badges or pills for ordinary metadata; cards nested in cards; tiny muted prose; misaligned baselines; redundant visualizations; authoring-process narration in page copy ("this page shows…", "we organized…"). Restraint is precise hierarchy, excellent alignment and honest evidence — not merely thin rules and empty margins.

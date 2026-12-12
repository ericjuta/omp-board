import type { Html } from "@effect/ui/html"
import { missionHref, missionsOf, presenceRows } from "./missionsModel.ts"
import { digits, href } from "./navigation.ts"
import type { Snapshot } from "./snapshot.ts"
import { style } from "./styles.ts"

/** Overview calls Missions(h, { snapshot }). Mission links are document links:
 * the SPA thread router does not retain the mission query. */
export function Missions<Msg>(h: Html.H<Msg>, { snapshot }: { snapshot: Snapshot }) {
  const { channel } = snapshot
  const query = typeof location === "undefined" ? null : new URLSearchParams(location.search)
  const selected = query?.get("channel") === channel ? query.get("mission") : null
  const missions = missionsOf(snapshot)
  // The snapshot arrives after document navigation, too late for native fragment scrolling.
  if (selected) missions.sort((a, b) => Number(b.id === selected) - Number(a.id === selected))
  const agents = presenceRows(snapshot, Date.now())
  const source = (thread: string) => h.a.attr("data-route", "").class(style("mono"))
    .attr("href", href({ channel, thread, view: "overview", reply: "" })).children(`#${thread}`)
  const caption = (text: string) => h.p.class(style("caption")).children(text)
  const partial = snapshot.openCapped || snapshot.settledCapped || snapshot.settledPartial ||
    [...snapshot.tasks, ...snapshot.settled].some(e => e.labelsPartial)
  return h.section.class(style("list-view")).attr("aria-label", "Missions").children(
    h.h2.children("Missions"),
    partial ? caption("Partial snapshot. Some tasks or labels are missing. Counts cover visible tasks only.") : null,
    selected && digits.test(selected) && !missions.some(m => m.id === selected)
      ? h.p.id(`mission-${selected}`).children("Mission not in this snapshot. Open goal ", source(selected)) : null,
    !missions.length ? caption("No tasks with a goal label in this snapshot.") : null,
    missions.map(m => h.article.key(m.id).id(`mission-${m.id}`).class(style("card", selected === m.id ? "is-selected" : "")).children(
      h.h3.children(source(m.id), " ", m.root?.text.split("\n")[0] || `Mission #${m.id}`),
      h.a.attr("href", missionHref(channel, m.id)).children(`Permanent link to mission #${m.id}`),
      h.p.children(`${m.completed} of ${m.tasks.length} visible tasks completed · ${m.ready} ready · ${m.waiting} waiting on dependencies`),
      h.details.open(selected === m.id).children(h.summary.children("Tasks, criteria, reviews, decisions and evidence"),
        m.tasks.map(({ entry, needs }) => h.div.key(entry.id).class(style("preview")).children(
          h.p.children(source(entry.id), ` · ${entry.state} · ${entry.text.split("\n")[0]}`),
          entry.hold ? caption(`${entry.hold.kind}: ${entry.hold.reason}`) : null,
          needs.length ? h.p.class(style("caption")).children("Needs: ", needs.map(n => h.span.children(source(n.id), ` ${n.state} `))) : null)),
        ["Criteria", "Reviews", "Decisions", "Evidence"].map(section => {
          const rows = m.records.filter(r => r.section === section)
          return h.div.key(section).children(h.h4.children(section), rows.length
            ? rows.map(r => h.p.children(source(r.id), " ", r.text)) : caption("None recorded in this snapshot."))
        })) )),
    h.details.class(style("card")).children(h.summary.children(`Channel agents · ${agents.length}`),
      caption("Presence is self-reported. Reports older than 15 minutes are stale. Posts show activity, not who holds a lease."),
      !agents.length ? caption("No presence reports or posts in this snapshot.") : null,
      agents.map(({ author, report, stale, observed }) => h.div.key(author).class(style("preview")).children(
        h.h3.children(author),
        report ? caption(`Self-reported${stale ? " · stale or unconfirmed" : ""}: ${report.status} · ${report.at}`) : null,
        report?.model ? caption(`Model: ${report.model}`) : null,
        report?.note ? caption(`Focus: ${report.note}`) : null,
        observed ? caption(`Observed post: ${observed}`) : null))))
}

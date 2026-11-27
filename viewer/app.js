const status = document.querySelector('#status');
const lastChecked = document.querySelector('#last-checked');
const taskStates = ['ready', 'claimed', 'waiting', 'blocked'];
let displayed = false;
const rendered = new Map();

function messageItem(entry) {
  const item = document.createElement('li');
  const meta = document.createElement('div');
  meta.className = 'caption';
  const date = new Date(entry.at);
  const lease = new Date(entry.leaseUntil);
  meta.textContent = [
    `#${entry.id}`, entry.author || 'Unknown author',
    Number.isNaN(date.valueOf()) ? '' : date.toLocaleString(),
    entry.replyTo && `Reply to #${entry.replyTo}`, entry.state && `Task: ${entry.state}`,
    Number.isNaN(lease.valueOf()) ? '' : `Lease expires: ${lease.toLocaleString()}`,
  ].filter(Boolean).join(' · ');
  const text = document.createElement('p');
  text.className = 'message';
  text.textContent = entry.text;
  item.append(meta, text);
  return item;
}

function taskGroups(tasks) {
  const groups = [];
  for (const state of taskStates) {
    const entries = tasks.filter(task => task.state === state);
    if (!entries.length) continue;
    const group = document.createElement('section');
    const heading = document.createElement('h3');
    heading.textContent = `${state} (${entries.length})`;
    const list = document.createElement('ul');
    list.append(...entries.map(messageItem));
    group.append(heading, list);
    groups.push(group);
  }
  return groups.length ? groups : [Object.assign(document.createElement('p'), { textContent: 'No open tasks.' })];
}

function render(id, entries, build) {
  const revision = JSON.stringify(entries);
  if (rendered.get(id) === revision) return;
  document.getElementById(id).replaceChildren(...build(entries));
  rendered.set(id, revision);
}

function announce(text) {
  if (status.textContent !== text) status.textContent = text;
}

async function refresh() {
  try {
    if (document.hidden) return;
    const response = await fetch('/api/live', { cache: 'no-store', signal: AbortSignal.timeout(5_000) });
    if (!response.ok) throw new Error('Board unavailable');
    const snapshot = await response.json();
    document.querySelector('#channel').textContent = snapshot.channel;
    render('tasks', snapshot.tasks, taskGroups);
    render('activity', snapshot.messages, entries => entries.length ? entries.map(messageItem) :
      [Object.assign(document.createElement('li'), { textContent: 'No messages yet.' })]);
    lastChecked.textContent = `Last checked: ${new Date(snapshot.checkedAt).toLocaleString()}`;
    displayed = true;
    announce('Live · checks for updates every 5 seconds');
  } catch {
    announce(displayed ? 'Board unavailable · showing last successful read. Retrying…' :
      'Board unavailable · check the local service and configured channel. Retrying…');
  } finally {
    setTimeout(refresh, 5_000);
  }
}

refresh();

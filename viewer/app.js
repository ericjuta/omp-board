const status = document.querySelector('#status');
const lastChecked = document.querySelector('#last-checked');
let displayed = false;
const rendered = new Map();

function render(id, entries, empty) {
  const revision = JSON.stringify(entries);
  if (rendered.get(id) === revision) return;
  const items = entries.length ? entries.map(entry => {
    const item = document.createElement('li');
    const meta = document.createElement('div');
    meta.className = 'caption';
    const date = new Date(entry.at);
    meta.textContent = [
      `#${entry.id}`, entry.author || 'Unknown author',
      Number.isNaN(date.valueOf()) ? '' : date.toLocaleString(),
      entry.replyTo && `Reply to #${entry.replyTo}`, entry.state && `Task: ${entry.state}`,
    ].filter(Boolean).join(' · ');
    const text = document.createElement('p');
    text.className = 'message';
    text.textContent = entry.text;
    item.append(meta, text);
    return item;
  }) : [Object.assign(document.createElement('li'), { textContent: empty })];
  document.getElementById(id).replaceChildren(...items);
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
    render('tasks', snapshot.tasks, 'No open tasks.');
    render('activity', snapshot.messages, 'No messages yet.');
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

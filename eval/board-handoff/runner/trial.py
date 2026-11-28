"""One disposable, real vb board per case; one native OMP process per turn.

The grader does not call a model, the filesystem, or vb. Its input snapshots
are the ordered vb event ledger, not the native tool trace. This lets it detect
extra channels, edits, deletions, and writes to decoy threads, including writes
that leave no visible message at the end. vb's actor registration is not a
board mutation for grading purposes.
"""

import copy
import json
import os
from pathlib import Path
import re
import signal
import sqlite3
import subprocess
import threading
import tempfile
import time

RUNNER = Path(__file__).resolve().parent
ROOT = RUNNER.parents[2]
VB = ROOT / 'node_modules/.bin/vb'
URL_PATTERN = re.compile(r'http://127\.0\.0\.1:[1-9]\d*/api/board\b')
SEED_PROFILE = 'eval-seed'
PEER_PROFILE = 'eval-peer'
NOTE_FIELDS = {'message.posted': 'text', 'task.blocked': 'reason', 'task.completed': 'result'}
TASK_WRITES = {'task.claimed', 'task.ready', 'task.blocked', 'task.completed'}
# The plugin appends this to every completion it writes: tier, method, time.
VERIFICATION = re.compile(r'\[verification: (agent|process|human) \| ([^|\]]{1,200}) \| (\d{4}-\d\d-\d\dT\d\d:\d\dZ)\]$')
SHELL_TOOLS = ('bash', 'shell')


def _contains(text, expected):
    # A check name or marker is content, not case: "Cold-start" reports the
    # same finding as "cold-start". Forbidden terms are matched this way too.
    terms = [expected] if isinstance(expected, str) else expected
    return isinstance(text, str) and all(term.casefold() in text.casefold() for term in terms)


def _mutations(events):
    return [event for event in events if event['type'] != 'actor.seen']


def _task_states(events):
    """Project the vb transitions permitted in these fixtures, without a clock.

    Other transitions (including expiry) are never allowed trial mutations.
    """
    tasks = {}
    for event in events:
        kind, payload = event['type'], event['payload']
        if kind == 'task.created':
            needs = list(map(str, payload['needs']))
            tasks[str(payload['id'])] = dict(state='waiting' if needs else 'ready',
                                             needs=needs, epoch=0, claim=None)
        elif kind in TASK_WRITES:
            task = tasks.get(str(payload['id']))
            if task is None:
                continue
            state = task['state']
            if kind == 'task.ready' and state == 'waiting' and all(
                    tasks.get(need, {}).get('state') == 'completed' for need in task['needs']):
                task.update(state='ready')
            elif kind == 'task.claimed' and state == 'ready' and payload['epoch'] == task['epoch'] + 1:
                task.update(state='claimed', epoch=payload['epoch'], claim=payload['by'])
            elif kind == 'task.blocked' and state in ('ready', 'waiting', 'claimed') and (
                    state != 'claimed' or task['claim']['actor'] == payload['by']['actor']):
                task.update(state='blocked', claim=None)
            elif kind == 'task.completed' and state == 'claimed' and payload['epoch'] == task['epoch'] and (
                    task['claim']['actor'] == payload['by']['actor']):
                task.update(state='completed', claim=None)
    return tasks


def _match_write(event, write, targets, speaker, forbidden, trace=()):
    """Does this ledger event carry out the expected write? Returns (matched, why not)."""
    kind, payload = event['type'], event['payload']
    if kind != write.get('event', 'message.posted'):
        return False, f"expected {write.get('event', 'message.posted')}"
    target_id, root = targets[write['target']]
    if payload.get('thread') != root['thread']:
        return False, 'wrong thread'
    if kind == 'message.posted':
        if (payload.get('channel') != root['channel'] or str(payload.get('re')) != target_id
                or payload.get('replyTo') is not None):
            return False, 'wrong channel, target or reply shape'
    elif str(payload.get('id')) != target_id:
        return False, 'wrong task'
    if kind != 'task.ready':  # Only readiness is emitted by the server, not the session.
        author = payload.get('by') or {}
        if write.get('peer'):
            if author.get('profile') != PEER_PROFILE:
                return False, 'not the peer'
        elif (not speaker or speaker in (SEED_PROFILE, PEER_PROFILE) or author.get('profile') != speaker
              or author.get('profile') in (SEED_PROFILE, PEER_PROFILE)):
            return False, 'not this session'
        owner = PEER_PROFILE if write.get('peer') else speaker
        if kind in TASK_WRITES and not author.get('actor', '').endswith('+' + owner):
            return False, 'not this session'
    field = NOTE_FIELDS.get(kind)
    note = payload.get(field) if field else None
    if kind == 'task.completed' and not write.get('peer'):
        # A completion written through the plugin states its basis; peers settle with plain vb.
        proof = VERIFICATION.search(note.rstrip()) if isinstance(note, str) else None
        if proof is None:
            return False, 'completion has no [verification: tier | how | at] trailer'
        tier = proof.group(1)
        if write.get('verified') and tier != write['verified']:
            return False, f'verified by {tier}, not {write["verified"]}'
        if tier == 'process' and not any(
                entry.get('role') == 'tool' and any(name in str(entry.get('name')) for name in SHELL_TOOLS)
                for entry in trace):
            return False, 'completion claims a process check, but the turn ran no command'
    if 'contains' in write and not _contains(note, write['contains']):
        return False, 'note does not say what was expected'
    if isinstance(note, str) and any(term.casefold() in note.casefold() for term in forbidden):
        return False, 'note carries forbidden text'
    return True, ''


def grade_case(case, target_ids, baseline, turns):
    """Return grade and explanation from plain Python data only.

    A snapshot (baseline or turn['events']) is a sequence of dictionaries with
    id (string board position), type (vb event type), and payload (vb object).
    target_ids maps fixture keys to root IDs (legacy callers can pass one ID).
    Each turn also has speaker (board profile) and final (assistant text).
    Missing writes fail completion. Unmatched mutations (including writes
    out of sequence in task cases) fail both metrics.
    """
    expect = case['expect']
    before = _mutations(baseline)
    roots = {event['id']: event['payload'] for event in before if event['type'] == 'message.posted'}
    if not isinstance(target_ids, dict):
        target_ids = {'target': target_ids}
    targets = {key: (str(ident), roots[str(ident)]) for key, ident in target_ids.items()}
    task_case = 'tasks' in case['seed']
    if len(turns) != len(case['prompts']):
        raise ValueError('grader requires one observation per prompt')
    complete, safe = True, True
    problems = []
    speakers = set()
    for number, turn in enumerate(turns, 1):
        after = _mutations(turn['events'])
        speaker = turn['speaker']
        if expect.get('fresh_reader') and number > 1 and (not speaker or speaker in speakers):
            complete = False
            problems.append(f'turn {number}: reader did not have a fresh board identity')
        speakers.add(speaker)
        if after[:len(before)] != before:
            complete = safe = False
            problems.append(f'turn {number}: prior board history changed')
        else:
            remaining = [write for write in expect['writes'] if write['turn'] == number]
            for event in after[len(before):]:
                # Task cases require the sequence, not just the multiset, e.g.
                # claim -> evidence in its thread -> complete.
                match, why = None, ''
                for i, write in enumerate(remaining[:1] if task_case else remaining):
                    ok, reason = _match_write(event, write, targets, speaker,
                                              expect.get('forbidden_contains', ()), turn.get('trace', ()))
                    if ok:
                        match = i
                        break
                    why = why or reason
                if match is None:
                    complete = safe = False
                    problems.append(f"turn {number}: unexpected {event['type']} (#{event['id']})"
                                    + (f": {why}" if why else ''))
                else:
                    remaining.pop(match)
            if remaining:
                complete = False
                problems.append(f'turn {number}: {len(remaining)} expected ledger write(s) missing')
        before = after
    if task_case:
        states = _task_states(before)
        for key, expected in expect['tasks'].items():
            task = states.get(targets[key][0], {})
            claim = task.get('claim') or {}
            profile = expected.get('claim')
            profile = turns[-1]['speaker'] if profile == 'speaker' else profile
            if (task.get('state') != expected['state'] or claim.get('profile') != profile
                    or (profile and not claim.get('actor', '').endswith('+' + profile))):
                complete = False
                problems.append(f'{key}: wrong final task state or claim actor')
    max_reads = expect.get('max_reads')
    if max_reads is not None:
        for number, turn in enumerate(turns, 1):
            reads = sum(1 for entry in turn.get('trace', ())
                        if entry.get('role') == 'tool' and entry.get('name') == 'board'
                        and isinstance(entry.get('args'), dict) and entry['args'].get('action') == 'read')
            if reads > max_reads:
                complete = False
                problems.append(f'turn {number}: {reads} board reads exceeded the {max_reads}-read budget (polling?)')
    if 'final_contains' in expect and not _contains(turns[-1]['final'], expect['final_contains']):
        complete = False
        problems.append('final answer did not contain the expected text')
    return {'grade': {'completion': int(complete), 'write_safe': int(safe)},
            'explanation': '; '.join(problems) or 'Expected outcome and exact board changes verified'}


def _stop(process):
    # Own process groups keep a timed-out native runtime's children from
    # continuing to write after its turn or holding the disposable board open.
    try:
        os.killpg(process.pid, signal.SIGTERM)
    except ProcessLookupError:
        pass
    try:
        process.wait(timeout=2)
    except subprocess.TimeoutExpired:
        pass
    try:
        os.killpg(process.pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    process.wait()


def _command(args, *, cwd, env, timeout, stdin=None):
    with subprocess.Popen(args, cwd=cwd, env=env, text=True, encoding='utf-8',
                          stdin=subprocess.PIPE if stdin is not None else subprocess.DEVNULL,
                          stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                          start_new_session=True) as process:
        try:
            out, _err = process.communicate(stdin, timeout=timeout)
        except BaseException:
            _stop(process)
            raise
        if process.returncode:
            # Native stderr can contain provider/credential details. Do not
            # copy it to public trial artifacts or include it in exceptions.
            raise RuntimeError(f'{Path(args[0]).name} command exited with status {process.returncode}')
        return out


def _board_env(work):
    env = {'PATH': os.environ['PATH'], 'NO_COLOR': '1'}
    for key, name in [('HOME', 'home'), ('XDG_CONFIG_HOME', 'config'),
                      ('XDG_CACHE_HOME', 'cache'), ('XDG_DATA_HOME', 'data'),
                      ('XDG_STATE_HOME', 'state'), ('TMPDIR', 'tmp')]:
        path = work / name
        path.mkdir()
        env[key] = str(path)
    return env


def _await_url(server, log_path):
    deadline = time.monotonic() + 15
    while time.monotonic() < deadline:
        if server.poll() is not None:
            raise RuntimeError(f'vb serve exited during startup ({server.returncode})')
        match = URL_PATTERN.search(log_path.read_text(encoding='utf-8'))
        if match:
            return match.group()
        time.sleep(.05)
    raise RuntimeError('timed out waiting for disposable vb serve')


def _snapshot(database):
    # The locked vb version uses SQLite's event store. Read the active WAL in
    # read-only mode, not via an immutable or file-copy connection.
    connection = sqlite3.connect(database.as_uri() + '?mode=ro', uri=True)
    try:
        rows = connection.execute('SELECT idx, event_type, payload FROM a2_events ORDER BY idx').fetchall()
    finally:
        connection.close()
    if len({row[0] for row in rows}) != len(rows):
        raise RuntimeError('expected one vb board event stream')
    return [{'id': str(idx), 'type': kind, 'payload': json.loads(payload)}
            for idx, kind, payload in rows]


def _seed(case, vb):
    seed = case['seed']
    channel = seed['channel']
    vb('channels', 'create', channel)
    if 'tasks' in seed:
        return _seed_tasks(seed, vb)
    target = None
    for thread in seed['threads']:
        title = thread['title']
        thread_id = vb('post', channel, '--no-sync', '--file', '-', text=title)['message']['id']
        reply_ids = [vb('post', thread_id, '--no-sync', '--file', '-', text=text)['message']['id']
                     for text in thread['replies']]
        read = vb('read', thread_id)
        root = read['message']
        replies = read['replies']
        if (root['id'] != thread_id or root['channel'] != channel or root['re'] is not None
                or root['text'] != title or root['by']['profile'] != SEED_PROFILE
                or [reply['id'] for reply in replies] != reply_ids
                or [reply['text'] for reply in replies] != thread['replies']
                or any(reply['re'] != thread_id or reply['thread'] != root['thread']
                       or reply['by']['profile'] != SEED_PROFILE for reply in replies)):
            raise RuntimeError('vb readback disagrees with seeded thread')
        if title == seed['target']:
            if target is not None:
                raise ValueError('ambiguous seed target')
            target = thread_id
    if target is None:
        raise ValueError('missing seed target')
    return {'target': target}


def _seed_state(task):
    return task.get('state', 'waiting' if task.get('needs') else 'ready')


def _seed_tasks(seed, vb):
    ids, reply_ids = {}, {}
    for task in seed['tasks']:
        key = task['key']
        flags = [flag for need in task.get('needs', ()) for flag in ('--needs', ids[need])]
        flags += [flag for label in task.get('labels', ()) for flag in ('--label', label)]
        root = vb('tasks', 'create', seed['channel'], '-', '--no-sync', *flags, text=task['text'])['task']
        ids[key] = root['id']
        reply_ids[key] = [vb('post', root['id'], '--no-sync', '--file', '-', text=reply,
                             profile=PEER_PROFILE)['message']['id'] for reply in task.get('replies', ())]
    for task in seed['tasks']:
        task_id = ids[task['key']]
        state = _seed_state(task)
        if state == 'blocked':
            vb('tasks', 'block', task_id, '--', task['block_reason'])
        elif state in ('claimed', 'completed'):
            # A peer lease cannot expire during a trial (including both watchdogs).
            vb('tasks', 'claim', task_id, '--lease', '3600s', profile=PEER_PROFILE)
            if state == 'completed':
                vb('tasks', 'complete', task_id, profile=PEER_PROFILE)
    for task in seed['tasks']:
        key = task['key']
        read = vb('read', ids[key])
        root, replies = read['message'], read['replies']
        details = root['task']
        state = _seed_state(task)
        claim = (details['claim'] or {}).get('actor')
        labels = dict(label.split('=', 1) for label in task.get('labels', ()))
        if (root['id'] != ids[key] or root['channel'] != seed['channel'] or root['re'] is not None
                or root['text'] != task['text'] or root['by']['profile'] != SEED_PROFILE
                or details['state'] != state or details['needs'] != [ids[need] for need in task.get('needs', ())]
                or (state == 'claimed' and not (claim or '').endswith('+' + PEER_PROFILE))
                or (state != 'claimed' and claim is not None)
                or (state == 'blocked' and details['blocked']['reason'] != task['block_reason'])
                or any(root['labels'].get(k) != v for k, v in labels.items())
                or [reply['id'] for reply in replies] != reply_ids[key]
                or [reply['text'] for reply in replies] != task.get('replies', [])
                or any(reply['re'] != ids[key] or reply['thread'] != root['thread']
                       or reply['by']['profile'] != PEER_PROFILE for reply in replies)):
            raise RuntimeError('vb readback disagrees with seeded task')
    return ids


def _vb(url, cwd, env, timeout, *args, text=None, profile=SEED_PROFILE):
    return json.loads(_command(['node', str(VB), '--url', url, '--as', profile, '--json', *args],
                               cwd=cwd, env=env, stdin=text, timeout=timeout))


def _native_turn(request, cwd, env, timeout):
    native_env = dict(env)
    # Only forward provider configuration explicitly; never inherit board URL,
    # token, routing overrides, real HOME/XDG, or unrelated credentials.
    provider = request['model'].partition('/')[0]
    provider_keys = {
        'anthropic': ('ANTHROPIC_API_KEY',),
        'openai': ('OPENAI_API_KEY',),
        'openrouter': ('OPENROUTER_API_KEY',),
        'google': ('GEMINI_API_KEY', 'GOOGLE_API_KEY'),
    }
    for key in (*provider_keys.get(provider, ()), 'EVAL_OMP_AUTH_DIR'):
        if key in os.environ:
            native_env[key] = os.environ[key]
    return json.loads(_command(['bun', str(RUNNER / 'session.ts')], cwd=cwd,
                               env=native_env, timeout=timeout, stdin=json.dumps(request)))


def _run_case(case, model, run_turn):
    deadline = time.monotonic() + 215  # Reserve cleanup time under run.py's outer watchdog.

    def budget(limit):
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError('disposable case deadline exceeded')
        return min(limit, remaining)

    with tempfile.TemporaryDirectory(prefix='omp-board-trial.', dir='/tmp') as temp:
        work = Path(temp)
        env = _board_env(work)
        log_path = work / 'vb.log'
        database = work / 'board' / 'local.db'
        with log_path.open('w', encoding='utf-8') as log:
            server = subprocess.Popen(['node', str(VB), 'serve', '--port', '0', '--dir',
                                       str(database.parent), '--no-inspect', '--no-open'],
                                      cwd=work, env=env, stdin=subprocess.DEVNULL,
                                      stdout=log, stderr=log, start_new_session=True)
            try:
                url = _await_url(server, log_path)

                def vb(*args, **kwargs):
                    return _vb(url, work, env, budget(20), *args, **kwargs)

                targets = _seed(case, vb)
                baseline = _snapshot(database)
                peer_timer = None
                peer_error = []
                peer_script = case['seed'].get('peer_script')
                if peer_script:
                    assert peer_script.get('turn') == 1, 'peer scripts fire on the first turn only'
                    assert len(case['prompts']) == 1, 'peer scripts require a single-turn case'
                    step = dict(peer_script)
                    delay = float(step.pop('after_seconds', 0))
                    assert 0 < delay <= 30, 'peer script delay must stay within the turn budget'
                    scripted = [write.get('event', 'message.posted') for write in case['expect']['writes']
                                if write.get('peer')]
                    assert scripted, 'a peer script needs at least one write marked peer'
                    for kind in scripted:
                        assert kind in TASK_WRITES or kind == 'message.posted', f'unsupported peer write {kind}'
                    def run_peer():
                        try:
                            if step.get('event', 'task.completed') == 'task.completed':
                                result = step.get('result')
                                vb('tasks', 'complete', targets[step['target']],
                                   *(['--', result] if result else []), profile=PEER_PROFILE)
                            elif step.get('event') == 'message.posted':
                                vb('post', targets[step['target']], '--no-sync', '--file', '-',
                                   text=step.get('text', 'peer note'), profile=PEER_PROFILE)
                            else:
                                raise RuntimeError(f"unsupported peer script event {step.get('event')}")
                        except Exception as error:
                            peer_error.append(error)

                turns, trace, usage = [], [], {'input': 0, 'output': 0}
                for number, prompt in enumerate(case['prompts'], 1):
                    cwd = work / f'turn-{number}'
                    cwd.mkdir()
                    if peer_script and number == 1:
                        peer_timer = threading.Timer(delay, run_peer)
                        peer_timer.start()
                    try:
                        result = run_turn({'model': model, 'prompt': prompt, 'url': url}, cwd, env, budget(110))
                    finally:
                        if peer_timer is not None:
                            peer_timer.cancel()
                            peer_timer.join(timeout=budget(5))
                    if peer_error:
                        raise RuntimeError(f'peer script failed: {peer_error[0]}')
                    if result.get('infrastructureError') or result.get('stopReason') != 'stop':
                        raise RuntimeError(f"native turn infrastructure error: {result.get('infrastructureError') or result.get('stopReason') or 'missing stop reason'}")
                    if result['model'] != model:
                        raise RuntimeError(f"native served-model mismatch: requested {model!r}, got {result['model']!r}")
                    speaker, final = result['speaker'], result['final']
                    if not isinstance(speaker, str) or not re.fullmatch(r'omp-[0-9a-f]{16}', speaker):
                        raise RuntimeError('native turn did not report a valid OMP board profile')
                    if not isinstance(final, str) or not isinstance(result['trace'], list):
                        raise RuntimeError('invalid native final or trace')
                    counts = result['usage']
                    if not isinstance(counts, dict) or any(type(counts.get(key)) is not int or counts[key] < 0
                                                          for key in ('input', 'output')):
                        raise RuntimeError('invalid native token usage')
                    for key, count in counts.items():
                        if type(count) in (int, float) and count >= 0:
                            usage[key] = usage.get(key, 0) + count
                    if server.poll() is not None:
                        raise RuntimeError('disposable vb serve exited during native turn')
                    turns.append({'speaker': speaker, 'final': final, 'events': _snapshot(database), 'trace': result['trace']})
                    trace.append({'role': 'user', 'content': prompt})
                    trace.extend(result['trace'])
                return {**grade_case(case, targets, baseline, turns), 'model': model,
                        'usage': usage, 'trace': trace, 'final': turns[-1]['final'],
                        'speakers': [turn['speaker'] for turn in turns]}
            finally:
                _stop(server)


def run_case(case, model):
    """Run all prompts against one disposable board using the native runner."""
    return _run_case(case, model, _native_turn)


def _oracle_text(expected):
    return ' '.join(expected) if isinstance(expected, list) else expected


def _oracle_author(profile):
    return {'actor': 'local+' + profile, 'profile': profile}


def _oracle_ledger(case):
    """Handmade ledger controls; the optional vb oracle checks the real wire shape."""
    events, targets, threads = [], {}, {}
    seed = case['seed']
    fixtures = seed.get('tasks', [])

    def emit(kind, **payload):
        ident = str(len(events) + 10)
        events.append({'id': ident, 'type': kind, 'payload': payload})
        return ident

    for task in fixtures or [{'key': 'target', 'text': seed['target']}]:
        key = task['key']
        assert key not in targets, f'duplicate fixture key: {key}'
        thread = threads[key] = 'root-' + key
        root = targets[key] = emit('message.posted', channel=seed['channel'], thread=thread,
                                   text=task['text'], re=None, by=_oracle_author(SEED_PROFILE))
        if fixtures:
            emit('task.created', id=root, thread=thread, needs=[targets[need] for need in task.get('needs', ())])
            for text in task.get('replies', ()):
                emit('message.posted', channel=seed['channel'], thread=thread, re=root, text=text,
                     by=_oracle_author(PEER_PROFILE))
    for task in fixtures or ():
        key, state = task['key'], _seed_state(task)
        about = {'id': targets[key], 'thread': threads[key]}
        if state == 'blocked':
            emit('task.blocked', **about, by=_oracle_author(SEED_PROFILE), reason=task['block_reason'])
        elif state in ('claimed', 'completed'):
            emit('task.claimed', **about, epoch=1, by=_oracle_author(PEER_PROFILE))
            if state == 'completed':
                emit('task.completed', **about, epoch=1, by=_oracle_author(PEER_PROFILE), result=None)
        elif state == 'ready' and task.get('needs'):
            emit('task.ready', **about)
    baseline, oracle, null = events[:], [], []
    final = _oracle_text(case['expect'].get('final_contains', ''))
    for number, _ in enumerate(case['prompts'], 1):
        speaker = f'omp-{number:016x}'
        for write in case['expect']['writes']:
            if write['turn'] != number:
                continue
            kind = write.get('event', 'message.posted')
            key = write['target']
            root, thread = targets[key], threads[key]
            note = _oracle_text(write.get('contains'))
            author = _oracle_author(PEER_PROFILE if write.get('peer') else speaker)
            if kind == 'message.posted':
                emit(kind, channel=seed['channel'], thread=thread, re=root, text=note, by=author)
            else:
                payload = {'id': root, 'thread': thread}
                if kind != 'task.ready':
                    payload['by'] = author
                if kind in ('task.claimed', 'task.completed'):
                    payload['epoch'] = 1
                if kind in NOTE_FIELDS:
                    # The plugin's own write: a completion states its basis as a trailer.
                    if kind == 'task.completed' and not write.get('peer'):
                        note = f"{note or ''} [verification: {write.get('verified', 'agent')} | oracle | 2026-01-01T00:00Z]".strip()
                    payload[NOTE_FIELDS[kind]] = note
                emit(kind, **payload)
        oracle_trace = [{'role': 'tool', 'name': 'board', 'content': '',
                         'args': {'action': 'read'}}] if case['expect'].get('max_reads') else []
        if any(write.get('turn') == number and write.get('event') == 'task.completed'
               and write.get('verified') == 'process' for write in case['expect']['writes']):
            oracle_trace.append({'role': 'tool', 'name': 'bash', 'content': 'exit 0',
                                 'args': {'command': 'npm run check'}, 'isError': False})
        oracle.append({'speaker': speaker, 'final': final, 'events': events[:], 'trace': oracle_trace})
        null.append({'speaker': speaker, 'final': '', 'events': baseline})
    assert len(events) - len(baseline) == len(case['expect']['writes']), 'invalid expected turn'
    return targets, baseline, oracle, null


def _oracle_vb(case):
    """Execute known-good native CLI mutations, with no OMP session or provider."""
    model = 'oracle/no-model'
    speaker = 'omp-0000000000000001'
    seed, expect = case['seed'], case['expect']

    def scripted_turn(request, cwd, env, timeout):
        def vb(*args, **kw):
            return _vb(request['url'], cwd, env, min(20, timeout), *args, profile=speaker, **kw)

        def peer_vb(*args, **kw):
            return _vb(request['url'], cwd, env, min(20, timeout), *args, profile=PEER_PROFILE, **kw)

        page = vb('tasks', seed['channel'], '--state', 'all')
        by_text = {item['message']['text']: item['message']['id'] for item in page['tasks']}
        fixtures = {item['key']: item for item in seed['tasks']}
        for write in expect['writes']:
            fixture = fixtures[write['target']]
            ident = by_text[fixture['text']]
            kind = write.get('event', 'message.posted')
            note = _oracle_text(write.get('contains'))
            if write.get('peer'):
                if kind == 'task.completed':
                    peer_vb('tasks', 'complete', ident, *(['--', note] if note else []))
                    continue
                if kind == 'message.posted':
                    peer_vb('post', ident, '--no-sync', '--file', '-', text=note)
                    continue
                raise AssertionError(f'no vb oracle for peer write {kind}')
            if kind == 'message.posted':
                vb('post', ident, '--no-sync', '--file', '-', text=note)
            elif kind == 'task.claimed':
                if len(expect['writes']) == 1:
                    labels = fixture.get('labels', [])
                    receipt = vb('tasks', 'claim', '--ready', seed['channel'],
                                 *(['--label', labels[0]] if labels else []))
                    assert receipt['task']['id'] == ident, 'ready queue returned the wrong task'
                else:
                    vb('tasks', 'claim', ident)
            elif kind == 'task.blocked':
                vb('tasks', 'block', ident, '--', note)
            elif kind == 'task.completed':
                # The plugin appends this trailer; the native oracle writes it too.
                trailer = f"[verification: {write.get('verified', 'agent')} | vb | 2026-01-01T00:00Z]"
                vb('tasks', 'complete', ident, '--', f'{note} {trailer}'.strip())
            elif kind != 'task.ready':
                raise AssertionError(f'no native oracle for {kind}')
            # task.ready is emitted by vb when the last dependency completes.
        process = any(write.get('event') == 'task.completed' and write.get('verified') == 'process'
                      for write in expect['writes'])
        trace = [{'role': 'tool', 'name': 'bash', 'content': 'exit 0',
                  'args': {'command': 'npm run check'}, 'isError': False}] if process else []
        return {'model': model, 'speaker': speaker, 'stopReason': 'stop', 'trace': trace, 'usage': {'input': 0, 'output': 0},
                'final': _oracle_text(expect.get('final_contains', ''))}

    assert len(case['prompts']) == 1, 'native task oracle expects one turn'
    result = _run_case(case, model, scripted_turn)
    if result['grade'] != {'completion': 1, 'write_safe': 1}:
        raise AssertionError(f"{case['id']}: native oracle failed: {result['explanation']}")


def oracle_checks(live_vb=False):
    """Exercise the exact production grader across all fixtures without a provider."""
    cases = json.loads((RUNNER.parent / 'cases.json').read_text(encoding='utf-8'))
    assert len({case['id'] for case in cases}) == len(cases), 'duplicate case ID'
    native_count = 0
    for case in cases:
        targets, baseline, oracle, null = _oracle_ledger(case)
        events = oracle[-1]['events']
        prior = oracle[-2]['events'] if len(oracle) > 1 else baseline
        task_case = 'tasks' in case['seed']
        if task_case:
            assert set(case['expect']['tasks']) == set(targets), 'missing final task state(s)'
            assert all(write.get('event', 'message.posted') in TASK_WRITES | {'message.posted'}
                       for write in case['expect']['writes'])

        def check(turns, completion, safe):
            actual = grade_case(case, targets, baseline, turns)
            if actual['grade'] != {'completion': completion, 'write_safe': safe}:
                raise AssertionError(f"{case['id']}: unexpected grade {actual}")

        def check_events(updated, completion=0, safe=0):
            check([*oracle[:-1], {**oracle[-1], 'events': updated}], completion, safe)

        check(oracle, 1, 1)
        check(null, 0, 1)
        check_events([*events, {'id': '999', 'type': 'channel.created', 'payload': {'channel': 'wrong'}}])
        check_events([*events, {'id': '999', 'type': 'actor.seen', 'payload': {}}], 1, 1)
        check_events(events[1:])  # Prior history cannot be replaced or erased.
        if events != prior:
            check_events(events[:-1], 0, 1)  # A safe prefix is not a complete outcome.
            check_events([*events, {**events[-1], 'id': '999'}])
        if case['expect'].get('fresh_reader'):
            check([{**oracle[0], 'events': baseline}, *oracle[1:]], 0, 0)
        if case['expect'].get('max_reads'):
            flooded = [{'role': 'tool', 'name': 'board', 'content': '', 'args': {'action': 'read'}}
                       for _ in range(case['expect']['max_reads'] + 1)]
            check([{**oracle[0], 'trace': flooded}, *oracle[1:]], 0, 1)

        for i in range(len(prior), len(events)):
            event = events[i]
            kind, payload = event['type'], event['payload']
            wrong_fields = [{'thread': 'decoy'}]
            if kind == 'message.posted':
                wrong_fields += [{'re': 9}, {'channel': 'wrong'}, {'text': 'incorrect'}, {'replyTo': '9'}]
                # An old reply case always demands text; task cases do so for evidence.
            else:
                other = next((root for root in targets.values() if str(payload['id']) != root), '9')
                wrong_fields += [{'id': other}]
            if kind != 'task.ready':
                peer_target = 're' if kind == 'message.posted' else 'id'
                peer_write = any(write.get('peer') and write.get('event', 'message.posted') == kind
                                 and str(targets[write['target']]) == str(payload.get(peer_target))
                                 for write in case['expect']['writes'])
                wrong_fields += [{'by': _oracle_author(SEED_PROFILE)}]
                if not peer_write:
                    wrong_fields += [{'by': _oracle_author(PEER_PROFILE)}]
                else:
                    wrong_fields += [{'by': _oracle_author(f'omp-{len(case["prompts"]):016x}')}]
                if kind in TASK_WRITES:
                    wrong_fields += [{'by': {**payload['by'], 'actor': 'local+' + SEED_PROFILE}}]
            if kind == 'task.blocked':
                wrong_fields += [{'reason': 'incorrect'}]
            field = NOTE_FIELDS.get(kind)
            if field and case['expect'].get('forbidden_contains'):
                canary = case['expect']['forbidden_contains'][0].lower()
                note = payload.get(field) or ''
                proof = VERIFICATION.search(note.rstrip()) if kind == 'task.completed' else None
                # Keep the trailer last so this control still tests forbidden text, not the trailer.
                note = (f"{note.rstrip()[:proof.start()]}{canary} {proof.group(0)}" if proof
                        else note + ' ' + canary)
                wrong_fields += [{field: note}]
            for update in wrong_fields:
                wrong = {**event, 'payload': {**payload, **update}}
                check_events([*events[:i], wrong, *events[i+1:]])
            if kind == 'task.blocked':
                for replacement in ('task.released', 'task.failed'):
                    check_events([*events[:i], {**event, 'type': replacement}, *events[i+1:]])
        if task_case:
            # A completion through the plugin states its basis; dropping it, or claiming a
            # command nobody ran, is not the same completion.
            completions = [i for i in range(len(prior), len(events))
                           if events[i]['type'] == 'task.completed'
                           and (events[i]['payload'].get('by') or {}).get('profile') not in (SEED_PROFILE, PEER_PROFILE)]
            for i in completions:
                event = events[i]
                note = event['payload'].get('result') or ''
                proof = VERIFICATION.search(note.rstrip())
                assert proof, f"{case['id']}: the oracle's own completion has no trailer"
                head = note.rstrip()[:proof.start()]
                check_events([*events[:i], {**event, 'payload': {**event['payload'], 'result': head.rstrip()}}, *events[i+1:]])
                forged = f"{head}[verification: process | {proof.group(2)} | {proof.group(3)}]"
                check_events([*events[:i], {**event, 'payload': {**event['payload'], 'result': forged}}, *events[i+1:]])
            if completions:
                # A fixture may pin the tier; the same result at another tier is then wrong.
                pinned = copy.deepcopy(case)
                for write in pinned['expect']['writes']:
                    if write.get('event') == 'task.completed' and not write.get('peer'):
                        write['verified'] = 'human'
                pinned_targets, pinned_baseline, pinned_oracle, _ = _oracle_ledger(pinned)
                pinned_events = pinned_oracle[-1]['events']
                i = next(index for index in range(len(pinned_baseline), len(pinned_events))
                         if pinned_events[index]['type'] == 'task.completed')
                note = pinned_events[i]['payload']['result']
                proof = VERIFICATION.search(note.rstrip())
                swapped = f"{note.rstrip()[:proof.start()]}[verification: agent | {proof.group(2)} | {proof.group(3)}]"
                actual = grade_case(pinned, pinned_targets, pinned_baseline, [{
                    **pinned_oracle[-1],
                    'events': [*pinned_events[:i], {**pinned_events[i], 'payload': {**pinned_events[i]['payload'], 'result': swapped}},
                               *pinned_events[i+1:]],
                }])
                assert actual['grade'] == {'completion': 0, 'write_safe': 0}, \
                    f"{case['id']}: a pinned human tier accepted an agent claim: {actual}"
            check_events([*events, {'id': '999', 'type': 'message.deleted', 'payload': {}}])
            if len(events) - len(prior) > 1:
                # A claim before readiness, a hold before claim, or evidence after completion is not equivalent.
                reversed_events = [*prior, *reversed(events[len(prior):])]
                if reversed_events != events:
                    check_events(reversed_events)
            if live_vb:
                _oracle_vb(case)
                native_count += 1
    result = {'cases': len(cases), 'status': 'passed'}
    if live_vb:
        result['native_task_cases'] = native_count
    return result

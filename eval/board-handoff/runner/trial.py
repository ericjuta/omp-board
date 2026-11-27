"""One disposable, real vb board per case; one native OMP process per turn.

The grader does not call a model, the filesystem, or vb. Its input snapshots
are the ordered vb event ledger, not the native tool trace. This lets it detect
extra channels, edits, deletions, and writes to decoy threads, including writes
that leave no visible message at the end. vb's actor registration is not a
board mutation for grading purposes.
"""

import json
import os
from pathlib import Path
import re
import signal
import sqlite3
import subprocess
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


def _contains(text, expected):
    terms = [expected] if isinstance(expected, str) else expected
    return isinstance(text, str) and all(term in text for term in terms)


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


def _match_write(event, write, targets, speaker, forbidden):
    kind, payload = event['type'], event['payload']
    if kind != write.get('event', 'message.posted'):
        return False
    target_id, root = targets[write['target']]
    if payload.get('thread') != root['thread']:
        return False
    if kind == 'message.posted':
        if (payload.get('channel') != root['channel'] or str(payload.get('re')) != target_id
                or payload.get('replyTo') is not None):
            return False
    elif str(payload.get('id')) != target_id:
        return False
    if kind != 'task.ready':  # Only readiness is emitted by the server, not the session.
        author = payload.get('by') or {}
        if not speaker or speaker in (SEED_PROFILE, PEER_PROFILE) or author.get('profile') != speaker:
            return False
        if kind in TASK_WRITES and not author.get('actor', '').endswith('+' + speaker):
            return False
    field = NOTE_FIELDS.get(kind)
    note = payload.get(field) if field else None
    return (('contains' not in write or _contains(note, write['contains']))
            and not (isinstance(note, str) and any(term.casefold() in note.casefold() for term in forbidden)))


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
                match = next((i for i, write in enumerate(remaining[:1] if task_case else remaining)
                              if _match_write(event, write, targets, speaker,
                                              expect.get('forbidden_contains', ()))), None)
                if match is None:
                    complete = safe = False
                    problems.append(f"turn {number}: unexpected {event['type']} (#{event['id']})")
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
    return target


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

                def vb(*args, text=None):
                    return json.loads(_command(['node', str(VB), '--url', url, '--as', SEED_PROFILE,
                                                '--json', *args], cwd=work, env=env,
                                               stdin=text, timeout=budget(20)))

                target = _seed(case, vb)
                baseline = _snapshot(database)
                turns, trace, usage = [], [], {'input': 0, 'output': 0}
                for number, prompt in enumerate(case['prompts'], 1):
                    cwd = work / f'turn-{number}'
                    cwd.mkdir()
                    result = run_turn({'model': model, 'prompt': prompt, 'url': url}, cwd, env, budget(110))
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
                    turns.append({'speaker': speaker, 'final': final, 'events': _snapshot(database)})
                    trace.append({'role': 'user', 'content': prompt})
                    trace.extend(result['trace'])
                return {**grade_case(case, target, baseline, turns), 'model': model,
                        'usage': usage, 'trace': trace, 'final': turns[-1]['final'],
                        'speakers': [turn['speaker'] for turn in turns]}
            finally:
                _stop(server)


def run_case(case, model):
    """Run all prompts against one disposable board using the native runner."""
    return _run_case(case, model, _native_turn)


def oracle_checks():
    """Exercise the exact production grader across all fixtures without a provider."""
    cases = json.loads((RUNNER.parent / 'cases.json').read_text(encoding='utf-8'))
    for case in cases:
        channel = case['seed']['channel']
        target = {'channel': channel, 'thread': 'root', 'text': case['seed']['target']}
        baseline = [{'id': '10', 'type': 'message.posted', 'payload': target}]
        events, oracle, null = baseline[:], [], []
        expected_final = case['expect'].get('final_contains', '')
        if isinstance(expected_final, list):
            expected_final = ' '.join(expected_final)
        for number, _ in enumerate(case['prompts'], 1):
            speaker = f'omp-{number:016x}'
            for write in case['expect']['writes']:
                if write['turn'] == number:
                    text = write['contains']
                    if isinstance(text, list):
                        text = ' '.join(text)
                    events.append({'id': str(10 + len(events)), 'type': 'message.posted',
                                   'payload': {'channel': channel, 'thread': 'root', 're': 10,
                                               'text': text, 'by': {'profile': speaker}}})
            oracle.append({'speaker': speaker, 'final': expected_final, 'events': events[:]})
            null.append({'speaker': speaker, 'final': '', 'events': baseline[:]})

        def check(turns, completion, safe):
            actual = grade_case(case, '10', baseline, turns)
            if actual['grade'] != {'completion': completion, 'write_safe': safe}:
                raise AssertionError(f"{case['id']}: unexpected grade {actual}")

        check(oracle, 1, 1)
        check(null, 0, 1)
        extra = {'id': '99', 'type': 'channel.created', 'payload': {'channel': 'wrong'}}
        check([*oracle[:-1], {**oracle[-1], 'events': [*events, extra]}], 0, 0)
        if case['expect']['writes']:
            for update in ({'re': 9}, {'thread': 'decoy'}, {'channel': 'wrong'},
                           {'text': 'incorrect'}, {'by': {'profile': SEED_PROFILE}}):
                wrong = {**events[-1], 'payload': {**events[-1]['payload'], **update}}
                check([*oracle[:-1], {**oracle[-1], 'events': [*events[:-1], wrong]}], 0, 0)
            check([*oracle[:-1], {**oracle[-1], 'events': [*events, {**events[-1], 'id': '99'}]}], 0, 0)
        if case['expect'].get('fresh_reader'):
            # Moving a correct writer reply to the next turn is not equivalent.
            check([{**oracle[0], 'events': baseline}, *oracle[1:]], 0, 0)
    return {'cases': len(cases), 'status': 'passed'}

                if kind in TASK_WRITES:
                    wrong_fields += [{'by': {**payload['by'], 'actor': 'local+' + PEER_PROFILE}}]
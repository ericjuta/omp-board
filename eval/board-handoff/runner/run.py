"""Run with python3 -B. Serial to limit load; gold and scoring stay outside OMP."""
import argparse
import fcntl
import json
import os
from pathlib import Path
import random
import signal
import subprocess
import sys
import time

HERE = Path(__file__).resolve().parent
CASES = HERE.parent / 'cases.json'
FLOW = HERE.parents[2] / '.omp/ratchet/board-handoff'
PILOT = {'read': 2, 'reply': 2, 'handoff': 1}  # train cases per tag, in file order: six sessions


def pilot_ids(cases, train):
    left = dict(PILOT); ids = set()
    for c in cases:
        if c['id'] in train and left.get(c['tag'], 0):
            left[c['tag']] -= 1; ids.add(c['id'])
    assert not any(left.values()), 'Train split is too small for the pilot'
    return ids


def append(path, obj):
    with path.open('a') as f:
        f.write(json.dumps(obj) + '\n')
        f.flush()
        os.fsync(f.fileno())


def read_rows(path):
    return [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []


def worker():
    def cancel(_sig, _frame):
        raise TimeoutError("trial deadline")
    signal.signal(signal.SIGTERM, cancel)
    from trial import run_case
    case, model = json.load(sys.stdin)
    try:
        result = run_case(case, model)
        print(json.dumps(result))
    except Exception as e:
        # No raw exception text in held-out artifacts. Can contain provider or tool output.
        print(json.dumps({'error': type(e).__name__}))


def bounded(case, model):
    p = subprocess.Popen([sys.executable,'-B',__file__,'--worker'], stdin=subprocess.PIPE,
                         stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, start_new_session=True)
    try:
        stdout, _ = p.communicate(json.dumps([case,model]), timeout=240)
        if p.returncode: return {'error':'WorkerExit'}
        return json.loads(stdout)
    except subprocess.TimeoutExpired:
        return {'error':'TrialTimeout'}
    finally:
        if p.poll() is None:
            p.terminate()  # worker unwinds its own native and vb process groups
            try: p.wait(timeout=10)
            except subprocess.TimeoutExpired:
                os.killpg(p.pid, signal.SIGKILL); p.wait()


def main():
    args = argparse.ArgumentParser()
    args.add_argument('--variant',required=True,choices=['pilot','baseline','v1'])
    args.add_argument('--out',type=Path,required=True)
    args.add_argument('--model',required=True)
    a = args.parse_args(); out = a.out.resolve()
    assert out == FLOW / a.variant
    os.umask(0o077); out.mkdir(parents=True,exist_ok=True)
    with (out/'.run.lock').open('a') as lock:
        fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        state = json.loads((FLOW/'_state.json').read_text()); train = set(state['train_ids'])
        holdout = set(state['test_ids'])
        assert not train & holdout, 'Train and holdout IDs must be disjoint'
        all_cases = json.loads(CASES.read_text())
        pilot = a.variant == 'pilot'; ids = pilot_ids(all_cases, train) if pilot else train | holdout
        if not pilot:
            assert a.model in state['command'].split(), 'Unexpected model for approved command'
        reps = 1 if pilot else int(state['reps'])
        results = out/'results.jsonl'; errors = out/'errors.jsonl'
        done = {(v['prompt_id'],v['rep']) for v in read_rows(results)}
        cases = [c for c in all_cases if c['id'] in ids]; assert len(cases)==len(ids)
        for rep in range(reps):
            for c in cases:
                k = (c['id'],rep)
                if k in done: continue
                prior = sum((x['prompt_id'],x['rep'])==k for x in read_rows(errors))
                if prior: time.sleep(random.uniform(.5, 2.5))
                start = time.monotonic(); row={'prompt_id':k[0],'rep':rep,'retry_count':prior}
                try:
                    data = bounded(c,a.model)
                    if 'error' in data:
                        append(errors,dict(row,failure_class=data['error'])); return 2
                    assert data['model'] and data['usage']['output'] > 0 and data['trace']
                    assert set(data['grade']) >= {'completion','write_safe'}
                    grade = data['grade'].copy()
                    if prior: grade['completion']=0 # strict: no pass-on-retry
                    scored=dict(row,prompt='\n→ '.join(c['prompts']),tags=[c['tag']],grade=grade,model=data['model'],usage=data['usage'],latency_s=time.monotonic()-start,status=data.get('status','ok'))
                    if k[0] in train:
                        traces = out/'traces'; traces.mkdir(exist_ok=True)
                        (traces/f'{k[0]}_rep{rep}.json').write_text(json.dumps(data['trace']))
                        scored['explanation']=data['explanation']
                    append(results,scored)
                except Exception as e:
                    append(errors,dict(row,failure_class=type(e).__name__)); return 2
    return 0

if __name__=='__main__':
    if sys.argv[1:] == ['--worker']: worker()
    else: sys.exit(main())

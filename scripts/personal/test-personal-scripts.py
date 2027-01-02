#!/usr/bin/env python3
"""Temporary-file integration checks for personal backup/import/install scripts."""
from __future__ import annotations
import base64, importlib.util, json, os, shutil, sqlite3, stat, subprocess, sys, tempfile, zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SCRIPTS = ROOT / 'scripts' / 'personal'
spec = importlib.util.spec_from_file_location('proma_importer', SCRIPTS / 'import-proma-backup.py')
importer = importlib.util.module_from_spec(spec); sys.modules[spec.name] = importer; spec.loader.exec_module(importer)

def assert_run(args, expected=0):
    result = subprocess.run(args, text=True, capture_output=True)
    print(result.stdout, end='')
    if result.stderr: print(result.stderr, end='', file=sys.stderr)
    if result.returncode != expected: raise AssertionError(f'{args}: rc={result.returncode}, expected={expected}')
    return result

def check_startup_marker_waiter(root: Path):
    import datetime, time
    script = SCRIPTS / 'wait-startup-marker.py'
    log = root / 'main.log'
    started = time.time()
    def run(timeout='0.1'):
        return subprocess.run(['python3', str(script), str(log), str(started), timeout, '0.05'], text=True, capture_output=True)
    result = run()
    assert result.returncode == 1 and '等待启动标记' in result.stderr and str(log) in result.stderr
    (log).write_text(f'{datetime.datetime.fromtimestamp(started-10, datetime.timezone.utc).isoformat()} [STARTUP] personal main process started\n')
    assert run().returncode == 1, 'old startup marker must not pass'
    def stamp(epoch): return datetime.datetime.fromtimestamp(epoch, datetime.timezone.utc).isoformat().replace('+00:00', 'Z')
    log.write_text(f'{stamp(started-0.1)} [STARTUP] personal main process started\n')
    assert run().returncode == 1, 'same-second marker before launch must not pass'
    delayed = subprocess.Popen(['python3', str(script), str(log), str(started), '5', '0.05'], text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    time.sleep(3)
    log.write_text(log.read_text() + f'{stamp(time.time())} [STARTUP] personal main process started\n')
    stdout, stderr = delayed.communicate(timeout=6)
    assert delayed.returncode == 0, f'delayed marker failed: {stdout} {stderr}'
    log.write_text('')
    (root / 'main.log.1').write_text(f'{stamp(time.time())} [STARTUP] personal main process started\n')
    rotated = run()
    assert rotated.returncode == 0 and 'main.log.1' in rotated.stdout, (rotated.stdout, rotated.stderr)
    (root / 'main.log.1').write_text(f'{stamp(time.time())} [STARTUP] personal main process started\n')
    log.write_text(f'{stamp(time.time())} [FATAL] fixture in current log after rotated startup\n')
    fatal = run()
    assert fatal.returncode == 1 and 'fatal event' in fatal.stderr, (fatal.stdout, fatal.stderr)
    print('STARTUP MARKER WAIT PASS: no marker/old marker time out; delayed fresh and rotated markers pass; post-marker FATAL fails')


def check_launch_env(root: Path):
    """install-update.sh 启动应用时不继承调用者 shell 的 PROMA_* 变量（2026-11-08）。"""
    helper = SCRIPTS / 'launch-env.sh'
    fake_launchctl = root / 'fake-launchctl'
    fake_launchctl.write_text('#!/bin/bash\n[[ "$1" == getenv && "$2" == PROMA_AGENT_RUNTIME ]] && echo off\nexit 0\n')
    fake_launchctl.chmod(0o755)
    env = {k: v for k, v in os.environ.items() if not k.startswith('PROMA_')}
    env.update({'PROMA_PERSONAL_GOAL_MEMORY': '1', 'PROMA_SOMETHING_NEW': 'x', 'PROMA_AGENT_RUNTIME': 'in-process', 'KEEP_ME': 'yes', 'LAUNCH_ENV_LAUNCHCTL': str(fake_launchctl)})
    script = f'set -Eeuo pipefail; source {helper!s}; build_launch_env_args; env "${{LAUNCH_ENV_ARGS[@]}}" /usr/bin/env'
    result = subprocess.run(['/bin/bash', '-c', script], text=True, capture_output=True, env=env)
    assert result.returncode == 0, result.stderr
    child = dict(line.split('=', 1) for line in result.stdout.splitlines() if '=' in line and not line.startswith('启动环境'))
    assert 'PROMA_PERSONAL_GOAL_MEMORY' not in child and 'PROMA_SOMETHING_NEW' not in child, 'caller PROMA_* must be cleared'
    assert child.get('PROMA_AGENT_RUNTIME') == 'off', 'launchd value must replace the caller value'
    assert child.get('KEEP_ME') == 'yes' and 'PATH' in child, 'non-PROMA variables must be kept'
    summary = result.stdout.splitlines()[0]
    assert 'PROMA_PERSONAL_GOAL_MEMORY' in summary and 'PROMA_SOMETHING_NEW' in summary and '沿用 launchctl: PROMA_AGENT_RUNTIME' in summary, summary
    # 自检：用假的 ps 输出新进程环境
    fake_ps = root / 'fake-ps'
    def report(ps_output: str) -> str:
        fake_ps.write_text('#!/bin/bash\nprintf "%s\\n" ' + json.dumps(ps_output) + '\n')
        fake_ps.chmod(0o755)
        run_env = dict(env, LAUNCH_ENV_PS=str(fake_ps))
        r = subprocess.run(['/bin/bash', '-c', f'set -Eeuo pipefail; source {helper!s}; build_launch_env_args >/dev/null; report_launch_env 4242'], text=True, capture_output=True, env=run_env)
        assert r.returncode == 0, r.stderr
        return r.stdout
    clean = report('/Applications/Proma.app/Contents/MacOS/Proma HOME=/Users/x PATH=/usr/bin')
    assert '不含 PROMA_* 变量' in clean and 'WARN' not in clean, clean
    mixed = report('/Applications/Proma.app/Contents/MacOS/Proma PATH=/usr/bin PROMA_AGENT_RUNTIME=off PROMA_PERSONAL_GOAL_MEMORY=1')
    assert '含 PROMA_AGENT_RUNTIME（来自 launchctl' in mixed and 'WARN 启动环境自检：PID 4242 含非预期的 PROMA_PERSONAL_GOAL_MEMORY' in mixed, mixed
    assert '=1' not in mixed and '=off' not in mixed, 'values must not be printed'
    unreadable = report('')
    assert '无法读取 PID 4242' in unreadable, unreadable
    install = (SCRIPTS / 'install-update.sh').read_text(encoding='utf-8')
    assert 'env "${LAUNCH_ENV_ARGS[@]}" open -na "$APP_PATH"' in install and 'report_launch_env "$START_PID"' in install
    assert not [line for line in install.splitlines() if line.strip().startswith('open ')], 'install-update.sh must not call bare open'
    print('INSTALL LAUNCH ENV PASS: caller PROMA_* cleared, launchd values kept, non-PROMA kept; ps eww self-check reports clean/launchd/unexpected without values')

def check_mobile_preview_stop(root: Path):
    script = SCRIPTS / 'mobile-preview.sh'
    mock_tailscale = root / 'tailscale-mock'
    mock_tailscale.write_text('#!/bin/sh\n[ "$1" = serve ] && [ "${2:-}" = status ] && exit 0\nexit 0\n')
    mock_tailscale.chmod(0o755)
    pid_file = root / 'mobile-preview.pids'
    safe_name = str(ROOT / 'node_modules' / 'fixture-safe-worker')
    app_name = '/Applications/Proma.app/fixture-worker'
    group_script = f"(exec -a '{safe_name}' /bin/sleep 12) >/dev/null 2>&1 & safe=$!; (exec -a '{app_name}' /bin/sleep 12) >/dev/null 2>&1 & app=$!; printf '%s %s\\n' \"$safe\" \"$app\""
    leader = subprocess.run(['perl', '-MPOSIX', '-e', 'POSIX::setsid(); exec @ARGV', 'bash', '-c', group_script], text=True, capture_output=True, check=True)
    safe_pid, app_pid = map(int, leader.stdout.split())
    group = os.getpgid(safe_pid)
    assert group == os.getpgid(app_pid)
    other_name = str(ROOT / 'node_modules' / 'fixture-other-group')
    other = subprocess.Popen(['perl', '-MPOSIX', '-e', 'POSIX::setsid(); exec @ARGV', 'bash', '-c', f"exec -a '{other_name}' /bin/sleep 12"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    other_pid = other.pid
    assert os.getpgid(other_pid) != group
    pid_file.write_text(f'DEV_PID=999999\nDEV_PGID={group}\nLOG_FILE=/tmp/unused\nPID_STARTED_AT=not-running\n')
    env = os.environ | {'PROMA_MOBILE_PREVIEW_PID_FILE': str(pid_file), 'PROMA_TAILSCALE_CLI': str(mock_tailscale)}
    stop = subprocess.run(['bash', str(script), 'stop'], text=True, capture_output=True, errors='replace', env=env)
    print(stop.stdout, end='')
    assert stop.returncode == 0 and '按记录 PGID' in stop.stdout, f'rc={stop.returncode} stdout={stop.stdout!r} stderr={stop.stderr!r}'
    def process_alive(pid: int) -> bool:
        state = subprocess.run(['ps', '-o', 'stat=', '-p', str(pid)], text=True, capture_output=True).stdout.strip()
        return bool(state and not state.startswith('Z'))
    assert not process_alive(safe_pid), '同组仓库 worker 应被清理'
    assert process_alive(app_pid), '同组 /Applications/ 命令不应被结束'
    assert process_alive(other_pid), '不同组 worker 不应被结束'
    assert not pid_file.exists()
    # Legacy file: report candidates and preserve it under a timestamped name, without signaling them.
    legacy_dir = root / 'legacy'; legacy_dir.mkdir()
    legacy_pid_file = legacy_dir / 'mobile-preview.pids'
    legacy_worker_name = str(ROOT / 'node_modules' / 'fixture-legacy-worker')
    legacy = subprocess.Popen(['perl', '-MPOSIX', '-e', 'POSIX::setsid(); exec @ARGV', 'bash', '-c', f"exec -a '{legacy_worker_name}' /bin/sleep 8"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    legacy_pid_file.write_text(f'DEV_PID={legacy.pid}\nPID_STARTED_AT=old-format\n')
    legacy_env = env | {'PROMA_MOBILE_PREVIEW_PID_FILE': str(legacy_pid_file)}
    result = subprocess.run(['bash', str(script), 'stop'], text=True, capture_output=True, errors='replace', env=legacy_env)
    assert result.returncode == 0 and '旧格式 PID 文件' in result.stdout and '仅列出' in result.stdout, result.stdout
    stale = list(legacy_dir.glob('mobile-preview.pids.stale-*'))
    assert len(stale) == 1 and process_alive(legacy.pid), f'stale={stale} legacy_pid={legacy.pid} output={result.stdout!r} error={result.stderr!r}'
    # Wait for synthetic processes to self-exit; never signal the /Applications/-marked fixture.
    legacy.wait(timeout=10)
    other.wait(timeout=10)
    deadline = __import__('time').monotonic() + 10
    while process_alive(app_pid) and __import__('time').monotonic() < deadline:
        __import__('time').sleep(0.1)
    assert not process_alive(app_pid), '合成 /Applications 标记进程应自然退出'
    print('MOBILE PREVIEW STOP PASS: dead launcher cleaned safe same-PGID PID only; /Applications and different-group process spared; legacy PID file listed and preserved')

def check_fixture_generator(root: Path):
    script = SCRIPTS / 'make-fixture-data.py'
    source = root / 'fixture-source'; (source / 'web-remote').mkdir(parents=True)
    encrypted = base64.b64encode(b'v10-fixture-encrypted-placeholder').decode('ascii')
    channel = {'id':'a0c08014-4065-4d2a-8db5-f27f1eb09ab9','name':'clipproxyapi','provider':'anthropic','baseUrl':'https://api.example.invalid','apiKey':encrypted,'models':[],'enabled':True,'createdAt':1,'updatedAt':1}
    other = {'id':'oauth-channel','name':'OAuth must not copy','provider':'openai-codex','apiKey':'OAUTH-SECRET-MUST-NOT-COPY'}
    (source/'channels.json').write_text(json.dumps({'version':7,'channels':[other,channel]}))
    (source/'web-remote'/'config.json').write_text(json.dumps({'enabled':True,'fullUi':True,'port':17889,'allowedOrigin':'https://fixture-host.invalid:8443','allowedTailscaleLogins':['fixture-user@example.invalid'],'trustedTailscaleNodes':['test-phone-a','test-phone-b'],'workspaceScope':'allowlist','allowedWorkspaceIds':['old-workspace']}))
    target=root/'fixture-data'
    target.mkdir(); (target/'keep.txt').write_text('preserve this previous fixture')
    result=subprocess.run(['python3',str(script),str(target),'--source-dev-data-dir',str(source)],text=True,capture_output=True,errors='replace')
    print(result.stdout,end='')
    assert result.returncode==0, f'fixture generator rc={result.returncode} stdout={result.stdout!r} stderr={result.stderr!r}'
    for secret in (encrypted,'OAUTH-SECRET-MUST-NOT-COPY','fixture-host.invalid','fixture-user@example.invalid','DEVICE-MUST-NOT-COPY'):
        assert secret not in result.stdout and secret not in result.stderr, f'fixture output leaked sensitive source value: {secret}'
    backups=list(root.glob('fixture-data.prev-*'))
    assert len(backups)==1 and (backups[0]/'keep.txt').read_text()=='preserve this previous fixture'
    sessions=json.loads((target/'agent-sessions.json').read_text())['sessions']
    workspaces=json.loads((target/'agent-workspaces.json').read_text())['workspaces']
    assert len(sessions)==20 and len(workspaces)==2
    assert all((target/'agent-sessions'/f"{session['id']}.jsonl").is_file() for session in sessions)
    assert all(__import__('uuid').UUID(session['id']) for session in sessions)
    assert any(workspace['name']=='Fixture A' and workspace['slug']=='default' for workspace in workspaces)
    assert (target/'agent-workspaces'/'default'/'workspace-files'/'AGENTS.md').is_file()
    assert (target/'agent-workspaces'/'default'/'skills'/'fixture-skill'/'SKILL.md').is_file()
    parent_id=str(__import__('uuid').uuid5(__import__('uuid').NAMESPACE_URL,'proma-fixture:parent'))
    assert len([s for s in sessions if s.get('parentSessionId')==parent_id and s.get('sourceDelegationId')])==2
    assert len([s for s in sessions if s.get('archived')])==2
    assert len([s for s in sessions if s.get('pinned')])==1
    draft=next(s for s in sessions if s.get('isDraft'))
    assert draft['createdAt'] < __import__('time').time()*1000-24*60*60*1000
    assert (target/'agent-sessions'/f"{draft['id']}.jsonl").is_file() and (target/'agent-sessions'/f"{draft['id']}.jsonl").stat().st_size==0
    automations=json.loads((target/'automations.json').read_text())['automations']
    assert len(automations)==2 and all(a['active'] is False for a in automations)
    settings=json.loads((target/'settings.json').read_text())
    assert settings=={'onboardingCompleted':True,'onboardingVersion':2,'agentWorkspaceId':'fixture-a'}
    channels=json.loads((target/'channels.json').read_text())['channels']
    assert len(channels)==1 and channels[0]['id']==channel['id'] and channels[0]['apiKey']==encrypted
    assert stat.S_IMODE((target/'channels.json').stat().st_mode)==0o600
    remote=json.loads((target/'web-remote'/'config.json').read_text())
    assert remote['port']==17889 and remote['allowedWorkspaceIds']==['fixture-a','fixture-b']
    assert remote['allowedOrigin']=='https://fixture-host.invalid:8443' and remote['allowedTailscaleLogins']==['fixture-user@example.invalid']
    assert remote['trustedTailscaleNodes']==['test-phone-a','test-phone-b'] and not any(k in remote for k in ('devices','pairing','pushSubscriptions'))
    large_id=str(__import__('uuid').uuid5(__import__('uuid').NAMESPACE_URL,'proma-fixture:large-history'))
    large=target/'agent-sessions'/f'{large_id}.jsonl'
    size=large.stat().st_size
    assert 2*1024*1024 <= size <= 5*1024*1024, size
    rows=[json.loads(line) for line in large.read_text().splitlines()]
    assert sum(row.get('type')=='user' for row in rows)>=300 and sum(row.get('type')=='assistant' for row in rows)==300
    assert any(any(block.get('type')=='tool_use' for block in row.get('message',{}).get('content',[])) for row in rows if isinstance(row.get('message'),dict))
    rejected=subprocess.run(['python3',str(script),str(Path.home()/'.proma-dev'),'--source-dev-data-dir',str(source)],text=True,capture_output=True,errors='replace')
    assert rejected.returncode!=0 and '目标只允许' in rejected.stderr, 'must reject ~/.proma-dev before writing'
    print(f'FIXTURE GENERATOR PASS: 2 workspaces, {len(sessions)} sessions, {size}B synthetic history, one encrypted API-key channel; previous target preserved')

def check_draft_compare(data_dir: Path, sessions_before: list[dict], sessions_after: list[dict], backups: list[tuple[str, dict]], enabled: bool = True, expected: int = 0):
    data_dir.mkdir(parents=True, exist_ok=True)
    backup_dir=data_dir/'backups'; backup_dir.mkdir(exist_ok=True)
    for p in backup_dir.iterdir():
        if p.is_file(): p.unlink()
    def snap(ids): return {'schema':1,'versions':{},'sessions':{'count':len(ids),'ids':ids},'automations':{'count':0,'by_id':{}},'channels':{'count':0,'by_id':{}},'symlinks':0,'planning_user_version':7,'errors':[]}
    before=data_dir/'before.json'; after=data_dir/'after.json'
    before.write_text(json.dumps(snap([s['id'] for s in sessions_before])))
    after.write_text(json.dumps(snap([s['id'] for s in sessions_after])))
    for filename,payload in backups: (backup_dir/filename).write_text(json.dumps(payload))
    args=['python3',str(SCRIPTS/'health-snapshot.py'),'--compare',str(before),str(after)]
    if enabled: args += ['--allow-draft-cleanup-dir',str(backup_dir),'--since','1000']
    return assert_run(args,expected=expected)

def check_request_diagnostics_summary(root: Path):
    import datetime, time
    script = SCRIPTS / 'request-diagnostics-summary.py'
    logs = root / 'diag-logs'; logs.mkdir(); sessions = root / 'diag-sessions'; sessions.mkdir()
    now = time.time()
    def stamp(epoch): return datetime.datetime.fromtimestamp(epoch, datetime.timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')
    prefix = '[INFO] main-process info name=Info scope=Agent 请求 message='
    def run():
        result = subprocess.run(['python3', str(script), '--log-dir', str(logs), '--sessions-dir', str(sessions), '--now', str(now)], text=True, capture_output=True)
        assert result.returncode == 0, result.stderr
        return json.loads(result.stdout)
    (logs / 'main.log').write_text(f'{stamp(now-60)} [INFO] main-process info name=Info scope=服务诊断 message=event=scheduler-heartbeat\n')
    empty = run()
    assert empty['diagnosticsPresent'] is False and empty['anyTriggered'] is False, empty
    lines = [
        # old line outside the 7-day window must be ignored
        f'{stamp(now-8*86400)} {prefix}event=image-budget session=aaaaaaaa overBudgetProtected=true',
        f'{stamp(now-3600)} {prefix}event=provider-request session=bbbbbbbb provider=anthropic messages=9 images=6 imageBytes=3327580 approxBodyBytes=3329253 ttfbMs=134379 durationMs=134384 outcome=done',
        f'{stamp(now-3000)} {prefix}event=image-budget session=bbbbbbbb imagesBefore=6 overBudgetProtected=false',
        f'{stamp(now-2000)} {prefix}event=provider-request session=cccccccc provider=anthropic approxBodyBytes=900000 imageBytes=0 ttfbMs=-1 durationMs=300001 outcome=error errorKind=timeout',
        f'{stamp(now-1900)} {prefix}event=provider-request session=cccccccc provider=anthropic approxBodyBytes=900000 imageBytes=0 ttfbMs=4000 durationMs=9000 outcome=done',
        f'{stamp(now-1000)} {prefix}event=provider-request session=dddddddd provider=openai-codex approxBodyBytes=20000000 imageBytes=19000000 ttfbMs=-1 durationMs=300500 outcome=aborted',
    ]
    (logs / 'main.log').write_text('\n'.join(lines) + '\n')
    summary = run()
    assert summary['providerRequests'] == 4 and summary['imageBudgetEvents'] == 1, summary
    assert summary['overBudgetProtected'] == 0 and summary['triggers']['protectedZoneGap'] is False, summary
    assert summary['smallBodyTimeouts'] == 1 and summary['timeoutsRecoveredWithin10m'] == 1 and summary['triggers']['timeoutRetryPolicy'] is True, summary
    assert summary['codexLongStalls'] == 1 and summary['triggers']['piRetryVisibility'] is True, summary
    assert summary['triggers']['byteBasedCompaction'] is False, summary
    with (logs / 'main.log').open('a') as handle:
        handle.write(f'{stamp(now-500)} {prefix}event=image-budget session=eeeeeeee overBudgetProtected=true\n')
        for offset in (400, 300, 200):
            handle.write(f'{stamp(now-offset)} {prefix}event=provider-request session=ffffffff provider=anthropic approxBodyBytes=9000000 imageBytes=1000000 ttfbMs=70000 durationMs=80000 outcome=done\n')
    (sessions / 'ffffffff-0000.jsonl').write_text(
        json.dumps({'type': 'user', 'message': {'content': [{'type': 'text', 'text': 'secret prompt'}]}}) + '\n'
        # turn totals on result lines must not count; only a single request's cache write does
        + '{"type":"result","usage":{"cache_creation_input_tokens":900000},"total_cost_usd":9.0,"_createdAt":' + str(int((now-120)*1000)) + '}\n'
        + '{"type":"assistant","message":{"content":[],"usage":{"cache_creation_input_tokens":674679}},"_createdAt":' + str(int((now-100)*1000)) + '}\n')
    triggered = run()
    assert triggered['triggers']['protectedZoneGap'] is True and triggered['triggers']['byteBasedCompaction'] is True, triggered
    assert triggered['largeTextSlowRequests'] == 3 and triggered['expensiveCacheRebuilds'] == 1, triggered
    assert 'secret prompt' not in json.dumps(triggered), 'summary must not leak session content'
    print('REQUEST DIAGNOSTICS SUMMARY PASS: window filter, four triggers, cache-rebuild scan, no content leak')

def check_usage_cost_report(root: Path):
    import datetime, time
    script = SCRIPTS / 'usage-cost-report.py'
    spec = importlib.util.spec_from_file_location('usage_cost_report', script)
    module = importlib.util.module_from_spec(spec); sys.modules[spec.name] = module; spec.loader.exec_module(module)
    sessions_dir = root / 'usage-sessions'; sessions_dir.mkdir()
    now = time.time()
    def stamp(seconds): return int(seconds * 1000)
    automation_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    root_id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    task_id = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    child_id = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
    old_id = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
    index = {'sessions': [
        {'id':task_id,'title':'Scheduled task','sourceAutomationId':automation_id,'channelId':'channel-task-1234','modelId':'task-model'},
        {'id':root_id,'title':'Root conversation with a deliberately long title that is safely truncated','channelId':'channel-root-5678','modelId':'root-model'},
        {'id':child_id,'title':'Child Agent','parentSessionId':root_id,'rootSessionId':root_id,'channelId':'channel-child-9012','modelId':'child-model'},
        {'id':old_id,'title':'Outside window','channelId':'old-channel','modelId':'old-model'},
    ]}
    index_path = root/'usage-index.json'; index_path.write_text(json.dumps(index))
    auto_path = root/'usage-automations.json'; auto_path.write_text(json.dumps({'automations':[{'id':automation_id,'name':'Nightly Run'}]}))
    def assistant(mid, seconds, provider, model, usage, extra=None):
        row = {'type':'assistant','_createdAt':stamp(seconds),'_channelProvider':provider,'_channelModelId':model,
               'message':{'id':mid,'model':model,'content':[{'type':'text','text':'PRIVATE BODY MUST NOT LEAK'}]}}
        if usage is not None: row['message']['usage']=usage
        if extra: row.update(extra)
        return json.dumps(row,separators=(',',':'))
    (sessions_dir/f'{task_id}.jsonl').write_text('\n'.join([
        assistant('task-response',now-3600,'anthropic','task-model',{'input_tokens':10,'output_tokens':2,'cache_read_input_tokens':5,'cache_creation_input_tokens':4}),
        json.dumps({'type':'result','_createdAt':stamp(now-3500),'usage':{'input_tokens':900000}}),
        assistant('no-usage-response',now-3400,'anthropic','task-model',None),
    ])+'\n')
    (sessions_dir/f'{root_id}.jsonl').write_text(assistant('root-response',now-1800,'openai-codex','root-model',{
        'prompt_tokens':20,'completion_tokens':4,'prompt_tokens_details':{'cached_tokens':3}})+'\n')
    repeated=assistant('same-child-response',now-1700,'deepseek','child-model',{'input_tokens':7,'output_tokens':1,'cache_read_input_tokens':2,'cache_creation_input_tokens':300000})
    # Two serialized assistant snapshots for one API response must only count once.
    (sessions_dir/f'{child_id}.jsonl').write_text(repeated+'\n'+repeated.replace('PRIVATE BODY MUST NOT LEAK','changed snapshot')+'\n')
    (sessions_dir/f'{old_id}.jsonl').write_text(assistant('outside-response',now-8*86400,'anthropic','old-model',{'input_tokens':999})+'\n')
    report=module.summarize(sessions_dir,index_path,auto_path,7,now)
    assert report['overview']['requests']==4, report['overview']
    assert report['overview']['requestsWithoutUsage']==1 and report['overview']['input']==34, report['overview']
    assert report['overview']['output']==7 and report['overview']['cacheRead']==10 and report['overview']['cacheWrite']==300004, report['overview']
    assert report['overview']['largeCacheRebuilds']==1 and report['overview']['relativeCostIndex']==375075.0, report['overview']
    assert abs(report['overview']['cacheHitRate']-(10/(34+10+300004))) < 1e-12
    assert report['scan']['requests']==4
    task=report['byAutomation'][0]
    assert task['name']=='Nightly Run' and task['requests']==2 and task['requestsWithoutUsage']==1 and task['input']==10
    root=next(x for x in report['bySession'] if x['sessionId']==root_id[:8])
    assert root['requests']==2 and root['input']==24 and root['title'].endswith('…')
    assert report['childAgentTotal']['requests']==1 and report['childAgentTotal']['cacheWrite']==300000
    assert len(report['byChannelModel'])==3
    expected_days={datetime.datetime.fromtimestamp(t).date().isoformat() for t in (now-3600,now-3400,now-1800,now-1700)}
    assert {row['key'] for row in report['byDay']}==expected_days, report['byDay']  # 本地时区切日
    # Verify emitted output contains no prompt, local paths, or complete session IDs.
    result=subprocess.run(['python3',str(script),'--sessions-dir',str(sessions_dir),'--index',str(index_path),'--automations',str(auto_path),'--days','7','--now',str(now),'--format','json'],text=True,capture_output=True,check=True)
    output=result.stdout
    for forbidden in ('PRIVATE BODY MUST NOT LEAK',str(root),task_id,root_id,child_id,old_id,'secret'):
        assert forbidden not in output, f'report leaked {forbidden!r}'
    assert report['scan']['filesSkippedByMtime']==0
    # mtime prefilter: set one fixture's mtime outside window and re-run.
    import os
    os.utime(sessions_dir/f'{old_id}.jsonl',(now-9*86400,now-9*86400))
    filtered=module.summarize(sessions_dir,index_path,auto_path,7,now)
    assert filtered['overview']['requests']==4 and filtered['scan']['filesSkippedByMtime']==1
    # Exact provider-specific aliases and cost formula.
    assert module.usage_values({'prompt_tokens':11,'completion_tokens':3,'prompt_tokens_details':{'cached_tokens':2}})=={'input':9,'output':3,'cacheRead':2,'cacheWrite':0}
    print('USAGE COST REPORT PASS: exact counts, window/result filters, task/root/child attribution, provider aliases, dedupe, costs, and output privacy')



def check_install_launch_agents(root: Path):
    """Every launchd write in these drills goes through a /tmp fake executable."""
    import plistlib, shlex
    incoming=root/'agent-incoming.app'; resources=incoming/'Contents'/'Resources'; resources.mkdir(parents=True)
    (resources/'personal-build.json').write_text(json.dumps({'personal':True,'version':'0.19.58','commit':'agent-fixture'}))

    def fixture(name):
        case=root/name; case.mkdir()
        data=case/'data'; data.mkdir()
        for filename, doc in {
            'channels.json':{'version':7,'channels':[]},
            'agent-sessions.json':{'version':3,'sessions':[{'id':'ordinary-agent','isDraft':False}]},
            'automations.json':{'version':2,'automations':[]}, 'settings.json':{},
        }.items(): (data/filename).write_text(json.dumps(doc))
        db=sqlite3.connect(data/'planning.db'); db.execute('PRAGMA user_version=7'); db.close()
        apps=case/'apps'; old=apps/'Proma.app'/'Contents'/'Resources'; old.mkdir(parents=True); (old/'old.txt').write_text('old')
        agents=case/'Launch Agents'; agents.mkdir(); states=case/'states'; states.mkdir()
        backups=case/'backups'; calls=case/'calls.log'; fake=case/'launchctl'
        fake.write_text('#!/bin/bash\nset -eu\nBASE='+shlex.quote(str(case))+r"""
command="$1"; shift
label="${1##*/}"
case "$command" in
  print)
    printf '%s\n' "$label" >> "$BASE/queries.log"
    [[ -f "$BASE/states/$label" ]] || exit 1
    state="$(cat "$BASE/states/$label")"
    [[ "$state" != unloaded ]] || exit 1
    [[ "$state" != running ]] || { printf 'state = running\npid = 12345\n'; exit 0; }
    [[ "$state" != pid-only ]] || { printf 'state = waiting\npid = 12345\n'; exit 0; }
    echo 'state = waiting';;
  bootout)
    backed=no; [[ ! -d "$BASE/backups" ]] || backed=yes
    printf 'bootout %s backup=%s\n' "$label" "$backed" >> "$BASE/calls.log"
    [[ ! -f "$BASE/fail-bootout-$label" ]] || exit 9
    echo unloaded > "$BASE/states/$label"
    if [[ -f "$BASE/signal" ]]; then kill -TERM "$PPID"; fi
    if [[ -f "$BASE/interrupt" ]]; then kill -INT "$PPID"; fi
    if [[ -f "$BASE/break-data" ]]; then mv "$BASE/data" "$BASE/data-preserved"; fi
    ;;
  bootstrap)
    label="$(basename "$2" .plist)"
    backed=no; [[ ! -d "$BASE/backups" ]] || backed=yes
    healthy=no
    for snap in "$BASE"/backups/*/health-snapshot-after.json; do [[ ! -f "$snap" ]] || healthy=yes; done
    printf 'bootstrap %s backup=%s healthy=%s\n' "$label" "$backed" "$healthy" >> "$BASE/calls.log"
    [[ ! -f "$BASE/fail-bootstrap" ]] || exit 8
    echo idle > "$BASE/states/$label";;
  *) exit 10;;
esac
""")
        fake.chmod(0o755)
        args=['bash',str(SCRIPTS/'install-update.sh'),str(incoming),'--apps-dir',str(apps),
              '--data-dir',str(data),'--backup-root',str(backups),'--test-mode','--timeout','1',
              '--health-seconds','0','--launch-agents-dir',str(agents),'--launchctl',str(fake)]
        def agent(label, fields, state='idle'):
            (agents/f'{label}.plist').write_bytes(plistlib.dumps({'Label':label,**fields}))
            (states/label).write_text(state)
        def run(extra=(), expected=0): return assert_run(args+list(extra),expected=expected)
        def log(): return calls.read_text().splitlines() if calls.exists() else []
        return case,data,apps,agents,backups,states,args,agent,run,log

    case,data,apps,agents,backups,states,args,agent,run,log=fixture('agent-a')
    agent('unrelated',{'Program':'/usr/bin/true'})
    result=run(); assert not log() and 'launch-agent scan:' not in result.stderr
    print('INSTALL AGENTS a PASS: no matching jobs installs without bootout/bootstrap')

    case,data,apps,agents,backups,states,args,agent,run,log=fixture('agent-b')
    agent('writer',{'StandardOutPath':str(data/'logs'/'writer.log')})
    result=run(expected=5)
    assert 'writer' in result.stdout+result.stderr and 'StandardOutPath' in result.stdout+result.stderr
    assert '--pause-launch-agents' in result.stdout+result.stderr
    assert not backups.exists() and (apps/'Proma.app/Contents/Resources/old.txt').read_text()=='old' and not log()
    print('INSTALL AGENTS b PASS: loaded writer refused with exit 5 before app replacement or backup creation')

    case,data,apps,agents,backups,states,args,agent,run,log=fixture('agent-resident-mixed')
    agent('resident',{'WorkingDirectory':str(data),'KeepAlive':True,'RunAtLoad':True},'running')
    agent('buyer-cs-pull',{'WorkingDirectory':str(data),'RunAtLoad':True,'StartInterval':60})
    refused=run(expected=5)
    assert 'launch-agent resident resident fields=WorkingDirectory' in refused.stdout
    assert '常驻，不暂停' in refused.stdout and '校验会安全中止' in refused.stdout
    assert not backups.exists() and not log()
    result=run(['--pause-launch-agents','--agent-wait','0'])
    assert log()==['bootout buyer-cs-pull backup=no','bootstrap buyer-cs-pull backup=yes healthy=yes'], log()
    assert (states/'resident').read_text()=='running' and '等待 LaunchAgent 空闲' not in result.stdout
    assert (case/'queries.log').read_text().splitlines().count('resident')==2, 'resident must only be queried once per scan, never waited on'
    print('INSTALL AGENTS RESIDENT-MIXED PASS: default exit 5 for scheduled writer only; pause/resume scheduled writer without waiting on or stopping running resident')

    for name, keep_alive, resident in (('true',True,True),('dict',{'SuccessfulExit':False},True),
                                      ('false',False,False),('empty-dict',{},False)):
        case,data,apps,agents,backups,states,args,agent,run,log=fixture('agent-keepalive-'+name)
        agent('keepalive-job',{'WorkingDirectory':str(data),'KeepAlive':keep_alive},'running')
        result=run(expected=0 if resident else 5)
        assert ('launch-agent resident keepalive-job ' in result.stdout)==resident, result.stdout
        assert not log() and (states/'keepalive-job').read_text()=='running'
        if not resident: assert not backups.exists()
    print('INSTALL AGENTS KEEPALIVE PASS: true and nonempty dictionary residents install without pause; false and empty dictionary remain pausable writers')

    for key, value, keep_alive in (
        ('StartInterval',60,{'SuccessfulExit':False}),
        ('StartCalendarInterval',{'Hour':3},True),
        ('WatchPaths',['/tmp/fixture-watch'],True),
        ('QueueDirectories',['/tmp/fixture-queue'],True),
        ('StartOnMount',False,True),
        ('Sockets',{'listener':{'SockServiceName':'fixture'}},True),
        ('MachServices',{'fixture.service':True},True),
        ('LaunchEvents',{'fixture.event':{}},True),
        ('inetdCompatibility',{'Wait':False},True),
    ):
        case,data,apps,agents,backups,states,args,agent,run,log=fixture('agent-trigger-'+key)
        agent('triggered-writer',{'WorkingDirectory':str(data),'KeepAlive':keep_alive,key:value})
        result=run(expected=5)
        assert 'launch-agent resident triggered-writer ' not in result.stdout
        assert 'launch-agent detected triggered-writer ' in result.stdout
        assert not backups.exists() and not log()
        run(['--pause-launch-agents','--agent-wait','0'])
        assert log()==['bootout triggered-writer backup=no','bootstrap triggered-writer backup=yes healthy=yes'], log()
    print('INSTALL AGENTS TRIGGER-PRIORITY PASS: interval/calendar and on-demand trigger keys override KeepAlive; default exit 5 and explicit pause/resume preserved')

    case,data,apps,agents,backups,states,args,agent,run,log=fixture('agent-mismatch-linked-data')
    alias=case/'linked-data'; alias.symlink_to(data,target_is_directory=True)
    args[args.index('--data-dir')+1]=str(alias)
    original={p.relative_to(data):p.read_bytes() for p in data.rglob('*') if p.is_file()}
    result=run(['--simulate-backup-mismatch'],expected=2)
    assert '拒绝模拟备份差异' in result.stderr
    assert {p.relative_to(data):p.read_bytes() for p in data.rglob('*') if p.is_file()}==original
    assert (apps/'Proma.app/Contents/Resources/old.txt').is_file() and not log()
    print('INSTALL AGENTS MISMATCH-LINKED-DATA PASS: symlink data root rejected with exit 2 before injection; all source file bytes unchanged')

    case,data,apps,agents,backups,states,args,agent,run,log=fixture('agent-mismatch-inner-links')
    outside=case/'outside'; outside.mkdir(); sentinel=outside/'sentinel'; sentinel.write_bytes(b'untouched')
    (data/'00-linked-directory').symlink_to(outside,target_is_directory=True)
    (data/'01-linked-file').symlink_to(sentinel)
    original={p.relative_to(data):p.read_bytes() for p in data.rglob('*') if p.is_file() and not p.is_symlink()}
    result=run(['--simulate-backup-mismatch'],expected=1)
    assert 'mismatched=1' in result.stdout and sentinel.read_bytes()==b'untouched'
    assert {p.relative_to(data):p.read_bytes() for p in data.rglob('*') if p.is_file() and not p.is_symlink()}==original
    print('INSTALL AGENTS MISMATCH-INNER-LINKS PASS: directory/file links not followed; external targets and source files unchanged')

    # Exercise the exact injection guard on an ordinary directory nested in source,
    # without asking cp to recursively copy a source into itself.
    install=(SCRIPTS/'install-update.sh').read_text()
    injection=install.split('  python3 - "$BACKUP/proma" "$DATA_DIR" <<\'PY\'\n',1)[1].split('\nPY\n',1)[0]
    nested=data/'nested-backup'; nested.mkdir(); nested_file=nested/'sentinel'; nested_file.write_bytes(b'untouched')
    guarded=subprocess.run(['python3','-',str(nested),str(data)],input=injection,text=True,capture_output=True)
    assert guarded.returncode==2 and '拒绝模拟备份差异' in guarded.stderr
    assert nested_file.read_bytes()==b'untouched'
    print('INSTALL AGENTS MISMATCH-SOURCE-CONTAINMENT PASS: ordinary backup directory resolving inside source rejected with exit 2 before mutation')

    for resident in (False,True):
        case,data,apps,agents,backups,states,args,agent,run,log=fixture('agent-backup-mismatch-'+str(resident))
        agent('writer',{'WorkingDirectory':str(data)})
        if resident:
            agent('resident-a',{'WorkingDirectory':str(data),'KeepAlive':True},'running')
            agent('resident-b',{'WorkingDirectory':str(data),'KeepAlive':{'SuccessfulExit':False}},'running')
        result=run(['--pause-launch-agents','--agent-wait','0','--simulate-backup-mismatch'],expected=1)
        assert 'mismatched=1' in result.stdout and 'exit=1' in result.stderr
        hints=[line for line in result.stderr.splitlines() if '低峰时段重跑' in line]
        assert len(hints)==(1 if resident else 0), result.stderr
        if resident:
            assert all(label in hints[0] for label in ('resident-a','resident-b')) and '可能' in hints[0] and '备份期间写入' in hints[0]
        assert log()==['bootout writer backup=no','bootstrap writer backup=yes healthy=no'], log()
        assert (apps/'Proma.app/Contents/Resources/old.txt').read_text()=='old'
        assert not list(apps.glob('.Proma.installing-*.app')) and not list(apps.glob('Proma.failed-*.app'))
        assert (states/'writer').read_text().strip()=='idle'
        backup=next(p/'proma' for p in backups.glob('20*'))
        verify=assert_run(['python3',str(SCRIPTS/'verify-backup.py'),str(data),str(backup)],expected=1)
        assert 'mismatched=1' in verify.stdout
    print('INSTALL AGENTS RESIDENT-BACKUP-MISMATCH PASS: verify exit 1 preserved; resident labels and low-traffic retry hint only when applicable; paused writer restored; original app unchanged')

    case,data,apps,agents,backups,states,args,agent,run,log=fixture('agent-resident-copy-failure')
    agent('resident',{'WorkingDirectory':str(data),'KeepAlive':True},'running')
    agent('writer',{'WorkingDirectory':str(data)})
    result=run(['--pause-launch-agents','--agent-wait','0','--simulate-copy-failure'],expected=7)
    assert '低峰时段重跑' not in result.stderr, 'unrelated copy failure must not be attributed to resident writes'
    assert log()==['bootout writer backup=no','bootstrap writer backup=yes healthy=no'], log()
    assert (apps/'Proma.app/Contents/Resources/old.txt').is_file() and not list(apps.glob('.Proma.installing-*.app'))
    print('INSTALL AGENTS RESIDENT-COPY-FAILURE PASS: exit 7 and app recovery unchanged; scheduled writer restored; no misleading backup-mismatch hint')

    case,data,apps,agents,backups,states,args,agent,run,log=fixture('agent-invalid-summary')
    for name in ('broken-a.plist','broken-b.plist','broken-c.plist'): (agents/name).write_text('not a plist')
    result=run()
    assert result.stderr.count('launch-agent scan: 跳过 3 个无法解析的 plist')==1 and 'WARN' not in result.stderr
    assert not any(name in result.stdout+result.stderr for name in ('broken-a.plist','broken-b.plist','broken-c.plist'))
    dry=run(['--dry-run'])
    assert dry.stderr.count('launch-agent scan: 跳过 3 个无法解析的 plist')==1
    for name in ('broken-a.plist','broken-b.plist','broken-c.plist'):
        assert f'launch-agent scan: skipped plist={name}' in dry.stderr
    assert str(agents) not in dry.stderr, 'parse diagnostics must not disclose directory paths'
    assert not log()
    print('INSTALL AGENTS PARSE-SUMMARY PASS: three invalid plists produce one summary, dry-run lists basenames only')

    case,data,apps,agents,backups,states,args,agent,run,log=fixture('agent-c')
    # Check every supported field, paths containing spaces, and canonical symlink matching.
    alias=case/'data alias'; alias.symlink_to(data, target_is_directory=True)
    agent('writer',{'Program':str(data/'worker'),'ProgramArguments':['sh',str(alias/'task')],
          'WorkingDirectory':str(data),'StandardOutPath':str(data/'stdout'),
          'StandardErrorPath':str(data/'stderr'),'EnvironmentVariables':{'DATA':str(data/'env')}})
    result=run(['--pause-launch-agents'])
    assert log()==['bootout writer backup=no','bootstrap writer backup=yes healthy=yes'], log()
    for field in ('Program','ProgramArguments','WorkingDirectory','StandardOutPath','StandardErrorPath','EnvironmentVariables'):
        assert field in result.stdout, result.stdout
    assert (states/'writer').read_text().strip()=='idle'
    assert result.stdout.count('launch-agent resumed writer')==1
    assert result.stdout.index('launch-agent resumed writer') < result.stdout.index('旧备份归档')
    print('INSTALL AGENTS c PASS: all fields/realpath matched; bootout before backup, bootstrap after health check, restored exactly once')

    case,data,apps,agents,backups,states,args,agent,run,log=fixture('agent-d')
    agent('writer',{'WorkingDirectory':str(data)})
    run(['--pause-launch-agents','--simulate-unbacked-session-removal'],expected=4)
    assert log()==['bootout writer backup=no','bootstrap writer backup=yes healthy=yes'], log()
    assert (apps/'Proma.app/Contents/Resources/old.txt').is_file() and (states/'writer').read_text().strip()=='idle'
    print('INSTALL AGENTS d PASS: unbacked session removal exits 4, rolls back app, and restores writer exactly once')

    case,data,apps,agents,backups,states,args,agent,run,log=fixture('agent-e')
    agent('a-idle',{'WorkingDirectory':str(data)})
    agent('z-running',{'WorkingDirectory':str(data)},'running')
    run(['--pause-launch-agents','--agent-wait','1'],expected=5)
    assert not backups.exists() and not log()
    (states/'z-running').write_text('pid-only')
    run(['--pause-launch-agents','--agent-wait','0'],expected=5)
    assert not backups.exists() and not log()
    print('INSTALL AGENTS e PASS: running state or pid times out before any job is paused')

    case,data,apps,agents,backups,states,args,agent,run,log=fixture('agent-f')
    agent('dev',{'WorkingDirectory':str(data)+'-dev'})
    agent('switch',{'ProgramArguments':[str(data)+'-switch-backups/task']})
    agent('substring',{'ProgramArguments':['prefix'+str(data)+'/task']})
    agent('unloaded',{'EnvironmentVariables':{'DATA':str(data)}},'unloaded')
    (agents/'broken.plist').write_text('not a plist')
    result=run()
    assert not log() and '未加载' in result.stdout and 'launch-agent scan: 跳过 1 个无法解析的 plist' in result.stderr
    assert 'WARN' not in result.stderr
    assert 'launch-agent detected dev ' not in result.stdout and 'launch-agent detected switch ' not in result.stdout
    print('INSTALL AGENTS f PASS: sibling prefixes/substrings ignored; unloaded writer only reported; malformed plist summarized and skipped')

    # Only the shell command argument refers to data; shell punctuation is not part of the path.
    for name, command in (
        ('semicolon', lambda data: f'cd {data}; exec worker'),
        ('append', lambda data: f'printf x >> {data}/x.log'),
        ('append-adjacent', lambda data: f'printf x >>{data}/x.log'),
        ('and', lambda data: f'cd {data}&&exec worker'),
        ('pipe-assignment', lambda data: f'printf x|worker --data-dir={data}'),
        ('hash-tag', lambda data: f'worker --tag=job#1 --data-dir={data}'),
    ):
        case,data,apps,agents,backups,states,args,agent,run,log=fixture('agent-shell-'+name)
        agent('shell-writer',{'ProgramArguments':['/bin/sh','-c',command(data)]})
        result=run(expected=5)
        assert 'fields=ProgramArguments[2]' in result.stdout, result.stdout
        assert not backups.exists() and not log()
        assert (apps/'Proma.app/Contents/Resources/old.txt').read_text()=='old'
    print('INSTALL AGENTS SHELL-OPERATORS PASS: semicolon, append redirection, adjacent operators, and key=value command paths detected')

    case,data,apps,agents,backups,states,args,agent,run,log=fixture('agent-shell-dev')
    agent('shell-dev',{'ProgramArguments':['/bin/sh','-c',f'cd {data}-dev; exec worker']})
    result=run()
    assert 'launch-agent detected shell-dev ' not in result.stdout and not log()
    print('INSTALL AGENTS SHELL-PREFIX PASS: data-dev followed by semicolon does not match')

    case,data,apps,agents,backups,states,args,agent,run,log=fixture('agent-g')
    agent('writer',{'WorkingDirectory':str(data)})
    # Removing only the explicit directory must bypass both scanning and the fake launchctl.
    index=args.index('--launch-agents-dir'); del args[index:index+2]
    result=run(); assert not log() and not (case/'queries.log').exists()
    assert '跳过 LaunchAgent 检测' in result.stdout
    print('INSTALL AGENTS g PASS: test-mode without explicit launch-agents-dir skips detection')

    case,data,apps,agents,backups,states,args,agent,run,log=fixture('agent-dry')
    agent('writer',{'WorkingDirectory':str(data)},'running')
    result=run(['--dry-run','--pause-launch-agents','--agent-wait','0'])
    assert 'writer' in result.stdout and not backups.exists() and not log()
    print('INSTALL AGENTS DRY-RUN PASS: loaded running writer listed without pause, wait, or exit 5')

    case,data,apps,agents,backups,states,args,agent,run,log=fixture('agent-guards')
    for option, value in (('--launch-agents-dir',str(Path.home()/'Library/LaunchAgents')),
                          ('--launchctl','/bin/launchctl')):
        guarded=args.copy(); guarded[guarded.index(option)+1]=value
        result=assert_run(guarded,expected=2)
        assert '/tmp' in result.stderr and not backups.exists() and not log()
    run(['--agent-wait','-1'],expected=2)
    missing=args.copy(); index=missing.index('--launchctl'); del missing[index:index+2]
    assert_run(missing,expected=2)
    linked=case/'real-launchctl'; linked.symlink_to('/bin/launchctl')
    guarded=args.copy(); guarded[guarded.index('--launchctl')+1]=str(linked)
    assert_run(guarded,expected=2)
    # Check the early simulation guard without invoking the installer outside test mode.
    install=(SCRIPTS/'install-update.sh').read_text()
    guard=next(line for line in install.splitlines() if line.startswith('if (( SIMULATE_FAILURE ||'))
    assert 'SIMULATE_BACKUP_MISMATCH' in guard and '(( ! TEST_MODE ))' in guard
    assert install.index(guard) < install.index('NEW_APP="$(cd')
    run(['--simulate-backup-mismatch','--agent-wait','-1'],expected=2)
    assert not backups.exists() and not log() and not (case/'queries.log').exists()
    print('INSTALL AGENTS TMP-GUARD PASS: test-mode rejects real agents directory, real launchctl, and invalid agent wait; backup-mismatch simulation has early test-mode guard')

    for name, fault, expected in (('signal','signal',143),('interrupt','interrupt',130),('error','break-data',1),('resume-warning','fail-bootstrap',4)):
        case,data,apps,agents,backups,states,args,agent,run,log=fixture('agent-'+name)
        agent('writer',{'WorkingDirectory':str(data)})
        (case/fault).touch()
        extra=['--pause-launch-agents']
        if name=='resume-warning': extra.append('--simulate-health-failure')
        result=run(extra,expected=expected)
        assert len([row for row in log() if row.startswith('bootstrap ')])==1, log()
        if name=='resume-warning': assert 'WARN' in result.stderr and 'bootstrap' in result.stderr
        else: assert (states/'writer').read_text().strip()=='idle'
    print('INSTALL AGENTS EXIT-TRAPS PASS: TERM, INT and ERR restore writer; bootstrap failure warns without changing original exit 4')

    case,data,apps,agents,backups,states,args,agent,run,log=fixture('agent-partial')
    agent('a-writer',{'WorkingDirectory':str(data)})
    agent('z-writer',{'WorkingDirectory':str(data)})
    (case/'fail-bootout-z-writer').touch()
    run(['--pause-launch-agents'],expected=5)
    assert not backups.exists()
    assert log()==['bootout a-writer backup=no','bootout z-writer backup=no','bootstrap a-writer backup=no healthy=no'], log()
    print('INSTALL AGENTS PARTIAL-PAUSE PASS: later bootout failure restores earlier writer before exit 5')


def main():
    with tempfile.TemporaryDirectory(prefix='proma-personal-script-tests-', dir='/tmp') as td:
        root=Path(td)
        check_startup_marker_waiter(root)
        check_launch_env(root)
        check_mobile_preview_stop(root)
        check_fixture_generator(root)
        check_request_diagnostics_summary(root)
        check_usage_cost_report(root)
        check_install_launch_agents(root)
        src=root/'source'; src.mkdir(); (src/'sub').mkdir()
        (src/'alpha.txt').write_text('alpha\n'); (src/'sub'/'db.sqlite').write_bytes(b'SQLite fixture bytes')
        (src/'alpha.txt').chmod(0o640); (src/'shortcut').symlink_to('alpha.txt')
        (src/'.DS_Store').write_bytes(b'finder metadata'); (src/'session.lock').write_text('lock')
        (src/'__MACOSX').mkdir(); (src/'__MACOSX'/'._alpha.txt').write_bytes(b'resource fork')
        copied=root/'copy'; shutil.copytree(src,copied,symlinks=True)
        assert_run(['python3',str(SCRIPTS/'verify-backup.py'),str(src),str(copied)])
        archive=root/'backup.zip'
        with zipfile.ZipFile(archive,'w') as z:
            folder=zipfile.ZipInfo('sub/'); folder.create_system=3; folder.external_attr=(stat.S_IFDIR|0o755)<<16; z.writestr(folder,b'')
            for p in [src/'alpha.txt',src/'sub'/'db.sqlite',src/'shortcut']:
                name=p.relative_to(src).as_posix(); info=zipfile.ZipInfo(name)
                if p.is_symlink(): info.create_system=3; info.external_attr=(stat.S_IFLNK|0o777)<<16; data=os.readlink(p).encode()
                else: info.create_system=3; info.external_attr=(stat.S_IFREG|stat.S_IMODE(p.stat().st_mode))<<16; data=p.read_bytes()
                z.writestr(info,data)
        assert_run(['python3',str(SCRIPTS/'verify-backup.py'),str(src),str(archive),'--preset','proma-backup'])
        assert_run(['python3',str(SCRIPTS/'verify-backup.py'),str(src),str(copied),'--preset','proma-backup'])
        (src/'alpha.txt').write_text('changed')
        assert_run(['python3',str(SCRIPTS/'verify-backup.py'),str(src),str(copied)],expected=1)

        zip_src=root/'zip-utf8-source'; zip_src.mkdir()
        (zip_src/'报告-测试.md').write_text('报告内容\n'); (zip_src/'alpha.txt').write_text('alpha\n')
        (zip_src/'shortcut').symlink_to('alpha.txt')
        zip_archive=root/'zip-utf8-backup.zip'
        subprocess.run(['/usr/bin/zip','-r','-y','-q',str(zip_archive),'.'],cwd=zip_src,check=True)
        assert_run(['python3',str(SCRIPTS/'verify-backup.py'),str(zip_src),str(zip_archive)])
        (zip_src/'报告-测试.md').write_text('篡改内容\n')
        assert_run(['python3',str(SCRIPTS/'verify-backup.py'),str(zip_src),str(zip_archive)],expected=1)
        print('ZIP UTF-8 FILENAME PASS: macOS zip (no 0x800 flag) filenames verified without false MISSING/EXTRA')

        target=root/'target'; big=bytearray(b'x'*(50*1024*1024+1)); marker=os.fsencode(str(Path.home())+'/.proma/big'); big[1024*1024-5:1024*1024-5+len(marker)]=marker
        nonutf=os.fsencode(str(Path.home())+'/.proma/nonutf')+b'\xff\xfe'
        dbfile=root/'planning.db'; con=sqlite3.connect(dbfile); con.execute('create table paths(value text)'); con.execute('insert into paths values (?)',(str(Path.home())+'/.proma/db',)); con.commit(); con.close()
        zpath=root/'import.zip'
        with zipfile.ZipFile(zpath,'w',compression=zipfile.ZIP_STORED) as z:
            z.writestr('automations.json',json.dumps({'automations':[]})); z.writestr('feishu.json',json.dumps({'bots':[]})); z.writestr('wechat.json',json.dumps({'enabled':False})); z.writestr('settings.json','{}')
            zi=zipfile.ZipInfo('huge.txt'); zi.external_attr=(stat.S_IFREG|0o644)<<16; z.writestr(zi,bytes(big))
            z.writestr('binary.txt',nonutf)
            li=zipfile.ZipInfo('linked'); li.create_system=3; li.external_attr=(stat.S_IFLNK|0o777)<<16; z.writestr(li,'huge.txt')
            z.write(dbfile,'planning.db')
        stats=importer.import_backup(zpath,target,False,False)
        assert stats['skipped_over_50mb']==0 and stats['skipped_non_utf8']==0,stats
        assert stats['path_replacements']>=3,stats
        assert (target/'linked').is_symlink() and os.readlink(target/'linked')=='huge.txt'
        expected=str(target).encode()
        assert expected+b'/big' in (target/'huge.txt').read_bytes()
        assert expected+b'/nonutf\xff\xfe' == (target/'binary.txt').read_bytes()
        con=sqlite3.connect(target/'planning.db'); value=con.execute('select value from paths').fetchone()[0]; con.close(); assert value==str(target)+'/db',value
        assert importer.verify_target(target)==0
        print(f'IMPORT PASS large={target.joinpath("huge.txt").stat().st_size}B non_utf8=rewritten symlink=preserved sqlite=rewritten replacements={stats["path_replacements"]}')

        health_data=root/'health-data'; health_data.mkdir()
        (health_data/'channels.json').write_text(json.dumps({'version':7,'channels':[{'id':'c1','name':'Sample','provider':'test','enabled':True,'apiKey':'secret-value'}]}))
        (health_data/'agent-sessions.json').write_text(json.dumps({'version':3,'sessions':[{'id':'session-secret-id'}]}))
        (health_data/'automations.json').write_text(json.dumps({'version':2,'automations':[{'id':'task-1','active':False,'prompt':'secret-prompt'}]}))
        (health_data/'settings.json').write_text('{}')
        health_db=sqlite3.connect(health_data/'planning.db'); health_db.execute('PRAGMA user_version=7'); health_db.close()
        (health_data/'link-target').write_text('target'); (health_data/'skill-link').symlink_to('link-target')
        health_before=root/'health-before.json'; health_after=root/'health-after.json'
        assert_run(['python3',str(SCRIPTS/'health-snapshot.py'),str(health_data),'--output',str(health_before)])
        snap=json.loads(health_before.read_text()); snap_text=health_before.read_text()
        assert snap['versions']['channels.json']==7 and snap['sessions']['count']==1 and snap['automations']['by_id']=={'task-1':{'active':False}}
        assert snap['channels']['by_id']['c1']=={'name':'Sample','provider':'test','enabled':True} and snap['symlinks']==1 and snap['planning_user_version']==7
        assert 'secret-value' not in snap_text and 'secret-prompt' not in snap_text and snap['sessions']['ids']==['session-secret-id']
        assert_run(['python3',str(SCRIPTS/'health-snapshot.py'),str(health_data),'--output',str(health_after)])
        assert_run(['python3',str(SCRIPTS/'health-snapshot.py'),'--compare',str(health_before),str(health_after)])
        draft={'id':'draft-1','isDraft':True}; ordinary={'id':'ordinary-1','isDraft':False}
        check_draft_compare(root/'compare-no-delete',[draft],[draft],[])
        check_draft_compare(root/'compare-valid',[draft],[],[('draft-cleanup-2026-10-08T20-00-00-000Z.json',{'sessions':[draft]})])
        check_draft_compare(root/'compare-unbacked',[draft],[],[],expected=1)
        check_draft_compare(root/'compare-nondraft',[ordinary],[],[('draft-cleanup-2026-10-08T20-00-00-000Z.json',{'sessions':[ordinary]})],expected=1)
        old_dir=root/'compare-old'; old_dir.mkdir(); old_backup=old_dir/'backups'; old_backup.mkdir()
        old_before=old_dir/'before.json'; old_after=old_dir/'after.json'
        old_before.write_text(json.dumps({'schema':1,'sessions':{'count':1,'ids':['draft-1']},'versions':{},'automations':{'count':0,'by_id':{}},'channels':{'count':0,'by_id':{}},'symlinks':0,'planning_user_version':7,'errors':[]}))
        old_after.write_text(json.dumps({'schema':1,'sessions':{'count':0,'ids':[]},'versions':{},'automations':{'count':0,'by_id':{}},'channels':{'count':0,'by_id':{}},'symlinks':0,'planning_user_version':7,'errors':[]}))
        oldfile=old_backup/'draft-cleanup-2026-10-08T00-00-00-000Z.json'; oldfile.write_text(json.dumps({'sessions':[draft]})); os.utime(oldfile,(1,1))
        assert_run(['python3',str(SCRIPTS/'health-snapshot.py'),'--compare',str(old_before),str(old_after),'--allow-draft-cleanup-dir',str(old_backup),'--since','2000000000'],expected=1)
        filename_dir=root/'compare-filename-time'; filename_dir.mkdir(); filename_backup=filename_dir/'backups'; filename_backup.mkdir()
        filename_before=filename_dir/'before.json'; filename_after=filename_dir/'after.json'
        filename_before.write_text(json.dumps({'schema':1,'sessions':{'count':1,'ids':['draft-1']},'versions':{},'automations':{'count':0,'by_id':{}},'channels':{'count':0,'by_id':{}},'symlinks':0,'planning_user_version':7,'errors':[]}))
        filename_after.write_text(json.dumps({'schema':1,'sessions':{'count':0,'ids':[]},'versions':{},'automations':{'count':0,'by_id':{}},'channels':{'count':0,'by_id':{}},'symlinks':0,'planning_user_version':7,'errors':[]}))
        filename_file=filename_backup/'draft-cleanup-2026-10-08T20-00-00-000Z.json'; filename_file.write_text(json.dumps({'sessions':[draft]})); os.utime(filename_file,(1,1))
        assert_run(['python3',str(SCRIPTS/'health-snapshot.py'),'--compare',str(filename_before),str(filename_after),'--allow-draft-cleanup-dir',str(filename_backup),'--since','1000'])
        check_draft_compare(root/'compare-new',[draft],[draft,{'id':'new-session','isDraft':False}],[],expected=1)
        check_draft_compare(root/'compare-disabled',[draft],[],[('draft-cleanup-2026-10-08T20-00-00-000Z.json',{'sessions':[draft]})],enabled=False,expected=1)
        legacy_dir=root/'compare-legacy-ids'; legacy_dir.mkdir()
        def legacy_snap(sessions, with_ids): return {'schema':1,'versions':{},'sessions':({'count':len(sessions),'ids':sessions} if with_ids else {'count':len(sessions)}),'automations':{'count':0,'by_id':{}},'channels':{'count':0,'by_id':{}},'symlinks':0}
        (legacy_dir/'old.json').write_text(json.dumps(legacy_snap(['a','b'],False)))
        (legacy_dir/'new.json').write_text(json.dumps(legacy_snap(['a','b'],True)))
        (legacy_dir/'new-fewer.json').write_text(json.dumps(legacy_snap(['a'],True)))
        out=assert_run(['python3',str(SCRIPTS/'health-snapshot.py'),'--compare',str(legacy_dir/'old.json'),str(legacy_dir/'new.json')])
        assert 'legacy snapshot without sessions.ids' in out.stdout
        assert_run(['python3',str(SCRIPTS/'health-snapshot.py'),'--compare',str(legacy_dir/'old.json'),str(legacy_dir/'new-fewer.json')],expected=1)
        print('LEGACY SNAPSHOT COMPARISON PASS: missing ids compared by counts only, count change still rejected')
        print('DRAFT-CLEANUP COMPARISON PASS: no-delete, exact backup, unbacked removal, non-draft, stale backup, new ID, legacy strict mode')

        incoming=root/'incoming.app'; resources=incoming/'Contents'/'Resources'; resources.mkdir(parents=True)
        marker={'personal':True,'version':'0.19.58','commit':'abc','builtAt':'test'}
        (resources/'personal-build.json').write_text(json.dumps(marker))
        def make_data(path):
            path.mkdir()
            (path/'channels.json').write_text(json.dumps({'version':7,'channels':[]}))
            (path/'agent-sessions.json').write_text(json.dumps({'version':3,'sessions':[]}))
            (path/'automations.json').write_text(json.dumps({'version':2,'automations':[]}))
            (path/'settings.json').write_text('{}')
            db=sqlite3.connect(path/'planning.db'); db.execute('PRAGMA user_version=7'); db.close()
            (path/'link-target').write_text('x'); (path/'skill-link').symlink_to('link-target')
        def make_apps(path):
            path.mkdir(); old=path/'Proma.app'/'Contents'/'Resources'; old.mkdir(parents=True); (old/'old.txt').write_text('old')
        data=root/'formal-data'; make_data(data)
        apps=root/'Applications'; make_apps(apps)
        backups=root/'backups'
        common=['bash',str(SCRIPTS/'install-update.sh'),str(incoming),'--apps-dir',str(apps),'--data-dir',str(data),'--backup-root',str(backups),'--test-mode','--timeout','1','--health-seconds','0']
        dry_apps=root/'dry-run-apps'; dry_args=common.copy(); dry_args[dry_args.index('--apps-dir')+1]=str(dry_apps); dry_args.append('--dry-run'); assert_run(dry_args); assert not dry_apps.exists()
        # dry-run 只读预览：同时覆盖 2026 与 2027 年份目录，确认不按年份过滤、不写磁盘、准确列出保留与待移入废纸篓/归档清单。
        preview_backups=root/'preview-backups'
        for name in ['20261230-103818-32430', '20261231-154745-80050', '20270102-144230-43023', '20270102-173356-80446']:
            (preview_backups/name/'proma').mkdir(parents=True)
        (preview_backups/'previous'/'Proma.app').mkdir(parents=True)
        preview_base=common.copy(); preview_base[preview_base.index('--backup-root')+1]=str(preview_backups); preview_base.append('--dry-run')
        dry_trash=subprocess.run(preview_base,text=True,capture_output=True)
        assert dry_trash.returncode==0, dry_trash.stdout+dry_trash.stderr
        assert 'DRY-RUN backup retention: keep-local=2 mode=trash existing=4' in dry_trash.stdout, dry_trash.stdout
        assert 'DRY-RUN backup keep (after +1 new): <new-timestamp:' in dry_trash.stdout, dry_trash.stdout
        assert 'DRY-RUN backup keep: 20270102-173356-80446' in dry_trash.stdout, dry_trash.stdout
        assert 'DRY-RUN backup would-trash: 20270102-144230-43023' in dry_trash.stdout, dry_trash.stdout
        assert 'DRY-RUN backup would-trash: 20261231-154745-80050' in dry_trash.stdout, dry_trash.stdout
        assert 'DRY-RUN backup would-trash: 20261230-103818-32430' in dry_trash.stdout, dry_trash.stdout
        assert 'DRY-RUN previous app: would move existing' in dry_trash.stdout, dry_trash.stdout
        assert len([p for p in preview_backups.iterdir() if p.is_dir() and p.name.startswith('20')])==4
        # 时钟回拨场景：存在比当前时间戳更晚的目录时，仍按降序模拟保留最新 keep-local 份。
        future_backups=root/'preview-future-backups'
        for name in ['20990101-000001-1', '20990101-000002-2']:
            (future_backups/name/'proma').mkdir(parents=True)
        future_args=common.copy(); future_args[future_args.index('--backup-root')+1]=str(future_backups); future_args.append('--dry-run')
        dry_future=subprocess.run(future_args,text=True,capture_output=True)
        assert dry_future.returncode==0, dry_future.stdout+dry_future.stderr
        assert 'DRY-RUN backup keep: 20990101-000002-2' in dry_future.stdout, dry_future.stdout
        assert 'DRY-RUN backup keep: 20990101-000001-1' in dry_future.stdout, dry_future.stdout
        assert 'DRY-RUN backup would-trash (new): <new-timestamp:' in dry_future.stdout, dry_future.stdout
        preview_arch=root/'preview-archive'
        dry_arch=subprocess.run(preview_base+['--keep-local','1','--archive-dir',str(preview_arch)],text=True,capture_output=True)
        assert dry_arch.returncode==0, dry_arch.stdout+dry_arch.stderr
        assert f'DRY-RUN backup retention: keep-local=1 mode=archive:{preview_arch} existing=4' in dry_arch.stdout, dry_arch.stdout
        assert 'DRY-RUN backup keep: ' not in dry_arch.stdout, dry_arch.stdout
        assert 'DRY-RUN backup would-archive: 20270102-173356-80446' in dry_arch.stdout, dry_arch.stdout
        assert not preview_arch.exists()
        print('INSTALL DRY-RUN RETENTION PREVIEW PASS: lists keep/trash/archive across 2026, 2027, and future timestamps without modifying disk')
        assert_run(common)
        assert (apps/'Proma.app/Contents/Resources/personal-build.json').is_file()
        previous_dir=backups/'previous'
        assert (previous_dir/'Proma.app/Contents/Resources/old.txt').read_text()=='old'
        assert not (apps/'Proma.previous.app').exists()
        assert not (previous_dir/'.trash').exists()  # 首次安装：新位置此前不存在，无需移入废纸篓
        assert not list(apps.glob('.Proma.installing-*.app'))
        backup_dirs=sorted(p for p in backups.iterdir() if p.is_dir() and p.name[0].isdigit())
        assert len(backup_dirs)==1
        assert_run(['python3',str(SCRIPTS/'verify-backup.py'),str(data),str(backup_dirs[0]/'proma')])
        assert not (backup_dirs[0]/'proma'/'.personal-migration').exists()
        assert (backup_dirs[0]/'health-snapshot-before.json').is_file() and (backup_dirs[0]/'health-snapshot-after.json').is_file()
        print('INSTALL PREVIOUS-LOCATION PASS: previous app kept under backup-root/previous, not /Applications')

        # /tmp-only end-to-end simulation: real cleanup backup passes; deleting a non-draft without a backup fails and rolls back.
        sim_data=root/'sim-data'; make_data(sim_data)
        simdoc=json.loads((sim_data/'agent-sessions.json').read_text()); simdoc['sessions']=[{'id':'draft-sim','isDraft':True}]
        (sim_data/'agent-sessions.json').write_text(json.dumps(simdoc))
        sim_apps=root/'Applications-sim'; make_apps(sim_apps); sim_backups=root/'backups-sim'
        sim_args=['bash',str(SCRIPTS/'install-update.sh'),str(incoming),'--apps-dir',str(sim_apps),'--data-dir',str(sim_data),'--backup-root',str(sim_backups),'--test-mode','--timeout','1','--health-seconds','0','--simulate-draft-cleanup']
        assert_run(sim_args)
        assert json.loads((sim_data/'agent-sessions.json').read_text())['sessions']==[]
        bad_data=root/'sim-bad-data'; make_data(bad_data)
        baddoc=json.loads((bad_data/'agent-sessions.json').read_text()); baddoc['sessions']=[{'id':'ordinary-sim','isDraft':False}]
        (bad_data/'agent-sessions.json').write_text(json.dumps(baddoc))
        bad_apps=root/'Applications-sim-bad'; make_apps(bad_apps); bad_backups=root/'backups-sim-bad'
        bad_args=['bash',str(SCRIPTS/'install-update.sh'),str(incoming),'--apps-dir',str(bad_apps),'--data-dir',str(bad_data),'--backup-root',str(bad_backups),'--test-mode','--timeout','1','--health-seconds','0','--simulate-unbacked-session-removal']
        assert_run(bad_args,expected=4)
        assert (bad_apps/'Proma.app/Contents/Resources/old.txt').is_file()
        assert len(list(bad_apps.glob('Proma.failed-*.app')))==1
        print('INSTALL DRAFT SIMULATION PASS: backed draft cleanup accepted; unbacked non-draft removal rejected and app rolled back')

        # 未指定归档目录时默认滚动保留最新 2 份：第二次安装后本机保留 2 份，第三次安装后仍只留最新 2 份。
        assert_run(common)
        backup_dirs=sorted(p for p in backups.iterdir() if p.is_dir() and p.name[0].isdigit())
        assert len(backup_dirs)==2
        # 已有 previous（上一步刚生成，内容仍是最早的 "old" 占位应用）不会被覆盖或删除：移入演练用
        # previous/.trash/；新 previous 是这次安装前的 apps/Proma.app（即第一次安装装入的 incoming 包）。
        prev_marker=json.loads((previous_dir/'Proma.app/Contents/Resources/personal-build.json').read_text())
        assert prev_marker['commit']==marker['commit']
        trash_items=sorted((previous_dir/'.trash').iterdir())
        assert len(trash_items)==1, trash_items
        assert (trash_items[0]/'Contents/Resources/old.txt').read_text()=='old'
        print('INSTALL PREVIOUS-TRASH PASS: pre-existing previous moved to previous/.trash/; new previous is the just-replaced package')
        # 第三次不传 --archive-dir：超额最旧的第 1 份移入演练废纸篓（不直接永久删除），本机仅保留最新 2 份。
        oldest_before_prune = backup_dirs[0].name
        assert_run(common)
        backup_dirs_after_prune=sorted(p for p in backups.iterdir() if p.is_dir() and p.name[0].isdigit())
        assert len(backup_dirs_after_prune)==2 and oldest_before_prune not in {p.name for p in backup_dirs_after_prune}
        assert (previous_dir/'.trash'/f'proma-switch-backup-{oldest_before_prune}'/'proma').is_dir()
        print('INSTALL LOCAL ROLLING-TRASH PASS: default keep-local=2 moves excess local backup to trash without permanent deletion')
        # 显式指定 --archive-dir 与 --keep-local 1：第四次安装后本机只留最新 1 份，其余 2 份归档且校验一致。
        archive=root/'archive'
        assert_run(common+['--archive-dir',str(archive),'--keep-local','1','--full-verify'])
        local=sorted(p for p in backups.iterdir() if p.is_dir() and p.name[0].isdigit())
        archived=sorted(p for p in archive.iterdir() if p.is_dir())
        assert len(local)==1 and len(archived)==2, (local, archived)
        assert local[0].name > max(a.name for a in archived)
        for a in archived:
            assert (a/'proma').is_dir() and (a/'health-snapshot-before.json').is_file()
            assert_run(['python3',str(SCRIPTS/'verify-backup.py'),str(data),str(a/'proma')])
        # 归档目录不在 /tmp 时演练模式拒绝。
        assert_run(common+['--archive-dir','/Volumes/not-allowed'],expected=2)
        print('INSTALL BACKUP ARCHIVE PASS: explicit archive-dir archives excess backups and verifies full copy')

        # 测试 verify-backup.py --core-only：跳过会话工作台 node_modules，但对核心 JSON 与 memory/ 改动仍严格报错。
        core_src=root/'core-src'; core_dst=root/'core-dst'
        (core_src/'agent-workspaces'/'ws1'/'memory').mkdir(parents=True)
        (core_src/'agent-workspaces'/'ws1'/'sess-1'/'node_modules').mkdir(parents=True)
        (core_src/'settings.json').write_text('{"ok":true}')
        (core_src/'agent-workspaces'/'ws1'/'memory'/'MEMORY.md').write_text('# mem\n')
        (core_src/'agent-workspaces'/'ws1'/'sess-1'/'node_modules'/'pkg.js').write_text('v1')
        shutil.copytree(core_src, core_dst)
        # 改动 node_modules：--core-only 仍通过，全量校验报错
        (core_dst/'agent-workspaces'/'ws1'/'sess-1'/'node_modules'/'pkg.js').write_text('v2')
        assert_run(['python3',str(SCRIPTS/'verify-backup.py'),'--core-only',str(core_src),str(core_dst)])
        assert_run(['python3',str(SCRIPTS/'verify-backup.py'),str(core_src),str(core_dst)],expected=1)
        # 改动核心 memory：--core-only 必须报错
        (core_dst/'agent-workspaces'/'ws1'/'memory'/'MEMORY.md').write_text('# tampered\n')
        assert_run(['python3',str(SCRIPTS/'verify-backup.py'),'--core-only',str(core_src),str(core_dst)],expected=1)
        print('VERIFY-BACKUP CORE-ONLY PASS: skips workbench node_modules while strictly verifying core config & memory')

        # 测试 prune-proma-storage.sh：dry-run 不动磁盘；--apply 移入废纸篓（不永久删除备份），仅删干净 Git wt-* 与缓存，跳过非 Git wt-* 与受保护子树。
        prune_root=root/'prune-case'
        p_data=prune_root/'data'; p_backups=prune_root/'backups'; p_apps=prune_root/'apps'; p_arch=prune_root/'arch'; p_trash=prune_root/'trash'
        (p_data/'agent-workspaces'/'ws1'/'workspace-files'/'node_modules').mkdir(parents=True)
        (p_data/'agent-workspaces'/'ws1'/'workspace-files'/'node_modules'/'keep.js').write_text('keep')
        old_sess=p_data/'agent-workspaces'/'ws1'/'old-session'
        (old_sess/'attachments'/'node_modules').mkdir(parents=True); (old_sess/'attachments'/'node_modules'/'keep.txt').write_text('keep')
        (old_sess/'attachments'/'shot.png').write_bytes(b'img')
        (old_sess/'plan'/'node_modules').mkdir(parents=True); (old_sess/'plan'/'node_modules'/'keep.txt').write_text('keep')
        (old_sess/'node_modules').mkdir(parents=True); (old_sess/'node_modules'/'junk.js').write_text('junk')
        os.utime(old_sess/'node_modules', (1, 1))
        # 非 Git 的 wt-user-dir（含其内部同名目录）必须整棵保留；干净且超期的 Git wt-clean-git 才移入废纸篓
        (old_sess/'wt-user-dir'/'node_modules').mkdir(parents=True); (old_sess/'wt-user-dir'/'node_modules'/'keep.txt').write_text('user-file')
        os.utime(old_sess/'wt-user-dir'/'node_modules', (1, 1))
        wt_git=old_sess/'wt-clean-git'; wt_git.mkdir(parents=True)
        git_env={k:v for k,v in os.environ.items() if not k.startswith('GIT_CONFIG_')}
        subprocess.run(['git','-C',str(wt_git),'init','-q'],check=True,env=git_env)
        subprocess.run(['git','-C',str(wt_git),'config','user.email','test@example.com'],check=True,env=git_env)
        subprocess.run(['git','-C',str(wt_git),'config','user.name','Test'],check=True,env=git_env)
        (wt_git/'a.txt').write_text('wt')
        subprocess.run(['git','-C',str(wt_git),'add','a.txt'],check=True,env=git_env)
        subprocess.run(['git','-C',str(wt_git),'commit','-q','-m','init'],check=True,env=git_env)
        os.utime(wt_git, (1, 1))
        os.utime(old_sess, (1, 1))
        for bname in ('20261201-010000-1','20261202-010000-2','20261203-010000-3'):
            (p_backups/bname).mkdir(parents=True); (p_backups/bname/'f').write_text('b')
        for aname in ('20261201-010000-1','20261202-010000-2','20261203-010000-3','20261204-010000-4'):
            (p_arch/aname).mkdir(parents=True); (p_arch/aname/'f').write_text('a')
        (p_apps/'Proma.failed-20261201-010000-1.app').mkdir(parents=True)
        prune_cmd=['bash',str(SCRIPTS/'prune-proma-storage.sh'),'--data-dir',str(p_data),'--backup-root',str(p_backups),'--apps-dir',str(p_apps),'--archive-dir',str(p_arch),'--trash-dir',str(p_trash),'--keep-local','2','--keep-archive','3','--min-age-days','7']
        assert_run(prune_cmd)  # dry-run
        assert (old_sess/'node_modules').is_dir() and (p_backups/'20261201-010000-1').is_dir() and not p_trash.exists()
        assert_run(prune_cmd+['--apply'])
        assert not (old_sess/'node_modules').exists() and not wt_git.exists()
        assert (old_sess/'wt-user-dir'/'node_modules'/'keep.txt').is_file()
        assert (old_sess/'attachments'/'shot.png').is_file()
        assert (old_sess/'attachments'/'node_modules'/'keep.txt').is_file()
        assert (old_sess/'plan'/'node_modules'/'keep.txt').is_file()
        assert (p_data/'agent-workspaces'/'ws1'/'workspace-files'/'node_modules'/'keep.js').is_file()
        assert not (p_backups/'20261201-010000-1').exists() and (p_backups/'20261203-010000-3').is_dir()
        assert not (p_arch/'20261201-010000-1').exists() and (p_arch/'20261204-010000-4').is_dir()
        assert not (p_apps/'Proma.failed-20261201-010000-1.app').exists()
        # 确认备份、失败包与干净 Git wt-* 均移入废纸篓而非永久删除
        assert (p_trash/'proma-pruned-local-old-backup-20261201-010000-1'/'f').is_file()
        assert (p_trash/'proma-pruned-archive-old-backup-20261201-010000-1'/'f').is_file()
        assert (p_trash/'proma-pruned-failed-app-bundle-Proma.failed-20261201-010000-1.app').is_dir()
        assert (p_trash/'proma-pruned-session-wt-worktree-wt-clean-git'/'a.txt').is_file()
        print('PRUNE-PROMA-STORAGE PASS: backups moved to trash, non-git wt-* preserved, protected subtrees untouched')

        # 兼容旧布局：$APPS_DIR/Proma.previous.app（旧版脚本的位置）在安装开始前会被迁移到新的
        # previous 位置；随后本次安装把当前 app 顶替进 previous 位置时，迁移进来的旧内容按常规规则
        # 被移入 .trash/（因为新位置已被占用）。
        legacy_apps=root/'Applications-legacy'; make_apps(legacy_apps)
        legacy_previous=legacy_apps/'Proma.previous.app'/'Contents'/'Resources'; legacy_previous.mkdir(parents=True)
        (legacy_previous/'legacy.txt').write_text('legacy')
        legacy_backups=root/'backups-legacy'
        legacy_args=common.copy(); legacy_args[legacy_args.index('--apps-dir')+1]=str(legacy_apps); legacy_args[legacy_args.index('--backup-root')+1]=str(legacy_backups)
        assert_run(legacy_args)
        assert not (legacy_apps/'Proma.previous.app').exists()
        legacy_previous_dir=legacy_backups/'previous'
        assert (legacy_previous_dir/'Proma.app/Contents/Resources/old.txt').read_text()=='old'
        legacy_trash_items=list((legacy_previous_dir/'.trash').iterdir())
        assert len(legacy_trash_items)==1, legacy_trash_items
        assert (legacy_trash_items[0]/'Contents/Resources/legacy.txt').read_text()=='legacy'
        print('INSTALL LEGACY-PREVIOUS MIGRATION PASS: old /Applications/Proma.previous.app migrated to backup-root/previous, then trashed on replacement')

        rollback_apps=root/'Applications-rollback'; make_apps(rollback_apps)
        rollback_backups=root/'backups-rollback'
        failure_args=common.copy(); failure_args[failure_args.index('--apps-dir')+1]=str(rollback_apps); failure_args[failure_args.index('--backup-root')+1]=str(rollback_backups); failure_args.append('--simulate-health-failure')
        assert_run(failure_args,expected=4)
        assert (rollback_apps/'Proma.app/Contents/Resources/old.txt').read_text()=='old'
        assert not (rollback_apps/'Proma.previous.app').exists()
        assert not (rollback_backups/'previous'/'Proma.app').exists()
        assert len(list(rollback_apps.glob('Proma.failed-*.app')))==1
        assert not list(rollback_apps.glob('.Proma.installing-*.app'))
        print('INSTALL HEALTH-FAILURE ROLLBACK PASS: previous fake app restored from backup-root/previous; failed bundle retained')

        copy_apps=root/'Applications-copy-fail'; make_apps(copy_apps)
        copy_backups=root/'backups-copy-fail'
        copy_args=common.copy(); copy_args[copy_args.index('--apps-dir')+1]=str(copy_apps); copy_args[copy_args.index('--backup-root')+1]=str(copy_backups); copy_args.append('--simulate-copy-failure')
        assert_run(copy_args,expected=7)
        assert (copy_apps/'Proma.app/Contents/Resources/old.txt').read_text()=='old'
        assert not (copy_apps/'Proma.previous.app').exists() and not list(copy_apps.glob('.Proma.installing-*.app'))
        assert not (copy_backups/'previous'/'Proma.app').exists()
        assert not list(copy_apps.glob('Proma.failed-*.app'))
        print('INSTALL COPY-FAILURE RECOVERY PASS: original app never moved; partial staging removed')

if __name__=='__main__': main()

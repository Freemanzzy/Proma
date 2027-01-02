#!/usr/bin/env bash
set -Eeuo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
# shellcheck source=launch-env.sh
source "$ROOT/scripts/personal/launch-env.sh"
TIMEOUT=120
HEALTH_SECONDS=15
DRY_RUN=0
TEST_MODE=0
SIMULATE_FAILURE=0
SIMULATE_COPY_FAILURE=0
SIMULATE_BACKUP_MISMATCH=0
SIMULATE_DRAFT_CLEANUP=0
SIMULATE_UNBACKED_REMOVAL=0
DRAFT_CLEANUP_SINCE=0
APPS_DIR="/Applications"
DATA_DIR="$HOME/.proma"
BACKUP_ROOT="$HOME/.proma-switch-backups"
LOGS_DIR="$HOME/Library/Logs/@proma/electron"
ARCHIVE_DIR=""
ARCHIVE_SET=0
KEEP_LOCAL=2
FULL_VERIFY=0
PREVIOUS_DIR=""
PREVIOUS_DIR_SET=0
PAUSE_LAUNCH_AGENTS=0
AGENT_WAIT=120
LAUNCH_AGENTS_DIR="$HOME/Library/LaunchAgents"
LAUNCH_AGENTS_DIR_SET=0
LAUNCHCTL="launchctl"
LAUNCHCTL_SET=0
AGENT_LABELS=()
AGENT_PLISTS=()
RESIDENT_AGENT_LABELS=()
PAUSED_AGENT_INDICES=()
AGENT_DOMAIN="gui/$(id -u)"
usage() {
  cat <<'EOF'
用法: install-update.sh NEW_APP [--timeout SEC] [--health-seconds SEC]
       [--apps-dir DIR] [--data-dir DIR] [--backup-root DIR] [--logs-dir DIR]
       [--previous-dir DIR] [--archive-dir DIR | --no-archive] [--keep-local N]
       [--full-verify]
       [--pause-launch-agents] [--agent-wait SEC] [--launch-agents-dir DIR] [--launchctl CMD]
       [--dry-run] [--test-mode] [--simulate-health-failure] [--simulate-copy-failure]
       [--simulate-backup-mismatch] [--simulate-draft-cleanup | --simulate-unbacked-session-removal]
快速轻量化安装流程（默认）：
- 备份优先使用 macOS APFS 零空间克隆（cp -cR），跨卷或不支持克隆时自动回退 cp -a；
- 校验默认使用 --core-only 校验核心状态（配置、SQLite、memory、skills、web-remote），
  涉及数据格式迁移时请传 --full-verify 执行全量逐文件 SHA-256 校验；
- 健康观察默认 15 秒（--health-seconds 可调）；
- 安装成功后默认只在本机保留最新 2 份克隆备份（--keep-local，超出部分在未开启归档时移入废纸篓，不直接永久删除），
  不再自动把全量副本写入外置硬盘；如需归档旧备份到外置盘，请显式传入 --archive-dir DIR。
默认目标为 /Applications 与 ~/.proma；--test-mode 仅允许配合临时目录使用，跳过真实应用启动。
默认检测已加载且引用数据目录的用户 LaunchAgent；非常驻作业在备份前拒绝（exit 5）。
仅 KeepAlive 为 true 或非空字典、且无定时/按需触发键的作业视为常驻，只提示、不暂停；
定时/按需触发键优先于 KeepAlive，不以 RunAtLoad 判断常驻。建议低峰安装，
若备份校验失败，会列出常驻作业并提示稍后重跑，不放宽校验。
--pause-launch-agents 仅等待非常驻作业空闲后暂停，退出时恢复；--agent-wait 默认 120 秒，超时 exit 5。
--launch-agents-dir 默认 $HOME/Library/LaunchAgents；--launchctl 默认 launchctl。
--dry-run 只读列出检测结果，不暂停、不因命中而退出 5。演练默认跳过检测；显式指定检测目录时，
--launch-agents-dir 与 --launchctl 必须都显式指定且位于 /tmp 内（含 realpath 校验）。
演练参数 --simulate-health-failure / --simulate-copy-failure / --simulate-backup-mismatch
必须同时指定 --test-mode；后者仅修改独立的临时备份副本，不跟随链接；
若备份根为符号链接或位于源数据目录内则拒绝（exit 2）。
上一版应用默认保存在 --backup-root 下的 previous/Proma.app（不再放进 --apps-dir，避免与当前版本
共享同一 bundle ID 导致 TCC/LaunchServices/Spotlight 误指向旧包）；可用 --previous-dir 覆盖，
--test-mode 下同样必须在 /tmp 内。替换已存在的上一版时会先移入废纸篓（$HOME/.Trash，可自行清空；
--test-mode 下改移到 --previous-dir 下的 .trash/，不动真实废纸篓），重名时加时间戳后缀，绝不覆盖。
暂停存在毫秒级残余竞态，极少数情况下可能中断刚启动的作业实例。
EOF
}
NEW_APP=""
while (($#)); do
  case "$1" in
    --timeout) TIMEOUT="$2"; shift 2;;
    --health-seconds) HEALTH_SECONDS="$2"; shift 2;;
    --apps-dir) APPS_DIR="$2"; shift 2;;
    --data-dir) DATA_DIR="$2"; shift 2;;
    --backup-root) BACKUP_ROOT="$2"; shift 2;;
    --logs-dir) LOGS_DIR="$2"; shift 2;;
    --previous-dir) PREVIOUS_DIR="$2"; PREVIOUS_DIR_SET=1; shift 2;;
    --archive-dir) ARCHIVE_DIR="$2"; ARCHIVE_SET=1; shift 2;;
    --no-archive) ARCHIVE_DIR=""; ARCHIVE_SET=1; shift;;
    --keep-local) KEEP_LOCAL="$2"; shift 2;;
    --full-verify) FULL_VERIFY=1; shift;;
    --pause-launch-agents) PAUSE_LAUNCH_AGENTS=1; shift;;
    --agent-wait) AGENT_WAIT="$2"; shift 2;;
    --launch-agents-dir) LAUNCH_AGENTS_DIR="$2"; LAUNCH_AGENTS_DIR_SET=1; shift 2;;
    --launchctl) LAUNCHCTL="$2"; LAUNCHCTL_SET=1; shift 2;;
    --dry-run) DRY_RUN=1; shift;;
    --test-mode) TEST_MODE=1; shift;;
    --simulate-health-failure) SIMULATE_FAILURE=1; shift;;
    --simulate-copy-failure) SIMULATE_COPY_FAILURE=1; shift;;
    --simulate-backup-mismatch) SIMULATE_BACKUP_MISMATCH=1; shift;;
    --simulate-draft-cleanup) SIMULATE_DRAFT_CLEANUP=1; shift;;
    --simulate-unbacked-session-removal) SIMULATE_UNBACKED_REMOVAL=1; shift;;
    -h|--help) usage; exit 0;;
    --*) echo "未知参数: $1" >&2; usage >&2; exit 2;;
    *) if [[ -n "$NEW_APP" ]]; then echo '只允许一个新应用路径' >&2; exit 2; fi; NEW_APP="$1"; shift;;
  esac
done
[[ -n "$NEW_APP" ]] || { usage >&2; exit 2; }
[[ "$KEEP_LOCAL" =~ ^[1-9][0-9]*$ ]] || { echo 'ERROR: --keep-local 必须是正整数（至少保留 1 份）。' >&2; exit 2; }
[[ "$TIMEOUT" =~ ^[0-9]+$ && "$HEALTH_SECONDS" =~ ^[0-9]+$ ]] || { echo 'ERROR: timeout 与 health-seconds 必须是非负整数。' >&2; exit 2; }
[[ "$AGENT_WAIT" =~ ^[0-9]+$ ]] || { echo 'ERROR: --agent-wait 必须是非负整数。' >&2; exit 2; }
AGENT_WAIT=$((10#$AGENT_WAIT))
if (( SIMULATE_FAILURE || SIMULATE_COPY_FAILURE || SIMULATE_BACKUP_MISMATCH || SIMULATE_DRAFT_CLEANUP || SIMULATE_UNBACKED_REMOVAL )) && (( ! TEST_MODE )); then
  echo 'ERROR: 模拟故障参数只允许与 --test-mode 一起使用。' >&2; exit 2
fi
if (( SIMULATE_DRAFT_CLEANUP && SIMULATE_UNBACKED_REMOVAL )); then
  echo 'ERROR: 草稿清理模拟与未备份会话删除模拟不能同时使用。' >&2; exit 2
fi
NEW_APP="$(cd "$(dirname "$NEW_APP")" && pwd)/$(basename "$NEW_APP")"
APPS_DIR="$(python3 -c 'import os,sys;print(os.path.abspath(os.path.expanduser(sys.argv[1])))' "$APPS_DIR")"
DATA_DIR="$(python3 -c 'import os,sys;print(os.path.abspath(os.path.expanduser(sys.argv[1])))' "$DATA_DIR")"
BACKUP_ROOT="$(python3 -c 'import os,sys;print(os.path.abspath(os.path.expanduser(sys.argv[1])))' "$BACKUP_ROOT")"
LOGS_DIR="$(python3 -c 'import os,sys;print(os.path.abspath(os.path.expanduser(sys.argv[1])))' "$LOGS_DIR")"
# 上一版应用默认位置随 --backup-root 走（同一份 --keep-local 之外的树），--previous-dir 可单独覆盖。
if (( ! PREVIOUS_DIR_SET )); then PREVIOUS_DIR="$BACKUP_ROOT/previous"; fi
PREVIOUS_DIR="$(python3 -c 'import os,sys;print(os.path.abspath(os.path.expanduser(sys.argv[1])))' "$PREVIOUS_DIR")"
# 演练模式默认不归档（不触碰外置硬盘）；显式传入的归档目录也必须在 /tmp 内。
if (( TEST_MODE )) && (( ! ARCHIVE_SET )); then ARCHIVE_DIR=""; fi
if (( TEST_MODE && LAUNCH_AGENTS_DIR_SET && ! LAUNCHCTL_SET )); then
  echo 'ERROR: --test-mode 显式扫描时必须指定 /tmp 内的 --launchctl。' >&2; exit 2
fi
if (( TEST_MODE )); then
  agent_test_paths=()
  if (( LAUNCH_AGENTS_DIR_SET )); then agent_test_paths+=("$LAUNCH_AGENTS_DIR"); fi
  if (( LAUNCHCTL_SET )); then
    LAUNCHCTL="$(command -v "$LAUNCHCTL")" || { echo 'ERROR: --launchctl 命令不存在。' >&2; exit 2; }
    agent_test_paths+=("$LAUNCHCTL")
  fi
  python3 - "$NEW_APP" "$APPS_DIR" "$DATA_DIR" "$BACKUP_ROOT" "$PREVIOUS_DIR" ${ARCHIVE_DIR:+"$ARCHIVE_DIR"} ${agent_test_paths[@]+"${agent_test_paths[@]}"} <<'PY'
import os,sys
root=os.path.realpath('/tmp')
for raw in sys.argv[1:]:
 path=os.path.realpath(raw)
 if os.path.commonpath([root,path]) != root:
  print(f'ERROR: --test-mode 仅允许在 /tmp 内操作，拒绝路径: {raw}',file=sys.stderr)
  raise SystemExit(2)
PY
fi
APP_PATH="$APPS_DIR/Proma.app"
PREVIOUS_PATH="$PREVIOUS_DIR/Proma.app"
LEGACY_PREVIOUS_PATH="$APPS_DIR/Proma.previous.app"

[[ -d "$NEW_APP" ]] || { echo "ERROR: 新应用不存在: $NEW_APP" >&2; exit 2; }
MARKER="$NEW_APP/Contents/Resources/personal-build.json"
[[ -f "$MARKER" ]] || { echo 'ERROR: 新应用缺少 personal-build.json，拒绝安装' >&2; exit 2; }
NEW_VERSION="$(python3 - "$MARKER" <<'PY'
import json,sys
try:
 data=json.load(open(sys.argv[1],encoding='utf-8'))
 assert data.get('personal') is True and isinstance(data.get('version'),str) and isinstance(data.get('commit'),str)
 print(data['version'])
except Exception:
 print('ERROR: personal-build.json 无效',file=sys.stderr); raise SystemExit(2)
PY
)"
# Parsing is read-only: malformed plists are summarized and skipped, never sourced as shell code.
# Capture JSON first so scanner failures cannot be hidden by a process substitution.
detect_launch_agents() {
  if (( TEST_MODE && ! LAUNCH_AGENTS_DIR_SET )); then
    echo 'TEST-MODE: 未指定 --launch-agents-dir，跳过 LaunchAgent 检测。'
    return 0
  fi
  command -v "$LAUNCHCTL" >/dev/null || { echo 'ERROR: --launchctl 命令不存在。' >&2; exit 2; }
  local detected label fields plist resident
  detected="$(python3 - "$LAUNCH_AGENTS_DIR" "$DATA_DIR" "$DRY_RUN" <<'PY'
import json, os, shlex, subprocess, sys
from pathlib import Path
roots={os.path.abspath(sys.argv[2]), os.path.realpath(sys.argv[2])}
def matches(value):
    if not isinstance(value,str): return False
    candidates=[value]
    try:
        lexer=shlex.shlex(value, posix=True, punctuation_chars=True)
        # 只做路径识别，宁可多检不漏检。
        lexer.commenters=''
        lexer.whitespace_split=True
        candidates.extend(lexer)
    except ValueError: pass
    for candidate in candidates:
        # Also recognize --data-dir=/absolute/path and shell environment assignments.
        if not os.path.isabs(candidate) and '=' in candidate: candidate=candidate.split('=',1)[1]
        if not os.path.isabs(candidate): continue
        for path in (os.path.abspath(candidate),os.path.realpath(candidate)):
            if any(path==root or path.startswith(root.rstrip('/')+'/') for root in roots): return True
    return False
result=[]
skipped=[]
for plist in sorted(Path(os.path.expanduser(sys.argv[1])).glob('*.plist')):
    try:
        raw=subprocess.run(['plutil','-convert','json','-o','-',str(plist)],capture_output=True,text=True,check=True)
        doc=json.loads(raw.stdout)
        label=doc.get('Label')
        if not isinstance(label,str) or not label or any(c in label for c in '\0\r\n/'):
            raise ValueError('invalid Label')
        fields=[]
        for key in ('Program','WorkingDirectory','StandardOutPath','StandardErrorPath'):
            if matches(doc.get(key)): fields.append(key)
        args=doc.get('ProgramArguments',[])
        if isinstance(args,list):
            fields.extend(f'ProgramArguments[{i}]' for i,value in enumerate(args) if matches(value))
        env=doc.get('EnvironmentVariables',{})
        if isinstance(env,dict):
            fields.extend(f'EnvironmentVariables.{key}' for key,value in env.items() if matches(value))
        keep_alive=doc.get('KeepAlive')
        triggers=('StartInterval','StartCalendarInterval','WatchPaths','QueueDirectories','StartOnMount',
                  'Sockets','MachServices','LaunchEvents','inetdCompatibility')
        resident=(keep_alive is True or (isinstance(keep_alive,dict) and bool(keep_alive))) and not any(key in doc for key in triggers)
        if fields: result.append([label,','.join(fields),os.path.abspath(plist),'1' if resident else '0'])
    except (OSError,ValueError,TypeError,AttributeError,subprocess.SubprocessError):
        skipped.append(plist.name)
if skipped:
    if sys.argv[3]=='1':
        for name in skipped: print(f'launch-agent scan: skipped plist={name}',file=sys.stderr)
    print(f'launch-agent scan: 跳过 {len(skipped)} 个无法解析的 plist',file=sys.stderr)
print(json.dumps(result))
PY
)"
  while IFS= read -r -d '' label && IFS= read -r -d '' fields && IFS= read -r -d '' plist && IFS= read -r -d '' resident; do
    if "$LAUNCHCTL" print "$AGENT_DOMAIN/$label" >/dev/null 2>&1; then
      if [[ "$resident" == 1 ]]; then
        printf 'launch-agent resident %s fields=%s (常驻，不暂停；若备份期间写入，校验会安全中止，可稍后重跑)\n' "$label" "$fields"
        RESIDENT_AGENT_LABELS+=("$label")
      else
        printf 'launch-agent detected %s fields=%s plist=%s (已加载)\n' "$label" "$fields" "$plist"
        AGENT_LABELS+=("$label"); AGENT_PLISTS+=("$plist")
      fi
    else
      printf 'launch-agent detected %s fields=%s plist=%s (未加载，仅提示)\n' "$label" "$fields" "$plist"
    fi
  done < <(python3 - "$detected" <<'PY'
import json,sys
for row in json.loads(sys.argv[1]):
    for value in row: sys.stdout.buffer.write(value.encode()+b'\0')
PY
)
}

resume_launch_agents() {
  local i label plist
  for i in ${PAUSED_AGENT_INDICES[@]+"${PAUSED_AGENT_INDICES[@]}"}; do
    label="${AGENT_LABELS[$i]}"; plist="${AGENT_PLISTS[$i]}"
    # A pending entry is armed before bootout to cover signals during that command.
    # If bootout failed or did not run, do not bootstrap an already-loaded job.
    if "$LAUNCHCTL" print "$AGENT_DOMAIN/$label" >/dev/null 2>&1; then continue; fi
    if "$LAUNCHCTL" bootstrap "$AGENT_DOMAIN" "$plist"; then
      printf 'launch-agent resumed %s\n' "$label"
    else
      printf 'WARN: LaunchAgent 恢复失败: %s；请手动恢复：' "$label" >&2
      printf '%q bootstrap %q %q\n' "$LAUNCHCTL" "$AGENT_DOMAIN" "$plist" >&2
    fi
  done
  PAUSED_AGENT_INDICES=()
  return 0
}

agent_is_running() {
  grep -Eq '^[[:space:]]*(state[[:space:]]*=[[:space:]]*running([[:space:]]|$)|pid[[:space:]]*=[[:space:]]*[0-9]+)' <<< "$1"
}

pause_launch_agents() {
  local deadline=$((SECONDS + AGENT_WAIT)) label status running i
  # Preflight ALL jobs before any bootout: a busy later job must not pause earlier jobs.
  while :; do
    running=""
    for label in ${AGENT_LABELS[@]+"${AGENT_LABELS[@]}"}; do
      status="$("$LAUNCHCTL" print "$AGENT_DOMAIN/$label" 2>/dev/null)" || continue
      if agent_is_running "$status"; then running="$running $label"; fi
    done
    [[ -n "$running" ]] || break
    if (( SECONDS >= deadline )); then
      echo "ERROR: LaunchAgent 仍在运行（等待 ${AGENT_WAIT}s）:${running}；未暂停任何作业。" >&2; exit 5
    fi
    echo "等待 LaunchAgent 空闲:$running"
    sleep 1
  done
  for ((i=0; i<${#AGENT_LABELS[@]}; i++)); do
    label="${AGENT_LABELS[$i]}"
    status="$("$LAUNCHCTL" print "$AGENT_DOMAIN/$label" 2>/dev/null)" || continue
    # Narrow the print/bootout race; never knowingly interrupt a running instance.
    if agent_is_running "$status"; then
      echo "ERROR: LaunchAgent 在暂停前重新开始运行: ${label}；退出并恢复已暂停作业。" >&2; exit 5
    fi
    PAUSED_AGENT_INDICES+=("$i")
    # print→bootout 仍有毫秒级竞态：launchd 无 StartInterval/WatchPaths 的先阻止调度再卸载屏障，无法消除刚启动实例被中断的可能。
    if ! "$LAUNCHCTL" bootout "$AGENT_DOMAIN/$label"; then
      echo "ERROR: LaunchAgent 暂停失败: ${label}；退出并恢复已暂停作业。" >&2; exit 5
    fi
    printf 'launch-agent paused %s\n' "$label"
  done
}

preview_backup_retention() {
  local mode="trash" action="would-trash" vol="" candidate_stamp
  candidate_stamp="$(date +%Y%m%d-%H%M%S)-$$"
  if [[ -n "$ARCHIVE_DIR" ]]; then
    vol="$(python3 -c 'import sys;p=sys.argv[1].split("/");print("/".join(p[:3]) if len(p)>2 and p[1]=="Volumes" else "")' "$ARCHIVE_DIR")"
    if [[ -n "$vol" && ! -d "$vol" ]]; then
      mode="archive-unmounted:${ARCHIVE_DIR}"
      action="would-keep-unmounted"
    else
      mode="archive:${ARCHIVE_DIR}"
      action="would-archive"
    fi
  fi
  python3 - "$BACKUP_ROOT" "$KEEP_LOCAL" "$mode" "$action" "$candidate_stamp" <<'PY'
import os, sys

backup_root, keep_local_s, mode, action, candidate = sys.argv[1:6]
keep_local = int(keep_local_s)
existing = []
if os.path.isdir(backup_root):
    for entry in os.scandir(backup_root):
        if entry.name.startswith("20") and entry.is_dir():
            existing.append(entry.name)

def fmt(name):
    return name if ("\n" not in name and "\r" not in name) else repr(name)

# Simulate archive_old_backups(): sort candidate new backup together with existing dirs (descending).
simulated = sorted(existing + [candidate], reverse=True)
kept = simulated[:keep_local]
prune = simulated[keep_local:]

print(f"DRY-RUN backup retention: keep-local={keep_local} mode={mode} existing={len(existing)}")
for name in kept:
    if name == candidate:
        print(f"DRY-RUN backup keep (after +1 new): <new-timestamp:{candidate}>")
    else:
        print(f"DRY-RUN backup keep: {fmt(name)}")
if prune:
    for name in prune:
        if name == candidate:
            print(f"DRY-RUN backup {action} (new): <new-timestamp:{candidate}>")
        else:
            print(f"DRY-RUN backup {action}: {fmt(name)}")
else:
    print("DRY-RUN backup prune: (none)")
PY
  if [[ -e "$PREVIOUS_PATH" ]]; then
    printf 'DRY-RUN previous app: would move existing %s to trash\n' "$PREVIOUS_PATH"
  fi
}

detect_launch_agents
if [[ "$DRY_RUN" == 1 ]]; then
  printf 'DRY-RUN validated personal app: %s version=%s\n' "$NEW_APP" "$NEW_VERSION"
  printf 'DRY-RUN install target: %s\n' "$APP_PATH"
  printf 'DRY-RUN atomic staging path: %s/.Proma.installing-<timestamp>.app\n' "$APPS_DIR"
  printf 'DRY-RUN data backup: %s/<timestamp>/proma (snapshots stored alongside, not inside)\n' "$BACKUP_ROOT"
  preview_backup_retention
  exit 0
fi
if (( ${#AGENT_LABELS[@]} > 0 && ! PAUSE_LAUNCH_AGENTS )); then
  echo 'ERROR: 已加载的 LaunchAgent 引用数据目录；尚未退出应用或备份。请确认暂停后重跑：' >&2
  printf '  bash %q %q --pause-launch-agents [保留本次其他参数]\n' "$0" "$NEW_APP" >&2
  exit 5
fi
[[ -d "$DATA_DIR" ]] || { echo "ERROR: 数据目录不存在: $DATA_DIR" >&2; exit 2; }

STAMP="$(date +%Y%m%d-%H%M%S)-$$"
STAGING_PATH=""
BACKUP="$BACKUP_ROOT/$STAMP"
TRASHED_PREVIOUS_PATH=""
HAD_APP=0
ROLLBACK_ARMED=0
BACKUP_VERIFY_IN_PROGRESS=0
ROLLBACK_COMPLETE=0
ROLLBACK_RUNNING=0
ORIGINAL_MOVED=0
COMMIT_STARTED=0
NEW_APP_COMMITTED=0
NEW_PIDS=""
APP_BEFORE_PIDS=""
FAILED_PACKAGE_PATH="$APPS_DIR/Proma.failed-$STAMP.app"

cleanup_staging() {
  if [[ -n "${STAGING_PATH:-}" && -e "$STAGING_PATH" ]]; then
    case "$STAGING_PATH" in
      "$APPS_DIR"/.Proma.installing-*.app) rm -rf -- "$STAGING_PATH" ;;
      *) echo "ERROR: 拒绝清理非预期 staging 路径: $STAGING_PATH" >&2 ;;
    esac
  fi
}

rollback_app() {
  (( ROLLBACK_ARMED == 1 && ROLLBACK_COMPLETE == 0 && ROLLBACK_RUNNING == 0 )) || return 0
  ROLLBACK_RUNNING=1
  echo '健康检查/安装失败：开始停止新版并恢复原应用；数据不自动还原。' >&2

  local binary="$APP_PATH/Contents/MacOS/Proma"
  local commit_app_is_new=0
  if (( NEW_APP_COMMITTED == 1 )); then commit_app_is_new=1
  elif (( COMMIT_STARTED == 1 )) && [[ ! -e "$STAGING_PATH" ]]; then commit_app_is_new=1
  fi
  if (( commit_app_is_new == 1 )) && [[ -z "$NEW_PIDS" ]]; then NEW_PIDS="$(find_app_pids "$binary")"; fi
  if [[ -n "$NEW_PIDS" ]]; then
    if ! stop_new_process_tree "$binary" "$NEW_PIDS"; then
      echo "ERROR: 新版进程在 20 秒内未退出；为避免移动正在运行的 bundle，保留原版于 ${PREVIOUS_PATH}，并停止自动文件回滚。" >&2
      echo "手动恢复提示：新版仍在运行时不要移动应用包；PID 仅限本次记录的新版本 PID：$NEW_PIDS" >&2
      echo "失败包路径预留为：$FAILED_PACKAGE_PATH" >&2
      return 1
    fi
  fi

  if (( commit_app_is_new == 1 )) && [[ -e "$APP_PATH" && -f "$APP_PATH/Contents/Resources/personal-build.json" ]]; then
    local installed_commit
    installed_commit="$(python3 - "$APP_PATH/Contents/Resources/personal-build.json" <<'PY'
import json,sys
try: print(json.load(open(sys.argv[1],encoding='utf-8')).get('commit',''))
except Exception: print('')
PY
)"
    local new_commit
    new_commit="$(python3 - "$MARKER" <<'PY'
import json,sys
print(json.load(open(sys.argv[1],encoding='utf-8')).get('commit',''))
PY
)"
    if [[ "$installed_commit" == "$new_commit" ]]; then
      if [[ -e "$FAILED_PACKAGE_PATH" ]]; then FAILED_PACKAGE_PATH="$APPS_DIR/Proma.failed-$STAMP-1.app"; fi
      mv "$APP_PATH" "$FAILED_PACKAGE_PATH"
    fi
  fi
  if [[ "$HAD_APP" == 1 && -e "$PREVIOUS_PATH" && ! -e "$APP_PATH" ]]; then
    mv "$PREVIOUS_PATH" "$APP_PATH"
    ORIGINAL_MOVED=0
  elif [[ "$HAD_APP" == 1 && "$ORIGINAL_MOVED" == 1 && ! -e "$APP_PATH" ]]; then
    echo "ERROR: 原应用副本缺失，保留当前目录结构供人工恢复：$PREVIOUS_PATH" >&2
    return 1
  fi
  if [[ -n "$TRASHED_PREVIOUS_PATH" && -e "$TRASHED_PREVIOUS_PATH" && ! -e "$PREVIOUS_PATH" ]]; then
    mv "$TRASHED_PREVIOUS_PATH" "$PREVIOUS_PATH"
  fi
  if [[ -n "$NEW_PIDS" ]]; then
    local remaining failed_binary
    remaining="$(find_app_pids "$binary")"
    if [[ -e "$FAILED_PACKAGE_PATH" ]]; then
      failed_binary="$(find_app_pids "$FAILED_PACKAGE_PATH/Contents/MacOS/Proma")"
      remaining="$(printf '%s\n%s\n' "$remaining" "$failed_binary" | sed '/^$/d' | sort -u)"
    fi
    if [[ -n "$remaining" ]]; then
      echo "ERROR: 回滚后仍发现来自失败包路径的进程 PID: $remaining" >&2
      return 1
    fi
  fi
  cleanup_staging
  ROLLBACK_COMPLETE=1
  if [[ -e "$FAILED_PACKAGE_PATH" ]]; then
    echo "应用回滚完成；失败包保留为：$FAILED_PACKAGE_PATH" >&2
  else
    echo '原应用未移动或已恢复；失败发生在新包提交到位之前。' >&2
  fi
  echo "官方更新缓存可手动移动到：$BACKUP_ROOT/updater-caches-$STAMP/（脚本不自动移动）。" >&2
  echo "数据备份在：$BACKUP/proma；如经用户授权手动恢复，先保留当前数据目录，再执行 cp -a '$BACKUP/proma' '$DATA_DIR'。" >&2
  return 0
}

on_exit() {
  local rc=$?
  trap - EXIT ERR INT TERM
  if (( ROLLBACK_ARMED == 1 && ROLLBACK_COMPLETE == 0 )); then
    rollback_app || true
  fi
  cleanup_staging || true
  resume_launch_agents
  return "$rc"
}
on_error() {
  local rc="$1" line="$2"
  echo "ERROR: 安装流程第 ${line} 行失败（exit=${rc}）；将运行退出清理/应用恢复。" >&2
  if (( BACKUP_VERIFY_IN_PROGRESS && ${#RESIDENT_AGENT_LABELS[@]} > 0 )); then
    printf '提示：备份校验失败；未暂停的常驻作业：%s；可能在备份期间写入数据，建议在低峰时段重跑。\n' "${RESIDENT_AGENT_LABELS[*]}" >&2
  fi
  exit "$rc"
}
on_signal() {
  local signal="$1" code=143
  [[ "$signal" == INT ]] && code=130
  echo "收到 ${signal}；将清理 staging 并恢复原应用（若已开始替换）。" >&2
  exit "$code"
}
trap on_exit EXIT
trap 'on_error $? $LINENO' ERR
trap 'on_signal INT' INT
trap 'on_signal TERM' TERM

# Move an existing previous-app bundle out of the way without deleting it: real ~/.Trash normally,
# or PREVIOUS_DIR/.trash under --test-mode so drills never touch the user's real Trash. Named after the
# bundle's own personal-build.json commit (first 8 chars) when present, else a timestamp; a name collision
# gets a timestamp+pid suffix instead of overwriting.
move_to_trash() {
  local src="$1" trash_root marker commit name target
  if (( TEST_MODE )); then trash_root="$PREVIOUS_DIR/.trash"; else trash_root="$HOME/.Trash"; fi
  mkdir -p "$trash_root"
  marker="$src/Contents/Resources/personal-build.json"
  commit=""
  if [[ -f "$marker" ]]; then
    commit="$(python3 - "$marker" <<'PY'
import json,sys
try:
    c=json.load(open(sys.argv[1],encoding='utf-8')).get('commit','')
    print(c[:8] if isinstance(c,str) else '')
except Exception:
    print('')
PY
)"
  fi
  [[ -n "$commit" ]] || commit="$(date +%Y%m%d-%H%M%S)"
  name="Proma-previous-$commit.app"
  target="$trash_root/$name"
  if [[ -e "$target" ]]; then
    target="$trash_root/Proma-previous-$commit-$(date +%Y%m%d-%H%M%S)-$$.app"
  fi
  mv "$src" "$target"
  printf '%s' "$target"
}

find_app_pids() {
  local expected_binary="$1"
  python3 - "$expected_binary" <<'PY'
import subprocess,sys
expected=sys.argv[1]
try: rows=subprocess.check_output(['ps','-axo','pid=,command='],text=True,stderr=subprocess.DEVNULL).splitlines()
except Exception: raise SystemExit(0)
for row in rows:
 parts=row.strip().split(None,1)
 if len(parts)!=2: continue
 command=parts[1].strip()
 if command.startswith('"') and '"' in command[1:]: command=command.split('"',2)[1]
 if command==expected or command.startswith(expected+' '): print(parts[0])
PY
}
process_command_matches() {
  local pid="$1" expected_binary="$2" command
  command="$(ps -p "$pid" -o command= 2>/dev/null || true)"
  command="${command#\"}"; command="${command%%\"*}"
  [[ "$command" == "$expected_binary" || "$command" == "$expected_binary "* ]]
}
stop_new_process_tree() {
  local expected_binary="$1" roots="$2" pid elapsed=0 current
  # 只通知新版主进程优雅退出；绝不先杀 Helper，避免主窗口/Helper 留下半死状态。
  for pid in $roots; do
    if process_command_matches "$pid" "$expected_binary"; then kill -TERM "$pid" 2>/dev/null || true; fi
  done
  while (( elapsed < 20 )); do
    current="$(find_app_pids "$expected_binary")"
    [[ -z "$current" ]] && return 0
    sleep 1; elapsed=$((elapsed + 1))
  done
  current="$(find_app_pids "$expected_binary")"
  if [[ -n "$current" ]]; then
    echo "ERROR: SIGTERM 后等待 20 秒主进程仍运行（PID：${current//$'\n'/,}）；未向 Helper 发信号，停止自动文件回滚，请用户手动退出 Proma。" >&2
    return 1
  fi
  return 0
}

# Never leave an unrelated local service bound to Web Remote's standard port.
port_listeners() {
  local port="$1"
  lsof -nP -iTCP:"$port" -sTCP:LISTEN -t 2>/dev/null | sort -u || true
}
assert_port_available_or_installed_app() {
  local port="$1" pid expected="$APP_PATH/Contents/MacOS/Proma" owners
  owners="$(port_listeners "$port")"
  for pid in $owners; do
    if [[ ! -d "$APP_PATH" ]] || ! process_command_matches "$pid" "$expected"; then
      echo "ERROR: TCP 端口 $port 已被非当前 Proma 应用进程占用（PID ${pid}）；请先退出开发实例/其他服务后重试。" >&2
      return 1
    fi
  done
}

# Traps are installed before the first launchd write. Do not create backup directories before this gate.
if (( ${#AGENT_LABELS[@]} > 0 )); then pause_launch_agents; fi
mkdir -p "$APPS_DIR" "$BACKUP_ROOT" "$PREVIOUS_DIR"

# Wait for current Proma to quit without signaling it.
if [[ "$TEST_MODE" != 1 ]]; then
  deadline=$((SECONDS + TIMEOUT))
  while :; do
    APP_BEFORE_PIDS="$(find_app_pids "$APP_PATH/Contents/MacOS/Proma")"
    [[ -z "$APP_BEFORE_PIDS" ]] && break
    if (( SECONDS >= deadline )); then echo "ERROR: Proma 仍在运行；请手动退出应用后重试（等待 ${TIMEOUT}s）" >&2; exit 3; fi
    echo "Proma 仍在运行（PID: ${APP_BEFORE_PIDS//$'\n'/,}），请手动退出；脚本继续等待……"
    sleep 2
  done
fi

[[ ! -e "$BACKUP_ROOT/$STAMP" ]] || { echo "ERROR: 备份目录已存在: $BACKUP_ROOT/$STAMP" >&2; exit 2; }
BACKUP="$BACKUP_ROOT/$STAMP"
mkdir -p "$BACKUP"
# 优先使用 macOS APFS CoW 零空间克隆（cp -cR -p），仅当源目录不是符号链接且同卷支持 clonefile 时生效；
# 否则自动回退到物理拷贝 cp -a。
clone_or_copy_data() {
  local src="$1" dst="$2"
  if [[ "$(uname -s)" == "Darwin" ]] && [[ ! -L "$src" ]]; then
    if cp -cR -p "$src" "$dst" 2>/dev/null; then
      echo "备份方式: APFS 零空间克隆 (cp -cR -p)"
      return 0
    fi
    rm -rf "$dst"
  fi
  echo "备份方式: 完整物理拷贝 (cp -a)"
  cp -a "$src" "$dst"
}
echo "备份数据: $DATA_DIR -> $BACKUP/proma"
clone_or_copy_data "$DATA_DIR" "$BACKUP/proma"
if (( SIMULATE_BACKUP_MISMATCH )); then
  python3 - "$BACKUP/proma" "$DATA_DIR" <<'PY'
import os, sys, tempfile
from pathlib import Path
root=Path(sys.argv[1]); source=Path(sys.argv[2]).resolve()
if root.is_symlink() or os.path.commonpath([root.resolve(),source])==str(source):
    print('ERROR: 拒绝模拟备份差异：备份根为符号链接或位于源数据目录内。',file=sys.stderr)
    raise SystemExit(2)
# 优先修改根目录的 .json/.db 核心文件，确保 --core-only 与全量模式都能捕获差异。
top_candidates=[p for p in sorted(root.iterdir()) if not p.is_symlink() and p.is_file() and (p.name.endswith('.json') or p.name=='planning.db')]
target=top_candidates[0] if top_candidates else None
if target is None:
    for base, dirs, files in os.walk(root,followlinks=False):
        dirs[:]=[name for name in dirs if not (Path(base)/name).is_symlink()]
        target=next((Path(base)/name for name in sorted(files) if not (Path(base)/name).is_symlink() and (Path(base)/name).is_file()),None)
        if target is not None: break
if target is not None:
    with os.fdopen(os.open(target,os.O_WRONLY|os.O_APPEND|os.O_NOFOLLOW),'ab') as handle:
        handle.write(b'\nSIMULATED BACKUP MISMATCH\n')
else:
    with tempfile.NamedTemporaryFile(dir=root,prefix='simulated-backup-mismatch-',suffix='.json',delete=False) as handle:
        handle.write(b'SIMULATED BACKUP MISMATCH\n')
PY
fi
BACKUP_VERIFY_IN_PROGRESS=1
if (( FULL_VERIFY )); then
  echo "备份校验模式: full（全量逐文件 SHA-256）"
  python3 "$ROOT/scripts/personal/verify-backup.py" "$DATA_DIR" "$BACKUP/proma"
else
  echo "备份校验模式: core-only（核心配置、SQLite、memory/skills/web-remote；如需全量请传 --full-verify）"
  python3 "$ROOT/scripts/personal/verify-backup.py" --core-only "$DATA_DIR" "$BACKUP/proma"
fi
BACKUP_VERIFY_IN_PROGRESS=0
BEFORE_SNAPSHOT="$BACKUP/health-snapshot-before.json"
AFTER_SNAPSHOT="$BACKUP/health-snapshot-after.json"
# 记录在启动前的快照时点；只有此后生成的草稿清理备份才可解释会话减少。
DRAFT_CLEANUP_SINCE="$(python3 -c 'import time; print(time.time())')"
python3 "$ROOT/scripts/personal/health-snapshot.py" "$DATA_DIR" --output "$BEFORE_SNAPSHOT" >/dev/null
# Capture the copy as a separate snapshot outside the proma directory; verify all requested object counts.
python3 "$ROOT/scripts/personal/health-snapshot.py" "$BACKUP/proma" --output "$BACKUP/health-snapshot-backup.json" >/dev/null
python3 "$ROOT/scripts/personal/health-snapshot.py" --compare "$BEFORE_SNAPSHOT" "$BACKUP/health-snapshot-backup.json"

REMOTE_PORT="$(python3 - "$DATA_DIR/web-remote/config.json" <<'PY'
import json,sys
try:
 c=json.load(open(sys.argv[1],encoding='utf-8'))
 print(c.get('port',17888) if c.get('enabled') is True else '')
except Exception: print('')
PY
)"
if [[ "$TEST_MODE" != 1 ]]; then
  assert_port_available_or_installed_app 17888
  if [[ -n "$REMOTE_PORT" && "$REMOTE_PORT" != 17888 ]]; then assert_port_available_or_installed_app "$REMOTE_PORT"; fi
fi

mkdir -p "$APPS_DIR" "$PREVIOUS_DIR"
# 兼容旧布局：旧版本脚本把上一版留在 $APPS_DIR/Proma.previous.app（与当前应用同目录、同 bundle ID）。
# 迁移它到新位置，除非新位置已经被占用（此时按同样规则把它移去废纸篓，让本次安装的 PREVIOUS_PATH
# 处理逻辑统一接管）。
if [[ -e "$LEGACY_PREVIOUS_PATH" ]]; then
  if [[ -e "$PREVIOUS_PATH" ]]; then
    legacy_trashed="$(move_to_trash "$LEGACY_PREVIOUS_PATH")"
    echo "兼容旧布局：$PREVIOUS_PATH 已存在，旧版 $LEGACY_PREVIOUS_PATH 已移至废纸篓：$legacy_trashed" >&2
  else
    # $APPS_DIR -> $PREVIOUS_DIR；跨卷时的原子性说明见下方 APP_PATH -> PREVIOUS_PATH 处。
    mv "$LEGACY_PREVIOUS_PATH" "$PREVIOUS_PATH"
    echo "兼容旧布局：已将上一版从 $LEGACY_PREVIOUS_PATH 迁移到 $PREVIOUS_PATH" >&2
  fi
fi
HAD_APP=0
[[ -e "$APP_PATH" ]] && HAD_APP=1
STAGING_PATH="$APPS_DIR/.Proma.installing-$STAMP.app"
[[ ! -e "$STAGING_PATH" ]] || { echo "ERROR: staging 路径已存在：$STAGING_PATH" >&2; exit 2; }

# All writes happen in a sibling staging directory on the same volume. Arm recovery before any app-bundle rename.
ROLLBACK_ARMED=1
# 不删除已存在的上一版：移入废纸篓（可自行清空），为当前应用让出 PREVIOUS_PATH。失败时 rollback_app
# 会把它移回 PREVIOUS_PATH。
if [[ -e "$PREVIOUS_PATH" ]]; then
  TRASHED_PREVIOUS_PATH="$(move_to_trash "$PREVIOUS_PATH")"
  echo "上一版已移至废纸篓，可自行清空：$TRASHED_PREVIOUS_PATH" >&2
fi
if [[ "$SIMULATE_COPY_FAILURE" == 1 ]]; then
  mkdir -p "$STAGING_PATH/Contents/Resources"
  cp -a "$MARKER" "$STAGING_PATH/Contents/Resources/personal-build.json"
  echo 'SIMULATION: 在 staging 中途模拟 cp 失败。' >&2
  exit 7
fi
if ! cp -a "$NEW_APP" "$STAGING_PATH"; then
  echo 'ERROR: 新应用复制到 staging 失败。原应用尚未移动。' >&2
  exit 7
fi
[[ -f "$STAGING_PATH/Contents/Resources/personal-build.json" ]] || { echo 'ERROR: staging 包不完整，缺少个人版标记。' >&2; exit 7; }
python3 - "$STAGING_PATH/Contents/Resources/personal-build.json" "$MARKER" <<'PY'
import json,sys
left=json.load(open(sys.argv[1],encoding='utf-8')); right=json.load(open(sys.argv[2],encoding='utf-8'))
if left != right: raise SystemExit('staging marker does not match source bundle')
PY
# APP_PATH -> PREVIOUS_PATH now crosses from $APPS_DIR into $PREVIOUS_DIR (under $BACKUP_ROOT by
# default). When both are on the same volume (the default: /Applications and ~/.proma-switch-backups
# share the boot volume) this rename is atomic, same as before. If --backup-root/--previous-dir is
# pointed at a different volume, `mv` still works (coreutils falls back to copy+remove) but is no
# longer atomic — an interruption mid-move could leave a partial copy at PREVIOUS_PATH.
if [[ "$HAD_APP" == 1 ]]; then
  mv "$APP_PATH" "$PREVIOUS_PATH"
  ORIGINAL_MOVED=1
fi
# Same-volume directory rename is the commit point for the new application bundle.
COMMIT_STARTED=1
mv "$STAGING_PATH" "$APP_PATH"
NEW_APP_COMMITTED=1

if [[ "$SIMULATE_FAILURE" == 1 ]]; then
  echo 'SIMULATION: 故意触发安装后健康检查失败。' >&2
  exit 4
fi
if [[ "$TEST_MODE" == 1 ]]; then
  echo 'TEST-MODE: 已跳过真实应用启动与进程/端口健康检查；执行只读数据快照比对。'
  if (( SIMULATE_DRAFT_CLEANUP || SIMULATE_UNBACKED_REMOVAL )); then
    python3 - "$DATA_DIR" "$SIMULATE_DRAFT_CLEANUP" <<'PY'
import json,sys
from pathlib import Path
from datetime import datetime,timezone
root=Path(sys.argv[1]); doc=json.loads((root/'agent-sessions.json').read_text())
sessions=doc.get('sessions') if isinstance(doc,dict) else doc
if not isinstance(sessions,list) or not sessions: raise SystemExit('simulation needs at least one session')
if sys.argv[2]=='1':
    selected=[s for s in sessions if isinstance(s,dict) and s.get('isDraft') is True]
    if not selected: raise SystemExit('draft-cleanup simulation needs a draft session fixture')
    backup=root/'backups'; backup.mkdir(exist_ok=True)
    stamp=datetime.now(timezone.utc).isoformat(timespec='milliseconds').replace(':','-').replace('.','-')
    (backup/f'draft-cleanup-{stamp}.json').write_text(json.dumps({'createdAt':datetime.now(timezone.utc).timestamp(),'sessions':selected},indent=2))
else:
    selected=[s for s in sessions if isinstance(s,dict) and s.get('isDraft') is not True]
    if not selected: raise SystemExit('unbacked-removal simulation needs a non-draft session fixture')
    selected=selected[:1]
removed={str(s.get('id')) for s in selected}
remaining=[s for s in sessions if not isinstance(s,dict) or str(s.get('id')) not in removed]
if isinstance(doc,dict): doc['sessions']=remaining
else: doc=remaining
(root/'agent-sessions.json').write_text(json.dumps(doc,indent=2))
print(f'SIMULATION: removed={len(removed)} backup={sys.argv[2]=="1"}')
PY
  fi
  python3 "$ROOT/scripts/personal/health-snapshot.py" "$DATA_DIR" --output "$AFTER_SNAPSHOT" >/dev/null
  python3 "$ROOT/scripts/personal/health-snapshot.py" --compare "$BEFORE_SNAPSHOT" "$AFTER_SNAPSHOT" --allow-draft-cleanup-dir "$DATA_DIR/backups" --since "$DRAFT_CLEANUP_SINCE" || { echo 'TEST-MODE 健康快照不匹配；触发安装回滚。' >&2; exit 4; }
else
  APP_BEFORE_PIDS="$(find_app_pids "$APP_PATH/Contents/MacOS/Proma")"
  STARTED_AT_EPOCH="$(python3 -c 'import time; print(f"{time.time():.6f}")')"
  # 不继承调用者 shell 的 PROMA_* 变量，只沿用 launchd 的值（见 launch-env.sh 与 maintenance.md）
  build_launch_env_args
  env "${LAUNCH_ENV_ARGS[@]}" open -na "$APP_PATH"
  # Capture only the new process whose executable path is the bundle just installed.
  start_deadline=$((SECONDS + 30))
  while :; do
    NEW_PIDS="$(find_app_pids "$APP_PATH/Contents/MacOS/Proma")"
    if [[ -n "$APP_BEFORE_PIDS" ]]; then
      NEW_PIDS="$(comm -23 <(printf '%s\n' "$NEW_PIDS" | sort -u) <(printf '%s\n' "$APP_BEFORE_PIDS" | sort -u) || true)"
    fi
    [[ -n "$NEW_PIDS" ]] && break
    if (( SECONDS >= start_deadline )); then echo '健康检查失败：启动 30 秒内未发现新版 Proma 进程。' >&2; exit 4; fi
    sleep 1
  done
  START_PID="$(printf '%s\n' "$NEW_PIDS" | head -1)"
  [[ "$START_PID" =~ ^[0-9]+$ ]] || { echo '健康检查失败：无法锁定新版进程 PID。' >&2; exit 4; }
  report_launch_env "$START_PID"
  LOG_FILE="$LOGS_DIR/main.log"
  python3 "$ROOT/scripts/personal/wait-startup-marker.py" "$LOG_FILE" "$STARTED_AT_EPOCH" "$TIMEOUT" || exit 4
  echo "个人版主进程日志: $LOG_FILE"
  sleep "$HEALTH_SECONDS"
  if [[ -n "$REMOTE_PORT" ]]; then
    remote_owners="$(port_listeners "$REMOTE_PORT")"
    remote_ready=0
    for pid in $remote_owners; do
      if process_command_matches "$pid" "$APP_PATH/Contents/MacOS/Proma"; then remote_ready=1; fi
    done
    if (( remote_ready == 0 )) && /usr/bin/pgrep -x SecurityAgent >/dev/null 2>&1; then
      echo "检测到 Keychain 授权弹窗（SecurityAgent）；请在钥匙串弹窗中授权，健康检查最多额外等待 10 分钟。"
      keychain_deadline=$((SECONDS + 600))
      while (( SECONDS < keychain_deadline )); do
        sleep 2
        remote_owners="$(port_listeners "$REMOTE_PORT")"
        for pid in $remote_owners; do
          if process_command_matches "$pid" "$APP_PATH/Contents/MacOS/Proma"; then remote_ready=1; break; fi
        done
        (( remote_ready == 1 )) && break
        /usr/bin/pgrep -x SecurityAgent >/dev/null 2>&1 || break
      done
    fi
  fi
  if ! process_command_matches "$START_PID" "$APP_PATH/Contents/MacOS/Proma"; then
    echo '健康检查失败：观察期内新版主进程已退出。' >&2; exit 4
  fi
  python3 "$ROOT/scripts/personal/wait-startup-marker.py" "$LOG_FILE" "$STARTED_AT_EPOCH" 0 || exit 4
  python3 "$ROOT/scripts/personal/health-snapshot.py" "$DATA_DIR" --output "$AFTER_SNAPSHOT" >/dev/null || { echo '健康检查失败：启动后健康快照不完整。' >&2; exit 4; }
  python3 "$ROOT/scripts/personal/health-snapshot.py" --compare "$BEFORE_SNAPSHOT" "$AFTER_SNAPSHOT" --allow-draft-cleanup-dir "$DATA_DIR/backups" --since "$DRAFT_CLEANUP_SINCE" || { echo '健康检查失败：除本次启动草稿清理外，数据与备份快照不同。' >&2; exit 4; }
  if [[ -n "$REMOTE_PORT" ]]; then
    owners="$(port_listeners "$REMOTE_PORT")"
    own_listener=0
    for pid in $owners; do
      if process_command_matches "$pid" "$APP_PATH/Contents/MacOS/Proma"; then own_listener=1; fi
    done
    if (( own_listener == 0 )); then echo "健康检查失败：手机访问端口 $REMOTE_PORT 未由新版 Proma 监听。" >&2; exit 4; fi
  fi
fi

ROLLBACK_COMPLETE=1
ROLLBACK_ARMED=0
# on_exit is the fallback for errors/signals/rollback; successful installs resume before slow archiving.
resume_launch_agents
printf '安装成功: %s\n' "$APP_PATH"
printf '个人版版本: %s\n' "$NEW_VERSION"
printf '备份快照: %s\n' "$BACKUP/health-snapshot-before.json"
echo "失败包若发生后续人工回滚会保留为 Proma.failed-*.app；旧包为 ${PREVIOUS_PATH}（可自行移到废纸篓清空）。"
echo "官方更新缓存可手动移动到：$BACKUP_ROOT/updater-caches-$STAMP/（脚本不自动移动）。"
# 旧备份滚动清理/归档：安装已成功，以下任何失败都只提示、不影响安装结果。
trap - ERR
set +e
archive_old_backups() {
  local all old item target
  all="$(find "$BACKUP_ROOT" -mindepth 1 -maxdepth 1 -type d -name '20*' | sort -r)"
  old="$(printf '%s\n' "$all" | sed '/^$/d' | tail -n +"$((KEEP_LOCAL + 1))")"
  [[ -n "$old" ]] || { echo "旧备份归档：本机更新前备份不超过 ${KEEP_LOCAL} 份，无需清理或归档。"; return 0; }
  if [[ -z "$ARCHIVE_DIR" ]]; then
    # 默认轻量化模式：不向外置硬盘复制全量副本，也不直接删除历史备份；
    # 超出 --keep-local 的旧本机副本移入废纸篓（$HOME/.Trash，--test-mode 移到 $PREVIOUS_DIR/.trash），
    # 保证可人工找回且本机不无限堆积；如需强制归档至外置硬盘可显式传入 --archive-dir。
    local trash_root target
    if (( TEST_MODE )); then trash_root="$PREVIOUS_DIR/.trash"; else trash_root="$HOME/.Trash"; fi
    mkdir -p "$trash_root" || { echo "旧备份归档：无法创建废纸篓目录，保留本机旧备份。" >&2; return 0; }
    while IFS= read -r item; do
      [[ -n "$item" ]] || continue
      target="$trash_root/proma-switch-backup-$(basename "$item")"
      if [[ -e "$target" ]]; then
        target="$trash_root/proma-switch-backup-$(basename "$item")-$(date +%Y%m%d-%H%M%S)-$$"
      fi
      if mv "$item" "$target"; then
        echo "旧备份归档：未开启外置归档，已将超额旧本机备份移入废纸篓（保留最新 ${KEEP_LOCAL} 份，可自行清空）：$target"
      else
        echo "旧备份归档：移入废纸篓失败，保留：$item" >&2
      fi
    done <<< "$old"
    return 0
  fi
  local vol
  vol="$(python3 -c 'import sys;p=sys.argv[1].split("/");print("/".join(p[:3]) if len(p)>2 and p[1]=="Volumes" else "")' "$ARCHIVE_DIR")"
  if [[ -n "$vol" && ! -d "$vol" ]]; then
    echo "旧备份归档：外置硬盘未挂载（${vol}）；本机保留 $(printf '%s\n' "$old" | wc -l | tr -d ' ') 份旧备份，下次安装或手动再归档。"; return 0
  fi
  mkdir -p "$ARCHIVE_DIR" || { echo "旧备份归档：无法创建 ${ARCHIVE_DIR}；本机保留旧备份。" >&2; return 0; }
  while IFS= read -r item; do
    [[ -n "$item" ]] || continue
    target="$ARCHIVE_DIR/$(basename "$item")"
    if [[ -e "$target" ]]; then
      echo "旧备份归档：目标已存在，跳过（本机保留）：$target" >&2; continue
    fi
    echo "旧备份归档：$item -> $target"
    if ! ditto "$item" "$target"; then
      echo "旧备份归档：复制失败，本机保留：$item" >&2; rm -rf "$target"; continue
    fi
    if python3 "$ROOT/scripts/personal/verify-backup.py" --preset proma-backup "$item" "$target" >/dev/null 2>&1; then
      rm -rf "$item" && echo "旧备份归档：校验通过，已删除本机副本：$(basename "$item")"
    else
      echo "旧备份归档：校验未通过，本机与归档副本均保留，请人工检查：$item / $target" >&2
    fi
  done <<< "$old"
}
archive_old_backups

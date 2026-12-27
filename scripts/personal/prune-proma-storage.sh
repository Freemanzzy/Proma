#!/usr/bin/env bash
set -Eeuo pipefail

# Proma 个人版一键存储体检与精简脚本（默认只读 --dry-run，加 --apply 才执行白名单清理）
# 绝不触碰：workspace-files/、agent-sessions/*.jsonl、memory/、shared-skills/、planning.db、channels/automations 配置、sdk-config/sessions/。

DATA_DIR="${PROMA_DATA_DIR:-$HOME/.proma}"
BACKUP_ROOT="${PROMA_BACKUP_ROOT:-$HOME/.proma-switch-backups}"
APPS_DIR="${PROMA_APPS_DIR:-/Applications}"
ARCHIVE_DIR="${PROMA_ARCHIVE_DIR:-}"
KEEP_LOCAL=2
KEEP_ARCHIVE=3
MIN_AGE_DAYS=7
APPLY=0

usage() {
  cat <<'EOF'
用法: prune-proma-storage.sh [--apply] [--data-dir DIR] [--backup-root DIR]
                             [--apps-dir DIR] [--archive-dir DIR] [--trash-dir DIR]
                             [--keep-local N] [--keep-archive N] [--min-age-days N]

默认只读预览（dry-run），打印可清理项与预计释放空间；传入 --apply 后按白名单安全处理：
1. 本机超额更新前备份（$BACKUP_ROOT/20*，默认留最新 2 份；超额部分移入废纸篓，不直接永久删除）
2. 遗留失败应用包（$APPS_DIR/Proma.failed-*.app，移入废纸篓）
3. 旧开发临时目录（$HOME/.proma-dev-fixture.prev-*、.proma-dev-preserved-*、.proma-dev-m0-rollback-*，移入废纸篓）
4. 会话工作台内的可再生缓存与确认为干净 Git worktree 的旧 wt-*（仅扫描 agent-workspaces/<ws>/<session-id>/，
   严格跳过 workspace-files/、memory/、skills/、.context/、attachments/、plan/，
   且只清理超过 --min-age-days 天的 node_modules/.venv/venv/.next/__pycache__，含 .git 且 status 干净的 wt-* 移入废纸篓）
5. 可选：传入 --archive-dir DIR 时，将外置盘超额旧 switch-backups（默认留最新 3 份）移入同卷废纸篓（不直接永久删除）
EOF
}

TRASH_DIR=""
while (($#)); do
  case "$1" in
    --apply) APPLY=1; shift;;
    --data-dir) DATA_DIR="$2"; shift 2;;
    --backup-root) BACKUP_ROOT="$2"; shift 2;;
    --apps-dir) APPS_DIR="$2"; shift 2;;
    --archive-dir) ARCHIVE_DIR="$2"; shift 2;;
    --trash-dir) TRASH_DIR="$2"; shift 2;;
    --keep-local) KEEP_LOCAL="$2"; shift 2;;
    --keep-archive) KEEP_ARCHIVE="$2"; shift 2;;
    --min-age-days) MIN_AGE_DAYS="$2"; shift 2;;
    -h|--help) usage; exit 0;;
    *) echo "未知参数: $1" >&2; usage >&2; exit 2;;
  esac
done

[[ "$KEEP_LOCAL" =~ ^[1-9][0-9]*$ ]] || { echo 'ERROR: --keep-local 必须是正整数' >&2; exit 2; }
[[ "$KEEP_ARCHIVE" =~ ^[1-9][0-9]*$ ]] || { echo 'ERROR: --keep-archive 必须是正整数' >&2; exit 2; }
[[ "$MIN_AGE_DAYS" =~ ^[0-9]+$ ]] || { echo 'ERROR: --min-age-days 必须是非负整数' >&2; exit 2; }

python3 - "$DATA_DIR" "$BACKUP_ROOT" "$APPS_DIR" "$ARCHIVE_DIR" "$TRASH_DIR" "$KEEP_LOCAL" "$KEEP_ARCHIVE" "$MIN_AGE_DAYS" "$APPLY" <<'PY'
from __future__ import annotations
import os, shutil, subprocess, sys, time
from pathlib import Path

data_dir = Path(os.path.expanduser(sys.argv[1])).resolve()
backup_root = Path(os.path.expanduser(sys.argv[2])).resolve()
apps_dir = Path(os.path.expanduser(sys.argv[3])).resolve()
archive_dir = Path(os.path.expanduser(sys.argv[4])).resolve() if sys.argv[4] else None
custom_trash_dir = Path(os.path.expanduser(sys.argv[5])).resolve() if sys.argv[5] else None
keep_local = int(sys.argv[6])
keep_archive = int(sys.argv[7])
min_age_days = int(sys.argv[8])
apply = sys.argv[9] == '1'

now = time.time()
min_age_sec = min_age_days * 86400
PROTECTED_WS_CHILDREN = {'workspace-files', 'memory', 'skills', 'scripts', '.context'}
PROTECTED_SESSION_SUBDIRS = {'attachments', 'plan', 'memory', 'skills'}
CACHE_DIR_NAMES = {'node_modules', '.venv', 'venv', '.next', '__pycache__'}
TRASH_KINDS = {'local-old-backup', 'archive-old-backup', 'failed-app-bundle', 'legacy-dev-dir', 'session-wt-worktree'}

def dir_size(p: Path) -> int:
    total = 0
    if p.is_symlink():
        return 0
    if p.is_file():
        try: return p.stat().st_size
        except OSError: return 0
    for base, _, files in os.walk(p, followlinks=False):
        for name in files:
            fp = os.path.join(base, name)
            try:
                if not os.path.islink(fp):
                    total += os.path.getsize(fp)
            except OSError:
                pass
    return total

def is_clean_git_worktree(p: Path) -> bool:
    """Only treat wt-* as removable if it is a verified Git worktree/repo with zero dirty changes."""
    if not (p / '.git').exists():
        return False
    try:
        env = {k: v for k, v in os.environ.items() if not k.startswith('GIT_CONFIG_')}
        r = subprocess.run(['git', '-C', str(p), 'status', '--porcelain'], capture_output=True, text=True, timeout=10, env=env)
        return r.returncode == 0 and not r.stdout.strip()
    except Exception:
        return False

def trash_root_for(kind: str, path: Path) -> Path:
    if custom_trash_dir is not None:
        return custom_trash_dir
    if kind == 'archive-old-backup' and archive_dir is not None:
        # Keep move same-volume with archive_dir so it stays atomic and fast.
        return archive_dir.parent / '.proma-prune-trash'
    return Path.home() / '.Trash'

def move_to_trash(kind: str, path: Path) -> Path:
    root = trash_root_for(kind, path)
    root.mkdir(parents=True, exist_ok=True)
    stamp = time.strftime('%Y%m%d-%H%M%S')
    target = root / f'proma-pruned-{kind}-{path.name}'
    if target.exists():
        target = root / f'proma-pruned-{kind}-{path.name}-{stamp}-{os.getpid()}'
    shutil.move(str(path), str(target))
    return target

candidates: list[tuple[str, Path]] = []

# 1. Local excess switch-backups (moved to Trash, never permanently deleted)
if backup_root.is_dir():
    local_backups = sorted((p for p in backup_root.iterdir() if p.is_dir() and not p.is_symlink() and p.name.startswith('20')), key=lambda p: p.name, reverse=True)
    for old in local_backups[keep_local:]:
        candidates.append(('local-old-backup', old))

# 2. Failed app bundles (moved to Trash)
if apps_dir.is_dir():
    for failed in sorted(apps_dir.glob('Proma.failed-*.app')):
        if failed.is_dir() and not failed.is_symlink():
            candidates.append(('failed-app-bundle', failed))

# 3. Legacy dev fixture directories (only when running against real $HOME/.proma)
home = Path.home().resolve()
if data_dir == (home / '.proma'):
    for pattern in ('.proma-dev-fixture.prev-*', '.proma-dev-preserved-*', '.proma-dev-m0-rollback-*'):
        for legacy in sorted(home.glob(pattern)):
            if legacy.is_dir() and not legacy.is_symlink():
                candidates.append(('legacy-dev-dir', legacy))

# 4. Session workbench caches & verified clean old wt-* worktrees (never touch workspace-files/ or protected subdirs)
ws_root = data_dir / 'agent-workspaces'
if ws_root.is_dir():
    for ws in sorted(ws_root.iterdir()):
        if not ws.is_dir() or ws.is_symlink():
            continue
        for sess in sorted(ws.iterdir()):
            if not sess.is_dir() or sess.is_symlink() or sess.name in PROTECTED_WS_CHILDREN:
                continue
            try:
                sess_age = now - sess.stat().st_mtime
            except OSError:
                continue
            if sess_age < min_age_sec:
                continue
            # 4a. Verified clean Git wt-* worktrees (never touch protected subdirs or non-git dirs)
            skipped_subtrees: set[Path] = {sess / name for name in PROTECTED_SESSION_SUBDIRS}
            for sub in sorted(sess.iterdir()):
                if not sub.is_dir() or sub.is_symlink() or sub.name in PROTECTED_SESSION_SUBDIRS:
                    continue
                if sub.name.startswith('wt-'):
                    # Always skip walking inside wt-* (if clean git -> trash whole dir; if unverified/dirty -> leave entire subtree untouched)
                    skipped_subtrees.add(sub)
                    try:
                        sub_age = now - sub.stat().st_mtime
                    except OSError:
                        continue
                    if sub_age >= min_age_sec and is_clean_git_worktree(sub):
                        candidates.append(('session-wt-worktree', sub))
            # 4b. Reproducible caches inside session workbenches (prune protected & wt-* subtrees at walk time; also verify cache dir's own mtime)
            for base, dirs, _ in os.walk(sess, followlinks=False):
                base_path = Path(base)
                if base_path in skipped_subtrees:
                    dirs[:] = []
                    continue
                for d in list(dirs):
                    target = base_path / d
                    if target in skipped_subtrees or target.is_symlink():
                        dirs.remove(d)
                        continue
                    if d in CACHE_DIR_NAMES:
                        try:
                            target_age = now - target.stat().st_mtime
                        except OSError:
                            target_age = 0
                        if target_age >= min_age_sec:
                            candidates.append((f'session-cache:{d}', target))
                        dirs.remove(d)

# 5. Optional archive directory excess switch-backups (moved to same-volume trash, never permanently deleted)
if archive_dir is not None and archive_dir.is_dir():
    archived = sorted((p for p in archive_dir.iterdir() if p.is_dir() and not p.is_symlink() and p.name.startswith('20')), key=lambda p: p.name, reverse=True)
    for old in archived[keep_archive:]:
        candidates.append(('archive-old-backup', old))

total_bytes = 0
mode_label = 'APPLY' if apply else 'DRY-RUN'
print(f'[{mode_label}] 扫描完成：发现 {len(candidates)} 项可清理目录')
for kind, path in candidates:
    sz = dir_size(path)
    total_bytes += sz
    action = 'trash' if kind in TRASH_KINDS else 'remove-cache'
    print(f'  {sz / (1024 * 1024):8.1f} MB | {kind:22s} | {action:12s} | {path}')
    if apply:
        if kind in TRASH_KINDS:
            moved = move_to_trash(kind, path)
            print(f'    -> moved to trash: {moved}')
        else:
            shutil.rmtree(path)

print(f'[{mode_label}] 合计：{"已处理" if apply else "预计可释放"} {total_bytes / (1024 ** 3):.2f} GiB（{len(candidates)} 项）')
if not apply and candidates:
    print('提示：以上为只读预览，确认无误后追加 --apply 执行清理（备份与旧应用均移入废纸篓，可自行清空）。')
PY

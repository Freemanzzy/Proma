#!/usr/bin/env python3
"""Compare a Proma data directory with a directory or zip backup."""
from __future__ import annotations
import argparse
import fnmatch
import hashlib
import os
from pathlib import Path, PurePosixPath
import stat
import sys
import zipfile

CHUNK = 1024 * 1024
PROMA_BACKUP_EXCLUDES = ('.DS_Store', '*.lock', '__MACOSX')
CORE_VERIFY_TOP_DIRS = {'web-remote', 'shared-skills', 'shared-skills-inactive', 'personal-workspace-routing', 'channels', 'automations', 'bridges', 'feishu', 'wechat', 'default-skills'}
CORE_VERIFY_TOP_FILES_GLOBS = ('*.json', '*.json.bak', 'GLOBAL_AGENTS.md', 'planning.db', 'planning.db-wal', 'planning.db-shm')
CORE_VERIFY_WORKSPACE_SUBDIRS = {'memory', 'skills', '.context'}
CORE_VERIFY_SKIP_DIRS = {'node_modules', '.venv', 'venv', '.next', '__pycache__', '.git'}

def digest_stream(handle):
    digest = hashlib.sha256(); size = 0
    while True:
        block = handle.read(CHUNK)
        if not block: break
        size += len(block); digest.update(block)
    return size, digest.hexdigest()

def excluded(name: str, rules: list[str], presets: list[str]) -> bool:
    parts = PurePosixPath(name).parts
    if 'proma-backup' in presets:
        basename = parts[-1] if parts else name
        if basename == '.DS_Store' or basename.endswith('.lock') or '__MACOSX' in parts:
            return True
    return any(fnmatch.fnmatchcase(name, rule) or PurePosixPath(name).match(rule) for rule in rules)

def in_core_scope(rel: str, is_dir: bool) -> bool:
    """Fast verification scope: Proma core state (configs, SQLite DB, workspace memory/skills/context,
    web-remote, shared-skills). Skips bulky session workbenches, sdk-config, and build caches."""
    parts = PurePosixPath(rel).parts
    if not parts:
        return True
    if any(part in CORE_VERIFY_SKIP_DIRS for part in parts):
        return False
    top = parts[0]
    if len(parts) == 1:
        if is_dir:
            return top in CORE_VERIFY_TOP_DIRS or top == 'agent-workspaces'
        return any(fnmatch.fnmatchcase(top, pat) for pat in CORE_VERIFY_TOP_FILES_GLOBS)
    if top in CORE_VERIFY_TOP_DIRS:
        return True
    if top == 'agent-workspaces':
        if len(parts) == 2:
            # Workspace directory itself or workspace-level config files (e.g. mcp.json, AGENTS.md)
            return True
        # Depth >= 3: only verify workspace-level memory/skills/.context or top-level workspace config files
        third = parts[2]
        if len(parts) == 3 and not is_dir:
            return True
        return third in CORE_VERIFY_WORKSPACE_SUBDIRS
    return False

def source_entries(root: Path, rules: list[str], presets: list[str], core_only: bool = False):
    result = {}
    seen = 0
    for base, dirs, files in os.walk(root, followlinks=False):
        base_path = Path(base)
        kept_dirs = []
        for d in sorted(dirs):
            rel_d = (base_path / d).relative_to(root).as_posix()
            if excluded(rel_d, rules, presets):
                continue
            if core_only and not in_core_scope(rel_d, is_dir=True):
                continue
            kept_dirs.append(d)
        dirs[:] = kept_dirs
        for name in sorted(dirs + files):
            path = base_path / name
            rel = path.relative_to(root).as_posix()
            if excluded(rel, rules, presets): continue
            try: st = path.lstat()
            except OSError as exc:
                result[rel] = ('error', str(exc)); continue
            is_dir = stat.S_ISDIR(st.st_mode)
            if core_only and not in_core_scope(rel, is_dir=is_dir):
                continue
            seen += 1
            if seen % 1000 == 0: print(f'进度: 已校验 {seen} 条目（{root.name}）', file=sys.stderr)
            mode = stat.S_IMODE(st.st_mode)
            if stat.S_ISLNK(st.st_mode):
                result[rel] = ('link', os.readlink(path))
            elif stat.S_ISREG(st.st_mode):
                with path.open('rb') as f: size, sha = digest_stream(f)
                result[rel] = ('file', size, sha, mode)
            elif is_dir:
                result[rel] = ('dir', mode)
    if seen and seen % 1000 != 0: print(f'进度: 已校验 {seen} 条目（{root.name}）', file=sys.stderr)
    return result

def restore_filename(info: zipfile.ZipInfo) -> str:
    """macOS `zip` writes non-ASCII names as raw UTF-8 bytes without setting the
    0x800 (UTF-8) flag, so Python decodes them as cp437 and mangles them. Undo
    that mangling for display/comparison; leave info.orig_filename untouched
    since archive.open() needs it to match the local file header."""
    if info.flag_bits & 0x800: return info.filename
    try: return info.filename.encode('cp437').decode('utf-8')
    except (UnicodeEncodeError, UnicodeDecodeError): return info.filename

def zip_entries(path: Path, rules: list[str], presets: list[str]):
    result = {}
    with zipfile.ZipFile(path) as archive:
        infos = archive.infolist()
        total = len(infos)
        for i, info in enumerate(infos, 1):
            name = restore_filename(info)
            rel = name.rstrip('/')
            if not rel or excluded(rel, rules, presets): continue
            mode = (info.external_attr >> 16) & 0o7777
            kind = stat.S_IFMT(info.external_attr >> 16)
            if info.is_dir() or name.endswith('/'):
                result[rel] = ('dir', mode)
            elif kind == stat.S_IFLNK:
                with archive.open(info) as f: target = f.read().decode('utf-8', errors='surrogateescape')
                result[rel] = ('link', target)
            else:
                with archive.open(info) as f: size, sha = digest_stream(f)
                result[rel] = ('file', size, sha, mode)
            if i % 1000 == 0 or i == total: print(f'进度: {i}/{total} 条目', file=sys.stderr)
    return result

def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('src', type=Path)
    p.add_argument('backup', type=Path)
    p.add_argument('--exclude', action='append', default=[], help='glob pattern to exclude (repeatable)')
    p.add_argument('--preset', action='append', choices=['proma-backup'], default=[], help='inherit a backup tool exclusion preset (repeatable)')
    p.add_argument('--core-only', action='store_true', help='only verify Proma core state (configs, SQLite DB, memory, skills, web-remote) for fast app-only updates')
    args = p.parse_args()
    src = args.src.expanduser().resolve(); backup = args.backup.expanduser().resolve()
    if not src.is_dir(): p.error(f'SRC is not a directory: {src}')
    if not backup.exists(): p.error(f'BACKUP does not exist: {backup}')
    if args.core_only and zipfile.is_zipfile(backup):
        p.error('--core-only only applies to directory backups')
    expected = source_entries(src, args.exclude, args.preset, core_only=args.core_only)
    actual = zip_entries(backup, args.exclude, args.preset) if zipfile.is_zipfile(backup) else source_entries(backup, args.exclude, args.preset, core_only=args.core_only)
    missing = sorted(expected.keys() - actual.keys()); extra = sorted(actual.keys() - expected.keys())
    mismatches = []
    for name in sorted(expected.keys() & actual.keys()):
        if expected[name] != actual[name]: mismatches.append((name, expected[name], actual[name]))
    print(f'source_entries={len(expected)} backup_entries={len(actual)} missing={len(missing)} extra={len(extra)} mismatched={len(mismatches)}')
    for name in missing[:100]: print(f'MISSING {name}')
    for name in extra[:100]: print(f'EXTRA {name}')
    for name, left, right in mismatches[:100]: print(f'DIFF {name}\n  SRC: {left}\n  BACKUP: {right}')
    if len(missing) + len(extra) + len(mismatches) > 100: print('DIFF OUTPUT TRUNCATED at 100 items')
    if missing or extra or mismatches:
        return 1
    print('BACKUP VERIFY PASS')
    return 0
if __name__ == '__main__': raise SystemExit(main())

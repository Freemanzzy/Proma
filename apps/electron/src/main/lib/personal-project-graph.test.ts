import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ProjectGraphBlueprint } from '../../types/personal-control-plane'
import {
  MAX_PROJECT_GRAPH_BYTES,
  PROJECT_GRAPH_RELATIVE_PATH,
  loadPersonalProjectGraph,
  readPersonalT3WatchSnapshot,
  validateProjectGraphBlueprint,
  type GithubCacheEntry,
} from './personal-project-graph'

const tempDirs: string[] = []

function makeTempDir(prefix = 'proma-pg-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeBlueprint(overrides?: Partial<ProjectGraphBlueprint>): ProjectGraphBlueprint {
  return {
    version: 1,
    project: {
      slug: 'rockmount',
      name: 'RockMount',
      snapshotAt: '2027-01-02',
      repos: [{ id: 'core', github: 'acme/rockmount-core', role: 'main' }],
    },
    stages: [{ id: 's1', title: '基础建设' }],
    nodes: [
      {
        id: 'n1',
        band: 'foundation',
        stage: 's1',
        kind: 'milestone',
        title: '控制面基础',
        status: 'in-progress',
        summary: '搭建只读进度图',
        githubRepoId: 'core',
        issues: [12],
        openItems: [{ label: 'Design', url: 'https://github.com/acme/rockmount-core/issues/12' }],
      },
      {
        id: 'n2',
        band: 'pipeline',
        stage: 's1',
        title: '上线验收',
        status: 'waiting-me',
        summary: '等待最终确认',
      },
    ],
    edges: [{ from: 'n1', to: 'n2', type: 'blocks', label: '前置' }],
    goalShifts: [{ date: '2027-01-01', node: 'n1', tag: 'scope', title: '拆分为 Batch 1', reason: '控制风险' }],
    ...overrides,
  }
}

function writeGraph(workspacesDir: string, slug: string, content: string): string {
  const filePath = join(workspacesDir, slug, PROJECT_GRAPH_RELATIVE_PATH)
  mkdirSync(join(filePath, '..'), { recursive: true })
  writeFileSync(filePath, content, 'utf-8')
  return filePath
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('validateProjectGraphBlueprint', () => {
  test('accepts a valid blueprint and strips unknown fields', () => {
    const bp = makeBlueprint() as ProjectGraphBlueprint & { extra: string }
    bp.extra = 'ignore-me'
    const result = validateProjectGraphBlueprint(bp)
    expect(result).not.toBeNull()
    expect(result?.project.slug).toBe('rockmount')
    expect((result as unknown as { extra?: string }).extra).toBeUndefined()
  })

  test('rejects invalid version, duplicate ids, bad status/band, dangling edges, bad repo, and unsafe urls', () => {
    expect(validateProjectGraphBlueprint({ ...makeBlueprint(), version: 2 })).toBeNull()

    const dupNodes = makeBlueprint()
    dupNodes.nodes.push({ ...dupNodes.nodes[0]! })
    expect(validateProjectGraphBlueprint(dupNodes)).toBeNull()

    const badStatus = makeBlueprint()
    badStatus.nodes[0] = { ...badStatus.nodes[0]!, status: 'unknown' as never }
    expect(validateProjectGraphBlueprint(badStatus)).toBeNull()

    const badBand = makeBlueprint()
    badBand.nodes[0] = { ...badBand.nodes[0]!, band: 'other' as never }
    expect(validateProjectGraphBlueprint(badBand)).toBeNull()

    const danglingEdge = makeBlueprint()
    danglingEdge.edges = [{ from: 'n1', to: 'missing', type: 'depends' }]
    expect(validateProjectGraphBlueprint(danglingEdge)).toBeNull()

    for (const badRepo of ['acme', 'acme/repo/extra', '../evil', '-flag/repo', 'owner/..', 'bad repo/name']) {
      const bp = makeBlueprint()
      bp.project.repos = [{ id: 'core', github: badRepo }]
      expect(validateProjectGraphBlueprint(bp)).toBeNull()
    }

    const badUrl = makeBlueprint()
    badUrl.nodes[0] = {
      ...badUrl.nodes[0]!,
      openItems: [{ label: 'xss', url: 'javascript:alert(1)' }],
    }
    expect(validateProjectGraphBlueprint(badUrl)).toBeNull()
  })
})

describe('loadPersonalProjectGraph', () => {
  test('returns exists: false when blueprint file is missing', async () => {
    const configDir = makeTempDir('proma-pg-cfg-')
    const workspacesDir = join(configDir, 'agent-workspaces')
    mkdirSync(join(workspacesDir, 'empty-ws'), { recursive: true })

    const res = await loadPersonalProjectGraph({ workspaceSlug: 'empty-ws' }, { configDir, workspacesDir })
    expect(res).toEqual({ exists: false, workspaceSlug: 'empty-ws' })
  })

  test('rejects invalid slugs, oversized files, invalid json, and symlinks escaping workspace', async () => {
    const configDir = makeTempDir('proma-pg-cfg-')
    const workspacesDir = join(configDir, 'agent-workspaces')
    const outsideDir = makeTempDir('proma-pg-outside-')

    const badSlug = await loadPersonalProjectGraph({ workspaceSlug: '../escape' }, { configDir, workspacesDir })
    expect(badSlug.error).toBeDefined()

    // 超大文件
    writeGraph(workspacesDir, 'big-ws', ' '.repeat(MAX_PROJECT_GRAPH_BYTES + 1))
    const bigRes = await loadPersonalProjectGraph({ workspaceSlug: 'big-ws' }, { configDir, workspacesDir })
    expect(bigRes.exists).toBe(true)
    expect(bigRes.error).toContain('上限')

    // 损坏 JSON
    writeGraph(workspacesDir, 'bad-json', '{oops')
    const badJsonRes = await loadPersonalProjectGraph({ workspaceSlug: 'bad-json' }, { configDir, workspacesDir })
    expect(badJsonRes.exists).toBe(true)
    expect(badJsonRes.error).toContain('JSON')

    // 符号链接越界
    const outsideFile = join(outsideDir, 'secret-graph.json')
    writeFileSync(outsideFile, JSON.stringify(makeBlueprint()), 'utf-8')
    const symWsContextDir = join(workspacesDir, 'sym-ws', 'workspace-files', '.context')
    mkdirSync(symWsContextDir, { recursive: true })
    symlinkSync(outsideFile, join(symWsContextDir, 'project-graph.json'))

    const symRes = await loadPersonalProjectGraph({ workspaceSlug: 'sym-ws' }, { configDir, workspacesDir })
    expect(symRes.exists).toBe(true)
    expect(symRes.error).toContain('越界')
    expect(symRes.blueprint).toBeUndefined()
  })

  test('overlays GitHub items with 5-minute cache, refreshRemote bypass, and graceful error degradation', async () => {
    const configDir = makeTempDir('proma-pg-cfg-')
    const workspacesDir = join(configDir, 'agent-workspaces')
    writeGraph(workspacesDir, 'rockmount', JSON.stringify(makeBlueprint()))

    let nowMs = 1_000_000
    let callCount = 0
    const cache = new Map<string, GithubCacheEntry>()
    const seenArgs: string[][] = []

    const execGh = async (args: string[]) => {
      callCount++
      seenArgs.push(args)
      const kind = args[2]
      if (kind === 'issue') {
        return {
          stdout: JSON.stringify([
            { number: 12, title: 'Fix graph', state: 'OPEN', url: 'https://github.com/acme/rockmount-core/issues/12', updatedAt: '2027-01-02T01:00:00Z' },
          ]),
          stderr: '',
        }
      }
      return {
        stdout: JSON.stringify([
          { number: 34, title: 'Add hub', state: 'OPEN', url: 'https://github.com/acme/rockmount-core/pull/34', updatedAt: '2027-01-02T02:00:00Z' },
        ]),
        stderr: '',
      }
    }

    const first = await loadPersonalProjectGraph(
      { workspaceSlug: 'rockmount' },
      { configDir, workspacesDir, execGh, now: () => nowMs, cache },
    )
    expect(first.exists).toBe(true)
    expect(first.remoteError).toBeUndefined()
    expect(first.githubItems?.['acme/rockmount-core#12']?.kind).toBe('issue')
    expect(first.githubItems?.['acme/rockmount-core#34']?.kind).toBe('pr')
    expect(callCount).toBe(2)
    expect(seenArgs[0]).toEqual([
      '--repo',
      'acme/rockmount-core',
      'issue',
      'list',
      '--state',
      'open',
      '--limit',
      '40',
      '--json',
      'number,title,state,url,updatedAt',
    ])

    // 缓存命中（+60s）
    nowMs += 60_000
    const second = await loadPersonalProjectGraph(
      { workspaceSlug: 'rockmount' },
      { configDir, workspacesDir, execGh, now: () => nowMs, cache },
    )
    expect(second.githubItems?.['acme/rockmount-core#12']?.title).toBe('Fix graph')
    expect(callCount).toBe(2)

    // refreshRemote 跳过缓存且失败时静默降级保留蓝图
    const failingRes = await loadPersonalProjectGraph(
      { workspaceSlug: 'rockmount', refreshRemote: true },
      {
        configDir,
        workspacesDir,
        execGh: async () => {
          throw new Error('gh not found')
        },
        now: () => nowMs,
        cache,
      },
    )
    expect(failingRes.exists).toBe(true)
    expect(failingRes.blueprint?.project.name).toBe('RockMount')
    expect(failingRes.remoteError).toContain('gh not found')
  })

  test('treats disabled GitHub Issues as empty result without remoteError while preserving PRs', async () => {
    const configDir = makeTempDir('proma-pg-cfg-')
    const workspacesDir = join(configDir, 'agent-workspaces')
    writeGraph(workspacesDir, 'proma-personal', JSON.stringify(makeBlueprint()))

    let callCount = 0
    const cache = new Map()
    const res = await loadPersonalProjectGraph(
      { workspaceSlug: 'proma-personal' },
      {
        configDir,
        workspacesDir,
        execGh: async (args) => {
          callCount += 1
          if (args.includes('issue')) {
            const err = new Error('Command failed: gh issue list')
            throw Object.assign(err, {
              stderr: "the 'acme/rockmount-core' repository has disabled issues\n",
            })
          }
          return {
            stdout: JSON.stringify([
              {
                number: 42,
                title: 'feat: keep PR overlay working',
                state: 'OPEN',
                url: 'https://github.com/acme/rockmount-core/pull/42',
                updatedAt: '2027-01-02T07:00:00Z',
              },
            ]),
            stderr: '',
          }
        },
        now: () => 1_700_000_000_000,
        cache,
      },
    )

    expect(callCount).toBe(2)
    expect(res.remoteError).toBeUndefined()
    expect(res.githubItems?.['acme/rockmount-core#42']?.kind).toBe('pr')
    expect(res.githubItems?.['acme/rockmount-core#42']?.title).toBe('feat: keep PR overlay working')

    // TTL 内应命中缓存，不重复调用 gh
    const cachedRes = await loadPersonalProjectGraph(
      { workspaceSlug: 'proma-personal' },
      {
        configDir,
        workspacesDir,
        execGh: async () => {
          throw new Error('should not be called when cached')
        },
        now: () => 1_700_000_010_000,
        cache,
      },
    )
    expect(cachedRes.remoteError).toBeUndefined()
    expect(cachedRes.githubItems?.['acme/rockmount-core#42']?.number).toBe(42)
  })

  test('does not ignore disabled-issues text when kind is pr', async () => {
    const configDir = makeTempDir('proma-pg-cfg-')
    const workspacesDir = join(configDir, 'agent-workspaces')
    writeGraph(workspacesDir, 'proma-personal', JSON.stringify(makeBlueprint()))

    const res = await loadPersonalProjectGraph(
      { workspaceSlug: 'proma-personal' },
      {
        configDir,
        workspacesDir,
        execGh: async (args) => {
          if (args.includes('pr')) {
            const err = new Error('unexpected pr error')
            throw Object.assign(err, {
              stderr: "the 'acme/rockmount-core' repository has disabled issues",
            })
          }
          return { stdout: '[]', stderr: '' }
        },
        cache: new Map(),
      },
    )

    expect(res.remoteError).toContain('unexpected pr error')
  })

  test('reads personal-t3-watches.json snapshot safely and attaches to graph response', async () => {
    const configDir = makeTempDir('proma-pg-cfg-')
    const workspacesDir = join(configDir, 'agent-workspaces')
    writeGraph(workspacesDir, 'rockmount', JSON.stringify(makeBlueprint()))

    // 缺失文件 -> 空
    expect(readPersonalT3WatchSnapshot(configDir).watches).toEqual([])

    // 损坏文件 -> 不崩溃返回空
    const watchPath = join(configDir, 'personal-t3-watches.json')
    writeFileSync(watchPath, '{bad', 'utf-8')
    expect(readPersonalT3WatchSnapshot(configDir).watches).toEqual([])

    // 合法文件
    writeFileSync(
      watchPath,
      JSON.stringify({
        version: 1,
        watches: [
          {
            sessionId: 'parent-1',
            threadId: 'thread-abc',
            note: '修复 CI',
            addedAt: 1700000000000,
            pending: true,
            pendingQuestionRequestIds: ['q1'],
          },
        ],
        notices: [
          {
            id: 'notice-1',
            sessionId: 'parent-1',
            threadId: 'thread-abc',
            kind: 'pending',
            thread: {
              threadId: 'thread-abc',
              title: 'CI 修复线程',
              status: 'running',
              activeRunId: 'run-1',
              runCount: 2,
              pendingRequestCount: 1,
              archived: false,
              branch: 'feat/ci',
            },
          },
        ],
      }),
      'utf-8',
    )

    const snapshot = readPersonalT3WatchSnapshot(configDir)
    expect(snapshot.watches.length).toBe(1)
    expect(snapshot.watches[0]?.title).toBe('CI 修复线程')
    expect(snapshot.watches[0]?.status).toBe('running')
    expect(snapshot.watches[0]?.branch).toBe('feat/ci')

    const graphRes = await loadPersonalProjectGraph(
      { workspaceSlug: 'rockmount' },
      {
        configDir,
        workspacesDir,
        execGh: async () => ({ stdout: '[]', stderr: '' }),
        cache: new Map(),
      },
    )
    expect(graphRes.t3Watches?.length).toBe(1)
    expect(graphRes.t3Watches?.[0]?.threadId).toBe('thread-abc')
  })
})

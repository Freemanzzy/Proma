import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readWorkspaceMemoryFile, type RoutingReadRoots, type RoutingWorkspace } from './personal-workspace-routing'

const folders: string[] = []
afterEach(() => { for (const path of folders.splice(0)) rmSync(path, { recursive: true, force: true }) })
function contextIndex(root: string, text = 'Allowed index') {
  mkdirSync(join(root, '.context'), { recursive: true })
  writeFileSync(join(root, '.context', 'INDEX.md'), text)
  return root
}
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'proma-routing-roots-')))
  folders.push(root)
  const workspacesRoot = join(root, 'agent-workspaces')
  const workspaces: RoutingWorkspace[] = [
    { id: 'source', slug: 'source', name: 'Source' },
    { id: 'target', slug: 'target', name: 'Target' },
    { id: 'client', slug: 'client', name: 'Client', externalAccess: 'confined' },
    { id: 'future', slug: 'future', name: 'Future', externalAccess: 'unknown-mode' },
    { id: 'peer', slug: 'peer', name: 'Peer' },
  ]
  for (const workspace of workspaces) {
    const dir = join(workspacesRoot, workspace.slug)
    mkdirSync(join(dir, 'memory'), { recursive: true })
    writeFileSync(join(dir, 'memory', 'MEMORY.md'), workspace.id === 'target' ? 'Allowed memory' : 'PRIVATE')
    contextIndex(join(dir, 'workspace-files'), workspace.id === 'target' ? 'Managed index' : 'PRIVATE')
  }
  const roots: RoutingReadRoots = { workspace: join(workspacesRoot, 'target'), workspacesRoot, currentWorkspaceId: 'source', workspaces }
  return { root, roots, target: workspaces[1]!, client: workspaces[2]!, future: workspaces[3]! }
}
async function rejected(roots: RoutingReadRoots, file = 'context-index') {
  const error = await readWorkspaceMemoryFile(roots, file).then(() => null, error => error as Error)
  expect(error).toBeInstanceOf(Error)
  expect(error!.message).not.toContain(roots.workspacesRoot)
  expect(error!.message).not.toContain('PRIVATE')
  expect(error!.message).not.toContain('ENOENT')
  return error!.message
}

describe('project root authorization (P1 regression)', () => {
  for (const mode of ['confined', 'future-mode']) test(`directory protection includes a 129-character slug with ${mode} access`, async () => {
    const { roots, target } = fixture()
    const slug = 'x'.repeat(129)
    roots.workspaces.push({ id: 'long-slug', slug, name: 'Long slug', externalAccess: mode })
    target.projectRootPath = contextIndex(join(roots.workspacesRoot, slug, 'workspace-files'), 'PRIVATE')
    expect(await rejected(roots)).toContain('受限')
  })
  test('malformed index slugs fail closed instead of being skipped or normalized', async () => {
    const { root, roots, target } = fixture()
    target.projectRootPath = contextIndex(join(root, 'ordinary-project'), 'Local index')
    for (const slug of ['../outside', 'nested/slug', '', 'contains space']) {
      const index = [...roots.workspaces, { id: 'malformed', slug, name: 'Bad index', externalAccess: 'confined' }]
      const message = await rejected({ ...roots, workspaces: index })
      expect(message).toContain('索引格式无效')
      expect(message).not.toContain('outside')
    }
  })
  test('managed project root pointing at confined project is refused before trusting its realpath', async () => {
    const { roots } = fixture()
    rmSync(join(roots.workspace, 'workspace-files'), { recursive: true })
    symlinkSync(join(roots.workspacesRoot, 'client', 'workspace-files'), join(roots.workspace, 'workspace-files'))
    expect(await rejected(roots)).toContain('托管项目根必须是真实目录')
    expect(await readWorkspaceMemoryFile(roots)).toBe('Allowed memory')
  })
  test('malformed null project setting cannot bypass managed-root validation', async () => {
    const { root, roots, target } = fixture()
    const local = contextIndex(join(root, 'ordinary-local'))
    rmSync(join(roots.workspace, 'workspace-files'), { recursive: true })
    symlinkSync(local, join(roots.workspace, 'workspace-files'))
    target.projectRootPath = null as any
    expect(await rejected(roots)).toContain('受限')
  })
  test('managed project root must be a directory, not a regular file', async () => {
    const { roots } = fixture()
    rmSync(join(roots.workspace, 'workspace-files'), { recursive: true })
    writeFileSync(join(roots.workspace, 'workspace-files'), 'not a directory')
    expect(await rejected(roots)).toContain('托管项目根必须是真实目录')
  })
  for (const slug of ['client', 'future']) test(`local project resolving into ${slug} workspace directory is denied`, async () => {
    const { root, roots, target } = fixture()
    const privateProject = contextIndex(join(roots.workspacesRoot, slug, 'private-project'), 'PRIVATE')
    const alias = join(root, 'local-alias')
    symlinkSync(privateProject, alias)
    target.projectRootPath = alias
    expect(await rejected(roots)).toContain('受限')
    expect(await readWorkspaceMemoryFile(roots)).toBe('Allowed memory')
  })
  for (const slug of ['client', 'future']) test(`local project at/under ${slug} external project realpath is denied`, async () => {
    const { root, roots, target } = fixture()
    const restricted = contextIndex(join(root, 'external-client'), 'PRIVATE')
    const alias = join(root, 'client-project-alias')
    symlinkSync(restricted, alias)
    roots.workspaces.find(w => w.slug === slug)!.projectRootPath = alias
    for (const project of [restricted, contextIndex(join(restricted, 'subproject'), 'PRIVATE')]) {
      target.projectRootPath = project
      expect(await rejected(roots)).toContain('受限')
    }
  })
  for (const name of ['memory', 'session-workbench', 'config']) test(`local project cannot reinterpret another ordinary workspace's ${name} as Context`, async () => {
    const { roots, target } = fixture()
    target.projectRootPath = contextIndex(join(roots.workspacesRoot, 'peer', name), 'PRIVATE')
    expect(await rejected(roots)).toContain('私有目录')
  })
  test('the target workspace private memory is also not a project root', async () => {
    const { roots, target } = fixture()
    target.projectRootPath = contextIndex(join(roots.workspace, 'memory'), 'PRIVATE')
    expect(await rejected(roots)).toContain('私有目录')
  })
  test('ordinary external local root and its configured symlink are allowed', async () => {
    const { root, roots, target } = fixture()
    const local = contextIndex(join(root, 'ordinary-local'), 'Local index')
    target.projectRootPath = local
    expect(await readWorkspaceMemoryFile(roots, 'context-index')).toBe('Local index')
    const alias = join(root, 'ordinary-local-alias'); symlinkSync(local, alias)
    target.projectRootPath = alias
    expect(await readWorkspaceMemoryFile(roots, 'context-index')).toBe('Local index')
  })
  test('a similarly-prefixed local sibling is not mistaken for a confined project', async () => {
    const { root, roots, target, client } = fixture()
    client.projectRootPath = contextIndex(join(root, 'client-root'), 'PRIVATE')
    target.projectRootPath = contextIndex(join(root, 'client-root-public'), 'Public sibling')
    expect(await readWorkspaceMemoryFile(roots, 'context-index')).toBe('Public sibling')
  })
  test('another ordinary workspace managed project is allowed, unlike private siblings', async () => {
    const { roots, target } = fixture()
    target.projectRootPath = contextIndex(join(roots.workspacesRoot, 'peer', 'workspace-files', 'subproject'), 'Shared project')
    expect(await readWorkspaceMemoryFile(roots, 'context-index')).toBe('Shared project')
  })
  test('current workspace private root adds no cross-workspace authority', async () => {
    const { roots, target } = fixture()
    target.projectRootPath = contextIndex(join(roots.workspacesRoot, 'source', 'memory'), 'Current workspace')
    expect(await readWorkspaceMemoryFile(roots, 'context-index')).toBe('Current workspace')
  })
  test('confined workspace directory realpath remains protected when the directory is itself a symlink', async () => {
    const { root, roots, target } = fixture()
    const actual = contextIndex(join(root, 'redirected-client'), 'PRIVATE')
    const client = join(roots.workspacesRoot, 'client')
    rmSync(client, { recursive: true }); symlinkSync(actual, client)
    target.projectRootPath = actual
    expect(await rejected(roots)).toContain('受限')
  })
  test('final Context file cannot follow an in-parent symlink into a registered confined project', async () => {
    const { root, roots, target, client } = fixture()
    const local = join(root, 'normal-local')
    const nested = join(local, '.context', 'restricted')
    mkdirSync(nested, { recursive: true }); writeFileSync(join(nested, 'private.md'), 'PRIVATE')
    client.projectRootPath = nested
    target.projectRootPath = local
    symlinkSync(join(nested, 'private.md'), join(local, '.context', 'INDEX.md'))
    expect(await rejected(roots)).toContain('受限')
  })
  for (const name of ['memory', 'session-workbench']) test(`a private ${name} symlink cannot be reclassified by an independent local alias`, async () => {
    const { root, roots, target } = fixture()
    const actual = contextIndex(join(root, 'private-contents'), 'PRIVATE')
    const privateDir = join(roots.workspacesRoot, 'peer', name)
    rmSync(privateDir, { recursive: true, force: true }); symlinkSync(actual, privateDir)
    const independentAlias = join(root, 'apparently-local'); symlinkSync(actual, independentAlias)
    target.projectRootPath = independentAlias
    expect(await rejected(roots)).toContain('私有目录')
  })
  test('a confined managed project alias stays restricted for separately configured local roots', async () => {
    const { root, roots, target } = fixture()
    const actual = contextIndex(join(root, 'confined-actual-project'), 'PRIVATE')
    const project = join(roots.workspacesRoot, 'client', 'workspace-files')
    rmSync(project, { recursive: true }); symlinkSync(actual, project)
    target.projectRootPath = actual
    expect(await rejected(roots)).toContain('受限')
  })
  test('filesystem failure messages do not expose configured local paths', async () => {
    const { root, roots, target } = fixture()
    target.projectRootPath = join(root, 'missing-sensitive-path')
    const message = await rejected(roots)
    expect(message).not.toContain(root)
    expect(message).not.toContain('missing-sensitive-path')
  })
})

describe('workspace and memory root lstat regressions', () => {
  test('a symlink workspace directory is refused for memory reads', async () => {
    const { roots } = fixture()
    const alias = join(roots.workspacesRoot, 'alias'); symlinkSync(roots.workspace, alias)
    expect(await rejected({ ...roots, workspace: alias }, 'MEMORY.md')).toContain('根目录不能是符号链接')
  })
  test('a symlink memory directory is refused even when its destination is inside the same workspace', async () => {
    const { roots } = fixture()
    const realMemory = join(roots.workspace, 'other-memory')
    mkdirSync(realMemory); writeFileSync(join(realMemory, 'MEMORY.md'), 'PRIVATE')
    rmSync(join(roots.workspace, 'memory'), { recursive: true })
    symlinkSync(realMemory, join(roots.workspace, 'memory'))
    expect(await rejected(roots, 'MEMORY.md')).toContain('目录越界')
  })
})

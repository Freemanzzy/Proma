import { afterEach, expect, test } from 'bun:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { provisionT3ConnectionIfSafe } from './personal-t3-stop-sync-service'

const cleanup: string[] = []
afterEach(async () => { for (const path of cleanup.splice(0)) await rm(path, { recursive: true, force: true }) })
async function fixture(content?: string) {
  const dir = await mkdtemp(join(tmpdir(), 'proma-t3-provision-')); cleanup.push(dir)
  const path = join(dir, 'mcp.json')
  if (content !== undefined) await writeFile(path, content)
  let created = 0
  const warnings: string[] = []
  return { path, warnings, created: () => created, run: () => provisionT3ConnectionIfSafe(path, 't3', async () => { created++ }, s => warnings.push(s)) }
}
for (const entry of [null, 'damaged', 1, false, []]) test(`raw damaged entry ${JSON.stringify(entry)} preserves exact file and never calls normalizing writer`, async () => {
  const raw = JSON.stringify({ servers: { custom: entry } }, null, 2)
  const h = await fixture(raw); await h.run()
  expect(h.created()).toBe(0); expect(h.warnings).toHaveLength(1); expect(await readFile(h.path, 'utf8')).toBe(raw)
})
for (const entry of [null, 'damaged', { type: 'http', enabled: false }]) test(`same-name t3 ${JSON.stringify(entry)} blocks provisioning irrespective of shape`, async () => {
  const raw = JSON.stringify({ servers: { t3: entry } })
  const h = await fixture(raw); await h.run()
  expect(h.created()).toBe(0); expect(h.warnings[0]).toContain('同名'); expect(await readFile(h.path, 'utf8')).toBe(raw)
})
test('unparseable JSON and invalid root/servers emit WARN and preserve bytes', async () => {
  for (const raw of ['broken', 'null', '[]', '{"servers":null}', '{"servers":[]}']) {
    const h = await fixture(raw); await h.run(); expect(h.created()).toBe(0); expect(h.warnings).toHaveLength(1); expect(await readFile(h.path, 'utf8')).toBe(raw)
  }
})
test('normal raw entries, empty servers and missing file permit one provisioning call', async () => {
  for (const content of [undefined, '{"servers":{}}', '{"servers":{"custom":{"type":"stdio","command":"synthetic","enabled":false}}}']) {
    const h = await fixture(content); await h.run(); expect(h.created()).toBe(1); expect(h.warnings).toEqual([])
  }
})

test('normal same-name loopback HTTP /mcp entries are silently preserved, enabled or disabled', async () => {
  for (const url of ['http://127.0.0.1:3773/mcp', 'http://localhost:3773/mcp', 'http://[::1]:3773/mcp']) {
    for (const enabled of [false, true]) {
      const raw = JSON.stringify({ servers: { t3: { type: 'http', url, enabled } } })
      const h = await fixture(raw); await h.run()
      expect(h.created()).toBe(0); expect(h.warnings).toEqual([])
      expect(await readFile(h.path, 'utf8')).toBe(raw)
    }
  }
})
test('same-name remote, wrong path/type, URL query or deceptive host still warns', async () => {
  for (const entry of [
    { type: 'http', url: 'https://remote.invalid/mcp' }, { type: 'http', url: 'http://127.0.0.1:3773/other' },
    { type: 'stdio', url: 'http://127.0.0.1:3773/mcp' }, { type: 'http', url: 'http://127.0.0.1:3773/mcp?x=y' },
    { type: 'http', url: 'http://127.1:3773/mcp' },
  ]) {
    const h = await fixture(JSON.stringify({ servers: { t3: entry } })); await h.run()
    expect(h.created()).toBe(0); expect(h.warnings).toHaveLength(1)
  }
})
test('healthy t3 cannot hide another damaged server', async () => {
  const h = await fixture(JSON.stringify({ servers: { t3: { type: 'http', url: 'http://127.0.0.1:3773/mcp' }, damaged: null } }))
  await h.run(); expect(h.created()).toBe(0); expect(h.warnings[0]).toContain('损坏')
})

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

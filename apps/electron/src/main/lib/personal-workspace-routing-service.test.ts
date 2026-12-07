import { expect, test } from 'bun:test'
import { join } from 'node:path'

test('service integration: immutable prefix, read-only memory, live confined revocation and persisted decisions', () => {
  const result = Bun.spawnSync([process.execPath, join(import.meta.dir, 'test-fixtures/personal-workspace-routing-service.ts')], {
    env: { ...process.env, PROMA_DEV_DATA_DIR_NAME: undefined }, stdout: 'pipe', stderr: 'pipe', timeout: 20_000,
  })
  expect({ exitCode: result.exitCode, stderr: result.stderr.toString() }).toEqual({ exitCode: 0, stderr: '' })
  expect(result.stdout.toString()).toContain('ROUTING_SERVICE_INTEGRATION_OK')
})

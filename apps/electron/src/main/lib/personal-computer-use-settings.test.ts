import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readPersonalComputerUseSettings, resolvePersonalComputerUseSettings, savePersonalComputerUseSettings } from './personal-computer-use-settings'

const folders: string[] = []
function fixture(): string {
  const directory = mkdtempSync(join(tmpdir(), 'proma-cua-settings-'))
  folders.push(directory)
  return join(directory, 'personal-settings.json')
}
afterEach(() => { for (const directory of folders.splice(0)) rmSync(directory, { recursive: true, force: true }) })

test('Given absent or invalid preferences When resolved Then computer use defaults to true', () => {
  for (const raw of [undefined, null, [], {}, { codexComputerUseEnabled: 'false' }]) {
    expect(resolvePersonalComputerUseSettings(raw)).toEqual({ codexComputerUseEnabled: true })
  }
  expect(readPersonalComputerUseSettings(fixture())).toEqual({ codexComputerUseEnabled: true })
})
test('Given shared settings When saved atomically Then unrelated fields and later updates survive', () => {
  const path = fixture()
  const other = { autoCompactionCap400k: false, delegationAutoWake: { enabled: true }, extra: 17 }
  writeFileSync(path, JSON.stringify(other))
  expect(savePersonalComputerUseSettings({ codexComputerUseEnabled: false }, path)).toEqual({ codexComputerUseEnabled: false })
  expect(readPersonalComputerUseSettings(path)).toEqual({ codexComputerUseEnabled: false })
  expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ ...other, codexComputerUseEnabled: false })
  expect(savePersonalComputerUseSettings({}, path)).toEqual({ codexComputerUseEnabled: false })
  expect(savePersonalComputerUseSettings({ codexComputerUseEnabled: true }, path)).toEqual({ codexComputerUseEnabled: true })
})
test('Given damaged primary and valid sidecars When read or saved Then defaults are read but writes never recover or overwrite', () => {
  const path = fixture()
  for (const raw of ['{', 'null', '[]']) {
    writeFileSync(path, raw)
    for (const suffix of ['.tmp', '.bak']) writeFileSync(path + suffix, '{"codexComputerUseEnabled":false}')
    expect(readPersonalComputerUseSettings(path)).toEqual({ codexComputerUseEnabled: true })
    expect(() => savePersonalComputerUseSettings({ codexComputerUseEnabled: false }, path)).toThrow('个人设置主文件无法安全读取或格式损坏')
    expect(readFileSync(path, 'utf8')).toBe(raw)
    for (const suffix of ['.tmp', '.bak']) expect(readFileSync(path + suffix, 'utf8')).toBe('{"codexComputerUseEnabled":false}')
  }
})
test('Given no primary When saved Then a defaulted settings file is created', () => {
  const path = fixture()
  expect(savePersonalComputerUseSettings({}, path)).toEqual({ codexComputerUseEnabled: true })
  expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ codexComputerUseEnabled: true })
})

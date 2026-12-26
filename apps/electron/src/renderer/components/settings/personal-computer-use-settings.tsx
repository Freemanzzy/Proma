import * as React from 'react'
import type { PersonalComputerUseStatus } from '../../../types/personal-computer-use'
import { SettingsToggle } from './primitives'

/** 设置与可用性分开：缺少本机组件时仍保留用户偏好。 */
export function PersonalComputerUseSettingsToggle(): React.ReactElement {
  const [status, setStatus] = React.useState<PersonalComputerUseStatus>({ enabled: true, available: false, reason: '正在检测' })
  const [saving, setSaving] = React.useState(false)
  React.useEffect(() => {
    let active = true
    let changed = false
    const unsubscribe = window.electronAPI?.onPersonalComputerUseChanged?.((next) => {
      changed = true
      if (active) setStatus(next)
    })
    window.electronAPI?.getPersonalComputerUseStatus?.().then(next => {
      if (active && !changed) setStatus(next)
    }).catch(() => {
      if (active && !changed) setStatus(previous => ({ ...previous, available: false, reason: '检测失败，请重新打开设置页' }))
    })
    return () => { active = false; unsubscribe?.() }
  }, [])

  const update = async (enabled: boolean): Promise<void> => {
    const previous = status
    setSaving(true)
    setStatus({ ...previous, enabled })
    try {
      const save = window.electronAPI?.updatePersonalComputerUseSettings
      if (!save) throw new Error('桌面应用设置 API 不可用')
      setStatus(await save({ codexComputerUseEnabled: enabled }))
    } catch {
      setStatus(previous)
    } finally {
      setSaving(false)
    }
  }
  return <SettingsToggle
    label="Codex Computer Use（桌面应用）"
    description={`允许交互会话与协作子 Agent 操控 macOS 原生桌面应用；不开放浏览器面，网页仍使用 EgoBrowser。${!status.available ? `当前未检测到可用组件：${status.reason ?? '组件不可用'}。` : ''}`}
    checked={status.enabled}
    disabled={saving}
    onCheckedChange={(enabled) => { void update(enabled) }}
  />
}

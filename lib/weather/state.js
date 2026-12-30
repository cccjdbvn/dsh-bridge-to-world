// weather · 状态落盘（<DSH_HOME>\bridge-to-world-weather\state.json）。
//
// 原子写：同目录 tmp 文件写完再 rename 覆盖；坏文件/缺文件读成 null，不崩插件。
// 目录用 dirname(statePath) 派生，测试传 config.statePath 就天然隔离在临时目录。

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export const WEATHER_DIR_NAME = 'bridge-to-world-weather'
export const WEATHER_STATE_FILE = 'state.json'
export const WEATHER_STATE_VERSION = 1

/** 状态目录：与桥的 statePath 同目录下的 bridge-to-world-weather（默认 <DSH_HOME> 下）。 */
export function resolveWeatherStateDir({ home, statePath } = {}) {
  const root = typeof statePath === 'string' && statePath.trim()
    ? dirname(statePath)
    : (typeof home === 'string' && home.trim() ? home : (process.env.DSH_HOME || join(homedir(), '.dsh')))
  return join(root, WEATHER_DIR_NAME)
}

export function weatherPaths(stateDir) {
  const dir = String(stateDir)
  return { dir, statePath: join(dir, WEATHER_STATE_FILE) }
}

/** 读状态：坏 JSON / 非对象 / 缺失 → null，绝不抛。 */
export function readWeatherState(statePath) {
  try {
    const raw = JSON.parse(readFileSync(statePath, 'utf8'))
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null
  } catch {
    return null
  }
}

/** 原子写：tmp + rename；失败清理 tmp 并抛给调用方（调用方决定是否只记日志）。 */
export function writeWeatherStateAtomic(statePath, state) {
  const dir = dirname(statePath)
  mkdirSync(dir, { recursive: true })
  const text = JSON.stringify(state, null, 2)
  const tmp = `${statePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`
  try {
    writeFileSync(tmp, text, 'utf8')
    renameSync(tmp, statePath)
    return { statePath, bytes: Buffer.byteLength(text) }
  } catch (error) {
    try {
      rmSync(tmp, { force: true })
    } catch {
      /* 清理 tmp 失败不盖住原始错误 */
    }
    throw error
  }
}

/** 空状态（无历史更新时）。 */
export function emptyWeatherState(nowMs) {
  const at = typeof nowMs === 'number' ? new Date(nowMs).toISOString() : null
  return {
    version: WEATHER_STATE_VERSION,
    updatedAt: null,
    attemptedAt: at,
    ok: null,
    error: null,
    lastTrigger: null,
    source: null,
    location: null,
    days: [],
    yesterday: null,
    changes: { thresholdC: 5, todayVsYesterday: null, tomorrowVsToday: null },
    extreme: [],
    diagnostics: {},
  }
}

/**
 * 失败状态：保留上次成功状态（updatedAt/days/location/extreme/changes…）不覆盖，
 * 只更新 attemptedAt/ok/error/lastTrigger 并记录 lastError。不编造任何天气数据。
 * extraDiagnostics（可选）用于记录本次失败前的定位 attempts 等诊断。
 */
export function failureWeatherState(prev, error, nowMs, trigger, extraDiagnostics = {}) {
  const base = prev && typeof prev === 'object' && !Array.isArray(prev) ? prev : emptyWeatherState(nowMs)
  const message = String(error?.message ?? error ?? '未知错误')
  return {
    ...base,
    version: WEATHER_STATE_VERSION,
    updatedAt: base.updatedAt ?? null,
    attemptedAt: new Date(nowMs).toISOString(),
    ok: false,
    error: message,
    lastTrigger: trigger ?? null,
    source: base.source ?? null,
    location: base.location ?? null,
    days: Array.isArray(base.days) ? base.days : [],
    yesterday: base.yesterday ?? null,
    changes: base.changes ?? { thresholdC: 5, todayVsYesterday: null, tomorrowVsToday: null },
    extreme: Array.isArray(base.extreme) ? base.extreme : [],
    diagnostics: {
      ...(base.diagnostics && typeof base.diagnostics === 'object' ? base.diagnostics : {}),
      ...(extraDiagnostics && typeof extraDiagnostics === 'object' && !Array.isArray(extraDiagnostics)
        ? extraDiagnostics
        : {}),
      lastError: { at: new Date(nowMs).toISOString(), trigger: trigger ?? null, message },
    },
  }
}

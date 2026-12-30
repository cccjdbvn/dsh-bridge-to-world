// weather · 运行时：三种独立更新触发 + 整点/7:00/18:00 定时 + 唤醒目标会话。
//
// 触发：
//   - 启动：start() 内部异步 update('startup')，不阻塞 apply；失败只记日志；
//   - 整点：每个本地 xx:00:00 由 update('hourly') 更新；调用/启动触发不复位它；
//   - 工具：update('tool') 立即真实更新并返回完整状态（含错误 + 上次成功数据）。
// 并发防重入：所有更新排进同一条 Promise 链串行执行；但每一次触发都会真实跑一次
// 完整更新（不做合并/丢弃）。唤醒（7:00/18:00）与更新定时器互相独立；唤醒只
// followup readSettings().targetSessionId（经桥的 ensureTargetAgent），不唤醒别的会话。

import { collectOfficialEvents } from './alerts.js'
import { analyzeForecast, deriveThresholdEvents, mergeExtremeEvents } from './analyze.js'
import { detectBingLocation } from './browser.js'
import { geocodeCity as geocodeCityDefault, reverseGeocodeLocation } from './geocode.js'
import { locateByIp } from './geo.js'
import { resolveWeatherLocation } from './locate.js'
import { fetchForecastRaw, OPEN_METEO_URL } from './openmeteo.js'
import { localParts, msUntilLocalTime, msUntilNextLocalHour } from './schedule.js'
import { failureWeatherState, readWeatherState, weatherPaths, writeWeatherStateAtomic } from './state.js'
import { buildWakeSummary, weatherMessageSource } from './summary.js'

export const WAKE_SLOTS = ['07:00', '18:00']

export function createWeatherRuntime(deps = {}) {
  const {
    stateDir,
    readSettings,
    ensureTargetAgent,
    makeMessage,
    logger = {},
    fetchImpl,
    now = () => Date.now(),
    timers,
    timeZone = 'Asia/Shanghai',
    timeoutMs = 15000,
    // 浏览器实时定位（index.js 传 createBrowserController + 独立 profile 目录）；
    // 测试可直接注入 browserDetect，离线不启动 Edge。
    browserDetect,
    createBrowserController,
    browserProfileDir,
    edgeExecutablePath,
    reverseGeocode = reverseGeocodeLocation,
    geocodeCity = geocodeCityDefault,
    locateByIp: locateByIpImpl = locateByIp,
    browserReadTimeoutMs = 20000,
    browserOverallTimeoutMs = 45000,
  } = deps
  if (!stateDir) throw new Error('weather: stateDir 必填')
  if (typeof readSettings !== 'function') throw new Error('weather: readSettings 必填')
  if (typeof ensureTargetAgent !== 'function') throw new Error('weather: ensureTargetAgent 必填')
  if (typeof makeMessage !== 'function') throw new Error('weather: makeMessage 必填')

  const paths = weatherPaths(stateDir)
  const timerApi = timers ?? {
    // 定时器 unref：插件加载后这些长定时不该拖住宿主/离线测试进程退出
    // （DSH/Electron 事件循环一直在，unref 不影响到点触发）。
    setTimeout: (fn, ms) => {
      const handle = setTimeout(fn, ms)
      handle?.unref?.()
      return handle
    },
    clearTimeout: (handle) => clearTimeout(handle),
  }
  const doFetch = (...args) => (fetchImpl ?? ((...a) => globalThis.fetch(...a)))(...args)
  const logInfo = (message) => {
    try {
      logger.info?.(message)
    } catch {
      /* 日志失败不影响运行时 */
    }
  }
  const logWarn = (message) => {
    try {
      logger.warn?.(message)
    } catch {
      /* 日志失败不影响运行时 */
    }
  }

  let current = readWeatherState(paths.statePath)
  let chain = Promise.resolve()
  let started = false
  let hourHandle = null
  const wakeHandles = { '07:00': null, '18:00': null }

  /** 每次更新构造一次探测函数：优先注入的 detector，否则用真实 Edge 控制器（不缓存结果）。 */
  function makeBrowserDetect() {
    if (typeof browserDetect === 'function') return browserDetect
    if (typeof createBrowserController === 'function' && browserProfileDir) {
      return () =>
        detectBingLocation({
          createController: createBrowserController,
          profileDir: browserProfileDir,
          executablePath: edgeExecutablePath,
          logger,
          readTimeoutMs: browserReadTimeoutMs,
          overallTimeoutMs: browserOverallTimeoutMs,
        })
    }
    return null
  }

  async function performUpdate(trigger) {
    let locationAttempts = []
    try {
      const resolved = await resolveWeatherLocation({
        browserDetect: makeBrowserDetect(),
        reverseGeocode,
        geocodeCity,
        locateByIp: locateByIpImpl,
        fetchImpl: doFetch,
        timeoutMs,
        timeZone,
      })
      locationAttempts = Array.isArray(resolved.attempts) ? resolved.attempts : []
      if (!resolved.ok) {
        const locationError = new Error(resolved.error ?? '自动定位失败')
        locationError.attempts = locationAttempts
        throw locationError
      }
      const location = resolved.location
      const raw = await fetchForecastRaw(location, { fetchImpl: doFetch, timeoutMs, timeZone })
      const nowForAnalysis = now()
      const analysis = analyzeForecast(raw, { nowMs: nowForAnalysis, timeZone })
      const locOut = {
        city: location.city ?? null,
        district: location.district ?? null,
        displayName: location.displayName ?? null,
        region: location.region ?? null,
        country: location.country ?? null,
        countryCode: location.countryCode ?? null,
        latitude: location.latitude,
        longitude: location.longitude,
        timezone: location.timezone ?? timeZone,
        source: location.source ?? 'ip',
        provider: location.provider ?? null,
        ...(location.coordinatesSource ? { coordinatesSource: location.coordinatesSource } : {}),
        ...(location.browserLatitude !== undefined ? { browserLatitude: location.browserLatitude } : {}),
        ...(location.browserLongitude !== undefined ? { browserLongitude: location.browserLongitude } : {}),
      }
      const official = await collectOfficialEvents(location, {
        fetchImpl: doFetch,
        timeoutMs,
        nowMs: nowForAnalysis,
        timeZone,
      })
      const derived = deriveThresholdEvents(analysis.hourly, locOut, now(), { timeZone })
      const extreme = mergeExtremeEvents(official.events, derived)
      const ts = now()
      const iso = new Date(ts).toISOString()
      const state = {
        version: 1,
        updatedAt: iso,
        attemptedAt: iso,
        ok: true,
        error: null,
        lastTrigger: trigger ?? null,
        source: {
          forecast: 'open-meteo',
          forecastUrl: OPEN_METEO_URL,
          location: location.provider ?? 'ip',
          alerts: [...new Set(extreme.map((e) => e.source).filter(Boolean))],
          timezone: timeZone,
        },
        location: locOut,
        localDate: analysis.localDate,
        days: analysis.days,
        yesterday: analysis.yesterday,
        changes: analysis.changes,
        extreme,
        diagnostics: {
          locationAttempts,
          nmc: official.status,
          thresholds: { count: derived.length },
          hourlyPoints: analysis.hourly.length,
        },
      }
      current = state
      try {
        writeWeatherStateAtomic(paths.statePath, state)
      } catch (error) {
        logWarn(`weather 状态落盘失败：${error?.message ?? error}`)
      }
      logInfo(`weather 更新成功（trigger=${trigger ?? 'manual'}）：${locOut.displayName ?? locOut.city ?? '?'} ${analysis.localDate}，极端事件 ${extreme.length} 条`)
      return state
    } catch (error) {
      const message = String(error?.message ?? error)
      const failed = failureWeatherState(
        current,
        message,
        now(),
        trigger,
        locationAttempts.length ? { locationAttempts } : {},
      )
      current = failed
      try {
        writeWeatherStateAtomic(paths.statePath, failed)
      } catch (writeError) {
        logWarn(`weather 失败状态落盘失败：${writeError?.message ?? writeError}`)
      }
      logWarn(`weather 更新失败（trigger=${trigger ?? 'manual'}）：${message}`)
      return failed
    }
  }

  /** 发一次独立更新；并发触发排队串行，但每个触发都真实执行一次。 */
  function update(trigger = 'manual') {
    const run = chain.catch(() => {}).then(() => performUpdate(trigger))
    chain = run.then(() => undefined, () => undefined)
    return run
  }

  function scheduleInfo() {
    const t = now()
    const nextWakeInMs = {}
    for (const slot of WAKE_SLOTS) nextWakeInMs[slot] = msUntilLocalTime(t, slot, timeZone)
    return {
      started,
      nextHourInMs: msUntilNextLocalHour(t, timeZone),
      nextWakeInMs,
      ...(nextWakeInMs['07:00'] !== undefined ? { nextWakeAt: { '07:00': new Date(t + nextWakeInMs['07:00']).toISOString(), '18:00': new Date(t + nextWakeInMs['18:00']).toISOString() } } : {}),
    }
  }

  function scheduleHour() {
    const delay = msUntilNextLocalHour(now(), timeZone)
    hourHandle = timerApi.setTimeout(() => {
      hourHandle = null
      if (!started) return
      scheduleHour()
      void update('hourly').catch((error) => logWarn(`weather 整点更新异常：${error?.message ?? error}`))
    }, delay)
  }

  function scheduleWake(slot) {
    const delay = msUntilLocalTime(now(), slot, timeZone)
    wakeHandles[slot] = timerApi.setTimeout(() => {
      wakeHandles[slot] = null
      if (!started) return
      scheduleWake(slot)
      void wake(slot).catch((error) => logWarn(`weather ${slot} 唤醒异常：${error?.message ?? error}`))
    }, delay)
  }

  /** 启动：排三种定时器 + 异步启动更新（不阻塞、不抛）。重复调用幂等。 */
  function start() {
    if (started) return scheduleInfo()
    started = true
    scheduleHour()
    for (const slot of WAKE_SLOTS) scheduleWake(slot)
    void update('startup').catch((error) => logWarn(`weather 启动更新异常：${error?.message ?? error}`))
    return scheduleInfo()
  }

  /** 清掉全部定时器（ctx.effect 的 disposer 调用）；手动 update 仍可独立使用。 */
  function stop() {
    started = false
    if (hourHandle !== null && hourHandle !== undefined) {
      timerApi.clearTimeout(hourHandle)
      hourHandle = null
    }
    for (const slot of WAKE_SLOTS) {
      const handle = wakeHandles[slot]
      if (handle !== null && handle !== undefined) {
        timerApi.clearTimeout(handle)
        wakeHandles[slot] = null
      }
    }
  }

  /** 7:00 / 18:00 唤醒：只 followup targetSessionId；无数据/无目标/失败只记日志，不抛。 */
  async function wake(slot) {
    const at = now()
    const parts = localParts(at, timeZone)
    let target = ''
    try {
      target = String(readSettings()?.targetSessionId ?? '').trim()
    } catch (error) {
      logWarn(`weather ${slot} 唤醒跳过：读设置失败（${error?.message ?? error}）`)
      return { skipped: true, reason: 'no-target' }
    }
    if (!target) {
      logWarn(`weather ${slot} 唤醒跳过：没有配置 targetSessionId`)
      return { skipped: true, reason: 'no-target' }
    }
    let built = null
    try {
      built = buildWakeSummary(current, slot, at, { timeZone })
    } catch (error) {
      logWarn(`weather ${slot} 摘要构造失败：${error?.message ?? error}`)
      built = null
    }
    if (!built) {
      logInfo(`weather ${slot} 唤醒跳过：没有与 ${parts.date} 匹配的${slot}状态数据`)
      return { skipped: true, reason: 'state-date-mismatch' }
    }
    try {
      const agent = await ensureTargetAgent()
      if (!agent || typeof agent.followup !== 'function') {
        logWarn(`weather ${slot} 唤醒跳过：拿不到目标会话 ${target} 的 agent.followup`)
        return { skipped: true, reason: 'no-agent' }
      }
      const message = makeMessage(built.text, [], weatherMessageSource(built.summary))
      await agent.followup(message)
      logInfo(`weather ${slot} 已唤醒目标会话 ${target}（${built.date}）`)
      return { ok: true, target, slot, date: built.date, text: built.text }
    } catch (error) {
      logWarn(`weather ${slot} 唤醒失败：${error?.message ?? error}`)
      return { ok: false, error: String(error?.message ?? error) }
    }
  }

  return {
    paths,
    state: () => current,
    readPersisted: () => readWeatherState(paths.statePath),
    update,
    start,
    stop,
    wake,
    schedule: scheduleInfo,
  }
}

// weather · 只读 JSON GET（Node 内置 fetch，超时/错误归一化）。
//
// 参考 F:\download\weather\dsh-plugin-weather\lib\http.js 的「硬超时 + 非 2xx 抛错
// + 错误正文摘要」思路；但不引入它的 TTL 缓存（本模块每次触发都必须真实请求）
// 与单次重试（一次触发 = 一次真实尝试；失败由下一次触发 / IP 候选链补位）。

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function shortBody(text, max = 160) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim()
  return value.length > max ? `${value.slice(0, max)}…` : value
}

/**
 * GET 一个 JSON 文档。
 * @param {string} url
 * @param {{fetchImpl?:Function, timeoutMs?:number, headers?:Record<string,string>, retries?:number, retryDelayMs?:number}} options
 */
export async function fetchJson(url, options = {}) {
  const { fetchImpl, timeoutMs = 15000, headers = {}, retries = 0, retryDelayMs = 250 } = options
  const doFetch = fetchImpl ?? ((...args) => globalThis.fetch(...args))
  let lastError
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
        ? AbortSignal.timeout(Math.max(1, Number(timeoutMs) || 15000))
        : undefined
      const response = await doFetch(url, {
        method: 'GET',
        headers: { accept: 'application/json', ...headers },
        ...(signal ? { signal } : {}),
      })
      const text = await response.text()
      if (!response.ok) {
        const error = new Error(`HTTP ${response.status}（${shortBody(text) || '无正文'}）`)
        error.status = response.status
        error.retryable = response.status >= 500 || response.status === 429
        throw error
      }
      try {
        return JSON.parse(text)
      } catch {
        const error = new Error(`响应不是 JSON：${shortBody(text) || '空正文'}`)
        error.retryable = false
        throw error
      }
    } catch (error) {
      lastError = error
      if (attempt < retries && error?.retryable !== false) {
        await sleep(retryDelayMs * (attempt + 1))
        continue
      }
      break
    }
  }
  throw lastError ?? new Error('GET 失败')
}

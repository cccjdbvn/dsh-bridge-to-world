// 抖音右侧面板的共用胶水：开面板 → 等就绪 → 读行 → 关面板。
//
// 为什么单独一个文件：S-18（互动消息）与 S-13（私信）都是「点入口开右侧面板 →
// 等就绪 → 读列表 → 关面板」这四步，只是入口与行选择器不同。复制两份以后
// 抖音改一次版要改两处（N7 的维护性问题），所以收在这里，两边各自 import。
//
// 纪律：
//   · **面板必须关**：面板会盖住整个页面，不关的话下一次读页面读到的是面板内容；
//   · 只读，不点进任何一条（点进通知/会话会改变平台状态，例如把私信标已读）。
import { PANEL_DEFS } from './selectors.js'

/** 等一个选择器里任意一个出现（最多 timeoutMs）。返回命中的选择器或 ''。 */
async function waitAny(page, selectors, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    for (const selector of selectors) {
      try {
        if (await page.locator(selector).first().count()) return selector
      } catch {
        /* 选择器语法不合法/页面在跳，继续试下一个 */
      }
    }
    await page.waitForTimeout(250)
  }
  return ''
}

/**
 * 等某个选择器里任意一个**可见**（2026-12-15 真机修）：
 * 首页刚加载时 DOM 里已经有一个隐藏的 `[data-e2e="msg-input"]`（0×0），
 * 旧 openPanel 只看 `count()`，会误以为私信面板已经开着，结果不点入口、
 * 会话行还不可见 → 读/发私信第一步就点不动。ready 必须看可见性。
 */
async function waitAnyVisible(page, selectors, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    for (const selector of selectors) {
      try {
        const loc = page.locator(selector).first()
        if (!(await loc.count())) continue
        const visible = typeof loc.isVisible === 'function' ? await loc.isVisible() : true
        if (visible) return selector
      } catch {
        /* 选择器语法不合法/页面在跳，继续试下一个 */
      }
    }
    await page.waitForTimeout(250)
  }
  return ''
}

/** 点入口把面板打开。返回 `{ok, entry, ready}`；打不开就是 `{ok:false, error}`。 */
export async function openPanel(page, kind, { timeoutMs = 8000 } = {}) {
  const def = PANEL_DEFS[kind]
  if (!def) return { ok: false, error: `不知道这个面板：${String(kind)}` }
  // 已经开着就直接用（重复点入口可能把它关掉）。
  if (await waitAnyVisible(page, def.ready, 800)) return { ok: true, entry: '', ready: def.ready[0] }
  const entry = await waitAny(page, def.entry, Math.min(5000, timeoutMs))
  if (!entry) return { ok: false, error: `没找到${def.label}入口（选择器可能改版了）` }
  try {
    await page.locator(entry).first().click({ timeout: 5000 })
  } catch (error) {
    return { ok: false, error: `点${def.label}入口失败：${error?.message ?? error}` }
  }
  const ready = await waitAnyVisible(page, def.ready, timeoutMs)
  if (!ready) return { ok: false, error: `${def.label}打开了，但列表一直没出现` }
  return { ok: true, entry, ready }
}

/** 关面板。关不掉就按 Esc 兜底；返回是否关掉了。 */
export async function closePanel(page, kind) {
  const def = PANEL_DEFS[kind]
  if (!def) return false
  for (const selector of def.close) {
    try {
      const loc = page.locator(selector).first()
      if (await loc.count()) {
        await loc.click({ timeout: 3000 })
        await page.waitForTimeout(300)
        if (!(await page.locator(def.panel[0]).count())) return true
      }
    } catch {
      /* 换下一个候选 */
    }
  }
  try {
    await page.keyboard.press('Escape')
    await page.waitForTimeout(300)
  } catch {
    /* 忽略 */
  }
  try {
    return !(await page.locator(def.panel[0]).count())
  } catch {
    return false
  }
}

/**
 * 读面板里的行（只读文字，不点任何一条）。
 * 返回 `{rows, empty}`；`empty:true` 表示面板上明确显示“暂无消息”。
 */
export async function readPanelRows(page, kind, limit = 20) {
  const def = PANEL_DEFS[kind]
  if (!def) return { rows: [], empty: false }
  const rows = await page.evaluate(
    ({ rowSelectors, emptyWords, max }) => {
      const pick = (root, selectors) => {
        for (const selector of selectors) {
          const node = root.querySelector(selector)
          if (node) return node
        }
        return null
      }
      const nodes = []
      for (const selector of rowSelectors) {
        for (const node of document.querySelectorAll(selector)) nodes.push(node)
        if (nodes.length) break
      }
      const text = []
      for (const node of nodes.slice(0, max)) {
        const lines = String(node.innerText || '')
          .split('\n')
          .map((line) => line.trim())
          .filter(Boolean)
        if (lines.length) text.push(lines)
      }
      const panelText = String(document.body?.innerText || '')
      return {
        lines: text,
        empty: text.length === 0 && emptyWords.some((word) => panelText.includes(word)),
      }
    },
    { rowSelectors: def.rows, emptyWords: def.emptyWords, max: Math.max(1, Math.min(60, limit)) },
  )
  return { rows: Array.isArray(rows?.lines) ? rows.lines : [], empty: Boolean(rows?.empty) }
}

export { waitAny }

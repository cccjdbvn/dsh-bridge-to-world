// 抖音评论的文本比较纯函数（从 actions.js 抽出的第一批纯函数模块）。
// 纯文本计算：不碰 fs / 浏览器 / gate。`normalizeCommentText` 在 ./index.js。
import { normalizeCommentText } from './index.js'

/** 空白归一：回读比对时别被换行/全角空格骗了。 */
export function normalizeText(value) {
  return String(value ?? '')
    .replace(/\u00a0|\u3000/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * 多重集差集：`after` 里比 `before` **多出来**的条目（同一条重复也按次数算）。
 * 评论回读必须用它 —— 只判「文本存在于页面」会把「页面里本来就有同一句话」
 * 误当成「我发的那条」（F2）。
 */
export function addedCommentTexts(before, after) {
  const left = new Map()
  for (const row of before ?? []) {
    // F1：比较用归一键（表情占位/emoji/标点/空白），返回的仍是原文（newTexts 是给人看的）。
    const key = normalizeCommentText(row)
    left.set(key, (left.get(key) ?? 0) + 1)
  }
  const added = []
  for (const row of after ?? []) {
    const key = normalizeCommentText(row)
    const remain = left.get(key) ?? 0
    if (remain > 0) left.set(key, remain - 1)
    else added.push(String(row ?? ''))
  }
  return added
}

/**
 * 评论条目多重集差集（带图回读用）：key = 正文 + 图片 src 列表。
 * 只要新出现的条目里有「正文匹配 + 至少一张图」才算发成功（F2 同款：不能拿旧条目充数）。
 */
export function addedCommentEntries(before, after) {
  const keyOf = (row) => {
    const text = normalizeCommentText(row?.text)
    const images = Array.isArray(row?.images) ? [...row.images].map(String).sort().join(',') : ''
    return `${text}|${images}`
  }
  const left = new Map()
  for (const row of before ?? []) {
    const key = keyOf(row)
    left.set(key, (left.get(key) ?? 0) + 1)
  }
  const added = []
  for (const row of after ?? []) {
    const key = keyOf(row)
    const remain = left.get(key) ?? 0
    if (remain > 0) left.set(key, remain - 1)
    else added.push(row)
  }
  return added
}

/** 归一 key 的非空包含：wantKey 为空（纯表情/纯标点）或候选归一键为空 → 一律 false（fail closed）。 */
export function commentTextMatches(candidate, wantKey) {
  if (!wantKey) return false
  const key = normalizeCommentText(candidate)
  return Boolean(key) && key.includes(wantKey)
}

/** 新增 nested 条目里找「正文匹配（带图时 imageCount>0）」的那一条；空 wantKey 不匹配任何东西。 */
export function matchAddedNestedReply(addedEntries, wantKey, needImage) {
  if (!wantKey) return null
  for (const row of addedEntries ?? []) {
    if (!commentTextMatches(row?.text, wantKey)) continue
    if (needImage && !(Number(row?.imageCount) > 0)) continue
    return row
  }
  return null
}

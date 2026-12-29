// weather · WMO 天气码中文映射 / 风力风向 / 能见度（纯函数，无 IO）。
//
// WMO 中文措辞参考 F:\download\weather\dsh-plugin-weather\lib\locales\zh.js 的
// WMO 码表（0=晴、1=大部晴朗、2=局部多云、3=阴…），但只取本模块需要的字段，
// 不引入参考插件的 i18n / 多语言表 / 空气质量 / UV。

/** Open-Meteo 的 WMO weather_code → 中文天气描述。 */
export const WMO_TEXT = {
  0: '晴',
  1: '大部晴朗',
  2: '局部多云',
  3: '阴',
  45: '雾',
  48: '雾凇',
  51: '小毛毛雨',
  53: '毛毛雨',
  55: '大毛毛雨',
  56: '轻度冻毛毛雨',
  57: '强冻毛毛雨',
  61: '小雨',
  63: '中雨',
  65: '大雨',
  66: '轻度冻雨',
  67: '强冻雨',
  71: '小雪',
  73: '中雪',
  75: '大雪',
  77: '雪粒',
  80: '小阵雨',
  81: '中阵雨',
  82: '强阵雨',
  85: '小阵雪',
  86: '大阵雪',
  95: '雷阵雨',
  96: '雷阵雨伴小冰雹',
  99: '雷阵雨伴大冰雹',
}

/** 天气码 → 中文；未知 / 空值返回「未知天气」，不编造。 */
export function weatherText(code) {
  if (code === null || code === undefined || code === '') return '未知天气'
  const n = Number(code)
  if (!Number.isFinite(n)) return '未知天气'
  return WMO_TEXT[n] ?? '未知天气'
}

/** 天气码 → 粗粒度类别（注入摘要 / 极端天气阈值用）。 */
export function weatherKind(code) {
  const n = Number(code)
  if (!Number.isFinite(n)) return 'unknown'
  if (n === 0 || n === 1) return 'clear'
  if (n === 2) return 'partly'
  if (n === 3) return 'cloudy'
  if (n === 45 || n === 48) return 'fog'
  if (n >= 51 && n <= 57) return 'drizzle'
  if ((n >= 61 && n <= 67) || (n >= 80 && n <= 82)) return 'rain'
  if ((n >= 71 && n <= 77) || n === 85 || n === 86) return 'snow'
  if (n >= 95 && n <= 99) return 'thunder'
  return 'unknown'
}

/** 天气严重度（越大越强）：用于时段里「起始天气 → 峰值天气」的描述。 */
export function weatherSeverity(code) {
  const n = Number(code)
  if (!Number.isFinite(n)) return -1
  if (n >= 95) return 8
  if (n === 75 || n === 86 || n === 77) return 7
  if (n === 65 || n === 67 || n === 82) return 6
  if ((n >= 71 && n <= 73) || n === 85) return 5
  if ((n >= 61 && n <= 63) || n === 66 || n === 80 || n === 81) return 4
  if (n >= 51 && n <= 57) return 3
  if (n === 45 || n === 48) return 2.5
  if (n === 3) return 2
  if (n === 2) return 1
  if (n === 0 || n === 1) return 0
  return -1
}

/** 蒲福风级下限（m/s）：0 级 <0.3，1 级 0.3，…，12 级 ≥32.7。 */
export const BEAUFORT_MS = [0.3, 1.6, 3.4, 5.5, 8.0, 10.8, 13.9, 17.2, 20.8, 24.5, 28.5, 32.7]

/** 风速（km/h）→ 蒲福风级 0–12；空/非数返回 null。 */
export function windScale(kmh) {
  if (kmh === null || kmh === undefined || kmh === '') return null
  const n = Number(kmh)
  if (!Number.isFinite(n)) return null
  const ms = Math.max(0, n) / 3.6
  if (ms < BEAUFORT_MS[0]) return 0
  let level = 0
  for (let i = 0; i < BEAUFORT_MS.length; i += 1) {
    if (ms >= BEAUFORT_MS[i]) level = i + 1
  }
  return Math.min(12, level)
}

/** 风向（度）→ 8 方位中文；空/非数返回 null。 */
export function windDirectionName(deg) {
  if (deg === null || deg === undefined || deg === '') return null
  const n = Number(deg)
  if (!Number.isFinite(n)) return null
  const names = ['北风', '东北风', '东风', '东南风', '南风', '西南风', '西风', '西北风']
  const index = Math.round((((n % 360) + 360) % 360) / 45) % 8
  return names[index]
}

/** 能见度（米）→ 「320 m」/「3.2 km」；空/非数返回 null。 */
export function formatVisibility(meters) {
  if (meters === null || meters === undefined || meters === '') return null
  const n = Number(meters)
  if (!Number.isFinite(n)) return null
  if (n < 1000) return `${Math.round(n)} m`
  return `${(n / 1000).toFixed(1)} km`
}

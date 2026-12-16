// 抖音页面选择器与文案关键字，集中在一张表里。
//
// 抖音改版频繁（参考实现自己都在为这件事反复付维护成本），把选择器散落在
// 各个函数里，改一次版要满仓找。这里只放「会被改版打破的外部形状」：
// 选择器、按钮文案、通知类型关键词。接口路径不在这里（在各自模块里，改版时
// 会直接 404/非 JSON，比选择器更容易发现）。
//
// 约定：所有候选都**按顺序试**，取第一个命中的；命中 0 个或多个都要报错，
// 不按坐标猜（写动作的唯一落点原则见规格书 S-12）。

/** 登录：入口按钮与二维码容器（二维码容器来自参考实现 studio lib/login.mjs）。 */
export const LOGIN = {
  entry: ['[data-e2e="login-button"]', 'button:has-text("登录")', 'div:text-is("登录")'],
  qr: ['#douyin_login_comp_scan_code', '[data-e2e="login-scan-code"]', '.login-scan-code'],
  // 登录态自己的 DOM 证据：**不能**复用 `[data-e2e="user-info"]` —— 那个在视频页是
  // 「作者卡」（lib/douyin/index.js 的作者解析），拿它当登录证据会让视频页恒真，
  // 登录墙会被误判成「已登录」（S-01/S-02 的假成功来源，F5）。
  //
  // 真机实测（2026-12-14，同一个 profile 用 Playwright 打开 douyin.com）：
  // 页面上**只有** `[data-e2e="live-avatar"]` 是「右上角自己的头像」，而且有 2 个
  // （34×34 @y=11、52×52 @y=61）。旧的 user-avatar / header-avatar / self-avatar
  // 三个选择器在真机上全都不存在，所以以前永远判不出已登录。
  // 「2 个里取右上角那个」的判据（可见 + 宽高>0 + y<90，取第一个合格的）在
  // lib/douyin/index.js 的 findUserChip() 里，这里只放选择器本身。
  userChip: ['[data-e2e="live-avatar"]'],

}

/** 登录墙 / 验证码：容器选择器 + 文案正则（文案这一路是改版时的兜底）。 */
export const GATE = {
  captchaContainers: ['#captcha_container', '[id^="captcha_container"]', '[data-e2e="captcha-container"]'],
  loginText: /扫码登录|验证码登录|密码登录|登录后即可|手机扫码登录|请先登录|登录查看/,
  verifyText: /请完成下方验证|请完成验证|安全验证|拖动滑块|滑块验证|完成验证后继续|请输入验证码/,
}

/** 评论区：入口图标、列表容器、单条、各部件、展开按钮。 */
export const COMMENTS = {
  icon: ['[data-e2e="feed-comment-icon"]', '[data-e2e="comment-icon"]', '[data-e2e="video-player-comment"]'],
  list: ['[data-e2e="comment-list"]'],
  item: ['[data-e2e="comment-item"]'],
  user: [".comment-item-info-wrap a[href*='/user/']"],
  text: ['.comment-item-info-wrap + div', "[class*='comment-item-content']"],
  digg: ['.comment-item-stats-container > div:first-child > p:first-child', '.comment-item-stats-container p'],
  expand: [
    'button.comment-reply-expand-btn',
    'button:has-text("条回复")',
    // 真机实测（2026-12-14 第 2 轮）：**楼中楼**的入口是 comment-item 里的
    // `button.comment-reply-expand-btn`（文本是「展开83条回复」，class 稳定过一轮）；
    // 页面上那个文本恰好为「展开」的 DIV/BUTTON（`bicgQUFu` / `we0ny9F3`）在
    // comment-item **外面**，是视频简介的展开，不是楼中楼入口。下面按文案的候选
    // 只作为改版兜底（调用方只在单条评论内部找，所以不会点到简介那个）。
    'div:text-is("展开")',
    'button:text-is("展开")',
    'span:text-is("展开")',
    'button:has-text("展开更多")',
    '[class*=expand]',
  ],
  close: ['[data-e2e="comment-close"]', '.comment-close'],
  // 2026-12-16（DIAG-comments S1/S4）：note 的 SSR 评论 cid 只在每条 item 自己的
  // `#tooltip_<cid>` 锚点里（0×0 隐藏）；0 评论空态只认可见 comment-list 里的「暂无评论」。
  cidAnchorSelector: '[id^="tooltip_"]',
  cidAnchorPrefix: 'tooltip_',
  emptyWords: ['暂无评论'],
  // 2026-12-16（DIAG-comments §8）：note 回复态（输入区回复标签 + 目标评论自己的 stats 出现「回复中」）。
  replyActiveWords: ['回复中'],
  stats: ['.comment-item-stats-container'],
}

/**
 * 右侧面板（互动消息 / 私信）四步胶水要用的选择器。
 * 行选择器按「一行 = 一个可点区域」取；`emptyWords` 是面板明确说没消息的文案。
 */
export const PANEL_DEFS = {
  notice: {
    label: '互动消息',
    entry: ['[data-e2e="notice-entry"]', '[data-e2e="something-button"]:has-text("通知")'],
    ready: ['[data-e2e="listDlgTest-container"]'],
    panel: ['[data-e2e="listDlgTest-container"]'],
    rows: [
      '[data-e2e="listDlgTest-container"] div[style*="height"]:has([data-e2e="user-name-card"])',
      '[data-e2e="listDlgTest-container"] [data-e2e="user-name-card"]',
    ],
    emptyWords: ['暂无消息', '暂无通知', '暂无互动消息'],
    close: [
      '[data-e2e="listDlgTest-container"] [class*="close"]',
      '[data-e2e="listDlgTest-container"] svg[class*="close"]',
    ],
  },
  im: {
    label: '私信',
    entry: ['[data-e2e="im-entry"]', '[data-e2e="something-button"]:has-text("消息")'],
    ready: ['[data-e2e="msg-input"]', '[data-e2e="conversation-item"]'],
    panel: ['[data-e2e="msg-input"]', '[data-e2e="conversation-item"]'],
    rows: ['[data-e2e="conversation-item"]'],
    emptyWords: ['暂无消息', '还没有消息'],
    close: ['svg[class*="closeImPage"]', '[class*="StackTitleBar"] svg'],
  },
}

/** 互动消息：类型码 → 中文名（studio lib/api.mjs 实测类型表；查不到就写 `type_<n>`）。 */
export const NOTICE_TYPE_NAMES = {
  31: '回复了评论',
  32: '回复了你的评论',
  33: '关注了你',
  34: '点赞了你的作品',
  35: '评论了你的作品',
  41: '点赞了你的评论',
  45: '@了你（评论区）',
  46: '@了你（作品）',
}

/**
 * 视频页互动控件（S-12 点赞 / S-19 收藏 / 评论输入发送）。
 *
 * 点赞 / 收藏的**按钮定位**不再用 data-e2e。真机实测（2026-12-14，
 * `https://www.douyin.com/video/7717142608312941563`，视口 1280×900）：
 * `[data-e2e="video-player-digg"]` / `[data-e2e="video-player-collect"]` 在页面上
 * **确实存在，但都是 0×0 的隐藏状态镜像**（boundingRect 全 0），旧代码按「可见候选」
 * 过滤后命中 0 个 → `not-unique, hits:0`。真正的按钮在 `[data-e2e="detail-video-info"]`
 * 里、标题下方那一排：只有分享带 data-e2e（`video-share-icon-container`），
 * 点赞/评论/收藏都是哈希类名（`o2tLobnl`），所以**顺序**是唯一稳定线索 ——
 * 按 boundingBox().x 升序 0=点赞、1=评论、2=收藏、3=分享（实测 x=155/267/369/471）。
 * 这里只放「怎么筛这一排」的阈值，排序与取第几个在 actions.js 的 `selectStatRows()`。
 *
 * `stateMirror` 就是上面那两个 0×0 镜像：**只读状态，绝不点**。镜像上的
 * `data-e2e-state` 实测取值：点赞 `video-player-no-digged` ↔ `video-player-is-digged`；
 * 收藏 `video-player-no-collect` ↔ `video-player-is-collected`（点后 1.6s / 3.6s 都稳定）。
 * 可见按钮自身激活后 class 会多一个哈希类（实测 `YY2jg5f8`），只当辅助证据。
 * `offStateWords`：状态串里含这些词 = 未激活（`no-digg` 能命中 `no-digged`）。
 */
export const INTERACT = {
  statsRow: {
    /** 统计按钮那一排的容器（标题、作者、这一排都在里面）。 */
    root: '[data-e2e="detail-video-info"]',
    /** 候选控件自身的标签：那一排按钮是 div（不是 button）。 */
    cell: 'div',
    /** 候选的几何门槛（真机实测单个按钮 ~78–88 × 46）。 */
    minWidth: 40,
    maxWidth: 220,
    minHeight: 20,
    maxHeight: 90,
    /** 候选少于这个数就不认顺序（认不出时宁可一次都不点）。 */
    minCount: 3,
    /** 按 x 升序的位置 → 角色；改版时只改这一张表。 */
    order: ['like', 'comment', 'favorite', 'share'],
    index: { like: 0, comment: 1, favorite: 2, share: 3 },
    /** 定位到目标后打在元素上的标记属性（点那个元素本身，不走 nth-child）。 */
    marker: 'data-dsh-stat',
  },
  /** 状态镜像：`data-e2e-state` 的载体（0×0，只读不点）。 */
  stateMirror: {
    like: ['[data-e2e="video-player-digg"]'],
    favorite: ['[data-e2e="video-player-collect"]'],
  },
  /**
   * 第二套布局：图文页 / 沉浸式（没有 `[data-e2e="detail-video-info"]`）。
   *
   * 真机证据（2026-12-14，`/note/7699792569727551397`）：这里没有标题下那一排按钮，
   * 但播放器上的 `video-player-digg` / `video-player-collect` 是**真实可见、可点**的按钮
   * （视频页里同名的这两个是 0×0 的状态镜像）。所以定位顺序是：
   *   ① 有 detail-video-info → 按 x 升序认那一排；
   *   ② 没有它、但有可见的播放器按钮 → 点这个按钮本身；
   *   ③ 两套都不命中 → not-unique，并如实列出试过哪些。
   * 状态镜像两种布局共用：可见按钮自己就带着 `data-e2e-state`。
   */
  immersive: {
    root: '[data-e2e="detail-video-info"]',
    buttons: {
      like: ['[data-e2e="video-player-digg"]'],
      favorite: ['[data-e2e="video-player-collect"]'],
    },
    /** 可见按钮的几何门槛（真机是播放器右侧的圆形按钮，远大于这个下限）。 */
    minWidth: 20,
    minHeight: 20,
  },
  offStateWords: ['no-collect', 'no-digg', 'no-like', 'un-collect', 'un-digg', 'unactive'],
  commentInput: [
    ".comment-input-inner-container [contenteditable='true']",
    ".comment-input-container [contenteditable='true']",
    "[data-e2e='comment-input'] [contenteditable='true']",
    '.public-DraftEditor-content',
  ],
  commentInputOpen: ['.comment-input-inner-container', '.comment-input-container', 'text=留下你的精彩评论吧'],
  commentSend: [
    ".commentInput-right-ct span:has(path[fill='#FE2C55'])",
    ".comment-input-container span:has(path[fill='#FE2C55'])",
    '.commentInput-right-ct span:has(svg):nth-of-type(4)',
    'button:has-text("发送")',
  ],
  replyButton: [".comment-item-stats-container span:text-is('回复')", '.comment-item-stats-container :text-is(\'回复\')'],
  /**
   * F2（2026-12-15）：上面两个 Playwright 候选原样保留。页内 owner 过滤
   * （markOwnReplyControlInPage）要能在 DOM 里 querySelectorAll，所以另给一份纯 CSS
   * 形态（仍是同一批候选：stats 容器里的元素 + 文本 trim 后必须等于「回复」才认）。
   * 用它的人必须再按「最近评论祖先 === 目标父 item」筛，且恰好 1 个才点。
   */
  replyButtonDom: ['.comment-item-stats-container span', '.comment-item-stats-container'],
  replyInput: [
    "[contenteditable='true']:focus",
    ".comment-input-inner-container [contenteditable='true']",
    '.public-DraftEditor-content',
  ],
  /** 商品卡会盖住评论/点赞控件（helper 上游记录过）→ 点之前先关掉。 */
  productCard: ["#videoSideBar:has-text('立即购买')"],
  productCardClose: ['#videoSideBar #svg_icon_circle_close', "#videoSideBar [class*='close']"],
  tipsClose: ["[data-e2e='recommend-guide-mask'] button", 'button:has-text("我知道了")', 'button:has-text("知道了")'],
}

/**
 * 创作者中心（S-20 发布作品）。全部照 helper `selectors.py:133-154` 与
 * studio `publish-steps.mjs` 的口径；改版时**只改这张表**。
 */
export const CREATOR = {
  uploadVideo: 'https://creator.douyin.com/creator-micro/content/upload',
  uploadImage: 'https://creator.douyin.com/creator-micro/content/upload?default-tab=3',
  loginWords: /扫码登录|验证码登录|密码登录|登录后即可|请先登录/,
  fileInput: ["input[type='file']"],
  tabImage: ['text=发布图文', 'text=上传图文'],
  title: ["input[placeholder*='标题']", "input[placeholder*='作品标题']"],
  desc: ["[data-placeholder*='简介'][contenteditable='true']", ".zone-container[contenteditable='true']"],
  /**
   * 上传中只能认「在屏」的证据（probeUploadInPage 会逐 text node 比对宿主元素 rect 是否在视口内）：
   * 真机实测（2026-12-14，final_voice.mp4）发布按钮旁的 `div.semi-popover-content` 一直在 DOM 里、
   * computed 可见，但 rect 在 y≈1250–1334（900 高的视口之外），文字是
   * 「点击发布后，如作品还在上传中，请勿关闭页面，等待上传发布完成。」——它会让
   * body.innerText 永远含「上传中 / 请勿关闭页面」，老的通篇子串匹配就恒为上传中。
   * 真正上传时在屏的是 `div.upload-progress-*` 里的「取消上传」（rect 1097,478,48×18）。
   */
  uploading: ['上传中', '正在上传', '取消上传', '上传进度', '请勿关闭页面'],
  /**
   * 上传进度容器（真机 2026-12-14：`div.upload-progress-CMQQOJ` 外面套
   * `div.uploading-container-kBnKYA`，只在上传期间出现、传完即消失）。class 是 CSS Modules
   * 的哈希后缀，所以用子串匹配；探针只认**在屏**的命中。
   */
  uploadProgress: ['[class*="upload-progress"]', '[class*="uploading-container"]'],
  /** 完成信号：出现即明确完成（优先于 uploading 的残留误报）。 */
  uploadDone: ['重新上传', '更换视频', '替换视频'],
  uploadFailed: ['上传失败', '上传出错', '网络异常，请重试'],
  /**
   * 封面（2026-12-14 真机）：发布页「设置封面」区有两个 tile（竖封面3:4 / 横封面4:3），
   * 文案**都是**「选择封面」→ findUnique 会 not-unique；buildCover 现在用 findFirstVisible
   * 取第一个可见的（竖封面）。点开后是 `.dy-creator-content-modal` 编辑器；里面
   * `.semi-upload-hidden-input` 有 2 个，**最后一个**才是「上传封面」（第一个是左侧参考图）。
   * 点「完成」后可能再弹「设置横封面获得更多流量」→ 点「暂不设置」，等弹层关掉。
   */
  coverEntry: ['text=选择封面', 'text=编辑封面', 'text=更换封面', 'text=设置封面'],
  coverEditor: '.dy-creator-content-modal',
  coverUploadInput: '.dy-creator-content-modal .semi-upload-hidden-input',
  coverDone: ['.dy-creator-content-modal button:has-text("完成")', '.dy-creator-content-modal button:has-text("保存")'],
  coverSkipSecond: 'button:has-text("暂不设置")',
  coverFileInput: [
    "[class*='cover'] input[type='file']",
    "[class*='Cover'] input[type='file']",
    '[class*="cover"] .semi-upload-hidden-input',
    ".semi-upload-hidden-input[type='file']",
  ],
  // 真机 2026-12-14：文字在 <span>公开 </span> 里，但它被外面的 <label data-checked="true"
  // class="radio-…"> 拦住点击（locator('text=公开').click() 超时）→ 先点 label。
  whoPublic: ['label:has-text("公开")', 'text=公开', 'text=所有人可见'],
  whoFriends: ['label:has-text("好友可见")', 'text=好友可见'],
  whoPrivate: ['label:has-text("仅自己可见")', 'text=仅自己可见'],
  /**
   * 作品声明（2026-12-14 真机）：那一行长这样 —— 左边标签「自主声明」，右边
   * 「请选择自主声明 >」。旧表只有 `text=自主声明`：Playwright 会命中多个可见元素 →
   * findUnique 返回 not-unique → 之前一直报 declare-not-found。现在把真机文案
   * 「请选择自主声明」放在第一位（text= 是包含匹配，不要求精确）。
   */
  declareEntry: ['text=请选择自主声明', 'text=添加声明', 'text=作品声明', 'text=自主声明', 'text=声明'],
  declareAi: [
    "label.semi-radio:has-text('内容由AI生成')",
    "label:has-text('内容由AI生成')",
    'text=内容由AI生成',
  ],
  /** 声明弹层（.semi-modal）里的「确定」；选中 radio 之后它才从 disabled 变可点。 */
  declareOk: [
    '.semi-modal button:has-text("确定")',
    '.semi-modal button:has-text("确认")',
    'button:has-text("确定")',
    'button:has-text("确认")',
    'button:has-text("完成")',
  ],
  publishButton: ["button:text-is('发布')"],
  publishButtonLoose: ["button:has-text('发布'):not(:has-text('定时'))"],
  doneWords: ['发布成功'],
  failedWords: ['发布失败', '上传失败', '发送失败'],
  manageUrlPart: 'content/manage',
  secondVerify: ['#uc-second-verify .second-verify-mask', '.second-verify-panel', '.uc-ui-verify_sms-verify'],
  smsVerifyWords: ['接收短信验证码', '短信验证', '身份验证', '获取验证码', '请完成下方验证'],
  captchaContainers: GATE.captchaContainers,
}

/**
 * 私信（S-13）：会话行 / 标题 / 未读角标 / 消息行 / 返回与关闭。
 * 候选来自 helper `selectors.py` 的 dm_* 一组（2026-11 实测 class 名）。
 */
export const IM = {
  conversationRow: '[data-e2e="conversation-item"]',
  convTitle: ["[class*='ConversationItemtitle']:not([class*='Wrapper'])", 'img[alt]'],
  unreadBadge: ["[class*='unread']", "[class*='Unread']", "[class*='badge']", "[class*='Badge']"],
  chatTitle: ["[class*='StackChatHeadertitle']:not([class*='Container'])", '[data-e2e="chat-header"]'],
  back: ["[class*='StackTitleBarleftArea'] svg", "[class*='StackTitleBarleftArea']"],
  messageItem: ['[data-e2e="msg-item-content"]', '[data-e2e="msg-item"]'],
  fromMe: "[class*='isFromMe']",
  groupMark: ["img[class*='ConversationIcon']", "[class*='GroupAvatar']", "[class*='groupAvatar']"],
  close: ['svg[class*="closeImPage"]', '[class*="StackTitleBar"] svg'],
  // 2026-12-14 真机只读诊断（会话「零号_夏生_ZZZ」）：
  //   · 输入框 = [data-e2e="msg-input"] 里面唯一 contenteditable=true 的
  //     `.zone-container.messageEditorinputArea`（data-placeholder="发送消息"）；
  //   · 发送按钮 = `svg.messageMsgInputpublishBtn.e2e-send-msg-btn`（SVG 本身可点）；
  //   · 页面上没有「回复某条消息」的入口（hover 最后一条消息也没有菜单 / aria 文案）。
  editor: ['[data-e2e="msg-input"] [contenteditable="true"]'],
  editorBox: '[data-e2e="msg-input"]',
  sendButton: ['svg.e2e-send-msg-btn', '.e2e-send-msg-btn'],
  /** 私信分享卡片的 class 特征（与 SHARE.shareCard 同一个；消息读取默认也按它识别）。 */
  shareCard: '[class*="MessageItemShareAweme"]',
}

/**
 * 评论带图（2026-12-14 真机只读诊断，视频 7717142608312941563）：
 *   · 评论区输入框右侧有一个隐藏的 `<input type="file">`，
 *     `accept=".png,.webp,.jpeg,.pjpeg,.bmp,.jpg"`，**没有 multiple**（单张）；
 *   · setInputFiles 之后，`.comment-input-inner-container` 里出现 `img`（blob 预览，64×64）；
 *   · 真机没有逐个试「最多几张」——input 是 multiple=false，所以只允许 1 张，多张直接拒。
 */
export const COMMENT_IMAGE = {
  fileInput: [
    '.comment-input-inner-container input[type="file"]',
    '.comment-input-container input[type="file"]',
  ],
  /**
   * 2026-12-15 真机（图文页 `/note/7699792569727551397`，1280×900，评论区打开后）：
   *   · 全页 `input[type=file]` 共 **2 个**；分别属于两个不同的
   *     `.comment-input-inner-container`（评论 / 回复各一份）；
   *   · 两个 input 的 accept/multiple/class/0×0 rect 完全相同，祖先链也一样
   *     （input → div.oWdMk9B9 → div.commentInput-right-ct → div.comment-input-inner-container）
   *     → 属性没法区分，全页选择器命中 2 个；
   *   · 只能按「它属于哪个输入区实例」区分：激活后的 `document.activeElement` 是
   *     `.public-DraftEditor-content`（可见），从它向上 `closest` 到最近的输入区容器，
   *     该容器里的 `input[type="file"]` 恰好 1 个。
   * 先按这个收窄；拿不到激活编辑器 / 容器内没有时才退回上面的 fileInput 全局唯一判定。
   */
  activeHolder: '.comment-input-inner-container, .comment-input-container, [data-e2e="comment-input"]',
  /** 在激活输入区容器内找 input 的页内选择器。 */
  fileInputInHolder: 'input[type="file"]',
  /** 选中的 input 打的标记属性：后续 locator 按它精确落点，不走 nth-child。 */
  marker: 'data-dsh-comment-image-input',
  accept: ['.png', '.webp', '.jpeg', '.pjpeg', '.bmp', '.jpg'],
  max: 1,
  previewInHolder: '.comment-input-inner-container img',
  uploadWaitMs: 15000,
  uploadPollMs: 300,
  uploadSettleMs: 800,
}

/**
 * 创作者中心「数据总览」的只读接口（2026-12-14 真机只读诊断）。
 *
 * `last_days_type=1` → 7 天，2 → 15 天，3/4/…/90 → 30 天（实测封顶 30）。
 * 在已登录的创作者中心页面里，`fetch` 不带 a_bogus 也能拿到 200 + 同源 cookie 数据；
 * 每天一个 `option_list` 元素 `{date,count}`。
 */
export const STATS = {
  pageUrl: 'https://creator.douyin.com/creator-micro/data-center/operation',
  overviewUrl: 'https://creator.douyin.com/aweme/janus/creator/data/overview/all/?last_days_type=3',
  itemsUrl: 'https://creator.douyin.com/web/api/creator/item/list',
  daysType: 3,
  maxDays: 30,
  /** 接口键 → 返回字段。真机 overview/all 的 data 键（共 11 个）。 */
  fields: {
    play: 'playCount',
    digg: 'likeCount',
    comment: 'commentCount',
    share: 'shareCount',
    profile: 'profileVisitCount',
    new_fans: 'newFansCount',
    cancel_fans: 'cancelFansCount',
    fans: 'fansCount',
    account_search: 'accountSearchCount',
    post_search: 'postSearchCount',
    music_create: 'musicCreateCount',
  },
}

/** 面板 DOM 兜底分类：按面板上的文案关键字判类型（helper selectors.py 的关键词表）。 */
export const NOTICE_KEYWORDS = [
  { type: 45, kind: 'at', words: ['@了你', '提到了你', '在评论中@了你', '在评论中提到了你'] },
  { type: 31, kind: 'reply', words: ['回复了你的评论', '回复了你'] },
  { type: 35, kind: 'comment', words: ['评论了你的作品', '评论了你的视频', '评论了你的图文', '评论了你的日常'] },
  { type: 33, kind: 'follow', words: ['关注了你'] },
  { type: 34, kind: 'like', words: ['点赞了你的作品', '点赞了你的评论', '赞了你的作品'] },
]

/**
 * 用户主页 + 该作者其他作品（S-21）。
 *
 * - `authorLink`：视频页作者卡里的主页链接 —— helper `selectors.py:51`（`detail_author`），
 *   **已亲验**，也是「看这个作者的其他作品」这条路径的唯一依据（不拿昵称去搜）。
 * - `userInfo` / `name`：主页头部信息区；helper 的 `profile_name`（`:57`）用的是 `h1`。
 *   主页与视频页的作者卡共用同一个 `[data-e2e="user-info"]` 形状，所以这里先按 `h1` 取昵称。
 * - `douyinId` / `signature`：抖音号与简介。抖音号可能被平台隐藏（那就 `null`，**不编**）；
 *   这两条选择器是 **[待验证]**（helper 没给，主页布局改版会变），取不到就退回文本正则。
 * - `postList` / `videoLink`：作品卡片。瀑布流的每张卡片都包一层 `a[href*="/video/"]`，
 *   所以按链接去重计数最稳；`postList` 只作为「列表容器在不在」的辅助判据。
 * - `worksApiPath`：S-06/S-21 共用「拦 `/aweme/post/` 响应」这条路（studio `lib/api.mjs:128-145`）。
 */
export const PROFILE = {
  userUrlPart: '/user/',
  authorLink: '[data-e2e="user-info"] a[href*="/user/"]',
  userInfo: ['[data-e2e="user-info"]'],
  name: ['[data-e2e="user-info"] h1', '[data-e2e="user-info"] .user-name'],
  douyinId: ['[data-e2e="user-info"] [data-e2e="user-douyin-id"]', '[data-e2e="user-info"] .douyin-id'],
  signature: [
    '[data-e2e="user-info"] [data-e2e="user-signature"]',
    '[data-e2e="user-info"] .user-desc',
    '[data-e2e="user-info"] p',
  ],
  postList: ['[data-e2e="user-post-list"] li', '[data-e2e="user-post-list"] > div'],
  videoLink: ['a[href*="/video/"]'],
  /** 主页明确说「看不到作品」的文案（私密 / 仅好友）。 */
  privateWords: ['私密账号', '该账号为私密', '私密帐户', '仅好友可见', '仅好友可看', '由于对方设置'],
  /** 主页明确说「没有这个人」的文案。 */
  notFoundWords: ['用户不存在', '找不到该用户', '该用户不存在', '账号不存在', '页面不存在', '内容不存在'],
  worksApiPath: '/aweme/v1/web/aweme/post/',
}

/**
 * 作品内容类型（视频 / 图文 / 纯文字）与图文页（`/note/{id}`）的读取口径。
 *
 * 真机证据（2026-12-14，`https://www.douyin.com/note/7699792569727551397`）：
 * - 图文页**有** `[data-e2e="note-detail"]`（内容容器）、`player-container`，**没有**
 *   `[data-e2e="detail-video-info"]`；
 * - 图文页的 `video-player-digg` / `video-player-collect` / `video-player-share` 是
 *   **真实可见的按钮**（视频页里这三个是 0×0 的状态镜像，真实按钮在 detail-video-info 下方一排）；
 * - 页面里可见 `<img>` 有 35 个（含头像/图标/装饰），作品图要按「note-detail 内 + 尺寸 + 图床」筛；
 * - 图文有分页指示（`1/2`），多图作品一屏只显示一张。
 *
 * 改版时**只改这张表**。
 */
export const NOTE = {
  /** 图文 / 纯文字作品的内容容器（视频页没有它）。 */
  detail: '[data-e2e="note-detail"]',
  /** 播放器容器（图文页也有，所以**不能**拿它当「这是视频」的证据）。 */
  player: '[data-e2e="player-container"]',
  /** 真正的 <video>：能播（duration 有限正数）才算视频。 */
  video: 'video',
  /** 作者卡（图文页也有）。 */
  userInfo: '[data-e2e="user-info"]',
  /** 发布时间：图文页通常没有这个节点，取不到就 null（**不编**）。 */
  publishTime: '[data-e2e="detail-video-publish-time"]',
  /** 作品图片的图床。头像也在 douyinpic 上，靠尺寸排除。 */
  imageHosts: ['douyinpic.com', 'byteimg'],
  /** 作品图片的最小边（头像 34–52、图标 16–24，都远小于 200）。 */
  minImageSide: 200,
  /** 最多返回几张（其余只报数量）。 */
  maxImages: 20,
  /** 页内最多带出多少个 <img> 候选（防止超长页面把返回值撑爆）。 */
  maxImageCandidates: 120,
}

/**
 * 图文作品页（`/note/{id}`）的**评论区**几何与选择器。
 *
 * 真机证据（2026-12-14，`/note/7699792569727551397`，视口 1280×900，登录态 profile）：
 * - 点 `[data-e2e="feed-comment-icon"]` 后评论区打开，能看到 6 条 `[data-e2e="comment-item"]`；
 * - 输入区在右下角，但 `.comment-input-inner-container` 与 `.public-DraftEditor-content`
 *   的 `getBoundingClientRect()` **都是 0×0** → Playwright 的常规 locator 永远判不可见、
 *   点不到，不能用 `locator.click()` / `locator.fill()`；
 * - **按视口比例点 (width*0.85, height*0.94) 可以激活**：1280×900 下 `page.mouse.click(1090, 845)`
 *   之后 `document.activeElement` = `div.notranslate.public-DraftEditor-content`，rect 变成
 *   `{x:940, y:828, w:188, h:22}`（可见），`page.keyboard.type()` 能写进去；
 * - 发送按钮**没有文字**，是输入框同一行右侧的 `span`（36×36，含 `svg`）。同一行三个 36×36：
 *   x=1113（表情）、x=1149（@）、**x=1185（发送，唯一带 class：`wchsYBpK jfGCpJo0`）**。
 *   所以认法：编辑器同一行（垂直中心差 < 40）、宽高 8–80、x 更大、x 最大；优先带 `svg`
 *   且 class 非空的；点击前用 `elementFromPoint` 复核中心点真的命中它（未输入前它可能
 *   存在但不可用，以「输入后仍存在且可点」为准）。
 *
 * 改版时**只改这张表**。
 */
export const NOTE_COMMENT = {
  /** 评论区已经打开的判据：输入容器 / 评论列表 / Draft 编辑器任一在 DOM 里。 */
  panelOpen: [
    '.comment-input-inner-container',
    '.comment-input-container',
    '[data-e2e="comment-input"]',
    '[data-e2e="comment-list"]',
    '.public-DraftEditor-content',
  ],
  /** 输入框容器（读占位文字、判断是否回复态用）。 */
  editorHolder: '.comment-input-inner-container, .comment-input-container, [data-e2e="comment-input"]',
  /** 按视口比例激活输入区（真机 1280×900 → 1088, 846）。 */
  activateRatio: { x: 0.85, y: 0.94 },
  /** 首次点击失败后再点两次（偏移 ±20px），总共最多 3 次。 */
  activateRetries: 3,
  activateOffset: 20,
  /** 点输入区后等焦点/布局稳定。 */
  activateWaitMs: 350,
  /** 等评论区打开：每 pollMs 轮询一次，最多 waitPanelMs（6 秒）。 */
  waitPanelMs: 6000,
  pollMs: 300,
  /** 发送按钮的几何门槛（真机 36×36；8–80 是容差）。 */
  sendTags: ['span', 'div', 'button'],
  sendMinSize: 8,
  sendMaxSize: 80,
  /** 「同一行」= 与编辑器垂直中心差小于这个值。 */
  rowTolerance: 40,
  /**
   * 2026-12-15 真机（图文带图）：预览把编辑器顶高（中心 839 → 775），发送箭头还在
   * (1203,839) → 与编辑器中心差 64 > rowTolerance=40，原「同一行」规则漏掉它。
   * 发送按钮的专属标记：span.wchsYBpK.jfGCpJo0 > svg > path[fill="#FE2C55"]。
   * 只在 `activeEditor.closest(editorHolder)` 容器内、按这个标记收窄候选（必须恰好 1 个）。
   */
  sendMark: 'path[fill="#FE2C55"]',
  /** Draft.js 需要真实按键事件：逐字延迟 45ms（要求 30–60 之间）。 */
  typeDelayMs: 45,
  /** 点发送后先等 2.5 秒回读；没看到再补读一次（**不重发**）。 */
  sendWaitMs: 2500,
  sendExtraWaitMs: 1500,
  /**
   * 二次验证（真机 2026-12-14）：点发送后抖音弹出「接收短信验证码 / 为确保是本人操作
   * 抖音账号…」。这不是「没点上」，是平台风控；只如实报 `need-verify`，绝不绕过。
   * 文案 + 容器双判据（容器改版时文案兜底）。
   */
  verifyWords: ['接收短信验证码', '使用原设备扫码', '获取验证码', '为确保是本人操作', '安全验证', '请完成下方验证', '请完成验证'],
  verifySelectors: [
    '#uc-second-verify',
    '.second-verify-mask',
    '.second-verify-panel',
    '.uc-ui-verify_sms-verify',
    '[class*="second-verify"]',
    '[class*="verify-panel"]',
  ],
}

/**
 * 单条作品的结构化详情（S-06）的 DOM 兜底选择器。
 *
 * 接口路（拦 `/aweme/detail/` 的 JSON 响应）是主路；只有 8 秒内没拦到 JSON 时
 * 才退到这里读页面文字。`video-player-digg` 等在视频页可能是 0×0 状态镜像
 * （真机实测），所以读不到就如实给 null，不拿 0 冒充。
 */
export const DETAIL = {
  digg: ['[data-e2e="video-player-digg"]'],
  comment: ['[data-e2e="video-player-comment"]', '[data-e2e="video-player-comment-icon"]'],
  share: ['[data-e2e="video-player-share"]', '[data-e2e="video-share-icon-container"]'],
  collect: ['[data-e2e="video-player-collect"]'],
  desc: ['[data-e2e="video-desc"]', '[data-e2e="detail-video-info"]'],
  author: ['[data-e2e="user-info"]'],
  statsRoot: '[data-e2e="detail-video-info"]',
}

/**
 * 分享视频卡到抖音私信（S-16）的选择器与按钮文案。
 *
 * 来源：helper `feed.py:1039-1095`（hover 分享 → 面板找人 → 发送）与
 * studio `lib/share.mjs`（`video-share-container` 面板、`video-share-icon-container`
 * 是视频页真实可见的分享按钮，`video-player-share` 常常是 0×0 镜像）。
 * 好友/发送控件由 share.js 的页内函数**精确全名 + 唯一命中**才打标记，不按坐标猜。
 */
export const SHARE = {
  button: ['[data-e2e="video-share-icon-container"]', '[data-e2e="video-player-share"]'],
  panel: '[data-e2e="video-share-container"]',
  searchInput: [
    '[data-e2e="video-share-container"] input[placeholder*="搜索"]',
    'input[placeholder*="搜索"]:not([data-e2e="searchbar-input"]):not([placeholder*="感兴趣"])',
  ],
  /** 面板里可能出现的发送/分享按钮文案（helper `share_send_texts`）。 */
  sendTexts: ['分享', '发送', '分享给TA', '分享给 TA', '确定', '确认分享'],
  /** 页内扫描后打在「唯一好友/发送按钮」上的标记属性。 */
  targetAttr: 'data-dsh-share-target',
  sendAttr: 'data-dsh-share-send',
  /** 私信里分享卡片的 class 特征（helper `dm_share_card`）。 */
  shareCard: '[class*="MessageItemShareAweme"]',
}

/**
 * 删除评论（2026-12-15 只读诊断 DIAG-delete §2 / §4；真机未点击过删除控件）。
 *
 * 视频页（scope own-comment，自己的评论/回复）：
 *   - 每条评论（含楼中楼）自己的「...」是 `[data-e2e="video-comment-more"]`，
 *     它的容器 id 是 `tooltip_<cid>`（可当 cid → item 的锚点）；
 *   - 这个控件平时 opacity:0，hover 那条评论后出现；**父 item 的子树里还包含
 *     子回复的 more**，所以必须按 `closest(comment-item) === 目标 item` 筛；
 *   - 点开后是 `.semi-tooltip-wrapper.semi-tooltip-wrapper-show[role=tooltip]`，
 *     自己是作者时文字精确是「删除评论」（没有 data-e2e）；不是作者时只有
 *     「举报评论」（`data-e2e="video-comment-more-report"`）——绝不能点举报。
 *
 * 创作者中心（scope others-comment-on-own-work，自己作品下别人的评论）：
 *   - 入口 `https://creator.douyin.com/creator-micro/interactive/comment`；
 *   - 评论行 class 是 CSS Modules 哈希（diagnostic 时的 `comment-content-text-*`、
 *     `username-*`、`operations-*`、`load-more-*`、`item-*` 都只按子串认）；
 *   - 行里**没有 cid 属性**：按 `username + 归一正文 (+ 是否在回复下)` 唯一匹配；
 *     操作项文字精确「回复 / 删除 / 举报」，只认该行自己的 operations（防点到子回复的删除）；
 *   - 「选择作品」抽屉里的 `.creator-unified-work` 也没有 aweme_id 属性，
 *     只能用 `aweme_id=` 的评论列表请求验证选中的是不是目标；
 *   - 确认框是否出现未真机验证，按 `dialogs` + 文案表处理（可能直接删，也可能弹框）。
 */
export const COMMENT_DELETE = {
  // 视频页
  videoMore: ['[data-e2e="video-comment-more"]'],
  videoAnchorPrefix: 'tooltip_',
  menuRoot: ['.semi-tooltip-wrapper.semi-tooltip-wrapper-show', '[role="tooltip"]'],
  menuContent: ['.semi-tooltip-content'],
  deleteOptionText: '删除评论',
  reportOptionText: '举报评论',
  reportOptionE2e: 'video-comment-more-report',
  // 创作者中心评论管理
  creatorUrl: 'https://creator.douyin.com/creator-micro/interactive/comment',
  creatorCommentText: '[class*="comment-content-text"]',
  creatorUsername: '[class*="username"]',
  // 作者本人的评论 username 里带 `<span class="tag-DAEcKE">作者</span>`（VERIFY-delete F1）；
  // 取昵称时剔除这个徽标子节点的文字（见 collectCreatorCommentRowsInPage）。
  creatorUsernameBadge: '[class*="tag"]',
  creatorOperations: '[class*="operations"]',
  creatorDeleteText: '删除',
  creatorLoadMore: '[class*="load-more"]',
  creatorWorkPicker: ['button:has-text("选择作品")', '[role="button"]:has-text("选择作品")'],
  creatorWorkTitle: '[class*="creator-unified-work-title"]',
  // 行 root 的 class 是 `creator-unified-work picker-…`（有同前缀的子孙 class，
  // 所以按**完整 class token** 认行，别用 [class*=] 把子孙也当行）。
  creatorWorkRow: '[class~="creator-unified-work"]',
  // 确认框（两个入口共用；真机未证实一定会弹，按有没有都处理）
  dialogs: [
    '[role="dialog"]',
    '[role="alertdialog"]',
    '.semi-modal',
    '.semi-modal-content',
    '[class*="semi-modal"]',
    '[class*="douyin-creator-interactive-modal"]',
  ],
  confirmButtonTexts: ['确认删除', '确定', '确认'],
}

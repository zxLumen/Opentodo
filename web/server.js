// Opentodo Web 服务端。
//
// 数据层**原样复用** mcp/lib/store.js —— 同一份 JSON 契约、同一把 mkdir 文件锁、
// 同一条原子 rename,所以 Web 版和桌面 App / opencode 插件 / MCP 读写的是完全一样的
// 东西,天然共存。ops 表在 ops.js(HTTP 与聊天的工具循环共用)。
//
// 访客隔离(B 方案):
//   - 每个访客一个随机 cid(写 cookie `zx_todo_cid`),数据落在 data/visitors/<cid>.json;
//     彼此、以及和站长的数据**完全隔离**。
//   - 站长:访问 `/?owner=<token>`(token 存 data/owner.token,启动时会打印)拿一个 owner cookie;
//     之后读写的是 OPENTODO_FILE(那份额可指向桌面 App 的 todos.json,天然同步)。
//   - 聊天配置 / 密钥、以及 LLM 对话**仅站长可用**(访客 403;访客仍可用本地快速模式与手动 UI)。
//
// 接口:
//   GET  /api/state              → { data, owner }（?since=<revision> 可 304）
//   POST /api/op   { op, ... }   → { data }
//   POST /api/sync { deviceId, state } → 合并后的权威状态（Mac / iOS）
//   POST /api/devices/pair       → 设备令牌（Bearer）
//   GET  /api/chat/state         → { config(掩码), providers, owner }
//   POST /api/chat/config|key|models → 仅站长
//   POST /api/chat               → SSE 流式对话(仅站长)

import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'
import { read, update, normalizeItem } from '../mcp/lib/store.js'
import { mergeData, mergeChanged } from '../mcp/lib/merge.js'
import { ops, runOp } from './ops.js'
import { renderTodayPage } from './today.js'
import { chatState, listModels, saveSettings, setApiKey } from './settings.js'
import { runChat } from './chat.js'
import { readChat, writeChat } from './chatstore.js'
import { pairDevice, findDevice, listDevices, revokeDevice, safeEqual } from './devices.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PORT = Number(process.env.PORT || 8787)
const DIST = path.join(HERE, 'dist')
// 运行期数据目录(访客 / 站长 / 对话 / 配置)。容器里用 OPENTODO_DATA_DIR 指到挂载卷(如 /data),
// 否则默认 ./data —— 注意默认目录在容器可写层,重建即丢,生产务必指到卷上。
const DATA_DIR = process.env.OPENTODO_DATA_DIR || path.join(HERE, 'data')
const VISITORS_DIR = path.join(DATA_DIR, 'visitors')
const OWNER_TOKEN_FILE = path.join(DATA_DIR, 'owner.token')

// 站长那份额:默认 web/data/todos.json;设 OPENTODO_FILE 指向桌面 App 那份即可两边同源。
const OWNER_FILE = process.env.OPENTODO_FILE || path.join(DATA_DIR, 'todos.json')
// 兜底:即便某处漏传 file,store.js 的 resolveFile() 也只会命中站长那份,**绝不会**误写到
// 桌面 App 的数据文件以外的第三方路径。
process.env.OPENTODO_FILE = OWNER_FILE
// 访客是否也能用 AI(走站长配的 provider/model/密钥)。默认**允许**;`OPENTODO_VISITOR_AI=0` 关闭。
const VISITOR_AI = process.env.OPENTODO_VISITOR_AI !== '0'
// 同一份规范化 state 的去重窗口。0 = 关闭(退回旧行为)。
// 客户端若每 200ms 全量推一次,服务端只做第一次合并,其余直接复用上次响应:
// 不读文件、不拿锁、不写盘、不做 merge。
// 注意:必须**长于**单设备放行间隔(5s)和真实客户端 45s 退避;这里给 10 分钟,
// 只要 todos.json 指纹没变,同一逻辑 state 就一直命中。命中会滑动续期。
const SYNC_DEDUPE_MS = Math.max(0, Number(process.env.OPENTODO_SYNC_DEDUPE_MS ?? 600000) || 0)
const SYNC_CACHE_MAX = 128
const SYNC_CACHE_BYTES_MAX = 32 * 1024 * 1024
// 单设备持续 >2 rps 只记 warn(30s 窗口),**不返回 429、不吊销 token**:
// 固定间隔的笨客户端收到 429 往往会更激进地重试,反而放大风暴。
const SYNC_RPS_WARN = Math.max(0, Number(process.env.OPENTODO_SYNC_RPS_WARN ?? 2) || 0)
const SYNC_RPS_WINDOW_MS = Math.max(1000, Number(process.env.OPENTODO_SYNC_RPS_WINDOW_MS ?? 30000) || 30000)
// 单设备 5s 内只放行 1 次同步(另加 10s >6 次的第二道闸)→ 429 + Retry-After。
// 判定发生在鉴权之后、readRawBody 之前:不 parse、不 merge、不写盘。
// 429 直接 Connection: close,延迟 50ms end 让 Caddy 写完在途 body,避免 502。
// 这是 2026-12-11 风暴后的硬闸:客户端每次推 40KB,先止血再谈实时性。
// 正常 Mac/iOS 的同步由本地变更防抖 + 45s 轮询触发,5s 一次足够。
const SYNC_LIMIT_MAX = Math.max(1, Number(process.env.OPENTODO_SYNC_LIMIT_MAX ?? 1) || 1)
const SYNC_LIMIT_WINDOW_MS = Math.max(
  1000,
  Number(process.env.OPENTODO_SYNC_LIMIT_WINDOW_MS ?? 5000) || 5000,
)
const SYNC_LIMIT_RETRY_AFTER = Math.max(
  1,
  Number(process.env.OPENTODO_SYNC_LIMIT_RETRY_AFTER ?? 60) || 60,
)
// 连续超限设备按 60s → 120s → 240s … 指数退避,封顶 15 分钟。
const SYNC_LIMIT_BACKOFF_MAX = Math.max(
  SYNC_LIMIT_RETRY_AFTER,
  Number(process.env.OPENTODO_SYNC_LIMIT_BACKOFF_MAX ?? 900) || 900,
)
// 10s 窗口 >6 次也直接 429(第二道闸,防 5s 窗口被边界绕过)。
// 10 分钟最多放行 6 次是「客户端无视 429」时的兜底开关,默认 0=关闭;
// 正常客户端每 5s 一次不会被它挡住,只有持续风暴才需要把它设成 6。
const SYNC_LIMIT_10S_MAX = Math.max(
  1,
  Number(process.env.OPENTODO_SYNC_LIMIT_10S_MAX ?? 6) || 6,
)
const SYNC_LIMIT_10S_WINDOW_MS = 10000
const SYNC_ACCEPT_MAX_10MIN = Math.max(
  0,
  Number(process.env.OPENTODO_SYNC_ACCEPT_MAX_10MIN ?? 0) || 0,
)
const SYNC_ACCEPT_WINDOW_MS = 10 * 60 * 1000
// 429 用 Connection: close,但不立即断:等 Caddy 把已在途的 40KB body 写完
// (默认 50ms)再 end,避免 broken pipe→502。期间应用层不读 body。
const SYNC_429_CLOSE_GRACE_MS = Math.max(
  0,
  Number(process.env.OPENTODO_SYNC_429_CLOSE_GRACE_MS ?? 50) || 0,
)

function ownerToken() {
  if (process.env.OPENTODO_OWNER_TOKEN) return process.env.OPENTODO_OWNER_TOKEN
  try {
    const t = fs.readFileSync(OWNER_TOKEN_FILE, 'utf8').trim()
    if (t) return t
  } catch {
    /* 还没有,生成 */
  }
  const t = crypto.randomBytes(16).toString('hex')
  fs.mkdirSync(DATA_DIR, { recursive: true })
  fs.writeFileSync(OWNER_TOKEN_FILE, t + '\n', { mode: 0o600 })
  return t
}

function parseCookies(req) {
  const out = {}
  const h = req.headers.cookie
  if (!h) return out
  for (const part of h.split(';')) {
    const i = part.indexOf('=')
    if (i < 0) continue
    const k = part.slice(0, i).trim()
    if (k) out[k] = decodeURIComponent(part.slice(i + 1).trim())
  }
  return out
}

/** 博客的会话 cookie —— 与 zxLumen-Blog/src/lib/auth.ts 一致 */
const BLOG_ADMIN_COOKIE = 'zx_admin'
/** 站长「以访客身份查看」用的 cookie(值是某访客的 cid);仅站长可设 */
const VIEW_COOKIE = 'zx_todo_view'

/** 访客首次进来时自带一个「使用提示」项目(几条说明当待办条目) */
const WELCOME_LIST = '使用提示'
const WELCOME_TIPS = [
  '点底部输入框回车,就能快速加一条待办',
  '按住条目可拖动排序;拖到左侧项目名上可移动过去',
  '点条目行尾的文件夹图标,给它一个分组',
  '底部可以直接和 AI 说话,比如「加一条 下周一交周报」',
  '左侧「项目」是互相独立的清单,可新建 / 改名 / 删除',
]

/** 访客数据文件不存在时,写入「使用提示」项目 + 若干条目 */
function ensureVisitorSeed(file) {
  if (fs.existsSync(file)) return
  try {
    const now = new Date().toISOString()
    update((d) => {
      d.lists = [WELCOME_LIST]
      WELCOME_TIPS.forEach((content, i) => {
        d.items.push(
          normalizeItem({ content, list: WELCOME_LIST, order: i + 1, createdAt: now, updatedAt: now }),
        )
      })
    }, file)
  } catch {
    /* 建种子失败不影响主流程 */
  }
}

/** 列出所有访客数据文件(供站长查看) */
function listVisitors() {
  let names = []
  try {
    names = fs.readdirSync(VISITORS_DIR).filter((f) => /^[a-f0-9]{16}\.json$/.test(f))
  } catch {
    return []
  }
  const out = []
  for (const f of names) {
    const cid = f.slice(0, 16)
    try {
      const fp = path.join(VISITORS_DIR, f)
      const d = JSON.parse(fs.readFileSync(fp, 'utf8'))
      const items = Array.isArray(d.items) ? d.items : []
      const active = items.filter(
        (it) => !it.archivedAt && (it.status === 'pending' || it.status === 'in_progress'),
      )
      out.push({
        cid,
        count: items.length,
        active: active.length,
        updatedAt: d.updatedAt || new Date(fs.statSync(fp).mtimeMs).toISOString(),
        sample: (active[0] || items[0])?.content ?? '',
      })
    } catch {
      /* 坏文件跳过 */
    }
  }
  out.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
  return out
}

/**
 * 校验博客的 `zx_admin` 会话:`<exp>.<hmac_sha256(exp, SESSION_SECRET)>`(hex),
 * 与博客 `auth.ts` 同一套算法。登录博客即视为本应用的站长;登出即失效。
 * 未配 SESSION_SECRET(或没带 cookie)则不算。
 */
function validBlogAdmin(req) {
  const secret = process.env.SESSION_SECRET
  if (!secret) return false
  const v = parseCookies(req)[BLOG_ADMIN_COOKIE]
  if (!v) return false
  const i = v.indexOf('.')
  if (i < 1) return false
  const exp = Number(v.slice(0, i))
  const sig = v.slice(i + 1)
  if (!Number.isFinite(exp) || exp < Date.now() || !sig) return false
  const expected = crypto.createHmac('sha256', secret).update(String(exp)).digest('hex')
  const a = Buffer.from(sig)
  const b = Buffer.from(expected)
  return a.length === b.length && crypto.timingSafeEqual(a, b)
}

/** 按 cookie 判定「站长 / 访客」,并给出该请求对应的数据文件 */
function resolveScope(req) {
  const c = parseCookies(req)
  const setCookies = []
  const token = ownerToken()
  // 设备令牌(配对后 Mac / iOS 用 Bearer,不再携带站长口令)
  let device = null
  const auth = String(req.headers.authorization || '')
  if (auth.startsWith('Bearer ')) {
    device = findDevice(DATA_DIR, auth.slice(7).trim())
  }
  // 站长:① 设备令牌 ② 博客登录态(SSO,推荐) ③ 直接访问用的 owner token(兜底)
  const owner = !!device || (!!token && c.zx_todo_owner === token) || validBlogAdmin(req)
  let cid = c.zx_todo_cid
  if (!/^[a-f0-9]{16}$/.test(cid || '')) {
    cid = crypto.randomBytes(8).toString('hex')
    setCookies.push(`zx_todo_cid=${cid}; Path=/; Max-Age=31536000; SameSite=Lax; HttpOnly`)
  }
  // 站长可「切到某个访客」查看/管理其数据:owner + zx_todo_view=<访客 cid>
  const view = c[VIEW_COOKIE]
  const viewing = owner && /^[a-f0-9]{16}$/.test(view || '') ? view : null
  const file =
    owner && !viewing ? OWNER_FILE : path.join(VISITORS_DIR, `${viewing || cid}.json`)
  // 访客首次访问:给一份「使用提示」种子
  if (!owner && !viewing) ensureVisitorSeed(file)
  return { owner, device, cid, viewing, file, setCookies }
}

/** 该请求对应的「数据域」键(对话文件按此命名):站长 `owner`;访客各自的 cid;站长查看时用被查看者的 cid */
function scopeKey(scope) {
  return scope.viewing || (scope.owner ? 'owner' : scope.cid)
}

function send(res, status, body, headers = {}) {
  const payload = typeof body === 'string' ? body : JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': typeof body === 'string' ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
  })
  res.end(payload)
}

async function readRawBody(req) {
  const chunks = []
  for await (const c of req) chunks.push(c)
  return Buffer.concat(chunks)
}

async function readBody(req) {
  const text = (await readRawBody(req)).toString('utf8')
  if (!text.trim()) return {}
  return JSON.parse(text)
}

/** 数据文件指纹:缓存命中前用它确认文件没被别的端点改过。 */
function fileStamp(file) {
  try {
    const st = fs.statSync(file)
    return { mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, size: st.size, ino: st.ino }
  } catch {
    return null
  }
}

function sameStamp(a, b) {
  return !!a && !!b && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs && a.size === b.size && a.ino === b.ino
}

/**
 * 从原始 body 头部抠 deviceId,避免为了查缓存而 JSON.parse 整份 40KB state。
 * 只匹配 `{"deviceId":"..."`(允许前导空白);失败就回落到完整 parse。
 * deviceId 正常是 hex/uuid,含转义字符时直接放弃,交给 parse 保证正确。
 */
function fastDeviceId(raw) {
  const head = raw.subarray(0, 256).toString('utf8')
  const m = /^\s*\{\s*"deviceId"\s*:\s*"([^"\\]{1,80})"/.exec(head)
  return m ? m[1] : null
}

/** 响应 ETag:revision + 文件指纹。revision 变了或文件重写都会变。 */
function stateEtag(data, st) {
  const rev = Number(data?.revision) || 0
  return `"${rev.toString(16)}-${Math.round(st?.mtimeMs || 0).toString(16)}-${(st?.size || 0).toString(16)}-${(st?.ino || 0).toString(16)}"`
}

/**
 * 去重指纹只覆盖 v3 数据契约的顶层字段。
 * 旧实现把整份 state 都算进哈希:客户端只要附加任何每次都变的顶层元数据
 * (时间戳/序号等),5s 内也永远命不中,dedup 会恒为 0。这些字段不参与合并,
 * 必须剔除;items 里的未知字段仍保留(如 note),因为 normalizeItem 会原样
 * 保留它们,剔除会有丢备注的风险。
 */
const SYNC_STATE_KEYS = [
  'version',
  'items',
  'lists',
  'tombstones',
  'listTombstones',
  'listRenames',
]
const SYNC_DIGEST_IGNORED = new Set([
  'revision',
  'updatedAt',
  'listsUpdatedAt',
  'clientTime',
  'syncedAt',
  'syncAt',
  'serverTime',
  'lastSyncAt',
  'lastSeenAt',
  'nonce',
  'seq',
  'ts',
])

// 定位用:开启后对「同一设备相邻两次 stateDigest 不同」的请求做字段级 diff,
// 每设备最多 10s 一条,只打印路径、不打印内容。生产靠它抓客户端每次游走的字段。
const SYNC_DEBUG = process.env.OPENTODO_SYNC_DEBUG === '1'
const syncLastState = new Map()

/** 递归列出 a→b 变化的字段路径;items/tombstones 按 id 对齐,避免数组顺序噪声。 */
function stateDiffPaths(a, b, path, out, limit = 16) {
  if (out.length >= limit || a === b) return
  if (a == null || b == null || typeof a !== 'object' || typeof b !== 'object') {
    out.push(path)
    return
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b)) {
      out.push(path)
      return
    }
    const keyOf = (x, i) =>
      x && typeof x === 'object' && typeof x.id === 'string' ? `id:${x.id}` : `#${i}`
    const am = new Map(a.map((x, i) => [keyOf(x, i), x]))
    const bm = new Map(b.map((x, i) => [keyOf(x, i), x]))
    for (const k of new Set([...am.keys(), ...bm.keys()])) {
      stateDiffPaths(am.get(k), bm.get(k), `${path}[${k}]`, out, limit)
      if (out.length >= limit) return
    }
    return
  }
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
    stateDiffPaths(a[k], b[k], `${path}.${k}`, out, limit)
    if (out.length >= limit) return
  }
}

/** 稳定序列化:对象键排序、数组保持顺序(调用方按需先排序)。 */
function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (value && typeof value === 'object') {
    const keys = Object.keys(value)
      .filter((k) => !SYNC_DIGEST_IGNORED.has(k))
      .sort()
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

/** /api/sync 去重键 = 规范化 state 的 sha256(只看契约字段、不看易变元数据)。 */
function stateDigest(state) {
  const src = {}
  if (state && typeof state === 'object') {
    for (const k of SYNC_STATE_KEYS) {
      if (Object.prototype.hasOwnProperty.call(state, k)) src[k] = state[k]
    }
  }
  const byId = (a, b) => String(a?.id ?? '').localeCompare(String(b?.id ?? ''))
  const byName = (a, b) => String(a?.name ?? '').localeCompare(String(b?.name ?? ''))
  const byRename = (a, b) => {
    const x = `${a?.from ?? ''}\u0000${a?.to ?? ''}\u0000${a?.at ?? ''}`
    const y = `${b?.from ?? ''}\u0000${b?.to ?? ''}\u0000${b?.at ?? ''}`
    return x < y ? -1 : x > y ? 1 : 0
  }
  if (Array.isArray(src.items)) src.items = [...src.items].sort(byId)
  if (Array.isArray(src.tombstones)) src.tombstones = [...src.tombstones].sort(byId)
  if (Array.isArray(src.listTombstones)) src.listTombstones = [...src.listTombstones].sort(byName)
  if (Array.isArray(src.listRenames)) src.listRenames = [...src.listRenames].sort(byRename)
  return crypto.createHash('sha256').update(canonicalJson(src)).digest('hex')
}

/** /api/sync 去重缓存:key = stateDigest(state)。 */
const syncCache = new Map()
const syncInflight = new Map()
const syncDevices = new Map()
const syncLimitHits = new Map()
const syncStats = { total: 0, dedup: 0, merged: 0, writes: 0, rpsWarn: 0, limited: 0, lastSyncAt: null }
let syncCacheBytes = 0

/**
 * 记录单设备请求(含被 429 的请求),供 /api/health 的 per-device 速率使用。
 * 速率按最近 SYNC_RPS_WINDOW_MS 的时间戳计算,长期保留每设备 total/limited/dedup/merged。
 */
function noteDeviceRequest(deviceId, now, name = null) {
  let d = syncDevices.get(deviceId)
  if (!d) {
    d = {
      hits: [],
      warnedAt: 0,
      since: now,
      name: null,
      total: 0,
      limited: 0,
      dedup: 0,
      merged: 0,
      lastAt: 0,
      lastRps: 0,
      debugLoggedAt: 0,
      lastDigestDiff: null,
    }
    syncDevices.set(deviceId, d)
  }
  if (name) d.name = name
  d.total += 1
  d.lastAt = now
  d.hits.push(now)
  const cutoff = now - SYNC_RPS_WINDOW_MS
  let drop = 0
  while (drop < d.hits.length && d.hits[drop] < cutoff) drop += 1
  if (drop) d.hits.splice(0, drop)
  if (d.hits.length > 10000) d.hits.splice(0, d.hits.length - 10000)
  d.lastRps = deviceRps(d, now)
  return d
}

/** 持续超过阈值只 warn,不限流。窗口填满 90% 才判定,避免刚启动的请求被误报。 */
function noteSyncRate(deviceId, d, now) {
  if (!d || SYNC_RPS_WARN <= 0) return
  const elapsed = Math.min(SYNC_RPS_WINDOW_MS, now - d.since)
  if (elapsed < SYNC_RPS_WINDOW_MS * 0.9) return
  const rps = d.hits.length / (elapsed / 1000)
  if (rps <= SYNC_RPS_WARN) return
  if (now - d.warnedAt < SYNC_RPS_WINDOW_MS) return
  d.warnedAt = now
  syncStats.rpsWarn += 1
  console.warn(
    `[sync_rps_warn] device=${deviceId} rps=${rps.toFixed(2)} requests=${d.hits.length} window=${Math.round(elapsed / 1000)}s action=log_only`,
  )
}

/** 当前窗口内的实测 rps;少于 1 个采样点时按 0 处理。 */
function deviceRps(d, now) {
  if (!d || d.hits.length === 0) return 0
  const cutoff = now - SYNC_RPS_WINDOW_MS
  let n = 0
  for (let i = d.hits.length - 1; i >= 0 && d.hits[i] >= cutoff; i--) n += 1
  if (n === 0) return 0
  const first = d.hits[d.hits.length - n]
  const span = Math.max(1000, now - first)
  return Math.round((n / (span / 1000)) * 100) / 100
}

/**
 * 单设备限流:
 *   1) 5s 窗口内 >SYNC_LIMIT_MAX(默认 1)次;
 *   2) 10s 窗口内 >SYNC_LIMIT_10S_MAX(默认 6)次;
 *   3) 可选兜底:10 分钟内放行 >SYNC_ACCEPT_MAX_10MIN(默认 0=关)。
 * 被拒绝的请求也计入 1)/2) 窗口,持续风暴时窗口一直满。
 * 只按 Bearer 设备 id 计数;返回 0=放行,否则返回 Retry-After 秒数。
 * 连续超限指数退避 60→120→…→900s,重新放行后 strikes 归零。
 */
function isSyncLimited(deviceId, now) {
  if (!deviceId) return 0
  let d = syncLimitHits.get(deviceId)
  if (!d) {
    d = { hits: [], accepted: [], loggedAt: 0, strikes: 0 }
    syncLimitHits.set(deviceId, d)
  }
  d.hits.push(now)
  const cutoff10 = now - SYNC_LIMIT_10S_WINDOW_MS
  let drop = 0
  while (drop < d.hits.length && d.hits[drop] <= cutoff10) drop += 1
  if (drop) d.hits.splice(0, drop)
  const cutoff5 = now - SYNC_LIMIT_WINDOW_MS
  let count5 = 0
  for (let i = d.hits.length - 1; i >= 0 && d.hits[i] > cutoff5; i--) count5 += 1
  const count10 = d.hits.length

  const cutoffAccept = now - SYNC_ACCEPT_WINDOW_MS
  drop = 0
  while (drop < d.accepted.length && d.accepted[drop] <= cutoffAccept) drop += 1
  if (drop) d.accepted.splice(0, drop)

  const over5 = count5 > SYNC_LIMIT_MAX
  const over10 = count10 > SYNC_LIMIT_10S_MAX
  const overAccept = SYNC_ACCEPT_MAX_10MIN > 0 && d.accepted.length >= SYNC_ACCEPT_MAX_10MIN
  if (!over5 && !over10 && !overAccept) {
    d.strikes = 0
    d.accepted.push(now)
    return 0
  }
  d.strikes = Math.min(d.strikes + 1, 16)
  const retryAfter = Math.min(
    SYNC_LIMIT_RETRY_AFTER * 2 ** (d.strikes - 1),
    SYNC_LIMIT_BACKOFF_MAX,
  )
  if (now - d.loggedAt >= SYNC_LIMIT_10S_WINDOW_MS) {
    d.loggedAt = now
    console.warn(
      `[sync_limited] device=${deviceId} requests5s=${count5} requests10s=${count10} ` +
        `accepted10m=${d.accepted.length} strikes=${d.strikes} retry_after=${retryAfter}s action=429`,
    )
  }
  return retryAfter
}

/**
 * 429:不 readRawBody、不 parse、不 merge、不写盘;响应头直接 Connection: close。
 * 先写 head+body,延迟 SYNC_429_CLOSE_GRACE_MS 再 end:
 * 给 Caddy 一点时间把在途 40KB 写完,避免上游提前断连造成 broken pipe→502。
 * 这段时间不读 body、不占应用缓冲。
 */
function send429WithoutReading(req, res, retryAfter) {
  const payload = JSON.stringify({ error: '同步过于频繁,请稍后重试', retryAfter })
  res.writeHead(429, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(payload),
    'Retry-After': String(retryAfter),
    Connection: 'close',
  })
  res.write(payload)
  const timer = setTimeout(() => {
    try {
      res.end()
    } catch {
      /* socket 可能已被对端关掉 */
    }
  }, SYNC_429_CLOSE_GRACE_MS)
  timer.unref?.()
}

function cacheDelete(key) {
  const v = syncCache.get(key)
  if (!v) return
  syncCacheBytes -= v.bytes
  syncCache.delete(key)
}

function cacheSet(key, hit) {
  const prev = syncCache.get(key)
  if (prev) syncCacheBytes -= prev.bytes
  hit.bytes = Buffer.byteLength(hit.body)
  hit.dedupBytes = hit.dedupBody ? Buffer.byteLength(hit.dedupBody) : hit.bytes
  syncCache.set(key, hit)
  syncCacheBytes += hit.bytes
}

function pruneSyncCache(now) {
  for (const [k, v] of syncCache) {
    if (now - v.at > Math.max(SYNC_DEDUPE_MS * 10, 60_000)) cacheDelete(k)
  }
  for (const [id, d] of syncDevices) {
    if (now - (d.hits[d.hits.length - 1] || 0) > SYNC_RPS_WINDOW_MS * 4) syncDevices.delete(id)
  }
  for (const [id, d] of syncLimitHits) {
    if (now - (d.hits[d.hits.length - 1] || 0) > SYNC_LIMIT_WINDOW_MS * 4) syncLimitHits.delete(id)
  }
  while (syncCache.size > SYNC_CACHE_MAX || syncCacheBytes > SYNC_CACHE_BYTES_MAX) {
    const oldest = syncCache.keys().next().value
    if (oldest === undefined) break
    cacheDelete(oldest)
  }
}

function syncPayload(res, hit, extra = {}) {
  const dedup = !!extra.dedup
  const body = dedup && hit.dedupBody ? hit.dedupBody : hit.body
  const changed = dedup ? false : hit.changed
  res.writeHead(200, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': dedup && hit.dedupBody ? hit.dedupBytes : hit.bytes,
    ETag: hit.etag,
    'X-Opentodo-Revision': String(hit.revision),
    'X-Opentodo-Changed': changed ? '1' : '0',
    'X-Opentodo-Dedup': dedup ? '1' : '0',
    'X-Opentodo-Writes': changed ? '1' : '0',
  })
  return res.end(body)
}

/** 追加一条 Set-Cookie(不覆盖已设的) */
function addCookie(res, cookie) {
  const cur = res.getHeader('Set-Cookie')
  const arr = Array.isArray(cur) ? cur : cur ? [cur] : []
  arr.push(cookie)
  res.setHeader('Set-Cookie', arr)
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
}

/** 可压缩的文本类型(其余如图片/字体不压) */
const COMPRESSIBLE = /^(text\/|application\/(json|javascript)|image\/svg)/

/** 带 hash 的构建产物可长期强缓存;HTML 必须回源校验(否则拿到旧壳引旧资源) */
const CACHE_IMMUTABLE = 'public, max-age=31536000, immutable'
const CACHE_HTML = 'no-cache'

/** 按 Accept-Encoding 选一种压缩(优先 brotli);不支持则 null */
function pickEncoding(req) {
  const ae = String(req.headers['accept-encoding'] ?? '')
  if (/\bbr\b/.test(ae)) return 'br'
  if (/\bgzip\b/.test(ae)) return 'gzip'
  return null
}

const brParams = { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 } }
function compress(buf, enc) {
  return enc === 'br' ? zlib.brotliCompressSync(buf, brParams) : zlib.gzipSync(buf, { level: 6 })
}

/** 带 Content-Encoding 的响应。`cacheKey`(内容随文件 mtime+size 固定时才给)为空则不缓存 */
const compressCache = new Map() // `${cacheKey}:${enc}` -> Buffer
function sendBuffer(res, status, type, buf, enc, cacheKey) {
  const headers = { 'Content-Type': type }
  let body = buf
  if (enc && COMPRESSIBLE.test(type)) {
    if (cacheKey) {
      const key = `${cacheKey}:${enc}`
      let compressed = compressCache.get(key)
      if (!compressed) {
        if (compressCache.size > 500) compressCache.clear()
        compressed = compress(buf, enc)
        compressCache.set(key, compressed)
      }
      body = compressed
    } else {
      body = compress(buf, enc)
    }
    headers['Content-Encoding'] = enc
  }
  headers['Content-Length'] = body.length
  res.writeHead(status, headers)
  res.end(body)
}

let indexCache = null // { mtimeMs, size, raw }
function readIndexTemplate() {
  const p = path.join(DIST, 'index.html')
  const st = fs.statSync(p)
  if (!indexCache || indexCache.mtimeMs !== st.mtimeMs || indexCache.size !== st.size) {
    indexCache = { mtimeMs: st.mtimeMs, size: st.size, raw: fs.readFileSync(p, 'utf8') }
  }
  return indexCache.raw
}

/** 首屏 bootstrap:把首帧要用的数据内联进 HTML,省掉「JS 下载 → 再发 API」一个往返 */
function bootFor(scope) {
  const boot = { state: null, owner: !!scope.owner, viewing: scope.viewing ?? null, chat: null, history: { messages: [] } }
  try {
    boot.state = read(scope.file)
  } catch {
    /* ignore */
  }
  try {
    boot.chat = chatState(scope.owner, VISITOR_AI)
  } catch {
    /* ignore */
  }
  try {
    boot.history = readChat(DATA_DIR, scopeKey(scope))
  } catch {
    /* ignore */
  }
  return boot
}

function injectBoot(html, boot) {
  // 注意转义 `<`,避免数据里出现 </script> 截断脚本
  const json = JSON.stringify(boot).replace(/</g, '\\u003c')
  const tag = `<script>window.__BOOT__=${json}</script>`
  return html.includes('<head>') ? html.replace('<head>', `<head>${tag}`) : tag + html
}

/** 根路径 / SPA 回落:注入 boot,内容随数据变,用 ETag 走 304 */
function serveIndex(req, res, enc, scope) {
  const html = injectBoot(readIndexTemplate(), bootFor(scope))
  const etag = `"${crypto.createHash('sha1').update(html).digest('hex').slice(0, 20)}"`
  res.setHeader('Cache-Control', CACHE_HTML)
  res.setHeader('ETag', etag)
  res.setHeader('Vary', 'Accept-Encoding')
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304)
    return res.end()
  }
  // 内容随数据变,不缓存压缩结果(HTML 很小,每次现压可忽略)
  sendBuffer(res, 200, MIME['.html'], Buffer.from(html), enc, '')
}

/**
 * 生产:把 vite 的 dist/ 当静态站点发。
 *   - `/assets/*`(带 hash)→ 强缓存 immutable;其余文件 no-cache。
 *   - 缺失的静态资源(带扩展名或 /assets/*)→ 真 404,绝不回落成 HTML(否则 MIME 错、白等)。
 *   - 无扩展名的未知路径 → 回落 index.html(SPA),并内联 __BOOT__。
 */
function serveStatic(req, res, pathname, scope) {
  if (!fs.existsSync(DIST)) {
    return send(res, 404, 'client 还没构建:先跑 `npm run build`(开发时用 `npm run dev`)')
  }

  const relRaw = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '')
  let rel = relRaw
  try {
    rel = decodeURIComponent(relRaw)
  } catch {
    /* 保持原样 */
  }

  const abs = path.resolve(DIST, rel)
  const within = abs === DIST || abs.startsWith(DIST + path.sep)
  const isFile = within && fs.existsSync(abs) && fs.statSync(abs).isFile()
  const isHashedAsset = rel.startsWith('assets/')
  const hasExt = path.extname(rel) !== ''
  const enc = pickEncoding(req)

  // 只有「非 index.html 的真实文件」才走文件分支(带 hash 的产物强缓存)。
  // 根 / 与 SPA 回落、以及任何 index.html 都走注入分支。
  if (isFile && path.basename(abs) !== 'index.html') {
    const st = fs.statSync(abs)
    const etag = `"${st.size.toString(16)}-${Math.round(st.mtimeMs).toString(16)}"`
    res.setHeader('Cache-Control', isHashedAsset ? CACHE_IMMUTABLE : CACHE_HTML)
    res.setHeader('ETag', etag)
    res.setHeader('Vary', 'Accept-Encoding')
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304)
      return res.end()
    }
    const type = MIME[path.extname(abs)] || 'application/octet-stream'
    sendBuffer(res, 200, type, fs.readFileSync(abs), enc, `${abs}:${st.mtimeMs}:${st.size}`)
    return
  }

  // 缺失的静态资源(带扩展名或 /assets/*)→ 真 404,绝不回落成 HTML
  if (!isFile && (isHashedAsset || hasExt)) return send(res, 404, 'not found')
  return serveIndex(req, res, enc, scope)
}

/** SSE 流式对话(仅站长) */
async function handleChat(req, res, scope) {
  const body = await readBody(req)
  const messages = Array.isArray(body.messages)
    ? body.messages
        .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
        .slice(-20)
    : []
  const currentList = typeof body.list === 'string' && body.list ? body.list : '收件箱'

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  })
  const sendEvent = (obj) => {
    try {
      res.write(`data: ${JSON.stringify(obj)}\n\n`)
    } catch {
      /* 客户端断了 */
    }
  }

  const ac = new AbortController()
  req.on('close', () => ac.abort())

  try {
    const { text, ops: applied } = await runChat({
      messages,
      currentList,
      file: scope.file,
      onEvent: (e) => sendEvent(e),
      signal: ac.signal,
    })
    sendEvent({ done: true, text, ops: applied })
  } catch (err) {
    if (!ac.signal.aborted) {
      sendEvent({ error: err instanceof Error ? err.message : String(err) })
    }
  } finally {
    res.end()
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`)
  const { pathname } = url

  try {
    // `/?owner=<token>`:认领站长身份(种 owner cookie 后跳回)
    const ownerParam = url.searchParams.get('owner')
    if (ownerParam !== null) {
      if (ownerParam === ownerToken()) {
        res.setHeader(
          'Set-Cookie',
          `zx_todo_owner=${ownerParam}; Path=/; Max-Age=31536000; SameSite=Lax; HttpOnly`,
        )
        url.searchParams.delete('owner')
        res.writeHead(302, { Location: url.pathname + url.search })
        return res.end()
      }
      return send(res, 403, 'owner token 不对')
    }

    const scope = resolveScope(req)
    if (scope.setCookies.length) res.setHeader('Set-Cookie', scope.setCookies)
    const ownerOnly = () => send(res, 403, { error: '仅站长可用' })

    if (pathname === '/api/health') {
      const healthNow = Date.now()
      const perDevice = [...syncDevices.entries()]
        .map(([id, d]) => {
          const lastRps = d.lastRps || deviceRps(d, healthNow)
          return {
            id,
            name: scope.owner ? d.name ?? null : null,
            total: d.total,
            lastRps,
            rps: lastRps,
            limited: d.limited,
            dedup: d.dedup,
            merged: d.merged,
            lastAt: d.lastAt ? new Date(d.lastAt).toISOString() : null,
            lastDigestDiff: d.lastDigestDiff ?? null,
          }
        })
        .sort((a, b) => b.total - a.total)
      const limitedTop = [...perDevice]
        .filter((d) => d.limited > 0)
        .sort((a, b) => b.limited - a.limited)
        .slice(0, 5)
        .map(({ id, limited, lastRps, lastAt }) => ({ id, limited, lastRps, lastAt }))
      const accepted = syncStats.dedup + syncStats.merged
      const dedupePct = accepted ? Math.round((syncStats.dedup / accepted) * 1000) / 10 : 0
      const dedupePctOfTotal = syncStats.total
        ? Math.round((syncStats.dedup / syncStats.total) * 1000) / 10
        : 0
      return send(res, 200, {
        ok: true,
        owner: scope.owner,
        device: scope.device?.name ?? null,
        // 显式计数名:验收脚本直接读 sync_dedup。
        sync_dedup: syncStats.dedup,
        sync_total: syncStats.total,
        sync_merged: syncStats.merged,
        sync_writes: syncStats.writes,
        sync_rps_warn: syncStats.rpsWarn,
        sync_limited: syncStats.limited,
        // 便捷别名:部署验收直接 grep `dedup` / `limited` / `limitMax`。
        dedup: syncStats.dedup,
        limited: syncStats.limited,
        limitMax: SYNC_LIMIT_MAX,
        limitWindowMs: SYNC_LIMIT_WINDOW_MS,
        limit10sMax: SYNC_LIMIT_10S_MAX,
        limit10minMax: SYNC_ACCEPT_MAX_10MIN,
        retryAfterS: SYNC_LIMIT_RETRY_AFTER,
        limitBackoffMaxS: SYNC_LIMIT_BACKOFF_MAX,
        dedupePct,
        dedupePctOfTotal,
        // per-device 速率:按最近 rpsWindowMs 的请求时间戳计算;429 也计入。
        sync_per_device: perDevice,
        devices: perDevice,
        limitedTop,
        sync: {
          ...syncStats,
          dedupePct,
          dedupePctOfTotal,
          windowMs: SYNC_DEDUPE_MS,
          rpsWarnThreshold: SYNC_RPS_WARN,
          rpsWindowMs: SYNC_RPS_WINDOW_MS,
          limitMax: SYNC_LIMIT_MAX,
          limitWindowMs: SYNC_LIMIT_WINDOW_MS,
          limit10sMax: SYNC_LIMIT_10S_MAX,
          limit10minMax: SYNC_ACCEPT_MAX_10MIN,
          retryAfterS: SYNC_LIMIT_RETRY_AFTER,
          limitBackoffMaxS: SYNC_LIMIT_BACKOFF_MAX,
        },
      })
    }

    // 浏览器默认会探 /favicon.ico;给 204,避免 /today 出现一条 404 控制台错误。
    if (pathname === '/favicon.ico') {
      res.writeHead(204, { 'Cache-Control': 'public, max-age=86400' })
      return res.end()
    }

    /* ---------- 今天办(内联 HTML,手机优先;与 /api/state 同一 scope 文件) ---------- */
    if ((pathname === '/today' || pathname === '/today/') && req.method === 'GET') {
      let data
      try {
        data = read(scope.file)
      } catch {
        data = { revision: 0, items: [] }
      }
      const html = renderTodayPage({ data, owner: scope.owner, now: new Date() })
      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('Vary', 'Accept-Encoding')
      return sendBuffer(res, 200, MIME['.html'], Buffer.from(html), pickEncoding(req), '')
    }

    if (pathname === '/api/state' && req.method === 'GET') {
      const data = read(scope.file)
      // 轻量轮询:revision 没变就 304,连 JSON 都不用传。
      const since = Number(url.searchParams.get('since'))
      if (Number.isFinite(since) && since > 0 && since === data.revision) {
        res.writeHead(304, { 'Cache-Control': 'no-store' })
        return res.end()
      }
      return send(res, 200, { data, owner: scope.owner, viewing: scope.viewing })
    }

    /* ---------- 多端同步(仅站长 / 设备令牌) ---------- */
    if (pathname === '/api/devices/pair' && req.method === 'POST') {
      const body = await readBody(req)
      const given = typeof body.ownerToken === 'string' ? body.ownerToken : ''
      if (!safeEqual(given, ownerToken())) return send(res, 403, { error: '站长口令不对' })
      const name = typeof body.name === 'string' ? body.name : '未命名设备'
      const device = pairDevice(DATA_DIR, name)
      return send(res, 200, { ...device, serverTime: new Date().toISOString() })
    }

    if (pathname === '/api/devices' && req.method === 'GET') {
      if (!scope.owner) return ownerOnly()
      return send(res, 200, { devices: listDevices(DATA_DIR) })
    }

    if (pathname === '/api/devices/revoke' && req.method === 'POST') {
      if (!scope.owner) return ownerOnly()
      const body = await readBody(req)
      const id = typeof body.id === 'string' ? body.id : ''
      if (!id) return send(res, 400, { error: '缺少设备 id' })
      if (scope.device?.id === id) return send(res, 400, { error: '不能撤销当前正在使用的设备' })
      const ok = revokeDevice(DATA_DIR, id)
      return send(res, ok ? 200 : 404, ok ? { ok: true } : { error: '设备不存在' })
    }

    if (pathname === '/api/sync' && req.method === 'POST') {
      // Bearer 令牌无效(典型:设备已被吊销)→ 401;语义比 403 准确,
      // 也便于验收脚本区分「设备被拒」和「没有站长权限」。同样在读 body 之前。
      if (String(req.headers.authorization || '').startsWith('Bearer ') && !scope.device) {
        return send(res, 401, { error: '设备令牌无效或已吊销' })
      }
      if (!scope.owner) return send(res, 403, { error: '仅站长可用' })
      if (scope.viewing) return send(res, 403, { error: '查看访客时不能同步' })

      const now = Date.now()
      syncStats.total += 1
      syncStats.lastSyncAt = new Date(now).toISOString()

      // 同一设备 5s 内只放行 1 次(10s >6 次也 429):不 parse、不 merge、不写盘。
      // 429 直接 Connection: close;限流键用 Bearer 设备 id
      // (浏览器 owner cookie 没有稳定设备键,不做限流)。
      // 被拒绝的请求也计入窗口,持续风暴时设备会一直 429,直到安静满一个窗口。
      const authId = scope.device?.id ? String(scope.device.id).slice(0, 80) : null
      const deviceStat = authId
        ? noteDeviceRequest(authId, now, scope.device?.name ?? null)
        : null
      const retryAfter = isSyncLimited(authId, now)
      if (retryAfter > 0) {
        syncStats.limited += 1
        if (deviceStat) deviceStat.limited += 1
        return send429WithoutReading(req, res, retryAfter)
      }

      const raw = await readRawBody(req)

      let body
      try {
        body = JSON.parse(raw.toString('utf8') || '{}')
      } catch {
        return send(res, 400, { error: '请求体必须是 JSON' })
      }
      const state = body?.state
      if (!state || typeof state !== 'object' || !Array.isArray(state.items)) {
        return send(res, 400, { error: 'state 必须是完整的 TodoFile' })
      }
      if (state.items.length > 20000) {
        return send(res, 413, { error: '待办数量超过上限' })
      }

      // 速率告警仍按设备维度统计(限流已经在读 body 之前按 Bearer 设备做过)。
      const deviceId = String(body.deviceId || authId || fastDeviceId(raw) || 'unknown').slice(0, 80)
      const rateStat = deviceStat || noteDeviceRequest(deviceId, now, null)
      noteSyncRate(deviceId, rateStat, now)

      // 去重键 = 规范化 state 的 sha256。只覆盖 v3 契约字段,
      // 客户端每次附加的 syncedAt/ts 等顶层元数据不再把缓存冲掉。
      const key = stateDigest(state)

      // 差异探针:同一设备相邻两次 digest 不同时,打印到底哪些字段在游走。
      // 只打印路径,不打印内容;每设备最多 10s 一条。真实客户端复发时靠它定名。
      if (SYNC_DEBUG && deviceId) {
        const prev = syncLastState.get(deviceId)
        if (prev) {
          const paths = []
          stateDiffPaths(prev.state, state, 'state', paths)
          if (paths.length) {
            rateStat.lastDigestDiff = paths.slice(0, 16)
            if (now - (rateStat.debugLoggedAt || 0) >= 10000) {
              rateStat.debugLoggedAt = now
              console.warn(
                `[sync_digest_diff] device=${deviceId} digest=${
                  prev.key === key ? 'same' : 'changed'
                } paths=${paths.join(',')}`,
              )
            }
          }
        }
        syncLastState.set(deviceId, { key, state, at: now })
        if (syncLastState.size > 256) {
          const oldest = syncLastState.keys().next().value
          if (oldest !== undefined) syncLastState.delete(oldest)
        }
      }

      /** 命中条件:同规范化 state、10 分钟内、且数据文件没被别的端点改过。 */
      const lookup = () => {
        if (SYNC_DEDUPE_MS <= 0) return null
        const c = syncCache.get(key)
        if (c && now - c.at < SYNC_DEDUPE_MS && sameStamp(c.stamp, fileStamp(scope.file))) return { hit: c }
        const p = syncInflight.get(key)
        if (p && now - p.at < SYNC_DEDUPE_MS) return { pending: p }
        return null
      }

      // 同一份逻辑 state,10 分钟内且 todos.json 没被别人改过 → 去重。
      // 命中时把缓存时间滑到 now:持续同 state 的推送只真正 merge 一次,
      // 不会因为 TTL 到期再 parse+merge 一遍。
      const pre = lookup()
      if (pre) {
        syncStats.dedup += 1
        rateStat.dedup += 1
        if (pre.hit) pre.hit.at = now
        return syncPayload(res, pre.hit || (await pre.pending.promise), { dedup: true })
      }

      syncStats.merged += 1
      rateStat.merged += 1
      const task = (async () => {
        const { data, changed } = update(
          (d) => {
            const merged = mergeData(d, state)
            if (mergeChanged(d, merged)) {
              d.items = merged.items
              d.lists = merged.lists
              d.tombstones = merged.tombstones
              d.listTombstones = merged.listTombstones
              d.listRenames = merged.listRenames
              d.listsUpdatedAt = merged.listsUpdatedAt
              d.version = 3
            }
            return merged
          },
          scope.file,
          { onlyIfChanged: true },
        )
        const st = fileStamp(scope.file)
        const payload = {
          data,
          revision: data.revision,
          changed,
          serverTime: new Date().toISOString(),
        }
        const hit = {
          at: Date.now(),
          stamp: st,
          revision: data.revision,
          etag: stateEtag(data, st),
          changed,
          body: JSON.stringify(payload),
          // 去重命中时同一份 state 已经合并过,changed 必须改回 false,
          // 否则客户端可能把「已确认」误读成「服务端又变了」而回写/重试。
          dedupBody: changed ? JSON.stringify({ ...payload, changed: false }) : null,
        }
        cacheSet(key, hit)
        if (changed) syncStats.writes += 1
        pruneSyncCache(Date.now())
        return hit
      })()
      syncInflight.set(key, { at: now, promise: task })
      let hit
      try {
        hit = await task
      } finally {
        syncInflight.delete(key)
      }
      return syncPayload(res, hit)
    }

    if (pathname === '/api/op' && req.method === 'POST') {
      const body = await readBody(req)
      const op = String(body.op ?? '')
      if (!ops[op]) return send(res, 400, { error: `未知 op:${op}` })
      const baseRevision = Number.isFinite(Number(body.baseRevision)) ? Number(body.baseRevision) : undefined
      try {
        const data = runOp(op, body, scope.file, { baseRevision })
        return send(res, 200, { data })
      } catch (err) {
        // 乐观并发冲突:把最新数据一并返回,客户端可直接用新 revision 重试一次。
        if (err?.code === 'REVISION_CONFLICT') {
          return send(res, 409, { error: 'revision 冲突', revision: err.revision, data: read(scope.file) })
        }
        throw err
      }
    }

    /* ---------- 聊天设置(仅站长) ---------- */

    /* ---------- 访客管理(仅站长) ---------- */
    if (pathname === '/api/visitors' && req.method === 'GET') {
      if (!scope.owner) return ownerOnly()
      return send(res, 200, { visitors: listVisitors(), viewing: scope.viewing })
    }
    if (pathname === '/api/visitors/view' && req.method === 'POST') {
      if (!scope.owner) return ownerOnly()
      const body = await readBody(req)
      const v = typeof body.cid === 'string' ? body.cid.trim() : ''
      if (v && !/^[a-f0-9]{16}$/.test(v)) return send(res, 400, { error: 'cid 非法' })
      addCookie(
        res,
        v
          ? `${VIEW_COOKIE}=${v}; Path=/; SameSite=Lax; HttpOnly`
          : `${VIEW_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax; HttpOnly`,
      )
      // 注意:用**新**的 cid 读文件,不能用本请求开头算出的 scope.file(那是切换前的)
      const file = v ? path.join(VISITORS_DIR, `${v}.json`) : OWNER_FILE
      return send(res, 200, { data: read(file), owner: true, viewing: v || null })
    }
    if (pathname === '/api/chat/state' && req.method === 'GET') {
      return send(res, 200, chatState(scope.owner, VISITOR_AI))
    }
    if (pathname === '/api/chat/config' && req.method === 'POST') {
      if (!scope.owner) return ownerOnly()
      const body = await readBody(req)
      saveSettings(body)
      return send(res, 200, chatState(true, VISITOR_AI))
    }
    if (pathname === '/api/chat/key' && req.method === 'POST') {
      if (!scope.owner) return ownerOnly()
      const body = await readBody(req)
      if (typeof body.key === 'string') setApiKey(body.key)
      return send(res, 200, chatState(true, VISITOR_AI))
    }
    if (pathname === '/api/chat/models' && req.method === 'POST') {
      if (!scope.owner) return ownerOnly()
      const body = await readBody(req)
      const r = await listModels({ provider: body.provider, baseUrl: body.baseUrl })
      return send(res, 200, r)
    }

    /* ---------- 对话记录(按数据域持久化;站长查看访客时只读) ---------- */
    if (pathname === '/api/chat/history') {
      if (req.method === 'GET') {
        return send(res, 200, readChat(DATA_DIR, scopeKey(scope)))
      }
      if (req.method === 'POST') {
        // 站长「以访客身份查看」时只读 —— 不改动被查看访客的对话
        if (scope.viewing) return send(res, 403, { error: '查看访客时对话只读' })
        const body = await readBody(req)
        return send(res, 200, writeChat(DATA_DIR, scopeKey(scope), body.messages))
      }
    }

    /* ---------- 对话(SSE;站长必可用,访客默认放行;OPENTODO_VISITOR_AI=0 可关) ---------- */
    if (pathname === '/api/chat' && req.method === 'POST') {
      if (!scope.owner && !VISITOR_AI) return ownerOnly()
      return handleChat(req, res, scope)
    }

    if (pathname.startsWith('/api/')) return send(res, 404, { error: 'not found' })

    return serveStatic(req, res, pathname, scope)
  } catch (err) {
    return send(res, 400, { error: err instanceof Error ? err.message : String(err) })
  }
})

server.listen(PORT, () => {
  console.log(`opentodo-web  →  http://localhost:${PORT}`)
  console.log(`owner file    →  ${OWNER_FILE}`)
  console.log(`visitor data  →  ${VISITORS_DIR}/<cid>.json`)
  console.log(`站长入口      →  http://localhost:${PORT}/?owner=${ownerToken()}`)
})

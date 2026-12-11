// /api/sync 合并保护:同设备 + 同 body sha256 在窗口内直接回上次响应。
// 用临时数据文件 + 真实 server 进程验证,不碰生产 todos.json。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const WEB = path.resolve(HERE, '..')
const COOKIE = { cookie: 'zx_todo_owner=test-owner' }
const DEDUPE_MS = 800

function item(id, content, updatedAt) {
  return {
    id,
    content,
    status: 'pending',
    priority: 'medium',
    project: null,
    list: '收件箱',
    archivedAt: null,
    order: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt,
    completedAt: null,
  }
}

function fixture() {
  return {
    version: 3,
    revision: 50,
    updatedAt: '2026-01-01T00:00:00.000Z',
    items: [item('a1', '原内容', '2026-01-01T00:00:00.000Z')],
    lists: ['收件箱'],
    tombstones: [],
    listTombstones: [],
    listRenames: [],
    listsUpdatedAt: '2026-01-01T00:00:00.000Z',
  }
}

async function freePort() {
  const net = await import('node:net')
  return await new Promise((resolve, reject) => {
    const s = net.createServer()
    s.once('error', reject)
    s.listen(0, '127.0.0.1', () => {
      const port = s.address().port
      s.close(() => resolve(port))
    })
  })
}

async function waitHealth(base) {
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(`${base}/api/health`)
      if (r.ok) return
    } catch {
      /* 还没起来 */
    }
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error('server 未启动')
}

async function withServer(file, fn, env = {}) {
  const port = await freePort()
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opentodo-sync-'))
  const proc = spawn(process.execPath, ['server.js'], {
    cwd: WEB,
    env: {
      ...process.env,
      PORT: String(port),
      OPENTODO_FILE: file,
      OPENTODO_DATA_DIR: dataDir,
      OPENTODO_OWNER_TOKEN: 'test-owner',
      OPENTODO_SYNC_DEDUPE_MS: String(DEDUPE_MS),
      OPENTODO_SYNC_RPS_WARN: '2',
      OPENTODO_SYNC_RPS_WINDOW_MS: '1000',
      ...env,
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  let stderr = ''
  proc.stderr.on('data', (b) => {
    stderr += b.toString('utf8')
  })
  const base = `http://127.0.0.1:${port}`
  try {
    await waitHealth(base)
    return await fn(base, () => stderr)
  } finally {
    proc.kill('SIGTERM')
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
}

function sync(base, state, deviceId = 'dev-a') {
  return fetch(`${base}/api/sync`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...COOKIE },
    body: JSON.stringify({ deviceId, state }),
  })
}

function fileHash(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

test('/api/sync:同设备同 body 窗口内去重,不写盘', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opentodo-sync-file-'))
  const file = path.join(dir, 'todos.json')
  fs.writeFileSync(file, JSON.stringify(fixture(), null, 2))
  const hash0 = fileHash(file)

  await withServer(file, async (base) => {
    const state = fixture()

    const first = await sync(base, state)
    assert.equal(first.status, 200)
    assert.equal(first.headers.get('x-opentodo-dedup'), '0')
    const firstBody = await first.json()
    assert.equal(firstBody.revision, 50)
    assert.equal(firstBody.changed, false)

    const second = await sync(base, state)
    assert.equal(second.status, 200)
    assert.equal(second.headers.get('x-opentodo-dedup'), '1')
    const secondBody = await second.json()
    assert.equal(secondBody.revision, 50)
    assert.equal(secondBody.changed, false)
    assert.deepEqual(secondBody.data.items, firstBody.data.items)

    // 命中路径不读不写:文件字节完全不变
    assert.equal(fileHash(file), hash0)

    const health = await (await fetch(`${base}/api/health`)).json()
    assert.equal(health.sync_total, 2)
    assert.equal(health.sync_dedup, 1)
    assert.equal(health.sync_writes, 0)
  })
})

test('/api/sync:不同内容仍合并,revision +1 且内容正确', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opentodo-sync-file-'))
  const file = path.join(dir, 'todos.json')
  fs.writeFileSync(file, JSON.stringify(fixture(), null, 2))

  await withServer(file, async (base) => {
    // 先用旧内容建立缓存
    assert.equal((await sync(base, fixture())).status, 200)

    const changedState = fixture()
    changedState.items = [item('a1', '新内容', '2026-01-02T00:00:00.000Z')]
    const res = await sync(base, changedState)
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('x-opentodo-dedup'), '0')
    const body = await res.json()
    assert.equal(body.changed, true)
    assert.equal(body.revision, 51)
    assert.equal(body.data.items.find((it) => it.id === 'a1').content, '新内容')

    // 已落盘,读回来也是新内容
    const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'))
    assert.equal(onDisk.revision, 51)
    assert.equal(onDisk.items.find((it) => it.id === 'a1').content, '新内容')

    // 同样的新内容再来一次 → 去重且 changed=false
    const again = await sync(base, changedState)
    assert.equal(again.status, 200)
    assert.equal(again.headers.get('x-opentodo-dedup'), '1')
    const againBody = await again.json()
    assert.equal(againBody.changed, false)
    assert.equal(againBody.revision, 51)
  })
})

test('/api/sync:超出窗口后重新合并,但仍不写盘', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opentodo-sync-file-'))
  const file = path.join(dir, 'todos.json')
  fs.writeFileSync(file, JSON.stringify(fixture(), null, 2))

  await withServer(file, async (base) => {
    const state = fixture()
    assert.equal((await sync(base, state)).headers.get('x-opentodo-dedup'), '0')
    assert.equal((await sync(base, state)).headers.get('x-opentodo-dedup'), '1')
    await new Promise((r) => setTimeout(r, DEDUPE_MS + 250))
    const res = await sync(base, state)
    assert.equal(res.headers.get('x-opentodo-dedup'), '0')
    const body = await res.json()
    assert.equal(body.changed, false)
    assert.equal(body.revision, 50)
  })
})

test('/api/sync:单设备 >2rps 持续窗口只 warn,不返回 429', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opentodo-sync-file-'))
  const file = path.join(dir, 'todos.json')
  fs.writeFileSync(file, JSON.stringify(fixture(), null, 2))

  await withServer(file, async (base, getStderr) => {
    const state = fixture()
    const statuses = []
    for (let i = 0; i < 9; i++) {
      const r = await sync(base, state)
      statuses.push(r.status)
      await r.arrayBuffer()
      await new Promise((r2) => setTimeout(r2, 130))
    }
    assert.deepEqual([...new Set(statuses)], [200])
    // warn 是异步写 stderr,给它一个 tick
    await new Promise((r) => setTimeout(r, 150))
    assert.match(getStderr(), /\[sync_rps_warn\] device=dev-a rps=\d+\.\d+ .*action=log_only/)
    const health = await (await fetch(`${base}/api/health`)).json()
    assert.ok(health.sync_rps_warn >= 1)
  }, { OPENTODO_SYNC_LIMIT_MAX: '1000' })
})

test('/api/sync:仅 updatedAt/revision 不同的同逻辑 state 也去重', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opentodo-sync-file-'))
  const file = path.join(dir, 'todos.json')
  fs.writeFileSync(file, JSON.stringify(fixture(), null, 2))
  const hash0 = fileHash(file)

  await withServer(file, async (base) => {
    const first = await sync(base, fixture())
    assert.equal(first.status, 200)
    assert.equal(first.headers.get('x-opentodo-dedup'), '0')
    await first.arrayBuffer()

    // 只改顶层 revision/updatedAt 与条目的 updatedAt:逻辑内容完全一样
    const touched = fixture()
    touched.revision = 99
    touched.updatedAt = '2026-02-02T00:00:00.000Z'
    touched.listsUpdatedAt = '2026-02-02T00:00:00.000Z'
    touched.items = [item('a1', '原内容', '2026-02-02T00:00:00.000Z')]

    const second = await sync(base, touched)
    assert.equal(second.status, 200)
    assert.equal(second.headers.get('x-opentodo-dedup'), '1')
    const secondBody = await second.json()
    assert.equal(secondBody.changed, false)
    assert.equal(secondBody.revision, 50)

    // 去重命中不 merge、不写盘
    assert.equal(fileHash(file), hash0)
    const health = await (await fetch(`${base}/api/health`)).json()
    assert.equal(health.sync_dedup, 1)
    assert.equal(health.sync_merged, 1)
    assert.equal(health.sync_writes, 0)
  })
})

test('/api/sync:单设备窗口内超限返回 429,且在 parse 之前拒绝', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opentodo-sync-file-'))
  const file = path.join(dir, 'todos.json')
  fs.writeFileSync(file, JSON.stringify(fixture(), null, 2))
  const hash0 = fileHash(file)

  await withServer(
    file,
    async (base) => {
      // 先配对一台设备,拿 Bearer 令牌(生产风暴走的就是这条鉴权路径)
      const pairRes = await fetch(`${base}/api/devices/pair`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...COOKIE },
        body: JSON.stringify({ ownerToken: 'test-owner', name: 'storm-test' }),
      })
      assert.equal(pairRes.status, 200)
      const { deviceId, deviceToken } = await pairRes.json()
      const headers = {
        'Content-Type': 'application/json',
        ...COOKIE,
        authorization: `Bearer ${deviceToken}`,
      }
      const sendSync = (body) =>
        fetch(`${base}/api/sync`, { method: 'POST', headers, body: JSON.stringify(body) })

      // 限流阈值设为 3 次/1s:前 3 次正常(同 body 走去重,但都计入窗口)
      for (let i = 0; i < 3; i++) {
        const r = await sendSync({ deviceId, state: fixture() })
        assert.equal(r.status, 200)
        await r.arrayBuffer()
      }

      // 第 4 次故意发坏 JSON:若服务端先 parse 会回 400;回 429 证明在 readRawBody/parse 之前拒绝
      const limited = await fetch(`${base}/api/sync`, {
        method: 'POST',
        headers,
        body: '{not-json',
      })
      assert.equal(limited.status, 429)
      assert.equal(limited.headers.get('retry-after'), '60')
      const limitedBody = await limited.json()
      assert.equal(limitedBody.retryAfter, 60)

      // 被限流的请求不 merge、不写盘
      assert.equal(fileHash(file), hash0)
      const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'))
      assert.equal(onDisk.revision, 50)

      const health = await (await fetch(`${base}/api/health`)).json()
      assert.equal(health.sync_limited, 1)
      assert.equal(health.sync_total, 4)
      assert.equal(health.sync_writes, 0)
      assert.equal(health.sync.limitMax, 3)
      assert.equal(health.sync.retryAfterS, 60)
    },
    {
      OPENTODO_SYNC_LIMIT_MAX: '3',
      OPENTODO_SYNC_LIMIT_WINDOW_MS: '1000',
      OPENTODO_SYNC_LIMIT_RETRY_AFTER: '60',
    },
  )
})

test('/api/sync:连续超限 Retry-After 指数退避,重新放行后归零', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opentodo-sync-file-'))
  const file = path.join(dir, 'todos.json')
  fs.writeFileSync(file, JSON.stringify(fixture(), null, 2))

  await withServer(
    file,
    async (base) => {
      const pairRes = await fetch(`${base}/api/devices/pair`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...COOKIE },
        body: JSON.stringify({ ownerToken: 'test-owner', name: 'backoff-test' }),
      })
      assert.equal(pairRes.status, 200)
      const { deviceId, deviceToken } = await pairRes.json()
      const headers = {
        'Content-Type': 'application/json',
        ...COOKIE,
        authorization: `Bearer ${deviceToken}`,
      }
      const sendSync = (body) =>
        fetch(`${base}/api/sync`, { method: 'POST', headers, body: JSON.stringify(body) })

      for (let i = 0; i < 2; i++) {
        const r = await sendSync({ deviceId, state: fixture() })
        assert.equal(r.status, 200)
        await r.arrayBuffer()
      }

      // 第 3/4/5 次:60 → 120 → 240,而不是固定 60
      const retries = []
      for (let i = 0; i < 3; i++) {
        const r = await sendSync({ deviceId, state: fixture() })
        assert.equal(r.status, 429)
        retries.push(Number(r.headers.get('retry-after')))
        const b = await r.json()
        assert.equal(b.retryAfter, retries[i])
      }
      assert.deepEqual(retries, [60, 120, 240])

      // 等窗口过去再正常同步:应放行,并把连续超限计数清零
      await new Promise((r) => setTimeout(r, 1200))
      const ok = await sendSync({ deviceId, state: fixture() })
      assert.equal(ok.status, 200)
      await ok.arrayBuffer()

      // 归零后再次超限,首个 429 回到基础值 60
      // (上一条 200 已占掉窗口内 1 次,阈值 2,所以只需再 1 条就超限)
      for (let i = 0; i < 1; i++) {
        const r = await sendSync({ deviceId, state: fixture() })
        assert.equal(r.status, 200)
        await r.arrayBuffer()
      }
      const again = await sendSync({ deviceId, state: fixture() })
      assert.equal(again.status, 429)
      assert.equal(again.headers.get('retry-after'), '60')
      await again.arrayBuffer()

      const health = await (await fetch(`${base}/api/health`)).json()
      assert.equal(health.sync_limited, 4)
      assert.equal(health.sync.limitMax, 2)
      assert.equal(health.sync.retryAfterS, 60)
      assert.equal(health.sync.limitBackoffMaxS, 900)
    },
    {
      OPENTODO_SYNC_LIMIT_MAX: '2',
      OPENTODO_SYNC_LIMIT_WINDOW_MS: '1000',
      OPENTODO_SYNC_LIMIT_10S_MAX: '1000',
      OPENTODO_SYNC_LIMIT_RETRY_AFTER: '60',
    },
  )
})

test('/api/sync:顶层易变元数据(syncedAt/ts)不再把去重冲成 0', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opentodo-sync-file-'))
  const file = path.join(dir, 'todos.json')
  fs.writeFileSync(file, JSON.stringify(fixture(), null, 2))
  const hash0 = fileHash(file)

  await withServer(file, async (base) => {
    const first = await sync(base, { ...fixture(), syncedAt: '2026-01-01T00:00:00.000Z', ts: 1 })
    assert.equal(first.status, 200)
    assert.equal(first.headers.get('x-opentodo-dedup'), '0')
    await first.arrayBuffer()

    const second = await sync(base, { ...fixture(), syncedAt: '2026-01-01T00:00:05.000Z', ts: 2 })
    assert.equal(second.status, 200)
    assert.equal(second.headers.get('x-opentodo-dedup'), '1')
    assert.equal((await second.json()).changed, false)

    assert.equal(fileHash(file), hash0)
    const health = await (await fetch(`${base}/api/health`)).json()
    assert.equal(health.sync_dedup, 1)
    assert.equal(health.sync_merged, 1)
  })
})

test('/api/sync:去重窗口内持续同 state 会滑动 TTL,不每 5s 重新 merge', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opentodo-sync-file-'))
  const file = path.join(dir, 'todos.json')
  fs.writeFileSync(file, JSON.stringify(fixture(), null, 2))

  await withServer(file, async (base) => {
    const state = fixture()
    const statuses = []
    for (let i = 0; i < 7; i++) {
      const r = await sync(base, state)
      statuses.push(r.headers.get('x-opentodo-dedup'))
      await r.arrayBuffer()
      if (i < 6) await new Promise((r2) => setTimeout(r2, DEDUPE_MS / 3))
    }
    assert.deepEqual(statuses, ['0', '1', '1', '1', '1', '1', '1'])
    const health = await (await fetch(`${base}/api/health`)).json()
    assert.equal(health.sync_merged, 1)
    assert.equal(health.sync_dedup, 6)
  })
})

test('/api/sync:默认单设备 1 次/5s,第二次立即 429 且不读 body/不写盘', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opentodo-sync-file-'))
  const file = path.join(dir, 'todos.json')
  fs.writeFileSync(file, JSON.stringify(fixture(), null, 2))
  const hash0 = fileHash(file)

  await withServer(file, async (base) => {
    const pairRes = await fetch(`${base}/api/devices/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...COOKIE },
      body: JSON.stringify({ ownerToken: 'test-owner', name: 'rate-1-per-5s' }),
    })
    assert.equal(pairRes.status, 200)
    const { deviceId, deviceToken } = await pairRes.json()
    const headers = {
      'Content-Type': 'application/json',
      ...COOKIE,
      authorization: `Bearer ${deviceToken}`,
    }
    const sendSync = (body) =>
      fetch(`${base}/api/sync`, { method: 'POST', headers, body: JSON.stringify(body) })

    const first = await sendSync({ deviceId, state: fixture() })
    assert.equal(first.status, 200)
    await first.arrayBuffer()

    // 故意发坏 JSON:若服务端先 parse 会回 400;回 429 证明在 readRawBody/parse 之前拒绝
    const limited = await fetch(`${base}/api/sync`, {
      method: 'POST',
      headers,
      body: '{not-json',
    })
    assert.equal(limited.status, 429)
    assert.equal(limited.headers.get('retry-after'), '60')
    assert.equal(limited.headers.get('connection'), 'close')
    assert.equal((await limited.json()).retryAfter, 60)

    assert.equal(fileHash(file), hash0)
    const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'))
    assert.equal(onDisk.revision, 50)

    const health = await (await fetch(`${base}/api/health`, { headers: COOKIE })).json()
    assert.equal(health.limitMax, 1)
    assert.equal(health.limitWindowMs, 5000)
    assert.equal(health.sync_total, 2)
    assert.equal(health.sync_limited, 1)
    assert.equal(health.sync_writes, 0)
    const dev = health.devices.find((d) => d.id === deviceId)
    assert.ok(dev, 'health 应包含 per-device 速率')
    assert.equal(dev.total, 2)
    assert.equal(dev.limited, 1)
    assert.ok(dev.rps > 0)
    assert.equal(dev.name, 'rate-1-per-5s')
  })
})

test('/api/sync:1 次/5s 下第 2 次放行仍能命中 30s 去重缓存', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opentodo-sync-file-'))
  const file = path.join(dir, 'todos.json')
  fs.writeFileSync(file, JSON.stringify(fixture(), null, 2))
  const hash0 = fileHash(file)

  await withServer(
    file,
    async (base) => {
      const pairRes = await fetch(`${base}/api/devices/pair`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...COOKIE },
        body: JSON.stringify({ ownerToken: 'test-owner', name: 'slow-dedup' }),
      })
      const { deviceId, deviceToken } = await pairRes.json()
      const headers = {
        'Content-Type': 'application/json',
        ...COOKIE,
        authorization: `Bearer ${deviceToken}`,
      }
      const sendSync = (state) =>
        fetch(`${base}/api/sync`, { method: 'POST', headers, body: JSON.stringify({ deviceId, state }) })

      const first = await sendSync({ ...fixture(), syncedAt: '2026-01-01T00:00:00.000Z' })
      assert.equal(first.status, 200)
      assert.equal(first.headers.get('x-opentodo-dedup'), '0')
      await first.arrayBuffer()

      // 等过 5s 限流窗口;去重窗口默认 30s,应仍命中而不是重新 merge
      await new Promise((r) => setTimeout(r, 5200))
      const second = await sendSync({ ...fixture(), syncedAt: '2026-01-01T00:00:05.200Z' })
      assert.equal(second.status, 200)
      assert.equal(second.headers.get('x-opentodo-dedup'), '1')
      assert.equal((await second.json()).changed, false)

      assert.equal(fileHash(file), hash0)
      const health = await (await fetch(`${base}/api/health`)).json()
      assert.equal(health.sync_merged, 1)
      assert.equal(health.sync_dedup, 1)
    },
    { OPENTODO_SYNC_DEDUPE_MS: '30000' },
  )
})

test('/api/sync:10s 窗口 >6 次触发 429(第二道闸)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opentodo-sync-file-'))
  const file = path.join(dir, 'todos.json')
  fs.writeFileSync(file, JSON.stringify(fixture(), null, 2))

  await withServer(
    file,
    async (base) => {
      const pairRes = await fetch(`${base}/api/devices/pair`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...COOKIE },
        body: JSON.stringify({ ownerToken: 'test-owner', name: 'ten-second-cap' }),
      })
      const { deviceId, deviceToken } = await pairRes.json()
      const headers = {
        'Content-Type': 'application/json',
        ...COOKIE,
        authorization: `Bearer ${deviceToken}`,
      }
      const statuses = []
      for (let i = 0; i < 7; i++) {
        const r = await fetch(`${base}/api/sync`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ deviceId, state: fixture() }),
        })
        statuses.push(r.status)
        await r.arrayBuffer()
        await new Promise((r2) => setTimeout(r2, 50))
      }
      assert.deepEqual(statuses, [200, 200, 200, 200, 200, 200, 429])
      const health = await (await fetch(`${base}/api/health`, { headers: COOKIE })).json()
      assert.equal(health.limit10sMax, 6)
      assert.equal(health.limitedTop[0].limited, 1)
    },
    {
      OPENTODO_SYNC_LIMIT_MAX: '100',
      OPENTODO_SYNC_LIMIT_10S_MAX: '6',
      OPENTODO_SYNC_DEDUPE_MS: '0',
    },
  )
})

test('/api/sync:debug 差异探针能打印未忽略的游走字段', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opentodo-sync-file-'))
  const file = path.join(dir, 'todos.json')
  fs.writeFileSync(file, JSON.stringify(fixture(), null, 2))

  await withServer(
    file,
    async (base, getStderr) => {
      const a = await sync(base, { ...fixture(), mysterySeq: 1 })
      assert.equal(a.status, 200)
      await a.arrayBuffer()
      const b = await sync(base, { ...fixture(), mysterySeq: 2 })
      assert.equal(b.status, 200)
      await b.arrayBuffer()
      await new Promise((r) => setTimeout(r, 150))
      assert.match(getStderr(), /\[sync_digest_diff\].*state\.mysterySeq/)
      const health = await (await fetch(`${base}/api/health`, { headers: COOKIE })).json()
      const dev = health.devices.find((d) => d.id === 'dev-a')
      assert.ok(dev?.lastDigestDiff?.some((p) => p.includes('mysterySeq')))
    },
    { OPENTODO_SYNC_DEBUG: '1', OPENTODO_SYNC_DEDUPE_MS: '0' },
  )
})

/**
 * NAS/Docker 运行时：静态站点 + 同源代理
 *
 *  - /                     静态前端（dist/）+ SPA fallback
 *  - /data /thumbs /img    图库静态资源（ASSETS_DIR 挂载卷；未配置时回落镜像内）
 *  - /api/proxy            云端 AI 接口 CORS 转发（白名单）
 *  - /comfy/*              ComfyUI 反向代理（HTTP + WebSocket），去掉 Origin
 *                          让浏览器以为 ComfyUI 与本站同源，从而可以
 *                          跨房间 / 经公网控制 B 房 ComfyUI，无需 --enable-cors-header
 *  - /userdata/*           用户自有素材（挂卷）：列表与图片；generated/ 为生成图落盘目录
 *
 * 环境变量：
 *   PORT                    监听端口，默认 8080
 *   COMFYUI_URL             可选：远端 ComfyUI 直连地址（留空=仅走 bridge）
 *                          支持内嵌凭据 http://user:pass@host:port
 *   BRIDGE_TOKEN            B 房 bridge 共享密钥；非空即启用桥接（推荐）
 *   COMFY_BASE_URL          注入浏览器的 ComfyUI Base URL，默认 /comfy
 *   PROXY_ALLOWED_ORIGINS  /api/proxy 额外放行域名，逗号/分号/空白分隔
 *   USERDATA_DIR            用户素材挂载目录，默认 /app/userdata
 *   ASSETS_DIR              图库资源挂载目录，默认镜像内 ROOT；外挂时 /app/assets
 */
import http from 'node:http'
import https from 'node:https'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import net from 'node:net'
import dns from 'node:dns/promises'
import { fileURLToPath } from 'node:url'

const ROOT = path.dirname(fileURLToPath(import.meta.url))
const PORT = Number(process.env.PORT || 8080)
const COMFY_BASE_URL = process.env.COMFY_BASE_URL || '/comfy'
const USERDATA_DIR = path.resolve(process.env.USERDATA_DIR || path.join(ROOT, 'userdata'))
// 图库资源目录：外挂 NAS 只读卷时设 ASSETS_DIR=/app/assets；未配置则回落镜像内 ROOT（兼容旧镜像）
const ASSETS_DIR = path.resolve(process.env.ASSETS_DIR || ROOT)
// 生成图独立目录：与素材分开，避免素材列表被生成图淹没；真实路径 = 挂载卷/userdata/generated
const GENERATED_DIR = () => path.join(USERDATA_DIR, 'generated')
const GENERATED_INDEX = () => path.join(GENERATED_DIR(), 'index.json')
const MAX_PROXY_BODY = 10 * 1024 * 1024
const USER_IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp', '.avif'])
const MAX_UPLOAD_BYTES = 20 * 1024 * 1024

const upstreamRaw = (process.env.COMFYUI_URL || '').trim()
const remoteDirectEnabled = upstreamRaw.length > 0
const upstream = new URL(upstreamRaw || 'http://127.0.0.1:8188')
const upstreamAuth = upstream.username
  ? 'Basic ' + Buffer.from(`${decodeURIComponent(upstream.username)}:${decodeURIComponent(upstream.password)}`).toString('base64')
  : ''
const upstreamOrigin = upstream.origin
const upstreamHttp = upstream.protocol === 'https:' ? https : http

/* ── ComfyUI 源切换：remote=B房(bridge)，local=本机 NAS(新卡 GPU 直通) ──
   默认 remote：卡未到/驱动未装时应用行为完全不变。
   切换写 USERDATA_DIR/comfy-target.json 持久化，容器重建后仍保持。 */
const makeComfyCfg = (rawUrl) => {
  const u = new URL(rawUrl)
  return {
    url: u,
    auth: u.username ? 'Basic ' + Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`).toString('base64') : '',
    origin: u.origin,
    http: u.protocol === 'https:' ? https : http,
  }
}
const remoteComfy = { url: upstream, auth: upstreamAuth, origin: upstreamOrigin, http: upstreamHttp }
const localComfy = makeComfyCfg(process.env.LOCAL_COMFY_URL || 'http://host.docker.internal:8188')
const COMFY_TARGET_FILE = path.join(USERDATA_DIR, 'comfy-target.json')
let comfyTarget = (process.env.COMFY_TARGET || '').trim() === 'local' ? 'local' : 'remote'
try {
  const saved = JSON.parse(fs.readFileSync(COMFY_TARGET_FILE, 'utf8'))
  if (saved?.target === 'local' || saved?.target === 'remote') comfyTarget = saved.target
} catch { /* 无持久化文件，用默认值 */ }
const currentComfy = () => (comfyTarget === 'local' ? localComfy : remoteComfy)

/* ── 应用登录（方案B）：APP_PASSWORD 为空则不启用，保持本地开发无感 ── */
const APP_PASSWORD = (process.env.APP_PASSWORD || '').trim()
const AUTH_ENABLED = APP_PASSWORD.length > 0
const AUTH_COOKIE = 'pose_auth'
// 用密码本身派生签名密钥（改密码后旧 cookie 自动失效）
const AUTH_SECRET = crypto.createHash('sha256').update('pose-auth:' + APP_PASSWORD).digest()
const AUTH_SIGN = (payload) => crypto.createHmac('sha256', AUTH_SECRET).update(payload).digest('base64url')
const AUTH_TOKEN = (days) => {
  const exp = Date.now() + days * 86400 * 1000
  const payload = String(exp)
  return payload + '.' + AUTH_SIGN(payload)
}
const AUTH_VERIFY = (token) => {
  if (!token || typeof token !== 'string') return false
  const i = token.lastIndexOf('.')
  if (i < 1) return false
  const payload = token.slice(0, i), sig = token.slice(i + 1)
  const expect = AUTH_SIGN(payload)
  if (sig.length !== expect.length) return false
  if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expect))) return false
  return Number(payload) > Date.now()
}
function authCookie(req) {
  const raw = req.headers.cookie || ''
  for (const part of raw.split(';')) {
    const [k, ...v] = part.trim().split('=')
    if (k === AUTH_COOKIE) return v.join('=')
  }
  return ''
}
function isAuthed(req) { return !AUTH_ENABLED || AUTH_VERIFY(authCookie(req)) }
function sendUnauthorized(res) {
  const body = JSON.stringify({ error: 'unauthorized', message: '请先登录' })
  res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(body)
}
function handleAuthApi(req, res, p, url) {
  if (p === '/api/auth/state' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({ enabled: AUTH_ENABLED, authenticated: isAuthed(req) }))
    return true
  }
  if (p === '/api/auth/login' && req.method === 'POST') {
    let raw = ''
    req.on('data', (c) => { raw += c; if (raw.length > 4096) req.destroy() })
    req.on('end', () => {
      let body = {}
      try { body = JSON.parse(raw || '{}') } catch {}
      const ok = AUTH_ENABLED && typeof body.password === 'string' && body.password === APP_PASSWORD
      if (!ok) {
        res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ error: 'bad_password', message: '密码错误' }))
        return
      }
      const days = body.remember === false ? 1 : 30
      const maxAge = body.remember === false ? undefined : days * 86400
      const token = AUTH_TOKEN(days)
      const attrs = [`${AUTH_COOKIE}=${token}`, 'Path=/', 'HttpOnly', 'SameSite=Lax']
      if (maxAge) attrs.push(`Max-Age=${maxAge}`)
      // HTTPS 反代下加 Secure；本地 http 访问时不加，否则登录态丢失
      if ((req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https') attrs.push('Secure')
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Set-Cookie': attrs.join('; ') })
      res.end(JSON.stringify({ ok: true }))
    })
    return true
  }
  if (p === '/api/auth/logout' && req.method === 'POST') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Set-Cookie': `${AUTH_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0` })
    res.end(JSON.stringify({ ok: true }))
    return true
  }
  return false
}

/* ── HTTP 轮询桥接（B 房 agent 主动出站拉取任务）──
 * 启用条件：BRIDGE_TOKEN 非空。agent 用它鉴权；前端 /comfy/* 请求被转成
 * 桥接任务，agent 轮询拿走→在本地调 127.0.0.1:8188→回传结果。
 * 任务只在内存，短时存在；agent 离线时请求会超时返回 503。
 */
const BRIDGE_TOKEN = (process.env.BRIDGE_TOKEN || '').trim()
const BRIDGE_ENABLED = BRIDGE_TOKEN.length > 0
const BRIDGE_TIMEOUT_MS = 110000
const bridgeTasks = new Map() // taskId → {method,path,headers,body,status,result,createdAt,done}
let bridgeSeq = 0

function bridgeTokenOk(req, url) {
  const h = req.headers['x-bridge-token']
  const q = url.searchParams.get('token')
  return BRIDGE_ENABLED && (h === BRIDGE_TOKEN || q === BRIDGE_TOKEN)
}
function bridgeGC() {
  const now = Date.now()
  for (const [id, t] of bridgeTasks) {
    if (now - t.createdAt > 5 * 60 * 1000) bridgeTasks.delete(id)
  }
}
setInterval(bridgeGC, 60 * 1000).unref?.()

/** agent 轮询：拿一个 pending 任务（长轮询最多 25s） */
function handleBridgePoll(req, res, url) {
  if (!BRIDGE_ENABLED) return sendJson(res, 503, { error: 'bridge disabled' })
  if (!bridgeTokenOk(req, url)) return sendJson(res, 401, { error: 'bad token' })
  const started = Date.now()
  const tryPick = () => {
    for (const [id, t] of bridgeTasks) {
      if (t.status === 'pending') {
        t.status = 'processing'
        if (t.kind === 'command') {
          return sendJson(res, 200, { id, kind: 'command', action: t.action, args: t.args })
        }
        return sendJson(res, 200, {
          id,
          kind: 'http',
          method: t.method,
          path: t.path,
          headers: t.headers,
          body: t.body ? t.body.toString('base64') : '', // base64 二进制安全
        })
      }
    }
    if (Date.now() - started > 25000) return sendJson(res, 200, { id: null })
    setTimeout(tryPick, 500)
  }
  tryPick()
}

/** agent 回传结果 */
async function handleBridgeResult(req, res, url) {
  if (!BRIDGE_ENABLED) return sendJson(res, 503, { error: 'bridge disabled' })
  if (!bridgeTokenOk(req, url)) return sendJson(res, 401, { error: 'bad token' })
  let raw
  try { raw = await readBody(req, 64 * 1024 * 1024) } catch { return json(res, 413, 'result too large') }
  let payload
  try { payload = JSON.parse(raw.toString('utf8')) } catch { return json(res, 400, 'invalid json') }
  const task = bridgeTasks.get(payload.id)
  if (!task) return sendJson(res, 404, { error: 'task not found' })
  task.result = {
    status: Number(payload.status) || 200,
    headers: payload.headers || {},
    body: payload.body ? Buffer.from(payload.body, 'base64') : Buffer.alloc(0),
  }
  task.status = 'done'
  sendJson(res, 200, { ok: true })
}

/** 服务控制指令：前端发 action → 作为 command 任务入队 → agent 执行 → 回传 */
async function handleBridgeCommand(req, res, url) {
  if (!BRIDGE_ENABLED) return sendJson(res, 503, { ok: false, error: 'bridge disabled' })
  if (!isAuthed(req)) return sendUnauthorized(res) // 控制指令要求应用登录态
  let raw
  try { raw = await readBody(req, 64 * 1024) } catch { return json(res, 413, 'body too large') }
  let payload
  try { payload = JSON.parse(raw.toString('utf8')) } catch { return json(res, 400, 'invalid json') }
  const action = String(payload.action || '')
  const allowed = new Set(['status', 'comfy_start', 'comfy_stop', 'comfy_restart', 'agent_pause', 'agent_resume', 'logs'])
  if (!allowed.has(action)) return sendJson(res, 400, { ok: false, error: 'unknown action' })
  const id = `c${Date.now().toString(36)}${(bridgeSeq++).toString(36)}`
  bridgeTasks.set(id, {
    kind: 'command', action, args: payload.args || {},
    status: 'pending', result: null, createdAt: Date.now(),
  })
  const deadline = Date.now() + BRIDGE_TIMEOUT_MS
  const wait = () => {
    const t = bridgeTasks.get(id)
    if (t?.status === 'done' && t.result) {
      bridgeTasks.delete(id)
      const text = t.result.body.toString('utf8')
      try { sendJson(res, 200, JSON.parse(text)) }
      catch { sendJson(res, 200, { ok: true, raw: text }) }
      return
    }
    if (Date.now() > deadline) {
      bridgeTasks.delete(id)
      return sendJson(res, 503, { ok: false, error: 'agent 未响应' })
    }
    setTimeout(wait, 250)
  }
  wait()
}

/** 前端 /comfy 请求 → 提交桥接任务并等待结果 */
async function handleBridgeComfy(req, res, targetPath) {
  let body
  try { body = await readBody(req, 64 * 1024 * 1024) } catch { return json(res, 413, 'Request body too large') }
  const headers = { ...req.headers }
  delete headers.origin
  delete headers['x-forwarded-for']
  delete headers['x-bridge-token']
  const id = `b${Date.now().toString(36)}${(bridgeSeq++).toString(36)}`
  bridgeTasks.set(id, {
    method: req.method, path: targetPath, headers,
    body: body.length ? body : null, status: 'pending', result: null, createdAt: Date.now(),
  })
  const deadline = Date.now() + BRIDGE_TIMEOUT_MS
  const wait = () => {
    const t = bridgeTasks.get(id)
    if (t?.status === 'done' && t.result) {
      bridgeTasks.delete(id)
      const cleanHeaders = { ...t.result.headers }
      delete cleanHeaders['transfer-encoding']
      delete cleanHeaders['content-encoding'] // 回传已是解码后 body
      res.writeHead(t.result.status, cleanHeaders)
      res.end(t.result.body)
      return
    }
    if (Date.now() > deadline) {
      bridgeTasks.delete(id)
      return json(res, 503, 'Bridge agent 未响应（B 房 agent 未启动或 ComfyUI 未运行）')
    }
    setTimeout(wait, 300)
  }
  wait()
}

/** 服务端内部调用 ComfyUI（走当前通道：本机 A3000m / B 房 bridge / 直连），返回 {status, headers, body}。
 *  供后台批量任务使用：不依赖浏览器、不需要 req/res。 */
function comfyRequest(method, targetPath, bodyObj, timeoutMs = 180000) {
  const cfg = currentComfy()
  const payload = bodyObj === undefined ? null : Buffer.from(JSON.stringify(bodyObj))
  const headers = { 'content-type': 'application/json', accept: 'application/json' }
  if (payload) headers['content-length'] = payload.length
  if (cfg.auth) headers.authorization = cfg.auth

  // bridge 通道：入队 → 等 agent 回传
  if (comfyTarget !== 'local' && BRIDGE_ENABLED) {
    const id = `b${Date.now().toString(36)}${(bridgeSeq++).toString(36)}`
    bridgeTasks.set(id, { method, path: targetPath, headers, body: payload, status: 'pending', result: null, createdAt: Date.now() })
    return new Promise((resolve) => {
      const deadline = Date.now() + Math.min(timeoutMs, BRIDGE_TIMEOUT_MS)
      const wait = () => {
        const t = bridgeTasks.get(id)
        if (t?.status === 'done' && t.result) {
          bridgeTasks.delete(id)
          return resolve({ status: t.result.status, headers: t.result.headers || {}, body: t.result.body || Buffer.alloc(0) })
        }
        if (Date.now() > deadline) {
          bridgeTasks.delete(id)
          return resolve({ status: 503, headers: {}, body: Buffer.from('{"error":"bridge timeout"}') })
        }
        setTimeout(wait, 300)
      }
      wait()
    })
  }

  // 本机 / 直连
  return new Promise((resolve) => {
    const h = { ...headers, host: cfg.url.host }
    const upReq = cfg.http.request({
      protocol: cfg.url.protocol, hostname: cfg.url.hostname,
      port: cfg.url.port || (cfg.url.protocol === 'https:' ? 443 : 80),
      method, path: targetPath, headers: h,
    }, (upRes) => {
      const chunks = []
      upRes.on('data', (c) => chunks.push(c))
      upRes.on('end', () => resolve({ status: upRes.statusCode || 502, headers: upRes.headers || {}, body: Buffer.concat(chunks) }))
    })
    upReq.setTimeout(timeoutMs, () => upReq.destroy(new Error('timeout')))
    upReq.on('error', () => resolve({ status: 502, headers: {}, body: Buffer.from('{"error":"ComfyUI unreachable"}') }))
    if (payload) upReq.write(payload)
    upReq.end()
  })
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.xml': 'application/xml; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
}

const DEFAULT_ALLOWED_ORIGINS = [
  'https://dashscope.aliyuncs.com',
  'https://ark.cn-beijing.volces.com',
  'https://generativelanguage.googleapis.com',
  'https://api.openai.com',
]
const EXTRA_ALLOWED_ORIGINS = (process.env.PROXY_ALLOWED_ORIGINS || '').split(/[\s,;]+/).filter(Boolean)

function matchOriginRule(target, rawRule) {
  const rule = rawRule.trim()
  if (!rule) return false
  if (rule === '*') return true
  const wildcard = rule.match(/^(?:(https?):\/\/)?\*\.([a-z0-9.-]+)(?::(\d+))?(?:\/.*)?$/i)
  if (wildcard) {
    const [, proto, baseHost, port] = wildcard
    if (proto && `${proto.toLowerCase()}:` !== target.protocol) return false
    if ((port || '') !== target.port) return false
    const host = target.hostname.toLowerCase()
    const suffix = `.${baseHost.toLowerCase().replace(/^\.+|\.+$/g, '')}`
    return host.endsWith(suffix) && host.length > suffix.length
  }
  try {
    return new URL(rule.includes('://') ? rule : `https://${rule}`).origin === target.origin
  } catch {
    return false
  }
}

function originAllowed(target) {
  if (target.protocol !== 'https:') return false
  return [...DEFAULT_ALLOWED_ORIGINS, ...EXTRA_ALLOWED_ORIGINS].some((r) => matchOriginRule(target, r))
}

const json = (res, status, message) => {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify({ error: { message } }))
}

const sendJson = (res, status, payload) => {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(payload))
}

function readBody(req, limit = MAX_PROXY_BODY) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (c) => {
      size += c.length
      if (size > limit) {
        reject(new Error('body too large'))
        req.destroy()
        return
      }
      chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

async function handleApiProxy(req, res) {
  if (req.method !== 'POST') return json(res, 405, 'Method Not Allowed')
  const raw = req.headers['x-target-url']
  if (typeof raw !== 'string') return json(res, 400, 'Missing x-target-url header')
  let target
  try {
    target = new URL(raw)
  } catch {
    return json(res, 400, 'Invalid x-target-url header')
  }
  if (!originAllowed(target)) return json(res, 403, 'Target origin not allowed')

  let body
  try {
    body = await readBody(req)
  } catch {
    return json(res, 413, `Request body exceeds ${MAX_PROXY_BODY} bytes`)
  }
  const headers = {}
  for (const key of ['content-type', 'authorization', 'x-goog-api-key', 'x-dashscope-async']) {
    if (req.headers[key]) headers[key] = req.headers[key]
  }
  try {
    const up = await fetch(target.toString(), { method: 'POST', headers, body: body.length ? body : undefined })
    res.writeHead(up.status, { 'Content-Type': up.headers.get('content-type') || 'application/json; charset=utf-8' })
    res.end(Buffer.from(await up.arrayBuffer()))
  } catch (err) {
    json(res, 502, err instanceof Error ? err.message : 'Upstream proxy error')
  }
}

/** /comfy HTTP 反向代理：保留原始 body（含 multipart /upload/image），去掉 Origin */
async function handleComfyHttp(req, res, targetPath, cfg = currentComfy()) {
  let body
  try {
    body = await readBody(req, 64 * 1024 * 1024)
  } catch {
    return json(res, 413, 'Request body too large')
  }
  const headers = { ...req.headers }
  delete headers.origin
  delete headers['x-forwarded-for']
  headers.host = cfg.url.host
  if (cfg.auth) headers.authorization = cfg.auth
  // 浏览器可能用 chunked 上传参考图；重算长度，避免 transfer-encoding 与 content-length 冲突
  delete headers['transfer-encoding']
  if (body.length) headers['content-length'] = body.length
  else delete headers['content-length']

  const upReq = cfg.http.request(
    {
      protocol: cfg.url.protocol,
      hostname: cfg.url.hostname,
      port: cfg.url.port || (cfg.url.protocol === 'https:' ? 443 : 80),
      method: req.method,
      path: targetPath,
      headers,
    },
    (upRes) => {
      res.writeHead(upRes.statusCode || 502, upRes.headers)
      upRes.pipe(res)
    },
  )
  upReq.setTimeout(120000, () => upReq.destroy(new Error('upstream timeout')))
  upReq.on('error', (err) => {
    if (!res.headersSent) json(res, 502, `ComfyUI unreachable: ${err.message}`)
    else res.destroy()
  })
  if (body.length) upReq.write(body)
  upReq.end()
}

/** /comfy WebSocket 反向代理：实时进度依赖它，断线时前端会自动退化为 HTTP 轮询 */
function handleComfyUpgrade(req, clientSocket, head, targetPath, cfg = currentComfy()) {
  const headers = { ...req.headers }
  delete headers.origin
  headers.host = cfg.url.host
  if (cfg.auth) headers.authorization = cfg.auth
  headers.connection = 'Upgrade'
  headers.upgrade = 'websocket'

  const upReq = cfg.http.request({
    protocol: cfg.url.protocol,
    hostname: cfg.url.hostname,
    port: cfg.url.port || (cfg.url.protocol === 'https:' ? 443 : 80),
    method: 'GET',
    path: targetPath,
    headers,
  })
  upReq.on('upgrade', (upRes, upSocket, upHead) => {
    let raw = `HTTP/1.1 101 ${upRes.statusMessage || 'Switching Protocols'}\r\n`
    for (const [key, value] of Object.entries(upRes.headers)) {
      if (Array.isArray(value)) for (const item of value) raw += `${key}: ${item}\r\n`
      else raw += `${key}: ${value}\r\n`
    }
    raw += '\r\n'
    clientSocket.write(raw)
    if (upHead?.length) clientSocket.write(upHead)
    if (head?.length) upSocket.write(head)
    upSocket.pipe(clientSocket)
    clientSocket.pipe(upSocket)
    upSocket.on('error', () => clientSocket.destroy())
    clientSocket.on('error', () => upSocket.destroy())
    upSocket.on('close', () => clientSocket.destroy())
    clientSocket.on('close', () => upSocket.destroy())
  })
  upReq.on('error', () => clientSocket.destroy())
  upReq.on('response', (upRes) => {
    clientSocket.write(`HTTP/1.1 ${upRes.statusCode} ${upRes.statusMessage}\r\n\r\n`)
    clientSocket.destroy()
  })
  upReq.end()
}

function safePath(base, decoded) {
  const rel = decoded.replace(/^\/+/, '')
  const full = path.resolve(base, rel)
  return full.startsWith(path.resolve(base) + path.sep) || full === path.resolve(base) ? full : null
}

function serveFile(res, filePath, cache = 'public, max-age=3600') {
  fs.stat(filePath, (err, stat) => {
    if (err || !stat.isFile()) return serveIndex(res)
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
      'Content-Length': stat.size,
      'Cache-Control': cache,
    })
    fs.createReadStream(filePath).pipe(res)
  })
}

/**
 * 用户自有素材（只读，来自挂卷 USERDATA_DIR）：
 *  - /userdata/list               返回 {items:[{name,url,caption,size,mtime}]}
 *  - /userdata/img/<文件名>        返回图片本身
 *  - /userdata/caption/<文件名>.txt 返回同名 txt 文字（可选）
 *  - POST /userdata/upload         上传 {name, data(base64), caption}
 *  - POST /userdata/caption        更新 {name, caption} 到 captions.json
 * captions.json 可选：{ "IMG_001.jpg": "文字说明" }，不存在则用同名 .txt。
 */
function captionFor(name, captions, cb) {
  if (Object.hasOwn(captions, name)) return cb(String(captions[name] ?? ''))
  const txt = safePath(USERDATA_DIR, name.replace(/\.[^.]+$/, '') + '.txt')
  if (!txt) return cb('')
  fs.readFile(txt, 'utf8', (err, text) => cb(err ? '' : text.trim()))
}

const TEXT_DIR = () => path.join(USERDATA_DIR, 'texts')

// 文字项关联配图：同名图为主图，其余用 <标题>__N.<ext>（N>=2）。
// 文件名规范化需与前端 safeUserName 一致（非 \w/中文/./- 替换为 _）。
const normLabel = (s) => String(s || '').replace(/\.[^.]+$/, '').replace(/[^\w\u4e00-\u9fa5.\-]/g, '_')
function attachedImages(files, label) {
  const base = normLabel(label)
  const hit = files.filter((f) => {
    const stem = normLabel(f.name)
    return stem === base || new RegExp(`^${base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}__\\d+$`).test(stem)
  })
  // 主图(同名)排第一，其余按 __N 数字升序
  hit.sort((a, b) => {
    const an = normLabel(a.name) === base ? 0 : Number(normLabel(a.name).split('__').pop()) || 99
    const bn = normLabel(b.name) === base ? 0 : Number(normLabel(b.name).split('__').pop()) || 99
    return an - bn
  })
  return hit
}

async function handleUserdataList(res) {
  try {
    await fs.promises.mkdir(USERDATA_DIR, { recursive: true })
    let captions = {}
    try {
      const parsed = JSON.parse(await fs.promises.readFile(path.join(USERDATA_DIR, 'captions.json'), 'utf8'))
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) captions = parsed
    } catch {}
    const meta = await readMaterialMeta()
    const withMeta = (kind, name, base) => {
      const m = meta[materialMetaKey(kind, name)]
      if (!m || typeof m !== 'object') return base
      return {
        ...base,
        optimized: Boolean(m.optimized),
        originalText: typeof m.originalText === 'string' ? m.originalText : base.caption,
        optimizedText: typeof m.optimizedText === 'string' ? m.optimizedText : base.caption,
        optimizedAt: typeof m.optimizedAt === 'string' ? m.optimizedAt : '',
      }
    }

    const readDirSafe = async (dir) => {
      try { return await fs.promises.readdir(dir, { withFileTypes: true }) } catch { return [] }
    }
    const collectImages = (list, base) => list
      .filter((e) => e.isFile() && USER_IMAGE_EXT.has(path.extname(e.name).toLowerCase()))
      .map((e) => ({ name: e.name, full: path.join(base, e.name) }))

    // 图片：根目录 + images/ 子目录，同名去重
    const rootEntries = await readDirSafe(USERDATA_DIR)
    const subEntries = await readDirSafe(path.join(USERDATA_DIR, 'images'))
    const seen = new Set()
    const files = []
    for (const f of [...collectImages(rootEntries, USERDATA_DIR), ...collectImages(subEntries, path.join(USERDATA_DIR, 'images'))]) {
      if (seen.has(f.name)) continue
      seen.add(f.name)
      files.push(f)
    }
    files.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))

    // 独立文字：texts/*.txt（与图片字幕彻底分离）
    const textEntries = await readDirSafe(TEXT_DIR())
    const textFiles = textEntries
      .filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.txt'))
      .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
    // 文件名规范化：与下方 matchedImg 一致。同名配图只作为文字项的缩略图，
    // 不再单列为独立图片项，避免素材库出现"纯图 + 图文"两条重复记录。
    const attachedSet = new Set()
    for (const e of textFiles) {
      const label = e.name.replace(/\.txt$/i, '')
      for (const img of attachedImages(files, label)) attachedSet.add(img.name)
    }

    const items = []
    for (const f of files) {
      if (attachedSet.has(f.name)) continue // 跳过文字项的所有配图（主图+__N）
      const caption = await new Promise((resolve) => captionFor(f.name, captions, resolve))
      let st = null
      try { st = await fs.promises.stat(f.full) } catch {}
      items.push(withMeta('image', f.name, {
        kind: 'image',
        name: f.name,
        url: `/userdata/img/${encodeURIComponent(f.name)}`,
        caption,
        size: st?.size || 0,
        mtime: st ? st.mtime.toISOString() : '',
      }))
    }

    for (const e of textFiles) {
      const full = path.join(TEXT_DIR(), e.name)
      const label = e.name.replace(/\.txt$/i, '')
      let text = '', st = null
      try { text = (await fs.promises.readFile(full, 'utf8')).trim() } catch {}
      try { st = await fs.promises.stat(full) } catch {}
      // 文字项可附加多张配图：images/<label>.<ext> 为主图，images/<label>__2.<ext>... 为附图
      const imgs = attachedImages(files, label)
      items.push(withMeta('text', e.name, {
        kind: 'text',
        name: e.name,
        label,
        url: imgs[0] ? `/userdata/img/${encodeURIComponent(imgs[0].name)}` : null,
        imageName: imgs[0]?.name || null,
        imageNames: imgs.map((f) => f.name),
        urls: imgs.map((f) => `/userdata/img/${encodeURIComponent(f.name)}`),
        caption: text,
        size: st?.size || 0,
        mtime: st ? st.mtime.toISOString() : '',
      }))
    }

    sendJson(res, 200, { ok: true, items })
  } catch (err) {
    sendJson(res, 200, { ok: true, items: [], error: err instanceof Error ? err.message : '读取失败' })
  }
}

function safeUserName(raw) {
  if (typeof raw !== 'string') return null
  const name = raw.trim().replace(/\\/g, '/').split('/').pop() || ''
  if (!name || name.startsWith('.') || name.includes('/') || name.includes('\\')) return null
  if (!USER_IMAGE_EXT.has(path.extname(name).toLowerCase())) return null
  return name.replace(/[^\w\u4e00-\u9fa5.\-]/g, '_')
}

function updateCaptions(updates, cb) {
  const file = path.join(USERDATA_DIR, 'captions.json')
  fs.readFile(file, 'utf8', (err, raw) => {
    let cap = {}
    if (!err) {
      try {
        const p = JSON.parse(raw)
        if (p && typeof p === 'object' && !Array.isArray(p)) cap = p
      } catch {}
    }
    for (const [k, v] of Object.entries(updates)) cap[k] = v
    fs.writeFile(file, JSON.stringify(cap, null, 2) + '\n', 'utf8', (wErr) => cb(wErr))
  })
}

const MATERIAL_META_FILE = () => path.join(USERDATA_DIR, 'material-meta.json')
const materialMetaKey = (kind, name) => `${kind === 'text' ? 'text' : 'image'}:${name}`

async function readMaterialMeta() {
  try {
    const parsed = JSON.parse(await fs.promises.readFile(MATERIAL_META_FILE(), 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch { return {} }
}

async function writeMaterialMeta(meta) {
  await fs.promises.mkdir(USERDATA_DIR, { recursive: true })
  await fs.promises.writeFile(MATERIAL_META_FILE(), JSON.stringify(meta, null, 2) + '\n', 'utf8')
}

async function updateMaterialMeta(updates = {}, removals = []) {
  const meta = await readMaterialMeta()
  for (const key of removals) delete meta[key]
  for (const [key, value] of Object.entries(updates)) meta[key] = value
  await writeMaterialMeta(meta)
}

async function renameMaterialMeta(kind, from, to) {
  if (!from || !to || from === to) return
  const meta = await readMaterialMeta()
  const fromKey = materialMetaKey(kind, from)
  const toKey = materialMetaKey(kind, to)
  if (Object.hasOwn(meta, fromKey)) {
    meta[toKey] = meta[fromKey]
    delete meta[fromKey]
    await writeMaterialMeta(meta)
  }
}

function safeTextName(raw) {
  if (typeof raw !== 'string') return null
  let name = raw.trim().replace(/\\/g, '/').split('/').pop() || ''
  name = name.replace(/\.txt$/i, '')
  // 允许中英文、数字、空格、下划线、连字符；其余替换为下划线
  name = name.replace(/[^\w\u4e00-\u9fa5 \-]/g, '_').trim()
  if (!name) return null
  if (name.length > 80) name = name.slice(0, 80)
  return name + '.txt'
}

async function handleUserdataTextSave(req, res) {
  let raw
  try { raw = await readBody(req, 2 * 1024 * 1024) } catch { return json(res, 413, '文字过长') }
  let body
  try { body = JSON.parse(raw.toString('utf8')) } catch { return json(res, 400, '无效的 JSON') }
  const name = safeTextName(body.name)
  if (!name) return json(res, 400, '标题无效')
  const text = typeof body.text === 'string' ? body.text : ''
  if (text.length > 100000) return json(res, 413, '文字上限 10 万字')
  try {
    await fs.promises.mkdir(TEXT_DIR(), { recursive: true })
    await fs.promises.writeFile(path.join(TEXT_DIR(), name), text, 'utf8')
    sendJson(res, 200, { ok: true, name, text })
  } catch (err) {
    json(res, 500, `保存失败（挂载是否只读？）：${err instanceof Error ? err.message : err}`)
  }
}

async function handleUserdataTextDelete(req, res, url) {
  const name = safeTextName(url.searchParams.get('name') || '')
  if (!name) return json(res, 400, '标题无效')
  try {
    await fs.promises.unlink(path.join(TEXT_DIR(), name))
    // 一并删除所有关联配图（主图 + __N 附图）；best-effort
    const label = name.replace(/\.txt$/i, '')
    const imgDir = path.join(USERDATA_DIR, 'images')
    const allImgs = (await fs.promises.readdir(imgDir).catch(() => []))
      .filter((f) => USER_IMAGE_EXT.has(path.extname(f).toLowerCase()))
      .map((f) => ({ name: f, full: path.join(imgDir, f) }))
    const removedMeta = [materialMetaKey('text', name)]
    for (const img of attachedImages(allImgs, label)) {
      await fs.promises.unlink(img.full).catch(() => {})
      removedMeta.push(materialMetaKey('image', img.name))
    }
    await updateMaterialMeta({}, removedMeta).catch(() => {})
    sendJson(res, 200, { ok: true, name })
  } catch (err) {
    json(res, 500, `删除失败：${err instanceof Error ? err.message : err}`)
  }
}

/** 删除图片素材：删图片本体 + 同名 captions 条目（若有），不碰 texts/ 独立文字 */
async function handleUserdataImageDelete(req, res, url) {
  const raw = url.searchParams.get('name') || ''
  let name
  try { name = decodeURIComponent(raw) } catch { return json(res, 400, '文件名无效') }
  if (!name || name.includes('/') || name.includes('\\') || name.startsWith('.')) return json(res, 400, '文件名无效')
  // 与 handleUserdataFile 一致的候选路径：images/ 子目录优先，其次根目录
  const candidates = [safePath(USERDATA_DIR, path.join('images', name)), safePath(USERDATA_DIR, name)].filter(Boolean)
  const target = candidates.find((c) => fs.existsSync(c))
  if (!target) return json(res, 404, '图片不存在')
  try {
    await fs.promises.unlink(target)
    // 清理 captions.json 里同名条目（best-effort）
    const capFile = safePath(USERDATA_DIR, 'captions.json')
    if (capFile && fs.existsSync(capFile)) {
      try {
        const caps = JSON.parse(await fs.promises.readFile(capFile, 'utf8'))
        if (caps && Object.prototype.hasOwnProperty.call(caps, name)) {
          delete caps[name]
          await fs.promises.writeFile(capFile, JSON.stringify(caps, null, 2), 'utf8')
        }
      } catch {}
    }
    await updateMaterialMeta({}, [materialMetaKey('image', name)]).catch(() => {})
    sendJson(res, 200, { ok: true, name })
  } catch (err) {
    json(res, 500, `删除失败：${err instanceof Error ? err.message : err}`)
  }
}

// 重命名素材：图片项改文件名 + captions key；文字项改 txt 名 + 同名配图名。
// 用于「我的素材」编辑弹窗里的标题修改。
async function handleUserdataRename(req, res) {
  let raw
  try { raw = await readBody(req, 2 * 1024 * 1024) } catch { return json(res, 413, '请求体过大') }
  let body
  try { body = JSON.parse(raw.toString('utf8')) } catch { return json(res, 400, '无效的 JSON') }
  const kind = body.kind === 'text' ? 'text' : 'image'
  const from = String(body.from || '').trim()
  const to = String(body.to || '').trim()
  if (!from || !to) return json(res, 400, '缺少原名称或新名称')

  try {
    if (kind === 'image') {
      const fromName = safeUserName(from)
      const toName = safeUserName(to)
      if (!fromName || !toName) return json(res, 400, '图片名无效（需含 jpg/png/gif/webp 后缀）')
      if (fromName === toName) return sendJson(res, 200, { ok: true, kind, name: toName })
      // 源可能在 images/ 或根目录
      const src = [safePath(USERDATA_DIR, path.join('images', fromName)), safePath(USERDATA_DIR, fromName)].find((c) => c && fs.existsSync(c))
      if (!src) return json(res, 404, '原图片不存在')
      const dst = path.join(path.dirname(src), toName)
      if (fs.existsSync(dst)) return json(res, 409, '新文件名已存在')
      await fs.promises.rename(src, dst)
      // 迁移 caption key
      await new Promise((resolve) => updateCaptions({}, () => resolve()))
      let captions = {}
      try { captions = JSON.parse(await fs.promises.readFile(path.join(USERDATA_DIR, 'captions.json'), 'utf8')) || {} } catch {}
      if (Object.hasOwn(captions, fromName)) {
        captions[toName] = captions[fromName]
        delete captions[fromName]
        await fs.promises.writeFile(path.join(USERDATA_DIR, 'captions.json'), JSON.stringify(captions, null, 2) + '\n', 'utf8')
      }
      await renameMaterialMeta('image', fromName, toName).catch(() => {})
      return sendJson(res, 200, { ok: true, kind, name: toName, url: `/userdata/img/${encodeURIComponent(toName)}` })
    }

    // 文字项：改 txt 文件名 + 关联配图（images/<label>.<ext>）
    const fromName = safeTextName(from)
    const toName = safeTextName(to)
    if (!fromName || !toName) return json(res, 400, '标题无效')
    if (fromName === toName) return sendJson(res, 200, { ok: true, kind, name: toName, label: toName.replace(/\.txt$/i, '') })
    const srcTxt = path.join(TEXT_DIR(), fromName)
    const dstTxt = path.join(TEXT_DIR(), toName)
    if (!fs.existsSync(srcTxt)) return json(res, 404, '原文字不存在')
    if (fs.existsSync(dstTxt)) return json(res, 409, '新标题已存在')
    await fs.promises.rename(srcTxt, dstTxt)
    // 所有关联配图一起改名（主图 + __N 附图）
    const fromLabel = fromName.replace(/\.txt$/i, '')
    const toLabel = toName.replace(/\.txt$/i, '')
    const imgDir = path.join(USERDATA_DIR, 'images')
    const allImgs = (await fs.promises.readdir(imgDir).catch(() => []))
      .filter((f) => USER_IMAGE_EXT.has(path.extname(f).toLowerCase()))
      .map((f) => ({ name: f, full: path.join(imgDir, f) }))
    const attached = attachedImages(allImgs, fromLabel)
    const renamed = []
    for (const img of attached) {
      const stem = normLabel(img.name)
      const suffix = stem === normLabel(fromLabel) ? '' : stem.slice(normLabel(fromLabel).length) // '__2' 等
      const newImg = toLabel + suffix + path.extname(img.name)
      if (newImg !== img.name) {
        await fs.promises.rename(img.full, path.join(imgDir, newImg)).catch(() => {})
        await renameMaterialMeta('image', img.name, newImg).catch(() => {})
      }
      renamed.push(newImg)
    }
    await renameMaterialMeta('text', fromName, toName).catch(() => {})
    return sendJson(res, 200, {
      ok: true, kind, name: toName, label: toLabel,
      url: renamed[0] ? `/userdata/img/${encodeURIComponent(renamed[0])}` : null,
      urls: renamed.map((n) => `/userdata/img/${encodeURIComponent(n)}`),
    })
  } catch (err) {
    json(res, 500, `重命名失败（挂载是否只读？）：${err instanceof Error ? err.message : err}`)
  }
}

async function handleUserdataUpload(req, res) {
  let raw
  try {
    raw = await readBody(req, 30 * 1024 * 1024)
  } catch {
    return json(res, 413, '请求体过大')
  }
  let body
  try {
    body = JSON.parse(raw.toString('utf8'))
  } catch {
    return json(res, 400, '无效的 JSON')
  }
  const name = safeUserName(body.name)
  if (!name) return json(res, 400, '仅支持图片文件，且文件名不能含路径')
  if (typeof body.data !== 'string') return json(res, 400, '缺少 data')
  let buffer
  try {
    buffer = Buffer.from(body.data, 'base64')
  } catch {
    return json(res, 400, 'data 不是有效 base64')
  }
  if (!buffer.length) return json(res, 400, '文件为空')
  if (buffer.length > MAX_UPLOAD_BYTES) return json(res, 413, '单张图片上限 20 MB')
  // 图片魔数校验，防止把任意文件改成图片后缀
  const isJpg = buffer[0] === 0xff && buffer[1] === 0xd8
  const isPng = buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  const isGif = buffer.subarray(0, 3).toString() === 'GIF'
  const isWebp = buffer.subarray(8, 12).toString() === 'WEBP'
  if (!(isJpg || isPng || isGif || isWebp)) return json(res, 400, '不是有效图片（jpg/png/gif/webp）')

  fs.mkdir(path.join(USERDATA_DIR, 'images'), { recursive: true }, (mkErr) => {
    if (mkErr) return json(res, 500, `无法创建目录（挂载是否只读？）：${mkErr.message}`)
    fs.writeFile(path.join(USERDATA_DIR, 'images', name), buffer, (wErr) => {
      if (wErr) return json(res, 500, `写入失败（挂载是否只读？）：${wErr.message}`)
      const caption = typeof body.caption === 'string' ? body.caption.trim() : ''
      if (!caption) return sendJson(res, 200, { ok: true, name, caption: '' })
      updateCaptions({ [name]: caption }, (cErr) => {
        if (cErr) return json(res, 500, `图片已上传，但文字保存失败：${cErr.message}`)
        sendJson(res, 200, { ok: true, name, caption })
      })
    })
  })
}

/* ── 网页图片直接入库：服务端代理下载（浏览器跨域取不到图片二进制） ── */
function isPrivateIp(ip) {
  const s = String(ip || '').toLowerCase().replace(/^\[|\]$/g, '')
  if (s === '::1' || s === '::' || s === '0.0.0.0') return true
  if (s.startsWith('::ffff:')) return isPrivateIp(s.slice(7))
  if (net.isIP(s) === 4) {
    const a = s.split('.').map(Number)
    if (a[0] === 10 || a[0] === 127 || a[0] === 0) return true
    if (a[0] === 169 && a[1] === 254) return true
    if (a[0] === 172 && a[1] >= 16 && a[1] <= 31) return true
    if (a[0] === 192 && a[1] === 168) return true
    if (a[0] === 100 && a[1] >= 64 && a[1] <= 127) return true
    if (a[0] >= 224) return true
    return false
  }
  if (net.isIP(s) === 6) {
    if (s.startsWith('fc') || s.startsWith('fd') || s.startsWith('fe80') || s.startsWith('fec0')) return true
    return false
  }
  return true
}

async function assertPublicHost(hostname) {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) throw new Error('禁止访问本机/内网地址')
  if (net.isIP(h)) {
    if (isPrivateIp(h)) throw new Error('禁止访问内网 IP')
    return
  }
  let addrs = []
  try { addrs = await dns.lookup(h, { all: true }) } catch { throw new Error('域名解析失败') }
  if (!addrs.length || addrs.some((a) => isPrivateIp(a.address))) throw new Error('域名指向内网地址')
}

function imageExtFromContentType(ct) {
  const m = /image\/(jpeg|jpg|png|webp|gif|bmp|avif)/i.exec(ct || '')
  if (!m) return ''
  const t = m[1].toLowerCase()
  return t === 'jpeg' ? '.jpg' : t === 'jpg' ? '.jpg' : `.${t}`
}

async function handleUserdataFetchUrl(req, res) {
  let raw
  try { raw = await readBody(req, 8192) } catch { return json(res, 413, '请求体过大') }
  let body
  try { body = JSON.parse(raw.toString('utf8')) } catch { return json(res, 400, '无效的 JSON') }
  const url = typeof body.url === 'string' ? body.url.trim() : ''
  if (!url) return json(res, 400, '缺少图片网址 url')
  let cur
  try { cur = new URL(url) } catch { return json(res, 400, '网址格式无效') }

  const timeout = AbortSignal.timeout(20000)
  try {
    // 最多 5 跳重定向，每跳都校验目标（防 DNS rebinding / 内网跳转）
    for (let hop = 0; hop < 5; hop++) {
      if (cur.protocol !== 'http:' && cur.protocol !== 'https:') return json(res, 400, '仅支持 http/https 图片网址')
      await assertPublicHost(cur.hostname)
      const r = await fetch(cur.toString(), {
        redirect: 'manual',
        signal: timeout,
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; PoseNAS/1.0)', Accept: 'image/avif,image/webp,image/*,*/*;q=0.8' },
      })
      if (r.status >= 300 && r.status < 400) {
        const loc = r.headers.get('location')
        if (!loc) return json(res, 400, '重定向缺少目标')
        cur = new URL(loc, cur)
        continue
      }
      if (!r.ok) return json(res, 502, `下载失败：HTTP ${r.status}`)
      const ct = r.headers.get('content-type') || ''
      const len = Number(r.headers.get('content-length') || 0)
      if (len > MAX_UPLOAD_BYTES) return json(res, 413, '图片超过 20 MB')
      const buf = Buffer.from(await r.arrayBuffer())
      if (!buf.length) return json(res, 400, '图片内容为空')
      if (buf.length > MAX_UPLOAD_BYTES) return json(res, 413, '图片超过 20 MB')
      // 图片魔数校验（与上传接口一致）
      const isJpg = buf[0] === 0xff && buf[1] === 0xd8
      const isPng = buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
      const isGif = buf.subarray(0, 3).toString() === 'GIF'
      const isWebp = buf.subarray(8, 12).toString() === 'WEBP'
      const isBmp = buf[0] === 0x42 && buf[1] === 0x4d
      if (!(isJpg || isPng || isGif || isWebp || isBmp)) return json(res, 400, '网址返回的不是图片（jpg/png/gif/webp/bmp）')
      // 文件名：优先 URL 路径，装饰性后缀兜底
      let name = path.basename(cur.pathname)
      try { name = decodeURIComponent(name) } catch { /* keep raw */ }
      name = safeUserName(name)
      if (!name) {
        const ext = imageExtFromContentType(ct) || (isPng ? '.png' : isJpg ? '.jpg' : isGif ? '.gif' : isWebp ? '.webp' : '.bmp')
        name = `网页图片_${Date.now()}${ext}`
      }
      return sendJson(res, 200, { ok: true, name, data: buf.toString('base64') })
    }
    return json(res, 400, '重定向次数过多')
  } catch (err) {
    if (err instanceof DOMException && err.name === 'TimeoutError') return json(res, 504, '下载超时（20 秒）')
    const msg = err instanceof Error ? err.message : String(err)
    if (msg.includes('禁止') || msg.includes('解析失败') || msg.includes('内网')) return json(res, 400, msg)
    return json(res, 502, `拉取图片失败：${msg}`)
  }
}

async function handleUserdataMetaSave(req, res) {
  let raw
  try { raw = await readBody(req, 2 * 1024 * 1024) } catch { return json(res, 413, '请求体过大') }
  let body
  try { body = JSON.parse(raw.toString('utf8')) } catch { return json(res, 400, '无效的 JSON') }
  const kind = body.kind === 'text' ? 'text' : 'image'
  const name = kind === 'text' ? safeTextName(body.name) : safeUserName(body.name)
  if (!name) return json(res, 400, '名称无效')
  const originalText = typeof body.originalText === 'string' ? body.originalText.slice(0, 100000) : ''
  const optimizedText = typeof body.optimizedText === 'string' ? body.optimizedText.slice(0, 100000) : ''
  const key = materialMetaKey(kind, name)
  if (!body.optimized && !originalText && !optimizedText) {
    await updateMaterialMeta({}, [key])
    return sendJson(res, 200, { ok: true, kind, name, optimized: false })
  }
  const optimizedAt = typeof body.optimizedAt === 'string' ? body.optimizedAt : new Date().toISOString()
  await updateMaterialMeta({ [key]: { optimized: Boolean(body.optimized), originalText, optimizedText, optimizedAt } })
  sendJson(res, 200, { ok: true, kind, name, optimized: Boolean(body.optimized), originalText, optimizedText, optimizedAt })
}

async function handleUserdataCaption(req, res) {
  let raw
  try {
    raw = await readBody(req, 1024 * 1024)
  } catch {
    return json(res, 413, '文字过长')
  }
  let body
  try {
    body = JSON.parse(raw.toString('utf8'))
  } catch {
    return json(res, 400, '无效的 JSON')
  }
  const name = safeUserName(body.name)
  if (!name) return json(res, 400, '文件名无效')
  if (typeof body.caption !== 'string') return json(res, 400, '缺少 caption')
  if (body.caption.length > 20000) return json(res, 413, '文字上限 20000 字')
  updateCaptions({ [name]: body.caption.trim() }, (err) => {
    if (err) return json(res, 500, `保存失败（挂载是否只读？）：${err.message}`)
    sendJson(res, 200, { ok: true, name, caption: body.caption.trim() })
  })
}

/* ── 服务端批量文生图任务：提交后关浏览器也继续执行 ──
 *  - POST /api/batch/start   { lines:[提示词], copies:N } → { jobId }
 *  - GET  /api/batch/status?job=<id> → 进度 { status, done, total, failed, ... }
 *  - GET  /api/batch/list → 最近任务
 *  - POST /api/batch/cancel { jobId } → 请求停止
 * 任务状态与结果写 USERDATA_DIR/batch-jobs/；容器重启后未完成任务标记 interrupted，
 * 已提交到 ComfyUI 队列的任务仍会由 ComfyUI 自行跑完（可通过生成历史核对）。
 */
const BATCH_JOBS_DIR = () => path.join(USERDATA_DIR, 'batch-jobs')
const BATCH_JOB = (id) => path.join(BATCH_JOBS_DIR(), `${id}.json`)
const BATCH_INDEX = () => path.join(BATCH_JOBS_DIR(), 'index.json')
const BATCH_MAX_TOTAL = 1000
let batchRunning = null // { jobId, cancelled:boolean }

function safeBatchId(raw) {
  return typeof raw === 'string' && /^[a-z0-9-]{6,64}$/i.test(raw) ? raw : null
}
async function readBatchIndex() {
  try {
    const p = JSON.parse(await fs.promises.readFile(BATCH_INDEX(), 'utf8'))
    return Array.isArray(p) ? p : []
  } catch { return [] }
}
async function writeBatchIndex(items) {
  await fs.promises.mkdir(BATCH_JOBS_DIR(), { recursive: true })
  await fs.promises.writeFile(BATCH_INDEX(), JSON.stringify(items.slice(0, 100), null, 2) + '\n', 'utf8')
}
async function saveBatchJob(job) {
  await fs.promises.mkdir(BATCH_JOBS_DIR(), { recursive: true })
  await fs.promises.writeFile(BATCH_JOB(job.id), JSON.stringify(job, null, 2) + '\n', 'utf8')
  const items = await readBatchIndex()
  const idx = items.findIndex((x) => x.id === job.id)
  const brief = {
    id: job.id, createdAt: job.createdAt, status: job.status,
    done: job.done, total: job.total, failed: job.failed, copies: job.copies,
  }
  if (idx >= 0) items[idx] = brief
  else items.unshift(brief)
  await writeBatchIndex(items)
}
async function loadBatchJob(id) {
  try { return JSON.parse(await fs.promises.readFile(BATCH_JOB(id), 'utf8')) } catch { return null }
}

// 服务端内置 t2i 工作流（与 src/workflows/z_image_int8_t2i.api.json 一致，纯文字无需参考图）
const BATCH_T2I_WORKFLOW = {
  '1': { class_type: 'UNETLoader', inputs: { unet_name: 'z_image_turbo_int8_convrot.safetensors', weight_dtype: 'default' } },
  '2': { class_type: 'CLIPLoader', inputs: { clip_name: 'qwen_3_4b_fp8_mixed.safetensors', type: 'lumina2', device: 'default' } },
  '8': { class_type: 'VAELoader', inputs: { vae_name: 'ae.safetensors' } },
  '50': { class_type: 'EmptyLatentImage', inputs: { width: 832, height: 1216, batch_size: 1 } },
  '3': { class_type: 'CLIPTextEncode', inputs: { text: '', clip: ['2', 0] } },
  '4': { class_type: 'CLIPTextEncode', inputs: { text: '', clip: ['2', 0] } },
  '6': { class_type: 'ModelSamplingAuraFlow', inputs: { model: ['1', 0], shift: 3.0 } },
  '30': { class_type: 'KSampler', inputs: { model: ['6', 0], seed: 0, steps: 8, cfg: 1.0, sampler_name: 'res_multistep', scheduler: 'simple', denoise: 1.0, positive: ['3', 0], negative: ['4', 0], latent_image: ['50', 0] } },
  '7': { class_type: 'VAEDecode', inputs: { samples: ['30', 0], vae: ['8', 0] } },
  '31': { class_type: 'SaveImage', inputs: { images: ['7', 0], filename_prefix: 'batch-t2i' } },
}

function batchWorkflow(prompt) {
  const wf = JSON.parse(JSON.stringify(BATCH_T2I_WORKFLOW))
  wf['3'].inputs.text = prompt
  wf['30'].inputs.seed = Math.floor(Math.random() * 90000000000000) + 1000000
  return wf
}

/** 提交单张并等待出图；返回 Buffer 或抛错。轮询 /history，超时 10 分钟。 */
async function batchGenerateOne(prompt, jobId, index, cancelled) {
  const wf = batchWorkflow(prompt)
  const submit = await comfyRequest('POST', '/prompt', { prompt: wf, client_id: `batch_${jobId}_${index}` })
  if (submit.status !== 200) throw new Error(`提交失败 HTTP ${submit.status}`)
  let submitJson
  try { submitJson = JSON.parse(submit.body.toString('utf8')) } catch { throw new Error('提交返回无效 JSON') }
  const promptId = submitJson?.prompt_id
  if (!promptId) throw new Error(submitJson?.error?.message || '未返回 prompt_id')

  const deadline = Date.now() + 10 * 60 * 1000
  while (Date.now() < deadline) {
    if (cancelled()) throw new Error('已取消')
    await new Promise((r) => setTimeout(r, 1500))
    const hr = await comfyRequest('GET', `/history/${encodeURIComponent(promptId)}`)
    if (hr.status !== 200) continue
    let hist
    try { hist = JSON.parse(hr.body.toString('utf8')) } catch { continue }
    const entry = hist?.[promptId]
    if (entry?.status?.status_str === 'error') throw new Error('ComfyUI 执行失败')
    let outImg = null
    for (const nodeOut of Object.values(entry?.outputs || {})) {
      for (const im of nodeOut?.images || []) {
        if (im?.filename && (!outImg || (im.type === 'output' && outImg.type !== 'output'))) outImg = im
      }
    }
    if (!outImg) continue
    const qs = new URLSearchParams({ filename: outImg.filename, subfolder: outImg.subfolder || '', type: outImg.type || 'output' })
    const vr = await comfyRequest('GET', `/view?${qs.toString()}`)
    if (vr.status !== 200) throw new Error(`下载图片失败 HTTP ${vr.status}`)
    return vr.body
  }
  throw new Error('等待出图超时（10 分钟）')
}

/** 落盘批量结果到生成图库，复用 generated 索引 */
async function saveBatchResult(buf, prompt, jobId, index) {
  const d = new Date()
  const p2 = (n) => String(n).padStart(2, '0')
  const stamp = `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}`
  let ext = 'png'
  if (buf[0] === 0xff && buf[1] === 0xd8) ext = 'jpg'
  else if (buf.subarray(8, 12).toString() === 'WEBP') ext = 'webp'
  const name = `${stamp}-${crypto.randomBytes(4).toString('hex')}.${ext}`
  await fs.promises.mkdir(GENERATED_DIR(), { recursive: true })
  await fs.promises.writeFile(path.join(GENERATED_DIR(), name), buf)
  const items = await readGeneratedIndex()
  items.unshift({
    name, url: `/userdata/generated/img/${encodeURIComponent(name)}`,
    createdAt: d.getTime(), prompt: prompt.slice(0, 20000), model: 'Z-Image INT8 · 批量',
    provider: 'comfyui', recipeSummary: `批量任务 ${jobId} · 第${index + 1}张`, tags: [], size: buf.length,
  })
  await writeGeneratedIndex(items.slice(0, 5000))
}

async function runBatchJob(job) {
  job.status = 'running'
  job.startedAt = Date.now()
  await saveBatchJob(job)
  const ctrl = batchRunning
  const cancelled = () => Boolean(ctrl?.cancelled)
  const BATCH_SIZE = 4 // 服务端批量保守并发，避免打爆 bridge / 4060 8G 显存
  let done = 0
  let failed = 0
  try {
    for (let start = 0; start < job.tasks.length; start += BATCH_SIZE) {
      if (cancelled()) break
      const chunk = job.tasks.slice(start, start + BATCH_SIZE)
      await Promise.all(chunk.map(async (task, offset) => {
        if (cancelled()) return
        const index = start + offset
        try {
          const buf = await batchGenerateOne(task.prompt, job.id, index, cancelled)
          await saveBatchResult(buf, task.prompt, job.id, index)
          task.status = 'done'
          done++
        } catch (e) {
          task.status = 'failed'
          task.error = e instanceof Error ? e.message.split('\n')[0] : String(e)
          failed++
        }
        job.done = done
        job.failed = failed
        await saveBatchJob(job)
      }))
    }
    job.status = cancelled() ? 'cancelled' : (failed && done === 0 ? 'failed' : 'done')
  } catch (e) {
    job.status = 'failed'
    job.error = e instanceof Error ? e.message : String(e)
  } finally {
    job.finishedAt = Date.now()
    await saveBatchJob(job)
    if (batchRunning?.jobId === job.id) batchRunning = null
  }
}

async function handleBatchStart(req, res) {
  let raw
  try { raw = await readBody(req, 2 * 1024 * 1024) } catch { return json(res, 413, 'body too large') }
  let body
  try { body = JSON.parse(raw.toString('utf8')) } catch { return json(res, 400, 'invalid json') }
  const lines = Array.isArray(body?.lines) ? body.lines.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim()) : []
  const copies = Math.min(32, Math.max(1, Math.trunc(body?.copies) || 1))
  if (!lines.length) return json(res, 400, '请提供至少一个提示词')
  const tasks = []
  for (const p of lines.slice(0, 512)) {
    for (let c = 0; c < copies && tasks.length < BATCH_MAX_TOTAL; c++) tasks.push({ prompt: p, status: 'pending' })
  }
  if (batchRunning && !['done', 'failed', 'cancelled'].includes((await loadBatchJob(batchRunning.jobId))?.status || 'done')) {
    return json(res, 409, '已有批量任务在运行，请等完成或先取消')
  }
  const id = `b${Date.now().toString(36)}${crypto.randomBytes(3).toString('hex')}`
  const job = { id, createdAt: Date.now(), status: 'pending', total: tasks.length, done: 0, failed: 0, copies, tasks }
  await saveBatchJob(job)
  batchRunning = { jobId: id, cancelled: false }
  void runBatchJob(job).catch((e) => console.error('[batch]', e))
  return sendJson(res, 200, { ok: true, jobId: id, total: tasks.length })
}

async function handleBatchStatus(req, res, url) {
  const id = safeBatchId(url.searchParams.get('job'))
  if (!id) return json(res, 400, 'invalid job id')
  const job = await loadBatchJob(id)
  if (!job) return json(res, 404, 'job not found')
  return sendJson(res, 200, {
    ok: true, id, status: job.status, total: job.total, done: job.done, failed: job.failed,
    createdAt: job.createdAt, startedAt: job.startedAt, finishedAt: job.finishedAt,
    copies: job.copies, error: job.error || '',
  })
}

async function handleBatchList(res) {
  const items = await readBatchIndex()
  return sendJson(res, 200, { ok: true, items })
}

async function handleBatchCancel(req, res) {
  let raw
  try { raw = await readBody(req, 4096) } catch { return json(res, 400, 'invalid body') }
  let body
  try { body = JSON.parse(raw.toString('utf8')) } catch { return json(res, 400, 'invalid json') }
  const id = safeBatchId(body?.jobId)
  if (!id) return json(res, 400, 'invalid job id')
  if (batchRunning?.jobId !== id) return json(res, 409, '该任务不在运行')
  batchRunning.cancelled = true
  return sendJson(res, 200, { ok: true, message: '已请求停止，当前张完成后退出' })
}

/* ── 生成图库：落盘 NAS（USERDATA_DIR/generated），浏览器只留 URL ──
 *  - POST /userdata/generated/save  { data(base64 dataURL), meta{prompt,model,tags,recipeSummary,createdAt,provider} }
 *  - GET  /userdata/generated/list  → { items:[{name,url,prompt,model,tags,...}] }
 *  - GET  /userdata/generated/img/<文件名>
 *  - DELETE /userdata/generated?name=<文件名>
 * index.json 只存文本元数据（不含图片本体），按 name 建索引，便于刷新后重建历史。
 */
async function readGeneratedIndex() {
  try {
    const parsed = JSON.parse(await fs.promises.readFile(GENERATED_INDEX(), 'utf8'))
    return Array.isArray(parsed) ? parsed : []
  } catch { return [] }
}
async function writeGeneratedIndex(items) {
  await fs.promises.mkdir(GENERATED_DIR(), { recursive: true })
  await fs.promises.writeFile(GENERATED_INDEX(), JSON.stringify(items, null, 2) + '\n', 'utf8')
}
function generatedName(raw) {
  if (typeof raw !== 'string') return null
  const name = raw.trim().replace(/\\/g, '/').split('/').pop() || ''
  if (!name || name.startsWith('.') || name.includes('/') || name.includes('\\')) return null
  if (!/^\d{8}-\d{6}-[a-z0-9]+\.(png|jpe?g|webp)$/i.test(name)) return null
  return name
}
function generatedDataUrlToBuffer(dataUrl) {
  if (typeof dataUrl !== 'string') return null
  const m = /^data:image\/(png|jpe?g|webp|gif);base64,([A-Za-z0-9+/=\s]+)$/i.exec(dataUrl)
  if (!m) return null
  let buf
  try { buf = Buffer.from(m[2].replace(/\s/g, ''), 'base64') } catch { return null }
  if (!buf.length || buf.length > MAX_UPLOAD_BYTES) return null
  const type = m[1].toLowerCase()
  const okPng = type === 'png' && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  const okJpg = (type === 'jpg' || type === 'jpeg') && buf[0] === 0xff && buf[1] === 0xd8
  const okWebp = type === 'webp' && buf.subarray(8, 12).toString() === 'WEBP'
  if (!(okPng || okJpg || okWebp)) return null
  const ext = type === 'jpeg' ? 'jpg' : type
  if (ext === 'gif') return null
  return { buf, ext }
}
async function handleGeneratedSave(req, res) {
  let raw
  try { raw = await readBody(req, 30 * 1024 * 1024) } catch { return json(res, 413, '请求体过大（单张图片上限约 20 MB）') }
  let body
  try { body = JSON.parse(raw.toString('utf8')) } catch { return json(res, 400, '无效的 JSON') }
  const parsed = generatedDataUrlToBuffer(body.data)
  if (!parsed) return json(res, 400, '图片数据无效或超过 20 MB')
  const meta = body.meta && typeof body.meta === 'object' && !Array.isArray(body.meta) ? body.meta : {}
  const createdAt = Number.isFinite(meta.createdAt) ? Number(meta.createdAt) : Date.now()
  const d = new Date(createdAt)
  const p2 = (n) => String(n).padStart(2, '0')
  const stamp = `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}`
  const name = `${stamp}-${crypto.randomBytes(4).toString('hex')}.${parsed.ext}`
  try {
    await fs.promises.mkdir(GENERATED_DIR(), { recursive: true })
    await fs.promises.writeFile(path.join(GENERATED_DIR(), name), parsed.buf)
    const entry = {
      name,
      url: `/userdata/generated/img/${encodeURIComponent(name)}`,
      createdAt,
      prompt: typeof meta.prompt === 'string' ? meta.prompt.slice(0, 20000) : '',
      model: typeof meta.model === 'string' ? meta.model.slice(0, 200) : '',
      provider: typeof meta.provider === 'string' ? meta.provider.slice(0, 80) : '',
      recipeSummary: typeof meta.recipeSummary === 'string' ? meta.recipeSummary.slice(0, 2000) : '',
      tags: Array.isArray(meta.tags) ? meta.tags.filter((t) => typeof t === 'string').slice(0, 100) : [],
      size: parsed.buf.length,
    }
    // 配方快照含参考图 base64，单独落 sidecar，不进浏览器 IndexedDB
    if (body.snapshot && typeof body.snapshot === 'object' && !Array.isArray(body.snapshot)) {
      try {
        await fs.promises.writeFile(
          path.join(GENERATED_DIR(), name.replace(/\.[^.]+$/, '') + '.json'),
          JSON.stringify(body.snapshot, null, 2) + '\n',
          'utf8',
        )
      } catch {}
    }
    const items = await readGeneratedIndex()
    items.unshift(entry)
    await writeGeneratedIndex(items.slice(0, 5000))
    return sendJson(res, 200, { ok: true, ...entry })
  } catch (err) {
    return json(res, 500, `保存生成图失败（挂载是否只读？）：${err instanceof Error ? err.message : err}`)
  }
}
async function handleGeneratedList(res) {
  const items = await readGeneratedIndex()
  items.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
  return sendJson(res, 200, { ok: true, items })
}
function handleGeneratedFile(res, encoded) {
  let name
  try { name = decodeURIComponent(encoded) } catch { return json(res, 400, 'Bad filename') }
  name = generatedName(name)
  if (!name) return json(res, 400, 'Bad filename')
  const target = safePath(GENERATED_DIR(), name)
  if (!target) return json(res, 400, 'Bad filename')
  fs.stat(target, (err, st) => {
    if (err || !st.isFile()) return json(res, 404, 'Not found')
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(target).toLowerCase()] || 'application/octet-stream',
      'Content-Length': st.size,
      // 生成图含隐私内容：禁止任何中间缓存与浏览器磁盘缓存，单位电脑不留图
      'Cache-Control': 'no-store, no-cache, private, must-revalidate',
    })
    fs.createReadStream(target).pipe(res)
  })
}
async function handleGeneratedDelete(req, res, url) {
  const name = generatedName(url.searchParams.get('name'))
  if (!name) return json(res, 400, 'Bad filename')
  try {
    await fs.promises.unlink(path.join(GENERATED_DIR(), name)).catch(() => {})
    await fs.promises.unlink(path.join(GENERATED_DIR(), name.replace(/\.[^.]+$/, '') + '.json')).catch(() => {})
    const items = (await readGeneratedIndex()).filter((x) => x.name !== name)
    await writeGeneratedIndex(items)
    return sendJson(res, 200, { ok: true, name })
  } catch (err) {
    return json(res, 500, `删除失败：${err instanceof Error ? err.message : err}`)
  }
}
async function handleGeneratedMeta(req, res) {
  let raw
  try { raw = await readBody(req, 2 * 1024 * 1024) } catch { return json(res, 413, '请求体过大') }
  let body
  try { body = JSON.parse(raw.toString('utf8')) } catch { return json(res, 400, '无效的 JSON') }
  const name = generatedName(body.name)
  if (!name) return json(res, 400, 'Bad filename')
  const items = await readGeneratedIndex()
  const idx = items.findIndex((x) => x.name === name)
  if (idx < 0) return json(res, 404, 'Not found')
  const patch = body.meta && typeof body.meta === 'object' && !Array.isArray(body.meta) ? body.meta : {}
  if (Object.hasOwn(patch, 'prompt') && typeof patch.prompt === 'string') items[idx].prompt = patch.prompt.slice(0, 20000)
  if (Object.hasOwn(patch, 'tags') && Array.isArray(patch.tags)) items[idx].tags = patch.tags.filter((t) => typeof t === 'string').slice(0, 100)
  if (Object.hasOwn(patch, 'recipeSummary') && typeof patch.recipeSummary === 'string') items[idx].recipeSummary = patch.recipeSummary.slice(0, 2000)
  await writeGeneratedIndex(items)
  return sendJson(res, 200, { ok: true, name })
}

function handleUserdataFile(res, kind, encoded) {
  let name
  try {
    name = decodeURIComponent(encoded)
  } catch {
    return json(res, 400, 'Bad filename')
  }
  if (!name || name.includes('/') || name.includes('\\') || name.startsWith('.')) return json(res, 400, 'Bad filename')
  // 同时兼容扁平目录与 images/ 子目录，取第一个真实存在的候选
  const candidates = kind === 'caption'
    ? [safePath(USERDATA_DIR, name.replace(/\.[^.]+$/, '') + '.txt')]
    : [safePath(USERDATA_DIR, path.join('images', name)), safePath(USERDATA_DIR, name)]
  const target = candidates.find((c) => c && fs.existsSync(c)) || null
  fs.stat(target, (err, st) => {
    if (err || !st.isFile()) return json(res, 404, 'Not found')
    res.writeHead(200, {
      'Content-Type': kind === 'caption' ? 'text/plain; charset=utf-8' : (MIME[path.extname(target).toLowerCase()] || 'application/octet-stream'),
      'Content-Length': st.size,
      'Cache-Control': 'no-store',
    })
    fs.createReadStream(target).pipe(res)
  })
}

function serveIndex(res) {
  const indexFile = path.join(ROOT, 'dist', 'index.html')
  fs.readFile(indexFile, 'utf8', (err, html) => {
    if (err) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('dist/index.html missing')
      return
    }
    const config = JSON.stringify({ comfyBaseUrl: COMFY_BASE_URL, version: process.env.APP_VERSION || 'dev' }).replace(/</g, '\\u003c')
    const injected = html.replace('</head>', `<script>window.__APP_CONFIG__=${config};</script></head>`)
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' })
    res.end(injected)
  })
}

function handleStatic(req, res, pathname) {
  let decoded
  try {
    decoded = decodeURIComponent(pathname)
  } catch {
    return serveIndex(res)
  }
  const roots = [
    ['/data/', path.join(ASSETS_DIR, 'data')],
    ['/thumbs/', path.join(ASSETS_DIR, 'thumbs')],
    ['/img/', path.join(ASSETS_DIR, 'img')],
  ]
  for (const [prefix, base] of roots) {
    if (decoded.startsWith(prefix)) {
      const file = safePath(base, decoded.slice(prefix.length))
      if (!file) return json(res, 403, 'Forbidden')
      return fs.stat(file, (err, stat) => {
        if (err || !stat.isFile()) return json(res, 404, 'Not found')
        // 以 mtime+size 生成弱 ETag：素材增量更新后 URL 不变也能让浏览器/CDN 重新校验
        const etag = `W/"${Math.floor(stat.mtimeMs)}-${stat.size}"`
        const headers = {
          'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
          'Content-Length': stat.size,
          ETag: etag,
          'Last-Modified': stat.mtime.toUTCString(),
          // JSON 目录必须较短缓存，否则改了素材前端 staleTime=Infinity + 长缓存看不到
          'Cache-Control': decoded.startsWith('/data/') ? 'no-cache' : 'public, max-age=86400, stale-while-revalidate=604800',
        }
        if (req.headers['if-none-match'] === etag) {
          res.writeHead(304, { ETag: etag, 'Cache-Control': headers['Cache-Control'] })
          return res.end()
        }
        res.writeHead(200, headers)
        if (req.method === 'HEAD') return res.end()
        fs.createReadStream(file).pipe(res)
      })
    }
  }
  if (['/og-cover.jpg', '/robots.txt', '/sitemap.xml'].includes(decoded)) {
    return serveFile(res, path.join(ROOT, decoded.slice(1)))
  }
  if (decoded !== '/' && !decoded.includes('..')) {
    const file = safePath(path.join(ROOT, 'dist'), decoded)
    if (file) {
      return fs.stat(file, (err, stat) => {
        if (err || !stat.isFile()) return serveIndex(res)
        res.writeHead(200, {
          'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
          'Content-Length': stat.size,
          'Cache-Control': pathname.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'public, max-age=3600',
        })
        fs.createReadStream(file).pipe(res)
      })
    }
  }
  serveIndex(res)
}

async function handleComfyTargetSet(req, res) {
  let payload
  try { payload = JSON.parse((await readBody(req, 4096)).toString()) } catch { return json(res, 400, '请求体无效') }
  const t = String(payload?.target || '')
  if (t !== 'local' && t !== 'remote') return json(res, 400, 'target 只能是 local 或 remote')
  comfyTarget = t
  try { fs.writeFileSync(COMFY_TARGET_FILE, JSON.stringify({ target: t })) } catch (e) { console.error('[comfy-target] persist failed', e) }
  return sendJson(res, 200, { ok: true, target: comfyTarget })
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://localhost')
  const p = url.pathname
  if (p === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({ ok: true, comfyui: remoteDirectEnabled ? upstreamOrigin : '', comfyTarget, comfyLocal: localComfy.origin, comfyBaseUrl: COMFY_BASE_URL, userdata: USERDATA_DIR, assets: ASSETS_DIR, version: process.env.APP_VERSION || 'dev' }))
    return
  }
  // 登录接口本身必须匿名可达
  if (p.startsWith('/api/auth/')) {
    if (handleAuthApi(req, res, p, url)) return
  }
  // 桥接 agent 接口：用 BRIDGE_TOKEN 鉴权，不走 cookie（agent 在单位机，无登录态）
  if (p === '/api/bridge/poll' && req.method === 'GET') return void handleBridgePoll(req, res, url)
  if (p === '/api/bridge/result' && req.method === 'POST') return void handleBridgeResult(req, res, url)
  if (p === '/api/bridge/command' && req.method === 'POST') return void handleBridgeCommand(req, res, url)
  if (p === '/api/bridge/status' && req.method === 'GET') {
    if (!BRIDGE_ENABLED) return sendJson(res, 200, { enabled: false })
    if (!bridgeTokenOk(req, url)) return sendJson(res, 401, { error: 'bad token' })
    const pending = [...bridgeTasks.values()].filter((t) => t.status === 'pending').length
    return sendJson(res, 200, { enabled: true, pending, queued: bridgeTasks.size })
  }
  // 数据/代理接口需要登录；静态资源(index.html/assets/img 等)放行以便登录页渲染
  const isDataApi = p === '/api/proxy' || p === '/api/comfy/target' || p.startsWith('/api/batch') || p.startsWith('/comfy') || p.startsWith('/userdata')
  if (isDataApi && !isAuthed(req)) return sendUnauthorized(res)
  if (p === '/api/proxy') return void handleApiProxy(req, res)
  if (p === '/api/comfy/target') {
    if (req.method === 'GET') {
      return sendJson(res, 200, {
        target: comfyTarget,
        remote: remoteDirectEnabled ? remoteComfy.origin : '',
        local: localComfy.origin,
        bridge: BRIDGE_ENABLED,
      })
    }
    if (req.method === 'POST') return void handleComfyTargetSet(req, res)
    return json(res, 405, 'Method Not Allowed')
  }
  if (p === '/api/batch/start') {
    if (req.method !== 'POST') return json(res, 405, 'Method Not Allowed')
    return void handleBatchStart(req, res)
  }
  if (p === '/api/batch/status') {
    if (req.method !== 'GET') return json(res, 405, 'Method Not Allowed')
    return void handleBatchStatus(req, res, url)
  }
  if (p === '/api/batch/list') {
    if (req.method !== 'GET') return json(res, 405, 'Method Not Allowed')
    return void handleBatchList(res)
  }
  if (p === '/api/batch/cancel') {
    if (req.method !== 'POST') return json(res, 405, 'Method Not Allowed')
    return void handleBatchCancel(req, res)
  }
  if (p === '/comfy' || p.startsWith('/comfy/')) {
    const rest = p.replace(/^\/comfy/, '') || '/'
    // local=本机新卡直连（GPU 直通容器）；remote=B房：优先 bridge，其次可选直连地址
    if (comfyTarget === 'local') return void handleComfyHttp(req, res, `${rest}${url.search}`, localComfy)
    if (BRIDGE_ENABLED) return void handleBridgeComfy(req, res, `${rest}${url.search}`)
    if (!remoteDirectEnabled) return json(res, 503, 'B 房桥接未启用，且未配置远端直连地址。请在桌面控制台启动桥接，或切换到本机 A3000m')
    return void handleComfyHttp(req, res, `${rest}${url.search}`, remoteComfy)
  }
  if (p === '/userdata/list') {
    if (req.method !== 'GET') return json(res, 405, 'Method Not Allowed')
    return void handleUserdataList(res)
  }
  if (p === '/userdata/upload') {
    if (req.method !== 'POST') return json(res, 405, 'Method Not Allowed')
    return void handleUserdataUpload(req, res)
  }
  if (p === '/userdata/fetch-url') {
    if (req.method !== 'POST') return json(res, 405, 'Method Not Allowed')
    return void handleUserdataFetchUrl(req, res)
  }
  if (p === '/userdata/caption') {
    if (req.method !== 'POST') return json(res, 405, 'Method Not Allowed')
    return void handleUserdataCaption(req, res)
  }
  if (p === '/userdata/meta') {
    if (req.method !== 'POST') return json(res, 405, 'Method Not Allowed')
    return void handleUserdataMetaSave(req, res)
  }
  if (p === '/userdata/rename') {
    if (req.method !== 'POST') return json(res, 405, 'Method Not Allowed')
    return void handleUserdataRename(req, res)
  }
  if (p === '/userdata/text') {
    if (req.method === 'POST') return void handleUserdataTextSave(req, res)
    if (req.method === 'DELETE') return void handleUserdataTextDelete(req, res, url)
    return json(res, 405, 'Method Not Allowed')
  }
  if (p === '/userdata/image') {
    if (req.method === 'DELETE') return void handleUserdataImageDelete(req, res, url)
    return json(res, 405, 'Method Not Allowed')
  }
  if (p === '/userdata/generated') {
    if (req.method === 'DELETE') return void handleGeneratedDelete(req, res, url)
    return json(res, 405, 'Method Not Allowed')
  }
  if (p === '/userdata/generated/save') {
    if (req.method === 'POST') return void handleGeneratedSave(req, res)
    return json(res, 405, 'Method Not Allowed')
  }
  if (p === '/userdata/generated/list') {
    if (req.method === 'GET') return void handleGeneratedList(res)
    return json(res, 405, 'Method Not Allowed')
  }
  if (p === '/userdata/generated/meta') {
    if (req.method === 'POST') return void handleGeneratedMeta(req, res)
    return json(res, 405, 'Method Not Allowed')
  }
  if (p.startsWith('/userdata/generated/img/')) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, 'Method Not Allowed')
    return void handleGeneratedFile(res, p.slice('/userdata/generated/img/'.length))
  }
  if (p.startsWith('/userdata/img/') || p.startsWith('/userdata/caption/')) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, 'Method Not Allowed')
    const kind = p.startsWith('/userdata/caption/') ? 'caption' : 'img'
    return void handleUserdataFile(res, kind, p.slice(`/userdata/${kind}/`.length))
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, 'Method Not Allowed')
  handleStatic(req, res, p)
})

server.on('upgrade', (req, clientSocket, head) => {
  const url = new URL(req.url || '/', 'http://localhost')
  const p = url.pathname
  if (p !== '/comfy' && !p.startsWith('/comfy/')) {
    clientSocket.destroy()
    return
  }
  if (!isAuthed(req)) { clientSocket.destroy(); return }
  const rest = p.replace(/^\/comfy/, '') || '/'
  const targetPath = `${rest}${url.search}`
  if (comfyTarget === 'local') return void handleComfyUpgrade(req, clientSocket, head, targetPath, localComfy)
  // bridge 只转发 HTTP；WS 不可用，前端会自动降级为 HTTP 轮询
  if (BRIDGE_ENABLED || !remoteDirectEnabled) { clientSocket.destroy(); return }
  return void handleComfyUpgrade(req, clientSocket, head, targetPath, remoteComfy)
})

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[pose-atlas] listening on :${PORT}`)
  console.log(`[pose-atlas] ComfyUI target = ${comfyTarget} (remote=${remoteDirectEnabled ? upstreamOrigin : 'bridge-only'}, local=${localComfy.origin})`)
  console.log(`[pose-atlas] browser ComfyUI base = ${COMFY_BASE_URL}`)
  console.log(`[pose-atlas] userdata dir = ${USERDATA_DIR}`)
})

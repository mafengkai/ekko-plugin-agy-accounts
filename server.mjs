/**
 * 反重力多账号插件 —— 服务端。
 *
 * 设计要点：
 * - 引擎永远是官方 agy CLI，不逆向任何内部接口。
 * - 账号隔离只靠 HOME：每个原生会话一个 HOME，`$HOME/.gemini/antigravity-cli/antigravity-oauth-token`
 *   写入该会话选中的账号凭据；全局 `~/.gemini` 只作为配置镜像（symbolic link），绝不写穿。
 * - 模型目录直接来自 `agy models`，不硬编码。
 * - 会话级切换走聊天命令（/agy-accounts:account、/agy-accounts:model），状态存在 state.session。
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { readFileSync } from 'node:fs'
import { assertContracts, registerRpc, validateModel } from './sdk/harness/contracts.mjs'

const contract = assertContracts(JSON.parse(readFileSync(new URL('./contracts/plugin.json', import.meta.url), 'utf8')))

const TOKEN_FILE = 'antigravity-oauth-token'
// agy 1.5.2x 起，登录流程改写 antigravity-oauth-token-unified（多一个 unified:true 标记），
// 旧的 antigravity-oauth-token 可能根本不会生成。读取时两种都要认，写回时统一用旧名
// （实测 agy 仍以旧名优先），否则新版本登录后插件会 ENOENT。
const TOKEN_FILE_CANDIDATES = [TOKEN_FILE, 'antigravity-oauth-token-unified', 'antigravity-oauth-token-unified-session']
// 宿主（Studio 的账号/额度面板）在 agy >= 1.5.30 时只读 -unified 这个文件名（见宿主 uhs/dhs 逻辑，
// 依据 agy 版本 + antigravity-oauth-token-unified-session 是否存在决定），而插件与 agy 运行时会读旧名。
// 两个文件一旦内容不同，页面就会出现「显示的是 A 账号、额度也是 A 的，实际生效/默认却是 B」。
// 所以每次写全局 token 都同时写这两个名字，保持单一事实来源。
const GLOBAL_TOKEN_MIRRORS = [TOKEN_FILE, 'antigravity-oauth-token-unified']
const KEEP_REAL = new Set([...GLOBAL_TOKEN_MIRRORS, TOKEN_FILE_CANDIDATES[2], 'settings.json', 'mcp_config.json', 'AGENTS.md', 'skills', 'conversations', 'conversation_summaries.db'])

function agyBin() {
  return process.env.AGY_BIN?.trim() || 'agy'
}

// 无头 OAuth 需要一个带 pty 模块的 Python 3；AGY_OAUTH_PYTHON 可指定解释器。
const OAUTH_PYTHON_ENV = 'AGY_OAUTH_PYTHON'

function oauthPlatform() {
  if (process.platform === 'win32') return { supported: false, reason: 'Windows 没有 Unix PTY，无法无头驱动 agy 登录' }
  return { supported: true, reason: '' }
}

async function resolveOauthPython() {
  const custom = (process.env[OAUTH_PYTHON_ENV] || '').trim()
  const candidates = custom ? [custom] : ['python3', 'python']
  const tried = []
  for (const bin of candidates) {
    const res = await run(bin, ['-c', 'import sys,pty,fcntl,termios;print(sys.version.split()[0])'], { timeout: 15_000 })
    const version = (res.out || '').trim()
    if (res.code === 0 && version) return { ok: true, bin, version, tried }
    const why = (res.err || res.out || '无法运行').split('\n').filter(Boolean)[0] || '无法运行'
    tried.push(`${bin}: ${why.slice(0, 160)}`)
  }
  return { ok: false, bin: '', version: '', tried }
}

async function probeAgy() {
  const res = await run(agyBin(), ['--version'], { env: process.env, timeout: 20_000 })
  const version = (res.out || res.err).trim().split('\n')[0] || ''
  const installed = res.code === 0 && !!version
  return { installed, version: installed ? version : '', bin: agyBin(), error: installed ? '' : (res.err || res.out || `退出码 ${res.code}`).slice(0, 200).trim() }
}

async function engineStatus() {
  const agy = await probeAgy()
  const python = await resolveOauthPython()
  const platform = oauthPlatform()
  const reason = !platform.supported ? platform.reason
    : !agy.installed ? `未检测到 agy CLI（${agy.bin}）`
      : !python.ok ? '未找到可用的 Python 3（需要 pty/fcntl 模块）'
        : ''
  return { agy, python, platform: process.platform, oauth: { supported: !reason, reason } }
}

function globalGeminiHome() {
  const custom = process.env.AGY_GLOBAL_HOME?.trim()
  if (custom) return custom
  // 宿主用 HERMES_CODING_AGENT_GLOBAL_HOME 决定「编码智能体的全局 HOME」，内置反重力就读这里；
  // 插件必须跟着走，否则 token 会写到宿主根本不看的位置。
  const hostHome = process.env.HERMES_CODING_AGENT_GLOBAL_HOME?.trim()
  if (hostHome) return path.join(hostHome, '.gemini')
  return path.join(os.homedir(), '.gemini')
}

function globalTokenPath() {
  return path.join(globalGeminiHome(), 'antigravity-cli', TOKEN_FILE)
}

/** 默认账号的邮箱（用于判断哪份 token 才是「该显示的人」）。 */
function defaultAccountEmail(accounts) {
  try {
    const id = accounts.defaultId()
    const email = id ? String(accounts.meta(id).email || '') : ''
    if (email) return email
    const token = id ? parseToken(accounts.readToken(id)) : null
    return token?.email || ''
  } catch { return '' }
}

/** 全局 token 的两个镜像文件名（旧名 / -unified）必须内容一致：宿主读 -unified（agy >= 1.5.30），
 *  字段同时说明：agy 1.6.x 只要 HOME 里存在 `antigravity-oauth-token-unified-session`，
 *  就只认 `-unified` 文件，只留旧名会被判「未登录」。所以两份都要写齐。
 *  不一致时优先选「默认账号邮箱」那份，其次取到期时间最新的，再写齐两份。 */
function healGlobalTokenMirrors(accounts) {
  const cliDir = path.join(globalGeminiHome(), 'antigravity-cli')
  const texts = GLOBAL_TOKEN_MIRRORS.map((name) => {
    try { return fs.readFileSync(path.join(cliDir, name), 'utf8').trim() } catch { return '' }
  })
  const present = texts.filter(Boolean)
  if (!present.length) return false
  if (present.length === GLOBAL_TOKEN_MIRRORS.length && new Set(present).size === 1) return false
  // 同一账号的两份只是新旧不同：取最新（agy 刷新后只重写其中一个文件）
  const emails = new Set(present.map((t) => { try { return parseToken(t).email } catch { return '' } }))
  const fresh = findTokenIn(cliDir)
  let chosen = ''
  if (emails.size === 1) {
    chosen = fresh?.text || present[0]
  } else {
    // 两份属于不同账号：以「默认账号」为准，不然后台显示的是 A、实际用的是 B
    const wantEmail = accounts ? defaultAccountEmail(accounts) : ''
    if (wantEmail) {
      for (const text of present) {
        try { if (parseToken(text).email === wantEmail) { chosen = text; break } } catch { /* 跳过坏文件 */ }
      }
    }
    if (!chosen) chosen = fresh?.text || present[0]
  }
  syncGlobalToken(chosen)
  return true
}

/** 用一次 `agy models` 让 agy 把过期的 access token 换成新的并落盘，然后把两份镜像对齐。
 *  刚切账号时 pool 里的凭据可能已过期，不预热的话宿主面板会直接显示「已过期 / 额度不可用」。 */
async function warmGlobalToken(runAgy) {
  const home = path.dirname(globalGeminiHome())
  try { await runAgy(home) } catch { /* 预热失败不影响切换 */ }
  try { healGlobalTokenMirrors(null) } catch { /* 忽略 */ }
}

/** 把账号 token 原子写入全局 ~/.gemini/antigravity-cli/antigravity-oauth-token。
 *  内置「反重力」智能体（agent id=antigravity）直接读这个全局 token，不走插件账号池；
 *  若不把默认账号 token 同步过去，切换默认账号对内置智能体不生效，会继续用旧账号导致模型错配。 */
function syncGlobalToken(tokenText) {
  const cliDir = path.join(globalGeminiHome(), 'antigravity-cli')
  fs.mkdirSync(cliDir, { recursive: true, mode: 0o700 })
  const text = canonicalTokenText(tokenText)
  // 同时写旧名与 -unified：agy 与宿主各读各的，内容必须一致，否则账号/额度显示会对不上
  for (const name of GLOBAL_TOKEN_MIRRORS) {
    const dst = path.join(cliDir, name)
    // 目标若是悬空软链/目录，先清掉，避免 rename 或写入失败
    try { if (fs.lstatSync(dst).isSymbolicLink()) fs.rmSync(dst, { force: true }) } catch { /* 不存在 */ }
    const tmp = `${dst}.tmp`
    fs.writeFileSync(tmp, text, { mode: 0o600 })
    fs.renameSync(tmp, dst)
  }
  return true
}

/** 内置「反重力」智能体（宿主 agent id=antigravity）给每个原生会话一个独立 HOME：
 *  <web-ui>/…/coding-agent/model/<profile>/<provider>/antigravity/runs/<hash>/，
 *  首次建会话时宿主把全局 ~/.gemini 镜像进去，token 条目正常情况下是软链。
 *  但一旦这个条目变成实体文件（历史手工写入、agy 自身原子重写、宿主复制降级），
 *  该会话就被永久钉死在旧账号：宿主 linkOrSkip 见 EEXIST 直接返回，插件只改全局 token 也救不回来。
 *  所以切换账号时必须把所有已存在会话目录的 token 条目重新指向全局 token。 */
const WEBUI_HOME_ENV_KEYS = ['HERMES_WEB_UI_HOME', 'HERMES_WEBUI_HOME', 'HERMES_WEB_UI_DATA_DIR', 'HERMES_WEBUI_DATA_DIR']

/** 同一份数据可能同时挂在 ~/.hermes-web-ui 与 ~/.hermes/hermes-web-ui 两个路径下，
 *  按 (dev, ino) 去重才能得到真实目录数（realpath 对两个挂载点会给出各自路径）。 */
function inoKey(p) {
  try { const s = fs.statSync(p, { bigint: true }); return `${s.dev}:${s.ino}` } catch { return null }
}

function webUiRoots() {
  const roots = new Set()
  for (const key of WEBUI_HOME_ENV_KEYS) {
    const value = (process.env[key] || '').trim()
    if (value) roots.add(value)
  }
  const home = os.homedir()
  roots.add(path.join(home, '.hermes-web-ui'))
  roots.add(path.join(home, '.hermes', 'hermes-web-ui'))
  const out = []
  const seenIno = new Set()
  for (const p of roots) {
    let ok = false
    try { ok = fs.statSync(p).isDirectory() } catch { ok = false }
    if (!ok) continue
    const key = inoKey(p)
    if (key) { if (seenIno.has(key)) continue; seenIno.add(key) }
    out.push(p)
  }
  return out
}

/** 在 web-ui 数据目录下找所有 antigravity/runs/<hash> 会话目录（限深、去重、跳过 node_modules）。 */
function antigravitySessionDirs(maxDepth = 7) {
  const found = new Set()
  const seen = new Set()
  const walk = (dir, depth) => {
    if (depth > maxDepth) return
    const key = inoKey(dir)
    if (!key || seen.has(key)) return
    seen.add(key)
    let entries
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name === 'node_modules' || entry.name === '.git') continue
      const child = path.join(dir, entry.name)
      if (entry.name === 'antigravity') {
        const runsDir = path.join(child, 'runs')
        let runs = []
        try { runs = fs.readdirSync(runsDir, { withFileTypes: true }).filter((d) => d.isDirectory()) } catch { /* 没有 runs 目录 */ }
        for (const run of runs) found.add(path.join(runsDir, run.name))
        if (runs.length) continue
      }
      walk(child, depth + 1)
    }
  }
  for (const root of webUiRoots()) walk(root, 0)
  return [...found]
}

/** 把每个会话目录的 token 条目重新指到全局 token；实体文件先备份再替换。 */
function relinkSessionTokens() {
  let tokenText = ''
  const tokenSrc = globalTokenPath()
  try { tokenText = fs.readFileSync(tokenSrc, 'utf8') } catch {
    const found = findTokenIn(path.dirname(tokenSrc))
    if (!found) return { ok: false, error: '全局 token 不存在，先同步默认账号', dirs: 0, linked: 0, copied: 0, failed: [] }
    tokenText = found.text
  }
  const runs = antigravitySessionDirs()
  let linked = 0
  let copied = 0
  const failed = []
  for (const run of runs) {
    const cliDir = path.join(run, '.gemini', 'antigravity-cli')
    try {
      fs.mkdirSync(cliDir, { recursive: true, mode: 0o700 })
      let dirLinked = 0
      let dirCopied = 0
      for (const name of GLOBAL_TOKEN_MIRRORS) {
        const dst = path.join(cliDir, name)
        const src = path.join(path.dirname(tokenSrc), name)
        let linkStat = null
        try { linkStat = fs.lstatSync(src) } catch { /* 源缺失 */ }
        const target = linkStat ? src : tokenSrc
        let stat = null
        try { stat = fs.lstatSync(dst) } catch { /* 条目还不存在 */ }
        if (stat?.isSymbolicLink()) {
          let cur = ''
          try { cur = fs.readlinkSync(dst) } catch { cur = '' }
          if (cur && path.resolve(cliDir, cur) === path.resolve(target)) { dirLinked += 1; continue }
          fs.rmSync(dst, { force: true })
        } else if (stat) {
          // 实体文件：留一份备份便于回滚，再换回软链
          try { fs.copyFileSync(dst, `${dst}.bak.${Date.now()}`, fs.constants.COPYFILE_EXCL) } catch { /* 备份失败不阻塞 */ }
          fs.rmSync(dst, { force: true })
        }
        try {
          fs.symlinkSync(target, dst, 'file')
          dirLinked += 1
        } catch (e) {
          // 某些文件系统不允许软链：退化为写实体文件
          fs.writeFileSync(dst, tokenText, { mode: 0o600 })
          dirCopied += 1
        }
      }
      if (dirLinked === GLOBAL_TOKEN_MIRRORS.length) linked += 1
      else if (dirCopied > 0) copied += 1
    } catch (e) {
      failed.push(`${path.basename(run)}: ${e.message}`)
    }
  }
  return { ok: failed.length === 0, dirs: runs.length, linked, copied, failed, target: tokenSrc }
}

function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { ...opts, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    child.stdout?.on('data', (d) => { out += d })
    child.stderr?.on('data', (d) => { err += d })
    const timer = opts.timeout ? setTimeout(() => child.kill('SIGKILL'), opts.timeout) : null
    child.on('error', (e) => { if (timer) clearTimeout(timer); resolve({ code: -1, out, err: err + e.message }) })
    child.on('close', (code) => { if (timer) clearTimeout(timer); resolve({ code, out, err }) })
  })
}

class Accounts {
  constructor(dir) {
    this.dir = path.join(dir, 'accounts')
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 })
  }
  static validId(id) {
    return typeof id === 'string' && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(id)
  }
  ids() {
    try {
      return fs.readdirSync(this.dir, { withFileTypes: true }).filter((d) => d.isDirectory() && Accounts.validId(d.name)).map((d) => d.name).sort()
    } catch { return [] }
  }
  meta(id) {
    try { return JSON.parse(fs.readFileSync(path.join(this.dir, id, 'meta.json'), 'utf8')) } catch { return {} }
  }
  tokenPath(id) { return path.join(this.dir, id, TOKEN_FILE) }
  readToken(id) {
    try { return fs.readFileSync(this.tokenPath(id), 'utf8') } catch { return '' }
  }
  has(id) { return this.ids().includes(id) }
  defaultId() {
    const value = this.pluginDefault()
    if (value && this.has(value)) return value
    return this.ids()[0] || ''
  }
  pluginDefault() { return this.defaultValue || '' }
  setDefaultValue(v) { this.defaultValue = v || '' }
  list() {
    const def = this.defaultId()
    return this.ids().map((id) => {
      const m = this.meta(id)
      return { id, email: String(m.email || ''), authMethod: String(m.auth_method || m.authMethod || ''), hasToken: fs.existsSync(this.tokenPath(id)), isDefault: id === def }
    })
  }
  save(id, tokenText, email, authMethod) {
    const dir = path.join(this.dir, id)
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    const file = path.join(dir, TOKEN_FILE)
    const tmp = `${file}.tmp`
    // 统一成旧格式再落盘：账号池是「源」，写全局 token / 建会话 HOME 都从这里取，
    // 带着 unified 标记到处流转会让 agy 的 token 迁移逻辑难以预料。
    fs.writeFileSync(tmp, canonicalTokenText(tokenText), { mode: 0o600 })
    fs.renameSync(tmp, file)
    const meta = { ...this.meta(id), email: email || this.meta(id).email || '', auth_method: authMethod || this.meta(id).auth_method || '', updated_at: Date.now() }
    fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta, null, 2), { mode: 0o600 })
  }
  remove(id) {
    fs.rmSync(path.join(this.dir, id), { recursive: true, force: true })
  }
}

/** 统一 token 文本：只做格式规范化，**绝不能删 unified 标记**。
 *  实测（agy 1.5.28）：unified 登录拿到的账号丢了这个标记后，agy 会用旧客户端身份，
 *  直接报 `Client is not eligible for Gemini Code Assist for individuals`，账号等于报废。
 *  标记与文件名无关：legacy 文件名 + unified:true 仍能被 agy 正确识别。 */
function canonicalTokenText(text) {
  const normalized = String(text).replace(/\r\n/g, '\n').trim()
  return normalized.endsWith('\n') ? normalized : `${normalized}\n`
}

function tokenExpiryMs(text) {
  try {
    const d = JSON.parse(text)
    const inner = d.token && typeof d.token === 'object' ? d.token : d
    const ms = Date.parse(inner.expiry || inner.expires_at || '')
    return Number.isNaN(ms) ? 0 : ms
  } catch { return 0 }
}

/** 在某个 antigravity-cli 目录里找可用 token：按候选名依次尝试，跳过 0 字节与无法解析的。
 *  多个候选同时存在时取「到期时间最新」的那份（agy 刷新时可能只重写其中一个文件名，
 *  旧的另一份不能盖过新的，否则会读到过期凭据、额度也按旧 token 算）。 */
function findTokenIn(cliDir) {
  let best = null
  for (const name of TOKEN_FILE_CANDIDATES) {
    const file = path.join(cliDir, name)
    let text
    try {
      if (!fs.statSync(file).size) continue
      text = fs.readFileSync(file, 'utf8')
      parseToken(text)
    } catch { continue }
    const score = tokenExpiryMs(text) || fs.statSync(file).mtimeMs
    if (!best || score > best.score) best = { file, name, text, score }
  }
  return best ? { file: best.file, name: best.name, text: best.text } : null
}

function parseToken(text) {
  let data
  try { data = JSON.parse(text) } catch { throw new Error('token 不是合法 JSON') }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('token 必须是 JSON 对象')
  const inner = data.token && typeof data.token === 'object' ? data.token : data
  if (typeof inner.access_token !== 'string' && typeof inner.refresh_token !== 'string') throw new Error('token 缺少 access_token / refresh_token')
  return {
    raw: data,
    inner,
    email: String(data.id_token_email || inner.id_token_email || '').trim(),
    authMethod: String(data.auth_method || inner.auth_method || '').trim(),
  }
}

function slugId(email, seed) {
  const base = String(email || '').split('@')[0].toLowerCase().replace(/[^a-z0-9._-]/g, '')
  const candidate = base && /^[a-z0-9]/.test(base) ? base.slice(0, 48) : `account-${seed}`
  return candidate
}

function linkOrSkip(src, dst) {
  try {
    if (fs.existsSync(dst)) return
    const stat = fs.lstatSync(src)
    fs.symlinkSync(src, dst, stat.isDirectory() ? 'dir' : 'file')
  } catch { /* 复制失败不影响主流程 */ }
}

/** 每个原生会话一个 HOME：全局 .gemini 只做软链镜像，token 单独落地。 */
function prepareHome(runtimeDir, tokenText, workspaceDir) {
  const home = path.join(runtimeDir, 'home')
  const ghome = path.join(home, '.gemini')
  fs.mkdirSync(ghome, { recursive: true, mode: 0o700 })
  const source = globalGeminiHome()
  if (source && fs.existsSync(source)) {
    for (const name of fs.readdirSync(source)) {
      if (name === 'antigravity-cli' || KEEP_REAL.has(name)) continue
      linkOrSkip(path.join(source, name), path.join(ghome, name))
    }
    const cliSrc = path.join(source, 'antigravity-cli')
    const cliDst = path.join(ghome, 'antigravity-cli')
    fs.mkdirSync(cliDst, { recursive: true, mode: 0o700 })
    if (fs.existsSync(cliSrc)) {
      for (const name of fs.readdirSync(cliSrc)) {
        if (KEEP_REAL.has(name)) continue
        linkOrSkip(path.join(cliSrc, name), path.join(cliDst, name))
      }
    }
  }
  const cliDir = path.join(ghome, 'antigravity-cli')
  fs.mkdirSync(cliDir, { recursive: true, mode: 0o700 })
  const settingsPath = path.join(cliDir, 'settings.json')
  let settings = {}
  try { settings = JSON.parse(fs.readFileSync(path.join(globalGeminiHome(), 'antigravity-cli', 'settings.json'), 'utf8')) } catch { /* 无全局设置 */ }
  const trusted = new Set([...(Array.isArray(settings.trustedWorkspaces) ? settings.trustedWorkspaces : []), home, workspaceDir].filter(Boolean))
  settings.trustedWorkspaces = [...trusted]
  fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2), { mode: 0o600 })
  const tokenPath = path.join(cliDir, TOKEN_FILE)
  const unifiedMirrorPath = path.join(cliDir, 'antigravity-oauth-token-unified')
  const sessionTokenText = canonicalTokenText(tokenText)
  for (const p of [tokenPath, unifiedMirrorPath]) {
    fs.rmSync(p, { force: true })
    fs.writeFileSync(p, sessionTokenText, { mode: 0o600 })
  }
  return home
}

function composePrompt(input, history, instructions) {
  const parts = []
  for (const item of instructions || []) {
    if (!item?.text) continue
    const label = item.kind === 'workspace' ? '工作区信息' : item.kind === 'role' ? '角色' : item.kind === 'task' ? '任务' : '系统说明'
    parts.push(`【${label}】\n${item.text}`)
  }
  if (Array.isArray(history) && history.length) {
    const lines = []
    for (const msg of history.slice(-40)) {
      const text = (msg.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n').trim()
      if (!text) continue
      lines.push(`【${msg.role === 'assistant' ? '助手' : msg.role === 'tool' ? '工具' : '用户'}】${text}`)
    }
    if (lines.length) parts.push(`【对话历史】\n${lines.join('\n')}`)
  }
  const current = (input || []).map((c) => (c.type === 'text' ? c.text : `[附件 ${c.name}：${c.localPathHint || c.assetId}]`)).join('\n')
  parts.push(current)
  return parts.join('\n\n')
}

function parseModels(text) {
  const models = []
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (!line || /^fetching/i.test(line)) continue
    const m = /^(\S+)\s*(?:\t| {2,}| - )\s*(.+)$/.exec(line)
    if (!m) continue
    models.push({ id: m[1], name: m[2].trim(), isDefault: /\bdefault\b/i.test(m[2]) })
  }
  return models
}

function tokenExpired(tokenText) {
  try {
    const d = JSON.parse(tokenText)
    const inner = d.token && typeof d.token === 'object' ? d.token : d
    const exp = inner.expiry || inner.expires_at || ''
    if (!exp) return true
    const ms = Date.parse(exp)
    if (Number.isNaN(ms)) return true
    return ms - Date.now() < 60_000
  } catch { return true }
}

export function apply(ctx) {
  const reg = (name, handler) => { ctx.log.info(`register rpc ${name}`); try { return registerRpc(ctx, contract, name, handler) } catch (e) { ctx.log.error(`rpc ${name} failed: ${e.message}`); throw e } }
  const step = (label) => ctx.log.info(`apply: ${label}`)
  const accounts = new Accounts(ctx.paths.dataDir)
  step('accounts ready')
  ctx.log.info('agy-accounts plugin applied', { dataDir: ctx.paths.dataDir })

  const settingsFile = path.join(ctx.paths.dataDir, 'settings.json')
  const readSettings = () => {
    const base = { defaultAccount: '', defaultModel: '', defaultEffort: '', globalHome: '' }
    try { return { ...base, ...JSON.parse(fs.readFileSync(settingsFile, 'utf8')) } } catch { return base }
  }
  const writeSettings = (next) => {
    const value = { defaultAccount: String(next.defaultAccount || ''), defaultModel: String(next.defaultModel || ''), defaultEffort: String(next.defaultEffort || ''), globalHome: String(next.globalHome || '') }
    fs.writeFileSync(settingsFile, JSON.stringify(value, null, 2), { mode: 0o600 })
    accounts.setDefaultValue(value.defaultAccount)
    return value
  }
  accounts.setDefaultValue(readSettings().defaultAccount)
  // 加载时顺手修一次：历史遗留的实体 token 条目会被钉在旧账号，这里只做重指（不覆盖全局 token）
  try {
    if (healGlobalTokenMirrors(accounts)) ctx.log.info('apply: 全局 token 两份镜像不一致，已按默认账号写齐')
  } catch (e) { ctx.log.warn(`apply: heal global token mirrors failed: ${e.message}`) }
  try {
    const sync = relinkSessionTokens()
    if (sync.dirs) ctx.log.info(`apply: session tokens checked dirs=${sync.dirs} linked=${sync.linked} copied=${sync.copied}${sync.failed.length ? ` failed=${sync.failed.length}` : ''}`)
  } catch (e) { ctx.log.warn(`apply: relink session tokens failed: ${e.message}`) }

  const snapshot = () => ({ accounts: accounts.list(), defaultAccount: accounts.defaultId() })
  const sessionState = (run) => run.state.session

  // 每个账号的模型目录缓存（避免每次运行都调用 agy models 拉目录）
  const catalogCache = new Map() // id -> { at: number, value: object }
  const CATALOG_TTL = 120_000

  async function catalogFor(id, refresh) {
    if (!id) return { status: 'auth_required', source: 'agy models', message: '还没有导入 Google 账号', models: [] }
    const cached = catalogCache.get(id)
    if (!refresh && cached && Date.now() - cached.at < CATALOG_TTL) return cached.value
    // 每个账号独立 probe-home，避免并发调用互相覆盖 token
    const probeRoot = path.join(ctx.paths.dataDir, 'probe-home', id)
    fs.mkdirSync(probeRoot, { recursive: true, mode: 0o700 })
    let probe
    try { probe = prepareHome(probeRoot, accounts.readToken(id), probeRoot) } catch (e) { return { status: 'error', source: 'agy models', message: e.message, models: [] } }
    const res = await run(agyBin(), ['models'], { env: { ...process.env, HOME: probe, USERPROFILE: probe }, timeout: 60_000 })
    const defModel = readSettings().defaultModel
    const models = parseModels(res.out).map((m) => ({ ...m, isDefault: m.id === defModel }))
    let value
    if (!models.length) {
      const hint = /sign in|authentication/i.test(res.out + res.err) ? 'auth_required' : res.code === 0 ? 'empty' : 'error'
      value = { status: hint, source: `agy models (${id})`, message: (res.err || res.out).slice(0, 400).trim(), models: [] }
    } else {
      value = { status: 'ready', source: `agy models (${id})`, message: refresh ? '已刷新' : '', models }
    }
    catalogCache.set(id, { at: Date.now(), value })
    return value
  }

  async function catalog(refresh) {
    return catalogFor(accounts.defaultId(), refresh)
  }

  // 判断模型 id 是否在指定账号的目录里；目录不可用时返回 null（不做判断，避免误伤）
  async function modelAvailable(accountId, modelId) {
    if (!modelId) return null
    const cat = await catalogFor(accountId, false)
    if (cat.status !== 'ready' || !cat.models.length) return null
    return cat.models.some((m) => m.id === modelId)
  }

  step('commands+rpc begin')
  // ---------- RPC：设置页 ----------
  reg('accounts.list', async () => {
    // 设置页每次加载都顺手对齐一次全局 token 镜像（agy 刷新只重写其中一个文件名）
    try { if (healGlobalTokenMirrors(accounts)) ctx.log.info('accounts.list: 全局 token 镜像已对齐') } catch (e) { ctx.log.warn(`heal global token mirrors failed: ${e.message}`) }
    return snapshot()
  })
  reg('engine.status', async () => engineStatus())
  reg('accounts.add', async (input) => {
    const token = parseToken(input.token)
    const email = String(input.email || token.email || '').trim()
    let id = String(input.id || '').trim()
    if (!id) id = slugId(email, accounts.ids().length + 1)
    if (!Accounts.validId(id)) throw new Error('账号 id 只能包含小写字母、数字、点、下划线、连字符')
    accounts.save(id, input.token.replace(/\r\n/g, '\n').trim() + '\n', email, token.authMethod)
    if (!readSettings().defaultAccount) {
      writeSettings({ ...readSettings(), defaultAccount: id })
      try { syncGlobalToken(accounts.readToken(id)) } catch (e) { ctx.log.warn(`sync global token failed: ${e.message}`) }
    }
    return snapshot()
  })
  reg('accounts.remove', async (input) => {
    if (!accounts.has(input.id)) throw new Error('账号不存在')
    if (input.id === accounts.defaultId()) throw new Error('默认账号不能删除，请先把其他账号设为默认')
    accounts.remove(input.id)
    return snapshot()
  })
  reg('accounts.default', async (input) => {
    if (input.id && !accounts.has(input.id)) throw new Error('账号不存在')
    const prev = readSettings()
    writeSettings({ ...prev, defaultAccount: input.id })
    const newId = input.id || accounts.defaultId()
    // 同步全局 token：内置「反重力」智能体读全局 ~/.gemini，不读插件账号池，必须跟着切
    const tokenText = accounts.readToken(newId)
    if (!tokenText) throw new Error(`账号 ${newId} 没有凭据，无法切换`)
    try {
      syncGlobalToken(tokenText)
    } catch (e) {
      ctx.log.error(`sync global token failed: ${e.message}`)
      throw new Error(`写全局 token 失败（${globalTokenPath()}）：${e.message}`)
    }
    // 全局 token 只覆盖新会话；已存在的会话目录若是实体文件就会钉在旧账号，必须逐个重指
    const sync = relinkSessionTokens()
    if (sync.failed.length) ctx.log.error(`relink session tokens failed: ${sync.failed.join('; ')}`)
    else ctx.log.info(`relinked session tokens: dirs=${sync.dirs} linked=${sync.linked} copied=${sync.copied}`)
    // 预热：让 agy 刷新一次过期 access token 并把两份镜像写齐，宿主面板才不会显示「已过期」
    await warmGlobalToken((home) => run(agyBin(), ['models'], { env: { ...process.env, HOME: home, USERPROFILE: home }, timeout: 25_000 }))
    // 切换默认账号后，校验当前默认模型是否仍在新账号目录中；不在则回退为空，让 agy 用该账号默认模型
    if (prev.defaultModel) {
      const available = await modelAvailable(newId, prev.defaultModel)
      if (available === false) {
        writeSettings({ ...readSettings(), defaultModel: '' })
      }
    }
    catalogCache.clear()
    return snapshot()
  })
  reg('accounts.sync-runs', async () => {
    const tokenText = accounts.readToken(accounts.defaultId())
    if (!tokenText) throw new Error('还没有默认账号凭据')
    syncGlobalToken(tokenText)
    const sync = relinkSessionTokens()
    if (sync.failed.length) ctx.log.error(`relink session tokens failed: ${sync.failed.join('; ')}`)
    await warmGlobalToken((home) => run(agyBin(), ['models'], { env: { ...process.env, HOME: home, USERPROFILE: home }, timeout: 25_000 }))
    return {
      defaultAccount: accounts.defaultId(),
      target: sync.target || globalTokenPath(),
      dirs: sync.dirs || 0,
      linked: sync.linked || 0,
      copied: sync.copied || 0,
      failed: sync.failed || [],
    }
  })
  reg('accounts.import-global', async () => {
    const cliDir = path.join(globalGeminiHome(), 'antigravity-cli')
    const found = findTokenIn(cliDir)
    if (!found) throw new Error(`服务器上没有找到全局登录：${path.join(cliDir, TOKEN_FILE)}（新版本可能写在 ${TOKEN_FILE_CANDIDATES.slice(1).join(' / ')}）`)
    const text = found.text
    const token = parseToken(text)
    const email = token.email
    const id = slugId(email, accounts.ids().length + 1)
    accounts.save(id, text.replace(/\r\n/g, '\n').trim() + '\n', email, token.authMethod)
    if (!readSettings().defaultAccount) writeSettings({ ...readSettings(), defaultAccount: id })
    return snapshot()
  })
  reg('settings.get', async () => readSettings())
  reg('settings.save', async (input) => writeSettings(input))
  reg('models.list', async () => catalog(true))
  reg('models.set-default', async (input) => {
    const model = String(input.model || '').trim()
    if (model) {
      const available = await modelAvailable(accounts.defaultId(), model)
      if (available === false) throw new Error(`模型 ${model} 不在当前默认账号（${accounts.defaultId()}）的目录中`)
    }
    writeSettings({ ...readSettings(), defaultModel: model })
    const syncedSessions = []
    let syncedCount = 0
    if (model) {
      try {
        const res = await ctx.host.sessions.list()
        const items = Array.isArray(res) ? res : (res?.sessions || res?.items || [])
        const targets = items.filter((s) => s?.agent === 'antigravity' || s?.agent === 'plugin:agy-accounts/antigravity')
        for (const s of targets) {
          try {
            await ctx.host.sessions.setModel(s.id, { model, provider: '' })
            syncedSessions.push(s.id)
            syncedCount += 1
          } catch (e) { ctx.log.error(`sync model ${s.id} failed: ${e.message}`) }
        }
      } catch (e) { ctx.log.error(`sync default model failed: ${e.message}`) }
    }
    return { defaultModel: model, syncedCount, syncedSessions }
  })
  reg('accounts.verify', async (input) => {
    if (!accounts.has(input.id)) throw new Error('账号不存在')
    const verifyRoot = path.join(ctx.paths.dataDir, 'verify-home', input.id)
    fs.mkdirSync(verifyRoot, { recursive: true, mode: 0o700 })
    let home
    try { home = prepareHome(verifyRoot, accounts.readToken(input.id), verifyRoot) } catch (e) { return { id: input.id, valid: false, message: e.message } }
    const res = await run(agyBin(), ['models'], { env: { ...process.env, HOME: home, USERPROFILE: home }, timeout: 25_000 })
    if (res.code !== 0 || /sign in|authentication|timed out/i.test(res.out + res.err)) {
      return { id: input.id, valid: false, message: (res.err || res.out || '凭据无效').slice(0, 200).trim() }
    }
    const n = parseModels(res.out).length
    return { id: input.id, valid: n > 0, message: n > 0 ? `凭据有效（${n} 个模型可用）` : '凭据有效但模型目录为空' }
  })

  // ---------- OAuth 授权流程：生成授权链接 + 回填授权码 ----------
  const pluginDir = fileURLToPath(new URL('.', import.meta.url))
  const oauthScript = path.join(pluginDir, 'scripts', 'oauth_pty.py')
  // 多个并发授权会互相覆盖：PKCE 的 code_verifier 只活在生成链接的那个 agy 进程内存里，
  // 谁后点「获取授权链接」谁就覆盖单例持有者，用户拿旧链接的授权码兑换必然报
  // invalid_grant / Invalid code verifier。所以这里维护会话表，并在新会话启动时结束旧进程。
  const oauthSessions = new Map() // sessionId -> { stateDir, home, startedAt }
  let oauthLatest = ''

  const readStatusFile = (stateDir) => {
    try { return JSON.parse(fs.readFileSync(path.join(stateDir, 'status.json'), 'utf8')) } catch { return null }
  }
  const screenTail = (stateDir) => {
    try { return fs.readFileSync(path.join(stateDir, 'screen.txt'), 'utf8').slice(-2000) } catch { return '' }
  }
  // 从 agy 的 TUI 画面里捞出真实失败原因（例如 token exchange failed: invalid_grant）
  const lastScreenError = (stateDir) => {
    const txt = screenTail(stateDir)
    const m = /(Got an error|token exchange failed|invalid_grant|invalid authorization|access denied|authentication failed)[^\n]*/i.exec(txt)
    return m ? m[0].replace(/\s+/g, ' ').trim().slice(0, 240) : ''
  }
  const stopOauthSession = (id) => {
    const s = oauthSessions.get(id)
    if (!s) return
    const pid = Number(readStatusFile(s.stateDir)?.agy_pid || 0)
    if (pid > 0) { try { process.kill(pid, 'SIGKILL') } catch {} }
    oauthSessions.delete(id)
    if (oauthLatest === id) oauthLatest = ''
  }
  const pidAlive = (pid) => { try { process.kill(pid, 0); return true } catch { return false } }
  // driver_pid 是 oauth_pty.py（真正转发授权码的进程），agy_pid 是它拉起的 TUI。
  // 少一个都不算活着：只剩 agy 时链接能生成但授权码送不进去。
  const sessionAlive = (st) => {
    const d = Number(st?.driver_pid || 0)
    const a = Number(st?.agy_pid || 0)
    if (d > 0) return pidAlive(d) && (a <= 0 || pidAlive(a))
    return a > 0 && pidAlive(a)
  }
  // 页面切走/切回、宿主重载都会让内存里的会话表丢失，但授权进程还在跑。
  // 这里从磁盘把仍然存活的最新会话认回来，用户回来时链接不会凭空消失。
  const adoptFromDisk = (wantId) => {
    let names = []
    try {
      names = fs.readdirSync(path.join(ctx.paths.dataDir, 'oauth'), { withFileTypes: true })
        .filter((d) => d.isDirectory()).map((d) => d.name)
        .filter((n) => /^\d+$/.test(n)).sort((a, b) => Number(b) - Number(a))
    } catch { return '' }
    const ordered = wantId ? [wantId, ...names.filter((n) => n !== wantId)] : names
    for (const id of ordered.slice(0, 10)) {
      const stateDir = path.join(ctx.paths.dataDir, 'oauth', id)
      const st = readStatusFile(stateDir)
      if (!st || !st.url) continue
      if (!['url', 'starting'].includes(st.state)) continue
      if (!sessionAlive(st)) continue
      oauthSessions.set(id, { stateDir, home: path.join(ctx.paths.dataDir, 'oauth-home', id), startedAt: Number(id) })
      oauthLatest = id
      return id
    }
    return ''
  }
  const pickOauthSession = (id) => {
    const wanted = String(id || '').trim()
    if (wanted && oauthSessions.has(wanted)) return wanted
    if (!wanted && oauthLatest && oauthSessions.has(oauthLatest)) return oauthLatest
    return adoptFromDisk(wanted)
  }
  const describeOauth = (id) => {
    if (!id) return { sessionId: '', state: 'idle', url: '', message: '' }
    const s = oauthSessions.get(id)
    const st = s ? readStatusFile(s.stateDir) : null
    if (!st) return { sessionId: id, state: 'starting', url: '', message: '授权进程正在启动，稍等…' }
    // status.json 是进程写下的快照，进程被杀后不会自更新：这里补一次存活校验，
    // 否则页面会一直显示一条已经兑换不了的死链接。
    if (['url', 'starting', 'menu'].includes(st.state)) {
      if (!sessionAlive(st)) {
        return { sessionId: id, state: 'expired', url: '', message: '授权进程已退出，这条链接已失效，请重新点「获取授权链接」' }
      }
    }
    return { sessionId: id, state: st.state || 'idle', url: st.url || '', message: st.reason || '' }
  }
  const waitOauthState = async (stateDir, want, timeoutMs) => {
    const start = Date.now()
    let st = null
    while (Date.now() - start < timeoutMs) {
      st = readStatusFile(stateDir)
      if (st && want.includes(st.state)) return st
      await new Promise((r) => setTimeout(r, 500))
    }
    return readStatusFile(stateDir) || { state: 'error', reason: 'timeout' }
  }

  reg('oauth.start', async () => {
    const platform = oauthPlatform()
    if (!platform.supported) {
      return { state: 'unsupported', url: '', message: `${platform.reason}。请在 macOS / Linux / WSL 里运行 Studio，或改用下方「导入服务器上的登录」「粘贴 token 添加」。` }
    }
    const agy = await probeAgy()
    if (!agy.installed) {
      return { state: 'error', url: '', message: `未检测到 agy CLI（${agy.bin}）：${agy.error || '命令不可执行'}。请先安装 Google Antigravity CLI，并确保 agy 在 PATH 中，或用环境变量 AGY_BIN 指定路径。` }
    }
    const python = await resolveOauthPython()
    if (!python.ok) {
      return { state: 'error', url: '', message: `未找到可用的 Python 3（需要 pty/fcntl 模块）${python.tried.length ? `：${python.tried.join('；')}` : ''}。请安装 python3，或用环境变量 ${OAUTH_PYTHON_ENV} 指定解释器路径。` }
    }
    // 旧会话必须彻底结束：它内存里的 code_verifier 与本次链接不匹配，留着只会让用户兑换失败
    for (const id of [...oauthSessions.keys()]) stopOauthSession(id)
    const ts = Date.now()
    const sessionId = String(ts)
    const stateDir = path.join(ctx.paths.dataDir, 'oauth', sessionId)
    const home = path.join(ctx.paths.dataDir, 'oauth-home', sessionId)
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 })
    fs.mkdirSync(home, { recursive: true, mode: 0o700 })
    oauthSessions.set(sessionId, { stateDir, home, startedAt: ts })
    oauthLatest = sessionId
    let spawnError = ''
    const child = spawn(python.bin, [oauthScript, stateDir, home], {
      detached: true, stdio: 'ignore', env: { ...process.env, AGY_BIN: agyBin(), PYTHONUNBUFFERED: '1' },
    })
    // 必须挂 error 监听：ENOENT/EACCES 会以 unhandled 'error' 事件抛出并杀掉宿主进程。
    child.on('error', (e) => { spawnError = e.message })
    child.unref()
    // 单次请求不要挂太久：反代（Cloudflare/1Panel/EdgeOne）通常 30~60 秒就回 5xx，
    // 前端改为拿到 sessionId 后轮询 oauth.status 补齐链接。
    const deadline = Date.now() + 12_000
    let st = readStatusFile(stateDir)
    while (Date.now() < deadline) {
      if (spawnError) break
      st = readStatusFile(stateDir)
      if (st && ['url', 'error', 'exited'].includes(st.state)) break
      await new Promise((r) => setTimeout(r, 400))
    }
    if (spawnError) {
      stopOauthSession(sessionId)
      return { state: 'error', url: '', message: `授权驱动进程启动失败：${spawnError}。可用「导入服务器上的登录」或「粘贴 token 添加」替代。` }
    }
    if (st?.state === 'url') return { sessionId, state: 'url', url: st.url, message: '请用浏览器打开下面的链接完成 Google 授权，然后把授权码粘贴回来（每条链接只能兑换一次）' }
    if (st?.state === 'error' || st?.state === 'exited') {
      const detail = lastScreenError(stateDir) || st.reason || 'agy 授权进程提前退出'
      stopOauthSession(sessionId)
      return { sessionId, state: st.state, url: '', message: `${detail}。可重试，或改用「导入服务器上的登录」「粘贴 token 添加」。` }
    }
    return { sessionId, state: 'starting', url: st?.url || '', message: '授权进程已启动，正在生成授权链接（约 10 秒内自动填入）' }
  })

  reg('oauth.status', async (input) => describeOauth(pickOauthSession(input?.sessionId)))

  reg('oauth.complete', async (input) => {
    const id = pickOauthSession(input?.sessionId)
    if (!id) throw new Error('没有进行中的授权，请先点「获取授权链接」')
    const session = oauthSessions.get(id)
    const code = String(input.code || '').trim()
    if (!code) throw new Error('授权码不能为空')
    const cmdDir = path.join(session.stateDir, 'cmd')
    fs.mkdirSync(cmdDir, { recursive: true })
    fs.writeFileSync(path.join(cmdDir, `${Date.now()}.cmd`), `${code}\r`)
    const st = await waitOauthState(session.stateDir, ['success', 'error', 'exited'], 90_000)
    if (st.state !== 'success') {
      const detail = lastScreenError(session.stateDir)
      const hint = /code verifier/i.test(detail)
        ? '。这是 PKCE 校验失败：授权码来自一条已经作废的链接。请重新点「获取授权链接」，用新链接重新授权后再粘贴'
        : /invalid_grant/i.test(detail)
          ? '。授权码已被使用、过期，或与当前链接不是同一次授权。请重新点「获取授权链接」再走一遍'
          : ''
      stopOauthSession(id)
      return {
        sessionId: id,
        state: st.state || 'error',
        message: `${detail || st.reason || '授权失败或已超时'}${hint}`,
        accounts: accounts.list(),
        defaultAccount: accounts.defaultId(),
      }
    }
    // 读取隔离 HOME 里的 token 入库（新版 agy 可能只写 -unified，见 TOKEN_FILE_CANDIDATES）
    const cliDir = path.join(session.home, '.gemini', 'antigravity-cli')
    let imported = null
    try {
      const found = findTokenIn(cliDir)
      if (!found) {
        const seen = (() => { try { return fs.readdirSync(cliDir).filter((n) => /token/i.test(n)) } catch { return [] } })()
        throw new Error(`授权已完成，但 ${cliDir} 下没找到可用 token（现有候选文件：${seen.join('、') || '无'}）。请点「获取授权链接」重走一次`)
      }
      const text = found.text
      const token = parseToken(text)
      const email = token.email
      let newId = slugId(email, accounts.ids().length + 1)
      if (accounts.has(newId)) newId = `${newId}-${accounts.ids().length + 1}`
      accounts.save(newId, canonicalTokenText(text).trim() + '\n', email, token.authMethod)
      if (!readSettings().defaultAccount) {
        writeSettings({ ...readSettings(), defaultAccount: newId })
        try { syncGlobalToken(canonicalTokenText(text).trim() + '\n') } catch (e) { ctx.log.warn(`sync global token failed: ${e.message}`) }
      }
      imported = { id: newId, email }
    } catch (e) {
      stopOauthSession(id)
      return { sessionId: id, state: 'success', message: `授权成功但凭据读取失败：${e.message}`, accounts: accounts.list(), defaultAccount: accounts.defaultId() }
    }
    stopOauthSession(id)
    return { sessionId: id, state: 'success', message: `已导入账号 ${imported.id}${imported.email ? ` (${imported.email})` : ''}`, importedId: imported.id, importedEmail: imported.email, accounts: accounts.list(), defaultAccount: accounts.defaultId() }
  })

  // ---------- 聊天命令：会话内切换 ----------
  const describeBinding = (run, binding) => {
    const id = binding.account || accounts.defaultId()
    const acc = accounts.list().find((a) => a.id === id)
    const model = binding.model || readSettings().defaultModel || '（agy 默认）'
    return `账号：${id || '未设置'}${acc?.email ? ` (${acc.email})` : ''}　模型：${model}`
  }
  const ensureBinding = (run) => {
    let binding
    try { binding = sessionState(run).get('binding') } catch { binding = undefined }
    return binding || { account: '', model: '', effort: '' }
  }

  ctx.extensions.commands.register({
    name: 'account',
    description: '查看或切换当前会话使用的 Google 账号',
    execute: async (args, run) => {
      const list = accounts.list()
      const wanted = String(args || '').trim()
      if (!wanted) {
        const lines = list.map((a) => `- ${a.id}${a.email ? ` (${a.email})` : ''}${a.isDefault ? ' · 默认' : ''}`)
        return { text: `当前${describeBinding(run, ensureBinding(run))}\n可用账号：\n${lines.join('\n') || '（空）'}\n切换：/agy-accounts:account <id>；复位：/agy-accounts:account default` }
      }
      const target = wanted === 'default' ? '' : wanted
      if (target && !accounts.has(target)) throw new Error(`没有账号 ${target}`)
      await sessionState(run).set('binding', { ...ensureBinding(run), account: target })
      return { text: `已切换本会话账号：${target || `跟随默认（${accounts.defaultId() || '未设置'}）`}` }
    },
  })

  ctx.extensions.commands.register({
    name: 'model',
    description: '查看或切换当前会话使用的模型',
    execute: async (args, run) => {
      const cat = await catalog(false)
      const wanted = String(args || '').trim()
      if (!wanted) {
        const lines = cat.models.map((m) => `- ${m.id} — ${m.name}${m.isDefault ? ' · 默认' : ''}`)
        return { text: `当前${describeBinding(run, ensureBinding(run))}\n可用模型：\n${lines.join('\n') || `（${cat.status}）`}\n切换：/agy-accounts:model <id>；复位：/agy-accounts:model default` }
      }
      const target = wanted === 'default' ? '' : wanted
      if (target && cat.models.length && !cat.models.some((m) => m.id === target)) throw new Error(`模型 ${target} 不在目录中`)
      await sessionState(run).set('binding', { ...ensureBinding(run), model: target })
      return { text: `已切换本会话模型：${target || 'agy 默认'}` }
    },
  })

  step('rpc done')
  // ---------- Agent ----------
  const status = async () => {
    const res = await run(agyBin(), ['--version'], { env: process.env, timeout: 20_000 })
    const version = (res.out || res.err).trim().split('\n')[0]
    if (res.code !== 0 || !version) return { installed: false, version: '', source: agyBin(), path: agyBin(), error: (res.err || res.out).slice(0, 200) }
    return { installed: true, version, source: 'agy CLI', path: agyBin() }
  }

  ctx.extensions.agents.register({
    id: 'antigravity',
    name: '反重力',
    vendor: 'Google Antigravity',
    description: '官方 agy CLI 驱动的反重力智能体，支持多 Google 账号与模型切换。',
    agentApiVersion: 1,
    getStatus: status,
    management: { settings: () => ({ viewId: 'accounts' }) },
    modes: {
      global: {
        listModels: async () => {
          const cat = await catalog(false)
          return { status: cat.status, source: cat.source, scope: 'available', models: cat.models, ...(cat.message ? { message: cat.message } : {}) }
        },
      },
    },
    features: { surfaces: ['chat', 'api', 'workflow'], streaming: true, resume: true },
    runtime: {
      createSession: (sessionCtx) => {
        let conversationId = ''
        try { conversationId = String(sessionCtx.resumeState?.data?.conversationId || '') } catch { conversationId = '' }
        let disposed = false
        let active = null
        return {
          checkpoint: async () => ({ schemaVersion: 1, data: { conversationId } }),
          dispose: () => {
            disposed = true
            try { active?.kill('SIGKILL') } catch { /* 已退出 */ }
          },
          run: async (input, runCtx) => {
            if (disposed) throw new Error('会话已释放')
            let binding = { account: '', model: '', effort: '' }
            try { binding = (await runCtx.state.session.get('binding')) || binding } catch { /* 无会话态 */ }
            const accountId = binding.account || accounts.defaultId()
            if (!accountId) throw new Error('还没有导入 Google 账号：打开插件「反重力账号」页导入 token')
            const tokenText = accounts.readToken(accountId)
            if (!tokenText) throw new Error(`账号 ${accountId} 没有凭据`)

            const texts = (input.input || []).filter((c) => c.type !== 'text')
            for (const item of texts) {
              try {
                const resolved = await runCtx.attachments.resolve(item.assetId)
                item.localPathHint = resolved.localPath
              } catch { /* 解析失败则忽略提示 */ }
            }
            const home = prepareHome(runCtx.paths.runtimeDir, tokenText, runCtx.paths.workspaceDir)
            // token 失效预检：agy models 秒级失败，避免把失效凭据带进 agy run 触发 60s 交互式 OAuth 卡顿
            if (tokenExpired(tokenText)) {
              const probe = await run(agyBin(), ['models'], { env: { ...process.env, HOME: home, USERPROFILE: home }, timeout: 20_000 })
              if (probe.code !== 0 || /sign in|authentication|timed out/i.test(probe.out + probe.err)) {
                throw new Error(`账号 ${accountId} 的凭据已失效：请到「反重力账号」设置页重新导入该账号的 token`)
              }
            }
            const model = runCtx.mode === 'global' ? (runCtx.model?.model || '') : ''
            const effort = runCtx.mode === 'global' ? (runCtx.model?.reasoningEffort || '') : ''
            let finalModel = model || binding.model || readSettings().defaultModel
            const finalEffort = effort || binding.effort || readSettings().defaultEffort

            // 关键：模型必须存在于「实际使用的账号」目录中，否则 agy 会直接报 invalid model selection。
            // 会话模型来自全局模型选择器（展示的是默认账号目录），但会话可能绑定到其它账号，两者可能错配。
            if (finalModel) {
              const available = await modelAvailable(accountId, finalModel)
              if (available === false) {
                await runCtx.output.emit({ type: 'status', phase: 'working', message: `模型 ${finalModel} 在账号 ${accountId} 下不可用，已回退到该账号默认模型` })
                finalModel = ''
              }
            }

            const args = ['--dangerously-skip-permissions', '--output-format', 'stream-json']
            if (finalModel) args.push('--model', finalModel)
            if (finalEffort) args.push('--effort', finalEffort)
            if (conversationId) args.push('--conversation', conversationId)
            const prompt = conversationId
              ? (input.input || []).map((c) => (c.type === 'text' ? c.text : `[附件 ${c.name}：${c.localPathHint || c.assetId}]`)).join('\n')
              : composePrompt(input.input, input.history, input.instructions)
            args.push('-p', prompt)

            await runCtx.output.emit({ type: 'status', phase: 'working', message: `${accountId} · ${finalModel || 'agy 默认'}` })

            const child = spawn(agyBin(), args, {
              cwd: runCtx.paths.workspaceDir,
              env: { ...process.env, HOME: home, USERPROFILE: home, HERMES_STUDIO_SESSION_ID: sessionCtx.identity.sessionId },
              stdio: ['ignore', 'pipe', 'pipe'],
            })
            active = child
            let stderr = ''
            child.stderr.on('data', (d) => { stderr += d })
            const abort = () => { try { child.kill('SIGKILL') } catch { /* 已退出 */ } }
            runCtx.signal.addEventListener('abort', abort, { once: true })

            let buffer = ''
            let text = ''
            let usage = null
            let status = ''
            let failure = ''
            const toolCalls = new Map()
            const handle = async (line) => {
              const trimmed = line.trim()
              if (!trimmed.startsWith('{')) return
              let data
              try { data = JSON.parse(trimmed) } catch { return }
              if (data.event === 'init') {
                if (typeof data.conversation_id === 'string') conversationId = data.conversation_id
                return
              }
              if (data.event === 'step_update' && data.step_update) {
                const step = data.step_update
                if (typeof step.conversation_id === 'string' && step.conversation_id) conversationId = step.conversation_id
                if (step.step_type === 'agent_response' && typeof step.text_delta === 'string' && step.text_delta) {
                  text += step.text_delta
                  await runCtx.output.emit({ type: 'text.delta', text: step.text_delta })
                }
                if (step.step_type === 'tool' && step.tool_name) {
                  const callId = `step-${step.step_index}`
                  if (step.state === 'ACTIVE' && !toolCalls.has(callId)) {
                    toolCalls.set(callId, step.tool_name)
                    await runCtx.output.emit({ type: 'tool.started', callId, name: step.tool_name, input: step.tool_info?.parameters || {} })
                  } else if (step.state === 'DONE' && toolCalls.has(callId)) {
                    const output = step.tool_info?.output
                    if (typeof output === 'string' && /failed|not permitted|error/i.test(output)) {
                      await runCtx.output.emit({ type: 'tool.failed', callId, error: output.slice(0, 2000) })
                    } else {
                      await runCtx.output.emit({ type: 'tool.completed', callId, result: output === undefined ? null : String(output).slice(0, 4000) })
                    }
                    toolCalls.delete(callId)
                  }
                }
                if (step.usage) usage = step.usage
                return
              }
              if (data.event === 'result' && data.result) {
                const result = data.result
                status = String(result.status || '')
                if (typeof result.conversation_id === 'string' && result.conversation_id) conversationId = result.conversation_id
                if (typeof result.response === 'string' && result.response) text = result.response
                if (result.usage) usage = result.usage
                if (result.error) failure = String(result.error)
              }
            }

            const stream = new Promise((resolve, reject) => {
              child.stdout.on('data', (chunk) => {
                buffer += chunk
                const parts = buffer.split('\n')
                buffer = parts.pop() || ''
                for (const part of parts) handle(part).catch(() => {})
              })
              child.on('error', reject)
              child.on('close', () => resolve())
            })
            const timer = setTimeout(abort, Math.max(30_000, Math.min(runCtx.deadlineAt - Date.now(), 3_600_000)))
            try {
              await stream
              if (buffer.trim()) await handle(buffer)
            } finally {
              clearTimeout(timer)
              runCtx.signal.removeEventListener('abort', abort)
              active = null
            }
            if (runCtx.signal.aborted) throw new Error('已取消')
            if (failure || status === 'ERROR') {
              const signInHint = /sign in|authentication/i.test(stderr) ? '（凭据可能已失效，请到「反重力账号」页重新导入 token）' : ''
              throw new Error(`${failure || '反重力运行失败'}${signInHint}`)
            }
            for (const [callId, name] of toolCalls) {
              await runCtx.output.emit({ type: 'tool.failed', callId, error: `${name} 未返回结果` })
            }
            const content = [{ type: 'text', text: text.trim() }]
            const finishReason = 'stop'
            return {
              content,
              finishReason,
              ...(usage
                ? {
                    usage: {
                      inputTokens: Number(usage.input_tokens) || 0,
                      outputTokens: Number(usage.output_tokens) || 0,
                      cacheReadTokens: Number(usage.cache_read_tokens) || 0,
                      costUsd: null,
                      isEstimated: false,
                    },
                  }
                : {}),
              checkpoint: { schemaVersion: 1, data: { conversationId } },
            }
          },
        }
      },
    },
  })

  step('agent registered')
  return () => { /* 无后台资源 */ }
}

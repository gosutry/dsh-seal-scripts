/**
 * 工具组（0.3.0）：把回顾原文里的操作固化成「工具脚本」——一个目录、一份清单、若干脚本。
 *
 * 装起来像一个小插件，跑起来像插件自带的工具：不新增任何插件，
 * 也不让模型每次现写代码，只把入口挂在系统提示词里（catalogText），命令住在磁盘上。
 *
 * 目录：$DSH_HOME/seal-scripts-data/toolSequence/       ← 机器级，一个机器上装的所有工具脚本共用
 *   _index.json           目录表：只记 id 与 updatedAt（字段一律读各自清单）
 *   <id>/toolScript.json      这个工具脚本的契约（入口、步骤、参数、开关、出处）
 *   <id>/<脚本文件>        脚本正文，只此一份
 *   _runs/                每次运行的结果与输出
 *
 * 只依赖 node 内置模块；写盘走「先写临时目录，最后一次 rename」，
 * 不给读的人看到装到一半的文件。
 */

import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { dataRoot } from './data-root.js'
import crypto from 'node:crypto'
import { DSH_DEFAULTS } from './host-limits.js'
import { catalogPhrases } from './lang.js'

/** 工具组目录名（在数据根下，和 seal-scripts-data/<工作区 key>/ 平级）。 */
export const TOOL_SEQUENCE_DIR = 'toolSequence'

/** 总索引文件名。 */
export const INDEX_FILE = '_index.json'

/** 单个工具脚本的清单文件名。 */
export const TOOL_SCRIPT_FILE = 'toolScript.json'

/** 输出溢写目录。 */
export const RUNS_DIR = '_runs'

/** 索引格式版本。 */
const INDEX_VERSION = 2

/** 工具脚本 id：小写、数字、连字符，开头顶一个字母。0.4.11 起不再限长度，只留字符集。 */
export const BUNDLE_ID_RE = /^[a-z][a-z0-9-]*$/

/** 脚本文件名：首字符字母数字，其余字母数字 . _ -；0.4.11 起不再限长度。 */
export const FILE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

/** 每种执行方式允许的扩展名。 */
export const RUN_EXT = {
  bash: ['.sh'],
  node: ['.js', '.mjs', '.cjs'],
  ps1: ['.ps1'],
  cmd: ['.bat', '.cmd']
}

/** 执行方式的中文名（报错与 README 用）。 */

/*
 * 0.4.11：单脚本 64 KB、整包 512 KB、清单 24 行 / 1600 字这四个死数全部删掉。
 * 它们不防任何真实风险——脚本正文照样要过文件名白名单、<!--ovr: 分区标记与 sha256；
 * 清单多长由设置页的开关管，用户明确接受这份 token 开销。
 */

/**
 * 工具组根目录。
 * @param {string} dshHome
 * @returns {string}
 */
export function toolSequenceRoot(dshHome) {
  return path.join(dataRoot(dshHome), TOOL_SEQUENCE_DIR)
}

/**
 * 某个工具脚本的目录。
 * @param {string} dshHome
 * @param {string} id
 * @returns {string}
 */
export function toolScriptDir(dshHome, id) {
  return path.join(toolSequenceRoot(dshHome), id)
}

/** 索引文件路径。 */
export function indexPath(dshHome) {
  return path.join(toolSequenceRoot(dshHome), INDEX_FILE)
}

/**
 * 把工具组目录建好（插件一启动就调用）。
 *
 * 为什么非要建：目录只在第一次装工具脚本时才出现，用户去 seal-scripts-data 下找一个
 * 「工具文件夹」就会扑空。空目录也建，看得见才算放着。
 * @param {string} dshHome
 * @returns {Promise<string>} 工具组根目录
 */
export async function ensureToolSequenceDir(dshHome) {
  const root = toolSequenceRoot(dshHome)
  await fsp.mkdir(root, { recursive: true })
  return root
}

/** 溢写目录路径。 */
export function runsDir(dshHome) {
  return path.join(toolSequenceRoot(dshHome), RUNS_DIR)
}

/**
 * id 合法性：不合格直接抛，不静默改名。
 * @param {string} id
 * @returns {string}
 */
export function assertToolScriptId(id) {
  const s = String(id ?? '').trim()
  if (!BUNDLE_ID_RE.test(s)) {
    throw new Error('toolScript.id must be a short lowercase name starting with a letter (a-z 0-9 - only; no paths, no leading dot): ' + (s || '(empty)'))
  }
  return s
}

/**
 * 把脚本文件名收干净：不许路径、不许点开头。
 * @param {string} name
 * @returns {string}
 */
export function assertFileName(name) {
  const s = String(name ?? '').trim()
  if (!FILE_NAME_RE.test(s)) throw new Error('invalid script file name (letters, digits, . _ - only; no paths): ' + (s || '(empty)'))
  return s
}

/**
 * 执行方式与扩展名要对得上：bash 配 .sh、node 配 .js/.mjs/.cjs……
 * @param {string} name
 * @param {string} run
 * @returns {string}
 */
export function assertRunMatches(name, run) {
  if (!RUN_EXT[run]) throw new Error('run accepts only bash / node / ps1 / cmd: ' + String(run))
  const ext = path.extname(name).toLowerCase()
  if (!RUN_EXT[run].includes(ext)) {
    throw new Error(name + ' has extension ' + (ext || '(none)') + ', which does not match run=' + run +
      '; expected ' + RUN_EXT[run].join(' / '))
  }
  return run
}

/** 文件 sha256（小写十六进制）。 */
export function sha256OfFile(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

/**
 * 在某个目录里解析一个相对路径；越界直接抛。
 * @param {string} dir
 * @param {string} rel
 * @returns {string}
 */
export function resolveInside(dir, rel) {
  const raw = String(rel ?? '').trim()
  if (raw === '') throw new Error('file name is empty')
  const base = path.resolve(dir)
  const abs = path.resolve(base, raw)
  const r = path.relative(base, abs)
  if (r === '' || r.startsWith('..') || path.isAbsolute(r)) {
    throw new Error('only files inside this toolScript directory can be touched: ' + raw)
  }
  return abs
}

/**
 * 读索引；没装过、坏了都给空。同步版给注入路径用（systemPrompt.section 的 text 是同步求值）。
 * @param {string} dshHome
 * @returns {{version:number, toolScripts:Record<string, object>}}
 */
export function readIndexSync(dshHome) {
  try {
    const raw = fs.readFileSync(indexPath(dshHome), 'utf8')
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || !parsed.toolScripts || typeof parsed.toolScripts !== 'object') {
      return { version: INDEX_VERSION, toolScripts: {} }
    }
    return { version: parsed.version ?? INDEX_VERSION, toolScripts: parsed.toolScripts }
  } catch {
    return { version: INDEX_VERSION, toolScripts: {} }
  }
}

/**
 * 严格读索引：**文件在但读不出来 / 解析不了就抛错**，不再静默当成「一个工具都没装」。
 *
 * 区分两件事：文件不存在 = 还没装过（空索引，正常）；文件在却坏了 = 坏（抛）。
 * 只有名单路径用严格版（用户/模型点开名单时该看见「索引坏了」）；系统提示词那条同步路径
 * 仍用宽松版 readIndexSync —— 索引坏了不能让整场会话装配崩掉。
 * @param {string} dshHome
 * @returns {Promise<{version:number, toolScripts:Record<string, object>}>}
 */
export async function readIndexStrict(dshHome) {
  const file = indexPath(dshHome)
  let raw
  try {
    raw = await fsp.readFile(file, 'utf8')
  } catch (err) {
    if (err && err.code === 'ENOENT') return { version: INDEX_VERSION, toolScripts: {} }
    throw new Error('cannot read the toolSequence index: ' + file + ' (' + (err?.message ?? err) + ')')
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error('the toolSequence index is broken (not valid JSON): ' + file + '. ' +
      'It is not meant to be hand-edited — delete it and reinstall any toolScript to rebuild it.')
  }
  if (!parsed || typeof parsed !== 'object' || !parsed.toolScripts || typeof parsed.toolScripts !== 'object') {
    throw new Error('the toolSequence index has the wrong shape (missing toolScripts): ' + file + '. Delete it and reinstall any toolScript to rebuild it.')
  }
  return { version: parsed.version ?? INDEX_VERSION, toolScripts: parsed.toolScripts }
}

/** 宽松读索引（安装/导出等路径用）：坏了就当空，绝不抛。严格版见 readIndexStrict。 */
export async function readIndex(dshHome) {
  try {
    return await readIndexStrict(dshHome)
  } catch {
    return { version: INDEX_VERSION, toolScripts: {} }
  }
}

/** 原子写索引：临时文件 + rename（Windows 失败就退避重试）。 */
export async function writeIndex(dshHome, index) {
  const dir = toolSequenceRoot(dshHome)
  await fsp.mkdir(dir, { recursive: true })
  const file = indexPath(dshHome)
  const tmp = file + '.tmp-' + process.pid + '-' + Math.random().toString(36).slice(2, 8)
  await fsp.writeFile(tmp, JSON.stringify({ version: INDEX_VERSION, toolScripts: index.toolScripts ?? {} }, null, 2) + '\n', 'utf8')
  let lastError = null
  for (let i = 0; i < 6; i++) {
    try { await fsp.rename(tmp, file); return } catch (err) {
      lastError = err
      await new Promise((r) => setTimeout(r, 12 * (i + 1)))
    }
  }
  try {
    await fsp.rm(file, { force: true })
    await fsp.rename(tmp, file)
  } catch (err) {
    await fsp.rm(tmp, { force: true }).catch(() => {})
    throw lastError ?? err
  }
}

/**
 * 列出所有工具脚本（已装的那些）。
 * @param {string} dshHome
 * @returns {Promise<Array<{id:string,title:string,purpose:string,entry:string,params:string[],steps:string[]}>>}
 */
export async function listToolScripts(dshHome) {
  // 0.4.12：名单是用户/模型看得见的那一屏——索引坏了必须报红，不能显示成「工具组还是空的」。
  // 0.7.0：索引只给 id，字段从各自清单读。
  const { toolScripts } = await readIndexStrict(dshHome)
  const out = []
  for (const id of Object.keys(toolScripts).sort()) {
    let m
    try { m = JSON.parse(await fsp.readFile(path.join(toolScriptDir(dshHome, id), TOOL_SCRIPT_FILE), 'utf8')) } catch { continue }
    if (!m || typeof m !== 'object') continue
    out.push({
      id,
      title: String(m.title ?? id),
      purpose: String(m.purpose ?? ''),
      entry: String(m.entry ?? ''),
      params: Array.isArray(m.params) ? m.params.map(String) : [],
      flags: Array.isArray(m.flags) ? m.flags.map(String) : [],
      steps: Array.isArray(m.steps) ? m.steps.map(String) : []
    })
  }
  return out
}

/**
 * 读一个工具脚本的清单。
 * @param {string} dshHome
 * @param {string} id
 * @returns {Promise<{manifest:object, dir:string}>}
 */
export async function loadToolScript(dshHome, id) {
  const clean = assertToolScriptId(id)
  const dir = toolScriptDir(dshHome, clean)
  let raw
  try {
    raw = await fsp.readFile(path.join(dir, TOOL_SCRIPT_FILE), 'utf8')
  } catch {
    throw new Error('no such toolScript: ' + clean + ' (call session_tool_call with no arguments to list installed ones)')
  }
  let manifest
  try { manifest = JSON.parse(raw) } catch { throw new Error('this toolScript\'s toolScript.json is broken: ' + clean) }
  if (!manifest || typeof manifest !== 'object') throw new Error('this toolScript\'s toolScript.json is not an object: ' + clean)
  return { manifest, dir }
}

/**
 * 校验并补齐一个工具脚本的规格（不碰磁盘）。故意不做「猜名字」之类的兜底：错就报错。
 *
 * 0.7.0：参数与开关分开。params 只能是 argv 名；flags 只能是 --xxx。
 * 以前 "[--dry-run|--skip-npm]" 这种写法被当成第 6 个参数，渲染、校验、调用三处都跟着歪。
 * @param {object} spec
 * @returns {object} 规范化后的工具脚本规格（scripts 里仍带 content，写盘时才剥掉）
 */
export function normalizeToolScript(spec) {
  if (spec === null || typeof spec !== 'object' || Array.isArray(spec)) throw new Error('toolScript must be an object')
  const id = assertToolScriptId(spec.id)
  const title = String(spec.title ?? '').trim()
  if (title === '') throw new Error('toolScript.title must not be empty: one line saying what this toolScript is called')
  const purpose = String(spec.purpose ?? '').trim()
  if (purpose === '') throw new Error('toolScript.purpose must not be empty: one line saying what this toolScript does')

  const scriptsIn = Array.isArray(spec.scripts) ? spec.scripts : []
  if (scriptsIn.length === 0) throw new Error('toolScript.scripts must not be empty: at least one runnable script is required')

  const seen = new Set()
  const scripts = scriptsIn.map((s, i) => {
    if (s === null || typeof s !== 'object' || Array.isArray(s)) throw new Error('scripts[' + i + '] must be an object')
    const name = assertFileName(s.name)
    const run = assertRunMatches(name, s.run)
    const content = String(s.content ?? '')
    if (content.trim() === '') throw new Error(name + ' has empty content')
    if (content.includes('<!--ovr:')) throw new Error(name + ' contains the review section marker <!--ovr:, which would corrupt parsing; remove it')
    if (seen.has(name)) throw new Error('the same script name appears twice: ' + name)
    seen.add(name)
    return { name, run, content }
  })
  const entry = assertFileName(spec.entry ?? scripts[0].name)
  if (!seen.has(entry)) throw new Error('toolScript.entry must be one of the files in scripts: ' + entry)
  const steps = (Array.isArray(spec.steps) ? spec.steps : []).map((s) => assertFileName(s))
  for (const s of steps) if (!seen.has(s)) throw new Error('toolScript.steps lists ' + s + ', which is not in scripts')

  // 0.7.0 参数契约：params 只收 argv 名，开关单独放 flags。
  const params = (Array.isArray(spec.params) ? spec.params : []).map((v) => String(v))
  for (const p of params) {
    const t = p.trim()
    if (t === '') throw new Error('toolScript.params must not contain an empty name')
    if (t.startsWith('--') || t.startsWith('[') || t.includes('|')) {
      throw new Error('toolScript.params is the argv order, not a place for switches: "' + p + '" looks like a flag; declare it in toolScript.flags (for example ["--dry-run"]) and keep params to positional names')
    }
  }
  const flags = (Array.isArray(spec.flags) ? spec.flags : []).map((v) => String(v).trim())
  for (const f of flags) {
    if (!/^--[A-Za-z0-9][A-Za-z0-9-]*$/.test(f)) throw new Error('toolScript.flags entries must look like "--dry-run": ' + JSON.stringify(f))
  }

  // 0.4.11：清单里的超时只收正数，天花板交给宿主的 maxTimeoutMs（运行时夹，见 host-limits.js）。
  const timeoutMs = spec.timeoutMs === undefined ? undefined : Number(spec.timeoutMs)
  if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
    throw new Error('toolScript.timeoutMs must be a positive number (ms); at run time it is also clamped to DSH\'s maxTimeoutMs')
  }

  const provenance = spec.provenance && typeof spec.provenance === 'object'
    ? {
      memory: spec.provenance.memory === undefined ? '' : String(spec.provenance.memory),
      line: Number.isInteger(spec.provenance.line) ? spec.provenance.line : null,
      seq: Number.isInteger(spec.provenance.seq) ? spec.provenance.seq : null
    }
    : { memory: '', line: null, seq: null }

  return {
    version: 2,
    id, title, purpose,
    params, flags,
    entry, steps, timeoutMs, provenance,
    createdAt: new Date().toISOString(),
    scripts
  }
}

/**
 * 装一个工具脚本：先写临时目录，再整体 rename 进来。
 * @param {{dshHome:string, spec:object, replace?:boolean}} p
 * @returns {Promise<{id:string, dir:string, files:Array<{name:string,bytes:number,sha256:string,kind:string}>, indexPath:string, backup:string}>}
 */
export async function installToolScript({ dshHome, spec, replace = false }) {
  const manifest = normalizeToolScript(spec)
  const root = toolSequenceRoot(dshHome)
  await fsp.mkdir(root, { recursive: true })
  const dir = toolScriptDir(dshHome, manifest.id)
  const exists = fs.existsSync(dir)
  if (exists && !replace) {
    const abs = path.join(dir, TOOL_SCRIPT_FILE)
    const sha = fs.existsSync(abs) ? sha256OfFile(abs) : ''
    throw new Error('this toolScript is already installed: ' + manifest.id + ' (' + dir + (sha ? ', manifest sha256 ' + sha.slice(0, 12) : '') +
      '); pass replace: true to reinstall, and the old directory is kept as .bak-<timestamp>')
  }

  const stage = path.join(root, manifest.id + '.tmp-' + process.pid + '-' + Math.random().toString(36).slice(2, 8))
  await fsp.rm(stage, { recursive: true, force: true })
  await fsp.mkdir(stage, { recursive: true })
  const files = []
  try {
    for (const s of manifest.scripts) {
      const file = path.join(stage, s.name)
      await fsp.writeFile(file, s.content, 'utf8')
      files.push({ name: s.name, bytes: Buffer.byteLength(s.content, 'utf8'), sha256: sha256OfFile(file), kind: 'script' })
    }
    // 0.7.0：正文只存文件；清单只留文件名与运行方式；不再生成 README.md。
    manifest.scripts = manifest.scripts.map(({ name, run }) => ({ name, run }))
    manifest.hashes = Object.fromEntries(files.map((f) => [f.name, f.sha256]))
    await fsp.writeFile(path.join(stage, TOOL_SCRIPT_FILE), JSON.stringify(manifest, null, 2) + '\n', 'utf8')
  } catch (err) {
    await fsp.rm(stage, { recursive: true, force: true }).catch(() => {})
    throw err
  }

  let backup = ''
  try {
    if (exists) {
      backup = dir + '.bak-' + Date.now()
      await fsp.rename(dir, backup)
    }
    await fsp.rename(stage, dir)
  } catch (err) {
    await fsp.rm(stage, { recursive: true, force: true }).catch(() => {})
    if (backup) {
      await fsp.rename(backup, dir).catch(() => {})
      backup = ''
    }
    throw err
  }

  // 0.7.0：索引只留目录（id -> updatedAt），字段一律以 toolScript.json 为准。
  const index = await readIndex(dshHome)
  index.toolScripts[manifest.id] = { updatedAt: new Date().toISOString() }
  await writeIndex(dshHome, index)

  return { id: manifest.id, dir, files, indexPath: indexPath(dshHome), backup }
}

/**
 * 注入到系统提示词的那几行：按 id 排，全部列出，purpose 全文（0.4.11 起不再截断）。
 * 每次装配时现读索引（同步），装/删工具脚本后下一轮就变——这是它唯一会动缓存的地方。
 * @param {string} dshHome
 * @param {'zh'|'en'|string} lang
 * @returns {string}
 */
export function catalogText(dshHome, lang = 'zh') {
  const P = catalogPhrases(lang)
  const { toolScripts } = readIndexSync(dshHome)
  const ids = Object.keys(toolScripts).filter((id) => toolScripts[id] && typeof toolScripts[id] === 'object').sort()
  // 「自创工具 = 工具脚本」的词表桥接（0.5.2：8 种语言各一套，见 lang.js 的 CATALOG）。
  // 空工具组也要留一句：否则模型根本不知道有写侧工具，更不会把工具脚本当成候选产物。
  if (ids.length === 0) return P.empty + P.guide
  const lines = [P.header(ids.length), P.runHint + P.guide]
  for (const id of ids) {
    // 0.7.0：字段从各自清单读，索引只回答「有哪些」。
    let m
    try { m = JSON.parse(fs.readFileSync(path.join(toolScriptDir(dshHome, id), TOOL_SCRIPT_FILE), 'utf8')) } catch { continue }
    if (!m || typeof m !== 'object') continue
    const params = Array.isArray(m.params) && m.params.length > 0 ? '｜' + P.args + m.params.join(' ') : ''
    const flags = Array.isArray(m.flags) && m.flags.length > 0 ? '｜' + P.flags + m.flags.join(' ') : ''
    lines.push(P.entry(id, String(m.title ?? id), String(m.purpose ?? '').replace(/\s+/g, ' '), String(m.entry ?? ''), params + flags))
  }
  return lines.join('\n')
}

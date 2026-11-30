/**
 * 0.7.0 工具组数据迁移：把 0.6.x 的目录形状一次性改成 0.7.0（全同步，可在 apply 里直接跑）。
 *
 * 旧：_index.json 带字段副本；manifest 内嵌 scripts[].content / docs[].content，带 verified；
 *     目录里还有 README.md 与 usage.md。
 * 新：_index.json 只有 {version:2, id -> updatedAt}；manifest 只留契约；正文只存文件；没有 README。
 *
 * 规则：不成功就什么都不留。先整棵快照到 _backup/（只在「回滚也失败」时保留），
 * 再逐目录暂存（.tmp），全部成功后逐目录 rename；成功、或回滚成功，快照与 .tmp / .bak 全删。
 */

import fs from 'node:fs'
import path from 'node:path'
import { indexPath, toolScriptDir, toolSequenceRoot, TOOL_SCRIPT_FILE, RUNS_DIR } from './schema.js'

/** 备份目录（数据根下，和 toolSequence/ 平级）。 */
export const BACKUP_DIR = '_backup'

const SKIP = new Set([RUNS_DIR, BACKUP_DIR])

function listIds(root) {
  let entries
  try { entries = fs.readdirSync(root, { withFileTypes: true }) } catch { return [] }
  return entries
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .filter((n) => !n.startsWith('_') && !n.startsWith('.') && !n.includes('.bak-') && !n.includes('.tmp-') && !SKIP.has(n))
    .sort()
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return undefined }
}

/** 一份旧数据要不要迁。 */
export function needsMigration(dshHome) {
  const root = toolSequenceRoot(dshHome)
  if (!fs.existsSync(root)) return false
  const index = readJson(indexPath(dshHome))
  if (index === undefined || (index.version ?? 1) < 2) return true
  for (const id of listIds(root)) {
    const m = readJson(path.join(toolScriptDir(dshHome, id), TOOL_SCRIPT_FILE))
    if (m === undefined) continue
    if ((m.version ?? 1) < 2) return true
    if (m.docs !== undefined || m.verified !== undefined) return true
    if (Array.isArray(m.scripts) && m.scripts.some((s) => s && s.content !== undefined)) return true
  }
  return false
}

/** 把旧 params 里的开关拆到 flags；args 只留位置名。 */
export function splitParams(params) {
  const args = []
  const flags = []
  for (const raw of Array.isArray(params) ? params : []) {
    const v = String(raw).trim()
    if (v === '') continue
    if (v.startsWith('--')) { flags.push(v); continue }
    if (v.startsWith('[') && v.endsWith(']')) {
      for (const part of v.slice(1, -1).split('|')) {
        const t = part.trim()
        if (t.startsWith('--')) flags.push(t)
      }
      continue
    }
    if (v.includes('|')) {
      for (const part of v.split('|')) {
        const t = part.trim()
        if (t.startsWith('--')) flags.push(t)
      }
      continue
    }
    args.push(v)
  }
  return { args, flags: [...new Set(flags)] }
}

/** 整棵备份，只留最近一份。 */
function backup(root) {
  const dir = path.join(path.dirname(root), BACKUP_DIR)
  fs.mkdirSync(dir, { recursive: true })
  const name = 'toolSequence-' + new Date().toISOString().replace(/[:.]/g, '-')
  const dest = path.join(dir, name)
  fs.cpSync(root, dest, { recursive: true })
  for (const old of fs.readdirSync(dir)) {
    if (old !== name && old.startsWith('toolSequence-')) {
      try { fs.rmSync(path.join(dir, old), { recursive: true, force: true }) } catch { /* 删不掉不影响 */ }
    }
  }
  return dest
}

/** 暂存一个目录（不碰原目录）。返回 null 表示这不是一个可迁的工具脚本。 */
function stageOne(dshHome, id, root) {
  const dir = path.join(root, id)
  const old = readJson(path.join(dir, TOOL_SCRIPT_FILE))
  if (old === undefined) return null
  const { args, flags } = splitParams(old.params)
  const scriptsIn = Array.isArray(old.scripts) ? old.scripts : []
  const bodies = []
  const scripts = []
  const hashes = {}
  for (const s of scriptsIn) {
    if (!s || typeof s.name !== 'string') continue
    let body = ''
    try { body = fs.readFileSync(path.join(dir, s.name), 'utf8') } catch { body = typeof s.content === 'string' ? s.content : '' }
    if (body === '') continue
    scripts.push({ name: s.name, run: typeof s.run === 'string' ? s.run : 'bash' })
    bodies.push({ name: s.name, body })
    hashes[s.name] = (awaitHash(body))
  }
  if (scripts.length === 0) return null
  const next = {
    version: 2,
    id,
    title: typeof old.title === 'string' ? old.title : id,
    purpose: typeof old.purpose === 'string' ? old.purpose : '',
    params: args,
    flags,
    entry: typeof old.entry === 'string' ? old.entry : scripts[0].name,
    steps: Array.isArray(old.steps) ? old.steps.map(String) : [],
    ...(old.timeoutMs === undefined ? {} : { timeoutMs: old.timeoutMs }),
    provenance: old.provenance && typeof old.provenance === 'object' ? old.provenance : { memory: '', line: null, seq: null },
    createdAt: typeof old.createdAt === 'string' ? old.createdAt : new Date().toISOString(),
    scripts,
    hashes
  }
  const tmp = path.join(root, id + '.tmp-' + process.pid)
  try {
    fs.rmSync(tmp, { recursive: true, force: true })
    fs.mkdirSync(tmp, { recursive: true })
    for (const b of bodies) fs.writeFileSync(path.join(tmp, b.name), b.body, 'utf8')
    fs.writeFileSync(path.join(tmp, TOOL_SCRIPT_FILE), JSON.stringify(next, null, 2) + '\n', 'utf8')
    return { id, tmp, dir }
  } catch (error) {
    // 自己没建成就自己收尸：否则失败路径会留下半份 .tmp-*
    fs.rmSync(tmp, { recursive: true, force: true })
    throw error
  }
}

import crypto from 'node:crypto'
function awaitHash(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex')
}

/** 删掉快照，连只装着它的空 _backup 目录也一起收掉。 */
function dropBackup(dir) {
  if (dir === '') return
  try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* 删不掉不影响 */ }
  try { fs.rmdirSync(path.dirname(dir)) } catch { /* 还有别的快照/非空就留着 */ }
}

/**
 * 执行迁移（同步）。
 * @returns {{ok:boolean, migrated:boolean, ids?:string[], backup?:string, error?:string}}
 */
export function migrateToolSequence(dshHome, { logger } = {}) {
  const root = toolSequenceRoot(dshHome)
  if (!fs.existsSync(root)) return { ok: true, migrated: false }
  if (!needsMigration(dshHome)) return { ok: true, migrated: false }

  let backupDir = ''
  const staged = []
  try {
    backupDir = backup(root)
    for (const id of listIds(root)) {
      const s = stageOne(dshHome, id, root)
      if (s !== null) staged.push(s)
    }
  } catch (error) {
    for (const s of staged) fs.rmSync(s.tmp, { recursive: true, force: true })
    dropBackup(backupDir)
    return { ok: false, migrated: false, error: String(error?.message ?? error) }
  }

  const committed = []
  try {
    for (const s of staged) {
      const bak = s.dir + '.bak-' + Date.now()
      fs.renameSync(s.dir, bak)
      fs.renameSync(s.tmp, s.dir)
      committed.push({ dir: s.dir, bak })
    }
    const toolScripts = {}
    for (const id of listIds(root)) toolScripts[id] = { updatedAt: new Date().toISOString() }
    const tmpIndex = indexPath(dshHome) + '.tmp-' + process.pid
    fs.writeFileSync(tmpIndex, JSON.stringify({ version: 2, toolScripts }, null, 2) + '\n', 'utf8')
    fs.renameSync(tmpIndex, indexPath(dshHome))
  } catch (error) {
    let restored = true
    for (const c of [...committed].reverse()) {
      fs.rmSync(c.dir, { recursive: true, force: true })
      try { fs.renameSync(c.bak, c.dir) } catch { restored = false }
    }
    for (const s of staged) fs.rmSync(s.tmp, { recursive: true, force: true })
    if (restored) {
      dropBackup(backupDir)
      return { ok: false, migrated: false, error: String(error?.message ?? error) }
    }
    return { ok: false, migrated: false, backup: backupDir, error: String(error?.message ?? error) }
  }

  // 成功：过程文件一个不留（含刚做的快照）
  for (const c of committed) { try { fs.rmSync(c.bak, { recursive: true, force: true }) } catch { /* 删不掉不影响 */ } }
  dropBackup(backupDir)
  logger?.info?.('toolSequence migrated to 0.7.0 (' + staged.length + ' toolScripts)')
  // 成功后不留任何过程文件，所以也不报备份路径。
  return { ok: true, migrated: true, ids: staged.map((s) => s.id) }
}

/**
 * 工具脚本执行（0.7.1：删掉本插件自己的「超时转后台」，改走宿主 ctx.jobs）。
 *
 * 三条硬规矩（一条没动）：
 *   1. 不经过 shell 拼字符串 —— 参数是数组，模型给的 args 改不了命令行结构；
 *   2. 只跑工具脚本目录里的文件，越界直接抛（resolveInside）；
 *   3. 跑之前对一遍 toolScript.json 里的 sha256，不一致就拒绝（除非调用方显式 allowDrift）。
 *
 * 0.7.1 删掉的东西：spawn 的 detached、到点 unref + 交出 { background: true, pid } 的
 * setTimeout 分支。这里不再判断「超时」，只把一条脚本起起来，交出：
 *   { pid, logFile, stderrFile, done, cancel, detach, head }
 * 等多久、到点转成什么，由调用方（session_tool_call）交给宿主的 ctx.jobs：
 *   jobs.wait(id, timeout) 到点不杀 job；模型拿 jobId 用 job_output 续读、用 job_kill 停。
 * 宿主没有 jobs 时，调用方退回「前台等 + 到点 kill」（runForeground）。
 *
 * 取值链没动：默认超时、天花板、单流输出上限仍全部来自宿主终端设置（host-limits.js）；
 * 这里只接受已经夹好的值，并只把它记进 .run.json 供追溯。
 *
 * 输出仍然直写 _runs/ 下的日志文件（不经管道：父进程走了子进程也不会 EPIPE）。
 * 日志文件同时充当 job 的输出源（按字节偏移增量读）与完整流的落点。
 */

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { resolveInside, sha256OfFile, runsDir } from './schema.js'
import { readHostLimits, clampTimeoutToHost, clampOutputToHost } from './host-limits.js'

/*
 * 0.4.10 的三个死数（120000 / 600000 / 64 KB）在这个文件里**不再存在**。
 * 读不到宿主设置时的兜底值只有一处：lib/core/host-limits.js 的 DSH_DEFAULTS，
 * 与 DSH bash-local 的 Config 默认值一致，且绝不比它更小。
 */

/** TERM 之后等多久再 KILL：0.4.11 起只给显式的 killRun() 用（超时不再杀进程）。 */
export const KILL_GRACE_MS = 2000

/** 子进程退出后等日志落盘的上限。 */
const CLOSE_GRACE_MS = 600

/**
 * 按 run 选解释器。node 用当前进程的可执行文件（不写死运行时路径），
 * PowerShell 用系统自带的那个，bash 交给 PATH（找不到时由 runScript 说清楚）。
 * @param {'bash'|'node'|'ps1'|'cmd'} run
 * @returns {{cmd:string, args:string[]}}
 */
export function interpreterOf(run) {
  switch (run) {
    case 'bash':
      return { cmd: 'bash', args: [] }
    case 'node':
      return { cmd: process.execPath, args: [] }
    case 'ps1': {
      if (process.platform !== 'win32') return { cmd: 'pwsh', args: ['-NoProfile', '-File'] }
      const root = process.env.SystemRoot || 'C:\\Windows'
      return {
        cmd: path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
        args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File']
      }
    }
    case 'cmd': {
      if (process.platform !== 'win32') return { cmd: 'sh', args: [] }
      return { cmd: process.env.ComSpec || 'cmd.exe', args: ['/d', '/c'] }
    }
    default:
      throw new Error('unknown run mode: ' + String(run))
  }
}

/**
 * 跑一条。顺序、退出码、超时、输出都在这里收口。
 * @param {object} p
 * @param {string} p.dshHome
 * @param {string} p.toolScriptId
 * @param {string} p.dir 工具脚本目录
 * @param {object} p.manifest toolScript.json 的内容
 * @param {string} p.step 脚本文件名
 * @param {string[]} [p.args] 脚本参数（argv，不经过 shell）
 * @param {string} [p.stdin] 写进标准输入的内容（给了才写）
 * @param {string} [p.cwd] 工作目录
 * @param {number} [p.timeoutMs]
 * @param {number} [p.maxOutputBytes]
 * @param {boolean} [p.allowDrift]
 * @param {object} [p.limits] 宿主限制（默认现读）
 * @returns {Promise<object>}
 */
/**
 * 跑一条并等它自己结束（兼容旧调用方）。
 * 0.7.1 起这里不含「转后台」：到点只杀，不保留。需要保留的调用方用 spawnScript() 交给 jobs。
 * @param {object} p
 * @returns {Promise<object>}
 */
export async function runScript(p) {
  return await runForeground(p)
}

/**
 * 前台跑一条：到点没结束就杀掉，结果如实标 timedOut。
 * @param {object} p
 * @returns {Promise<object>}
 */
export async function runForeground(p) {
  const run = spawnScript(p)
  const host = p.limits ?? readHostLimits()
  const timeout = normalizeTimeout(p.timeoutMs === undefined
    ? (p.manifest?.timeoutMs ?? host.timeoutMs)
    : p.timeoutMs, host)
  return await waitOrKill(run, timeout)
}

/**
 * 前台截止：等到它自己结束，或者到点取消它并等它收尾。
 * 这不是「转后台」——到点进程会被停掉，调用也到此为止。
 * @param {object} run spawnScript() 的返回值
 * @param {number} timeoutMs
 * @returns {Promise<object>}
 */
export async function waitOrKill(run, timeoutMs) {
  let timer
  const race = await Promise.race([
    run.done.then((result) => ({ kind: 'done', result })),
    new Promise((resolve) => {
      timer = setTimeout(() => resolve({ kind: 'timeout' }), timeoutMs)
      if (typeof timer.unref === 'function') timer.unref()
    })
  ])
  if (timer !== undefined) clearTimeout(timer)
  if (race.kind === 'done') return race.result
  await run.cancel('timed out in the foreground')
  const result = await run.done
  return { ...result, timedOut: true }
}

/**
 * 起一条脚本，不等它结束。
 *
 * done 在进程退出（并等日志落盘）后 resolve；cancel 是显式停它的唯一入口
 * （SIGTERM，KILL_GRACE_MS 后 SIGKILL）；detach 让子进程不再吊住宿主的事件循环。
 * head() 读日志文件头，给「已经写了多少」的即时投影。
 *
 * @param {object} p
 * @param {string} p.dshHome
 * @param {string} p.toolScriptId
 * @param {string} p.dir 工具脚本目录
 * @param {object} p.manifest toolScript.json 的内容
 * @param {string} p.step 脚本文件名
 * @param {string[]} [p.args] 脚本参数（argv，不经过 shell）
 * @param {string} [p.stdin] 写进标准输入的内容（给了才写）
 * @param {string} [p.cwd] 工作目录
 * @param {number} [p.timeoutMs] 只记进 .run.json，不做任何定时
 * @param {number} [p.maxOutputBytes]
 * @param {boolean} [p.allowDrift]
 * @param {object} [p.limits] 宿主限制（默认现读）
 * @returns {{pid:number|null, startedAt:number, logFile:string, stderrFile:string, metaFile:string, head:()=>object, done:Promise<object>, cancel:(reason?:string)=>Promise<object>, detach:()=>void}}
 */
export function spawnScript({
  dshHome, toolScriptId, dir, manifest, step, args = [], stdin,
  cwd, timeoutMs, maxOutputBytes, allowDrift = false, limits
}) {
  const name = String(step ?? '').trim()
  const file = resolveInside(dir, name)
  if (!fs.existsSync(file)) throw new Error('this toolScript has no such script: ' + name)

  const scripts = Array.isArray(manifest?.scripts) ? manifest.scripts : []
  const meta = scripts.find((s) => s && s.name === name)
  if (!meta) throw new Error('this file is not in the toolScript manifest: ' + name)
  const hashes = manifest && typeof manifest.hashes === 'object' && manifest.hashes !== null ? manifest.hashes : {}
  const expected = typeof hashes[name] === 'string' ? hashes[name] : ''
  const actual = sha256OfFile(file)
  if (expected !== '' && expected !== actual && !allowDrift) {
    throw new Error('script sha256 does not match the manifest, refusing to run (' + name + '). ' +
      'If you just edited it by hand, reinstall the toolScript (session_tool_create_write + replace), or pass allowDrift: true explicitly this time.')
  }

  const host = limits ?? readHostLimits()
  const timeout = normalizeTimeout(timeoutMs === undefined ? (manifest?.timeoutMs ?? host.timeoutMs) : timeoutMs, host)
  const cap = normalizeMaxOutput(maxOutputBytes, host)
  const interp = interpreterOf(meta.run)
  const argv = [...interp.args, file, ...args.map((a) => String(a))]
  const runCwd = cwd || path.resolve(dir)

  const env = {
    ...process.env,
    TOOL_NAME: name,
    TOOL_SCRIPT: String(toolScriptId),
    TOOL_ROOT: path.resolve(dir),
    DSH_HOME: String(dshHome ?? process.env.DSH_HOME ?? '')
  }

  const startedAt = Date.now()
  const paths = runLogPaths(dshHome, String(toolScriptId) + ':' + name, startedAt)
  fs.mkdirSync(paths.dir, { recursive: true })
  const outFd = fs.openSync(paths.stdoutFile, 'w')
  const errFd = fs.openSync(paths.stderrFile, 'w')
  let child
  try {
    child = spawn(interp.cmd, argv, {
      cwd: runCwd,
      env,
      windowsHide: true,
      // 0.7.1：不 detached、不 unref。保留与否由调用方的 jobs 决定。
      stdio: ['pipe', outFd, errFd]
    })
  } finally {
    for (const fd of [outFd, errFd]) if (typeof fd === 'number') { try { fs.closeSync(fd) } catch { /* 忽略 */ } }
  }

  const pid = typeof child.pid === 'number' ? child.pid : null
  const startedAtMs = Date.now()
  const startedAtIso = new Date(startedAtMs).toISOString()
  const writeMeta = (outcome) => {
    try {
      fs.writeFileSync(paths.metaFile, JSON.stringify({
        toolScript: String(toolScriptId), step: name, run: meta.run, args: args.map(String), cwd: runCwd,
        timeoutMs: timeout, maxOutputBytes: cap, limits: { source: host.source, note: host.note },
        pid, startedAt: startedAtIso,
        ...(outcome ?? {}),
        stdoutFile: paths.stdoutFile, stderrFile: paths.stderrFile
      }, null, 2) + '\n', 'utf8')
    } catch { /* 记不下来不影响跑 */ }
  }
  writeMeta({})

  let settled = false
  let exitCode = null
  let signal = null
  let resolveDone
  let rejectDone
  const done = new Promise((resolve, reject) => { resolveDone = resolve; rejectDone = reject })

  const finish = () => {
    if (settled) return
    settled = true
    const out = readHead(paths.stdoutFile, cap)
    const errOut = readHead(paths.stderrFile, cap)
    writeMeta({
      finishedAt: new Date().toISOString(),
      durationMs: Date.now() - startedAtMs,
      exitCode: typeof exitCode === 'number' ? exitCode : null,
      signal: signal ?? null,
      background: false,
      ok: exitCode === 0 && signal === null
    })
    resolveDone({
      exitCode: typeof exitCode === 'number' ? exitCode : null,
      signal: signal ?? null,
      timedOut: false,
      background: false,
      durationMs: Date.now() - startedAtMs,
      pid,
      stdout: out.text,
      stderr: errOut.text,
      truncated: out.truncated || errOut.truncated,
      spill: out.truncated ? paths.stdoutFile : '',
      stderrSpill: errOut.truncated ? paths.stderrFile : '',
      logFile: paths.stdoutFile,
      stderrFile: paths.stderrFile,
      metaFile: paths.metaFile
    })
  }

  child.on('error', (err) => {
    if (settled) return
    settled = true
    const message = err && err.code === 'ENOENT'
      ? 'interpreter not found: ' + interp.cmd + (interp.cmd === 'bash' ? ' (this toolScript is written in bash; bash is not on PATH on this machine — rewrite it as a node script or install bash first)' : '')
      : 'failed to start: ' + (err && err.message ? err.message : String(err))
    rejectDone(new Error(message))
  })
  child.on('exit', (c, s) => {
    exitCode = c
    signal = s
    const finalTimer = setTimeout(finish, CLOSE_GRACE_MS)
    if (typeof finalTimer.unref === 'function') finalTimer.unref()
  })
  child.on('close', (c, s) => {
    if (typeof exitCode !== 'number') { exitCode = c; signal = s }
    finish()
  })

  if (stdin !== undefined && stdin !== null) {
    try { child.stdin?.end(String(stdin)) } catch { /* 子进程可能不看 stdin */ }
  } else {
    try { child.stdin?.end() } catch { /* 同上 */ }
  }

  return {
    pid,
    startedAt: startedAtMs,
    logFile: paths.stdoutFile,
    stderrFile: paths.stderrFile,
    metaFile: paths.metaFile,
    head: () => {
      const out = readHead(paths.stdoutFile, cap)
      const errOut = readHead(paths.stderrFile, cap)
      return {
        stdout: out.text, stderr: errOut.text,
        truncated: out.truncated || errOut.truncated,
        spill: out.truncated ? paths.stdoutFile : '',
        stderrSpill: errOut.truncated ? paths.stderrFile : '',
        logFile: paths.stdoutFile, stderrFile: paths.stderrFile
      }
    },
    done,
    cancel: async (reason) => {
      if (pid === null) return { pid: null, term: false, sigkill: false, exited: true, waitedMs: 0, reason: reason ?? '' }
      return await killRun(pid)
    },
    detach: () => { try { child.unref() } catch { /* 老 node 没有也就算了 */ } }
  }
}

/**
 * 日志文件的增量读（job 的输出源）。返回 UTF-8 边界安全的一段。
 * 文件只会往后长，所以偏移只前进；读不到就当这轮没新内容。
 * @param {string} file
 * @param {number} from
 * @returns {{text:string, nextOffset:number, lossy:boolean, spillPath:string}}
 */
export function readLogDelta(file, from = 0) {
  let size = 0
  try { size = fs.statSync(file).size } catch { return { text: '', nextOffset: from, lossy: false, spillPath: file } }
  if (size <= from) return { text: '', nextOffset: Math.max(from, size), lossy: false, spillPath: file }
  const want = size - from
  const buf = Buffer.allocUnsafe(want)
  let fd
  let got = 0
  try {
    fd = fs.openSync(file, 'r')
    got = fs.readSync(fd, buf, 0, want, from)
  } catch {
    return { text: '', nextOffset: from, lossy: false, spillPath: file }
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd) } catch { /* 忽略 */ } }
  }
  if (got <= 0) return { text: '', nextOffset: from, lossy: false, spillPath: file }
  // 只在末尾回退：不要交出一个被切成半个的 UTF-8 字符。
  // 回退到半个字符的前导字节之前；如果连一个完整字符都不够，text 为空、
  // nextOffset 原地不动，pump 这轮就不会 append（不会重复吐同样几个字节）。
  let keep = got
  let i = got
  let back = 0
  while (i > 0 && back < 4) {
    const b = buf[i - 1]
    if ((b & 0x80) === 0) break
    i -= 1
    back += 1
    if ((b & 0xC0) === 0xC0) {
      const need = (b & 0xE0) === 0xC0 ? 2 : (b & 0xF0) === 0xE0 ? 3 : 4
      if (back < need) keep = i
      break
    }
  }
  return { text: buf.subarray(0, keep).toString('utf8'), nextOffset: from + keep, lossy: false, spillPath: file }
}

/**
 * 把 job 一次消费式读到的 chunk 渲染成一段文本：stdout 在前，stderr 归到一个 [stderr] 段。
 * @param {Array<{channel?:string, text:string}>} chunks
 * @returns {string}
 */
export function ringDelta(chunks) {
  const out = (chunks ?? []).filter((c) => c.channel !== 'stderr').map((c) => c.text).join('')
  const err = (chunks ?? []).filter((c) => c.channel === 'stderr').map((c) => c.text).join('')
  const sep = out.length > 0 && !out.endsWith('\n') ? '\n' : ''
  return out + (err.length > 0 ? sep + '[stderr]\n' + err : '')
}

/**
 * 时间收口：默认值与天花板都来自宿主设置（0.4.11）。
 * 非数字 → 宿主默认超时；越界 → 夹到宿主 maxTimeoutMs（绝不夹到一个插件自己写的数）。
 * @param {unknown} value
 * @param {object} [limits]
 * @returns {number}
 */
export function normalizeTimeout(value, limits = readHostLimits()) {
  return clampTimeoutToHost(value, limits)
}

/**
 * 输出上限收口：默认值来自宿主 maxOutputBytes；0.4.10 的 1MB 封顶删掉。
 * @param {unknown} value
 * @param {object} [limits]
 * @returns {number}
 */
export function normalizeMaxOutput(value, limits = readHostLimits()) {
  return clampOutputToHost(value, limits)
}

/** 名字里不许有目录分隔符（它要进文件名）。 */
function safeTag(text) {
  return String(text).replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 80) || 'run'
}

/** 一条运行的三个落点：stdout 日志、stderr 日志、可追溯的 meta。 */
export function runLogPaths(dshHome, label, startedAt = Date.now()) {
  const dir = runsDir(dshHome)
  const base = path.join(dir, String(startedAt) + '-' + safeTag(label) + '-' + process.pid)
  return { dir, base, stdoutFile: base + '.stdout.log', stderrFile: base + '.stderr.log', metaFile: base + '.run.json' }
}

/**
 * 从文件头读一段（同步，进程还在写也照读）。多大就是多大，不做别的解释。
 * @param {string} file
 * @param {number} cap
 * @returns {{text:string, size:number, truncated:boolean}}
 */
function readHead(file, cap) {
  let size = 0
  try { size = fs.statSync(file).size } catch { return { text: '', size: 0, truncated: false } }
  if (size <= 0) return { text: '', size: 0, truncated: false }
  const want = Math.min(size, cap)
  const buf = Buffer.allocUnsafe(want)
  let fd
  try {
    fd = fs.openSync(file, 'r')
    const got = fs.readSync(fd, buf, 0, want, 0)
    return { text: buf.subarray(0, got).toString('utf8'), size, truncated: size > cap }
  } catch {
    return { text: '', size, truncated: size > cap }
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd) } catch { /* 已经关了 */ } }
  }
}


/** 进程还活着吗（pid 存在且不是自己）。 */
export function isAlive(pid) {
  const n = Number(pid)
  if (!Number.isInteger(n) || n <= 0) return false
  try {
    process.kill(n, 0)
    return true
  } catch (err) {
    return err && err.code === 'EPERM'
  }
}

/** 睡一会儿（只给 killRun 的宽限期用）。 */
function sleep(ms) {
  return new Promise((done) => {
    const t = setTimeout(done, ms)
    if (typeof t.unref === 'function') t.unref()
  })
}

/**
 * 停掉一条转后台的运行：SIGTERM，KILL_GRACE_MS 内没走就 SIGKILL。
 * 0.4.11 之前这段逻辑在超时里；现在超时不杀，这里是**显式**停它的唯一入口。
 *
 * @param {number} pid
 * @param {{graceMs?:number}} [p]
 * @returns {Promise<{pid:number, term:boolean, sigkill:boolean, exited:boolean, waitedMs:number}>}
 */
export async function killRun(pid, { graceMs = KILL_GRACE_MS } = {}) {
  const n = Number(pid)
  if (!Number.isInteger(n) || n <= 0) throw new Error('killRun needs a positive pid: ' + String(pid))
  const signal = (s) => {
    try { process.kill(-n, s); return true } catch { /* 进程组可能已经没了 */ }
    try { process.kill(n, s); return true } catch { return false }
  }
  const startedAt = Date.now()
  const term = signal('SIGTERM')
  const limit = Date.now() + Math.max(0, Number(graceMs) || 0)
  while (Date.now() < limit) {
    if (!isAlive(n)) return { pid: n, term, sigkill: false, exited: true, waitedMs: Date.now() - startedAt }
    await sleep(50)
  }
  const stillAlive = isAlive(n)
  const sigkill = stillAlive ? signal('SIGKILL') : false
  // SIGKILL 之后给一点点时间让内核回收
  for (let i = 0; i < 20 && isAlive(n); i++) await sleep(25)
  return { pid: n, term, sigkill, exited: !isAlive(n), waitedMs: Date.now() - startedAt }
}

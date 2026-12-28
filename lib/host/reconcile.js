/**
 * 工作区归位（0.7.2）：把「文件已经在某个工作区的格子里、注册表却不认它」的会话挂回去。
 *
 * 这是给 0.6.1–0.7.1 那段导入竞态留的收尾：导入写盘与 attachSession 之间只要有一次
 * 索引重建，宿主的写就会把 id 过滤掉——会话照常出现在左侧栏，但落在「未分组」里。
 * 导入侧 0.7.2 已经改成「挂完读回确认 + 重试」（lib/host/importSession 的 ensureAttached），
 * 历史数据靠这里在每次启动后归位一次。
 *
 * 判据只用宿主自己的那条：会话户口本的 cwd（realpath 后）等于某个已注册工作区的主目录
 * （DSH 0.4.0+ 从 defaultEnvironmentId 对应的环境读取，旧宿主回落到 workspace.path）。
 * 判不了的一律跳过。
 */

import fsp from 'node:fs/promises'
import { workspaceMainDirectory } from './workspace-path.js'

const message = (e) => (e instanceof Error ? e.message : String(e))

/** Windows 路径大小写不敏感：先按原样比，找不到再按小写比。 */
function pathKey(p, fold) {
  return fold ? p.toLowerCase() : p
}

/**
 * @param {object} opts
 * @param {object} opts.deps 宿主依赖（persistence / workspaceRegistry）
 * @param {{info?:Function, warn?:Function}} [opts.logger]
 * @returns {Promise<{checked:number, attached:number, failed:number, repaired:string[]}|null>}
 *          null = 这个宿主没有可用的注册表或持久化，什么都没做
 */
export async function reconcileWorkspaces({ deps, logger }) {
  const registry = deps?.workspaceRegistry
  const persistence = deps?.persistence
  if (registry === undefined || typeof registry.list !== 'function') return null
  if (persistence === undefined || typeof persistence.list !== 'function') return null

  let workspaces
  try {
    workspaces = registry.list()
  } catch (error) {
    logger?.warn?.('workspace reconcile skipped: cannot list workspaces: ' + message(error))
    return null
  }
  if (!Array.isArray(workspaces) || workspaces.length === 0) return { checked: 0, attached: 0, failed: 0, repaired: [] }

  const fold = process.platform === 'win32'
  const exact = new Map()
  const folded = new Map()
  for (const workspace of workspaces) {
    const directory = workspaceMainDirectory(workspace, registry)
    if (typeof directory !== 'string' || directory === '') continue
    exact.set(directory, workspace)
    folded.set(pathKey(directory, fold), workspace)
  }

  let rows
  try {
    rows = await persistence.list()
  } catch (error) {
    logger?.warn?.('workspace reconcile skipped: cannot list sessions: ' + message(error))
    return null
  }
  if (!Array.isArray(rows)) return { checked: 0, attached: 0, failed: 0, repaired: [] }

  let checked = 0
  let attached = 0
  let failed = 0
  const repaired = []
  const seen = new Set()

  for (const row of rows) {
    const header = row?.header ?? row
    const id = header?.id
    if (typeof id !== 'string' || id === '' || seen.has(id)) continue
    seen.add(id)
    // 子代理会话跟着父会话走，不单独占一行；导入那边自己会挂。
    if (typeof header.delegationDepth === 'number' && header.delegationDepth > 0) continue
    if (typeof header.cwd !== 'string' || header.cwd === '') continue

    let canonical
    try {
      canonical = await fsp.realpath(header.cwd)
    } catch {
      continue // 目录不在了：宿主自己也挂不上，跳过（不是这次要修的东西）
    }
    const workspace = exact.get(canonical) ?? folded.get(pathKey(canonical, fold))
    if (workspace === undefined) continue
    checked += 1
    if (Array.isArray(workspace.sessionIds) && workspace.sessionIds.includes(id)) continue

    try {
      await workspace.attachSession(id)
      // 挂完读回：宿主可能「返回值正常、成员却没写进去」（见本文件头的竞态）。
      const fresh = registry.list().find((row2) => row2?.id === workspace.id)
      if (fresh !== undefined && Array.isArray(fresh.sessionIds) && fresh.sessionIds.includes(id)) {
        attached += 1
        repaired.push(id)
      } else {
        failed += 1
        logger?.warn?.('workspace reconcile: session ' + id + ' did not land in workspace ' + workspace.id)
      }
    } catch (error) {
      failed += 1
      logger?.warn?.('workspace reconcile: cannot attach session ' + id + ' to workspace ' + workspace.id + ': ' + message(error))
    }
  }

  if (attached > 0) logger?.info?.('workspace reconcile: attached ' + attached + ' session(s) that the registry had not accounted')
  if (failed > 0) logger?.warn?.('workspace reconcile: ' + failed + ' session(s) still unaccounted')
  return { checked, attached, failed, repaired }
}

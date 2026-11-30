/**
 * 回顾文件本身：只剩 memory-delete（删一份）。
 * 0.7.0 删掉了 memory（读一份）与 annotate（改关键词/日记）两个端点——客户端从来只调
 * memory-context 与 memory-delete，这两个端点没有任何调用方。
 */


import { stat, rm } from 'node:fs/promises'
import { memoryDir, removeEntry } from '../../core/store.js'
import { assertInside, assertMarkdown } from '../../core/path-guard.js'
import { respond, readBody } from '../http-util.js'

const PREFIX = '/api/session-seal-scripts.'

/**
 * 删掉一条回顾：先删正文，再删它的边车。路径必须在回顾目录内。
 *
 * 没有共享清单了，所以这里不需要锁：两个文件各自删各自的。
 */
async function deleteMemory(dshHome, cwd, file) {
  const dir = memoryDir(dshHome, cwd)
  // 判据只留 path-guard 一份（以前这里自带一份，用 startsWith('..') 会把 ..foo.md 误拦）。
  const abs = assertMarkdown(assertInside(dir, file, { label: 'this workspace\'s review directory' }), file)
  const exists = await stat(abs).then(() => true, () => false)
  if (!exists) throw new Error('this review does not exist: ' + file)
  // 顺序不能反：先删正文、再删边车。中间崩溃 → 边车成了孤儿，readAssembly 会自己清掉。
  // 反过来（先删边车）而正文还在，下一次读会按 mtime 把边车补回来——等于没删掉索引。
  await rm(abs, { force: true })
  await removeEntry(dir, basename(abs))
  return { ok: true, file: basename(abs), removed: 1 }
}


/** @param {(path:string, handler:Function) => void} route @param {{dshHome:string}} deps */
export function routesMemories(route, { dshHome }) {
  route(PREFIX + 'memory-delete', async (req, res) => {
    if (req.method !== 'POST') { respond(res, 405, { error: { code: 'method-not-allowed', message: 'POST' } }); return }
    const body = JSON.parse(await readBody(req) || '{}')
    if (typeof body.cwd !== 'string' || typeof body.file !== 'string') {
      respond(res, 400, { error: { code: 'invalid-body', message: 'cwd and file are required' } }); return
    }
    respond(res, 200, await deleteMemory(dshHome, body.cwd, body.file))
  })

}

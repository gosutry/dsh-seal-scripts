/**
 * 工作区主目录（跨 DSH 版本）。
 *
 * DSH 0.4.0 起 Workspace.path 已删除：记录里只有 defaultEnvironmentId，
 * 主目录要从 workspaceRegistry.environments.mainDirectory(id) 读取。
 * 旧宿主没有环境表，仍以 workspace.path 为准；这里保留回落，兼容旧版本。
 *
 * @param {object|undefined} workspace
 * @param {object|undefined} registry workspaceRegistry 服务
 * @returns {string} 主目录；读不到返回空串
 */
export function workspaceMainDirectory(workspace, registry) {
  const id = workspace?.defaultEnvironmentId
  const environments = registry?.environments
  if (typeof id === 'string' && id !== '' && typeof environments?.mainDirectory === 'function') {
    try {
      const directory = environments.mainDirectory(id)
      if (typeof directory === 'string' && directory !== '') return directory
    } catch { /* 环境读不到时回落到旧字段 */ }
  }
  return typeof workspace?.path === 'string' ? workspace.path : ''
}

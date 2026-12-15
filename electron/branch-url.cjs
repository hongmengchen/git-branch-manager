function branchUrl(remoteUrl, branch) {
  if (typeof remoteUrl !== 'string' || typeof branch !== 'string' || !branch || branch.length > 1024) return null
  let url
  try {
    const scp = remoteUrl.match(/^[^@/\s]+@([^:/\s]+):(.+)$/)
    url = new URL(scp ? `ssh://${scp[1]}/${scp[2]}` : remoteUrl)
  } catch { return null }
  if (!['https:', 'ssh:'].includes(url.protocol) || url.port || url.search || url.hash) return null
  const host = url.hostname.toLowerCase()
  if (!['github.com', 'gitlab.com'].includes(host)) return null
  let parts
  try { parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent) } catch { return null }
  if (parts.length < 2 || parts.some(part => !part || part === '.' || part === '..' || /[\\/\x00-\x1f]/.test(part))) return null
  parts[parts.length - 1] = parts.at(-1).replace(/\.git$/, '')
  if (!parts.at(-1)) return null
  return `https://${host}/${parts.map(encodeURIComponent).join('/')}/${host === 'gitlab.com' ? '-/tree' : 'tree'}/${encodeURIComponent(branch)}`
}
module.exports = { branchUrl }

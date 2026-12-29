import type {
  BranchIndex,
  BranchResult,
  Change,
  CleanupTask,
  GitState,
  Repository,
  RepositoryInfo,
} from '../v2/api/client'
import type { Result } from '../v2/api'
type Viewer = Partial<Result<'change-content'>> & { file: Change; side: string; loading?: boolean; error?: string }
import type { CallRepoLogos200Item as Logo } from '../v2/api/client'
type Migration = { name?: string; count?: number; unit?: string; paths?: string[]; message?: string }

import { invoke } from '../v2/api'
import { ReadingList } from './hd/list'
import { Button, Input, Switch } from './hd/controls'
import './hd/styles.css'
import React, { useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import {
  GitBranch,
  Plus,
  RefreshCw,
  Clock3,
  CircleCheck,
  Square,
  Play,
  FolderGit2,
  AlertCircle,
  ChevronDown,
  ArrowUp,
  ArrowDown,
  Search,
  Cloud,
  HardDrive,
  ExternalLink,
} from 'lucide-react'
import brandIcon from '../assets/icon.png'
import './style.css'

const PdfPreview = React.lazy(() => import('./pdf-preview.tsx'))
const DiffEditor = React.lazy(() => import('./diff-preview.tsx'))
import { api, ipcMessage } from './api.ts'
import { Cleanup, TaskDock, TaskDrawer } from './cleanup.tsx'
import { MultiCleanup } from './multi-cleanup.tsx'
import { ReviewRequests } from './review-requests.tsx'
import { getRepoSyncStatus, summarizeSyncStatuses } from './sync-status.ts'
const canSelectFile = (file: Change) =>
  file.version !== '' && (file.status === '??' || /^[ MAT][MD]$/.test(file.status))
type ChangeRequest = { folder: string; files: Change[]; kind: 'discard' | 'trash' | 'unstage' | 'batch' }

function ChangeConfirmation({ request, busy, cancel, confirm }: {
  request: ChangeRequest
  busy: boolean
  cancel: () => void
  confirm: () => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => { dialog.current?.showModal() }, [])
  const unstage = request.kind === 'unstage'
  const untracked = request.files.filter((file) => file.status === '??').length
  const tracked = request.files.length - untracked
  const label = unstage ? '取消暂存' : tracked ? '丢弃改动' : '移入回收站'
  return (
    <dialog className="change-confirm" ref={dialog} onCancel={cancel} aria-labelledby="change-title">
      <h3 id="change-title">确认{label}？</h3>
      {unstage ? <p>仅取消暂存，保留工作区内容。</p> : (
        <>
          {tracked > 0 && <p>{tracked} 个文件将恢复到暂存区版本，未暂存的改动无法撤销。</p>}
          {untracked > 0 && <p>{untracked} 个未跟踪文件将移入系统回收站。</p>}
        </>
      )}
      <ul>{request.files.map((file) => <li key={file.path}>{file.path}</li>)}</ul>
      <div>
        <Button variant="outline" size="sm" onClick={cancel}>取消</Button>
        <Button variant={unstage ? 'default' : 'destructive'} size="sm" disabled={busy} onClick={confirm}>
          {label}
        </Button>
      </div>
    </dialog>
  )
}
const pathKey = (path: string) => path.replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase()
function FilePreview({ viewer, mode }: { viewer: Viewer; mode: string }) {
  if (viewer.missing) return <div className="viewer-message">此版本的文件已删除。</div>
  if (viewer.kind === 'html' && mode === 'preview')
    return (
      <>
        <div className="preview-note">预览已禁用脚本和外部资源；相对图片及样式可能无法显示。</div>
        <iframe
          className="html-preview"
          title="HTML 效果预览"
          sandbox=""
          srcDoc={
            '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; img-src data:; font-src data:">' +
            viewer.html
          }
        />
      </>
    )
  if (viewer.dataUrl && viewer.kind === 'application/pdf')
    return <PdfPreview key={viewer.dataUrl} base64={viewer.dataUrl.split(',')[1] || ''} />
  if (viewer.dataUrl && viewer.kind?.startsWith('image/'))
    return (
      <div className="preview-scroll image-preview">
        <img src={viewer.dataUrl} alt={viewer.file.path} />
      </div>
    )
  if (viewer.kind === 'image')
    return (
      <div className="preview-scroll image-preview">
        <img src={`data:${viewer.mime};base64,${viewer.base64}`} alt={viewer.file.path} />
      </div>
    )
  if (viewer.kind === 'pdf') return <PdfPreview key={viewer.base64} base64={viewer.base64 || ''} />
  const diff = viewer.kind === 'html' ? viewer.diff : viewer
  if (!diff) return <div className="viewer-message">文件过大或不是 UTF-8 文本，无法显示代码差异。</div>
  return (
    <DiffEditor
      original={diff.original}
      modified={diff.modified}
      originalModelPath={'original/' + viewer.file.path}
      modifiedModelPath={'modified/' + viewer.file.path}
      theme={matchMedia('(prefers-color-scheme: dark)').matches ? 'vs-dark' : 'light'}
      options={{
        readOnly: true,
        originalEditable: false,
        minimap: { enabled: false },
        renderSideBySide: true,
        automaticLayout: true,
        scrollBeyondLastLine: false,
      }}
    />
  )
}
function OpenProject({
  repo,
  folder,
  onError,
  compact = false,
}: {
  repo: string
  folder: string
  onError: (message: string) => void
  compact?: boolean
}) {
  const menu = useRef<HTMLDetailsElement>(null)
  return (
    <details
      className="open-project"
      ref={menu}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          menu.current!.open = false
          menu.current!.querySelector('summary')?.focus()
        }
      }}
    >
      <summary title={'打开 ' + folder} aria-label={compact ? '打开工作树' : '打开当前仓库'}>
        {compact ? '打开工作树' : '打开方式'} <ChevronDown size={14} />
      </summary>
      <div role="group" aria-label="打开方式">
        {[
          ['files', '文件管理器'],
          ['terminal', '终端'],
          ['vscode', 'VS Code'],
        ].map(([target, label]) => (
          <button
            type="button"
            key={target}
            onClick={() => {
              menu.current!.open = false
              onError('')
              invoke('open-project', repo, folder, target).catch((error) => onError(ipcMessage(error)))
            }}
          >
            {label}
          </button>
        ))}
      </div>
    </details>
  )
}
function RepoLogo({ logo, size = 16 }: { logo?: Logo; size?: number }) {
  const [failed, setFailed] = useState(false)
  useEffect(() => setFailed(false), [logo?.url])
  return logo?.url && !failed ? (
    <img className="repo-logo" src={logo.url} alt="" aria-hidden="true" onError={() => setFailed(true)} />
  ) : (
    <FolderGit2 size={size} aria-hidden="true" />
  )
}
function App() {
  const [config, setConfig] = useState<Repository>({ path: '', branch: '', minutes: 15 })
  const [repoInfo, setRepoInfo] = useState<RepositoryInfo | null>(null)
  const [deskProject, setDeskProject] = useState<{ folder: string } | null>(null)
  const [detectedRepo, setDetectedRepo] = useState<RepositoryInfo | null>(null)
  const [configSaving, setConfigSaving] = useState(false)
  const [repos, setRepos] = useState<Repository[]>([])
  const [logos, setLogos] = useState<Record<string, Logo>>({})
  const [logoRevision, setLogoRevision] = useState(0)
  const logoKey = JSON.stringify(repos.map((repo) => [repo.path, repo.logoPath || '']))
  useEffect(() => {
    let current = true
    if (!repos.length) {
      setLogos({})
      return () => {
        current = false
      }
    }
    api
      .repoLogos()
      .then((items) => {
        if (current) setLogos(Object.fromEntries(items.map((item) => [item.path, item])))
      })
      .catch(() => {
        if (current) setLogos({})
      })
    return () => {
      current = false
    }
  }, [logoKey, logoRevision])
  const [state, setState] = useState<GitState>({ history: [], repos: [], jobs: {} })
  const [error, setError] = useState('')
  const [files, setFiles] = useState<Change[]>([])
  const [selectedFiles, setSelectedFiles] = useState<string[]>([])
  const [pendingChange, setPendingChange] = useState<ChangeRequest | null>(null)
  const [changing, setChanging] = useState(false)
  const [fileError, setFileError] = useState('')
  const [viewer, setViewer] = useState<Viewer | null>(null)
  const [viewerMode, setViewerMode] = useState('preview')
  const [page, setPage] = useState('sync')
  const [query, setQuery] = useState('')
  const [branchData, setBranchData] = useState<BranchIndex | null>(null)
  const [related, setRelated] = useState<Record<string, { total: number; active: number }>>({})
  useEffect(() => {
    let current = true
    setRelated({})
    if (page === 'branches' && config.path && window.desk?.linked)
      window.desk
        .linked('counts', { folder: config.path })
        .then((rows) => {
          if (current) setRelated(rows)
        })
        .catch(() => {})
    return () => {
      current = false
    }
  }, [page, config.path, branchData])
  function association(id: string) {
    if (!window.desk?.linked) return null
    const row = related[id]
    return (
      <button
        className="branch-link linked-review"
        type="button"
        title="审查关联会话和工作树"
        onClick={(e) => {
          e.preventDefault()
          window.desk
            .linked?.('review', { folder: config.path, id })
            .catch((err) => setBranchError(ipcMessage(err)))
        }}
      >
        {row ? row.total + ' 个会话' + (row.active ? ' · 活动中' : '') : '关联审查'}
      </button>
    )
  }
  const [migration, setMigration] = useState<Migration | null>(null)
  const [importing, setImporting] = useState(false)
  async function migrate(confirm: boolean) {
    if (!window.desk.importLegacy || !window.desk.previewImport) return
    setImporting(true)
    try {
      if (confirm) setMigration({ message: await window.desk.importLegacy(['git-branch-manager']) })
      else {
        const row = (await window.desk.previewImport()).find((item) => item.id === 'git-branch-manager')
        setMigration(row?.count ? row : { message: row?.name || '没有需要补充的旧版仓库。' })
      }
    } catch (e) {
      setMigration({ message: ipcMessage(e) })
    } finally {
      setImporting(false)
    }
  }
  const [branchError, setBranchError] = useState('')
  const [openError, setOpenError] = useState('')
  const [branchLoading, setBranchLoading] = useState(false)
  const [branchUpdatedAt, setBranchUpdatedAt] = useState<number | null>(null)
  const [branchFilter, setBranchFilter] = useState('all')
  const [branchSearch, setBranchSearch] = useState('')
  const [branchBase, setBranchBase] = useState('')
  const [taskId, setTaskId] = useState<string | null>(null)
  const [tasks, setTasks] = useState<CleanupTask[]>([])
  const progressRevision = useRef(0)
  const [journalWarning, setJournalWarning] = useState('')
  useEffect(
    () =>
      api.onProgress(({ items, warning }) => {
        progressRevision.current++
        setTasks(items)
        setJournalWarning(warning)
      }),
    [],
  )
  const [cleanupVisible, setCleanupVisible] = useState(true)
  const [multiCleanup, setMultiCleanup] = useState(false)
  const branchRequest = useRef(0)
  const fileRequest = useRef(0)
  const listRequest = useRef(0)
  const selection = useRef(0)
  const job = state.jobs?.[config.path] || {}
  const locked = job.running || job.busy
  const history = state.history.filter((item) => item.repo === config.path)
  const repoStatuses = repos.map((repo) => ({
    path: repo.path,
    status: getRepoSyncStatus(repo, state.jobs?.[repo.path], state.history),
  }))
  const statusByPath = Object.fromEntries(repoStatuses.map((item) => [item.path, item.status]))
  const sidebarSummary = summarizeSyncStatuses(
    repos
      .filter(
        (repo) =>
          state.jobs?.[repo.path]?.running ||
          state.jobs?.[repo.path]?.busy ||
          statusByPath[repo.path]?.tone === 'error' ||
          statusByPath[repo.path]?.tone === 'warn',
      )
      .map((repo) => statusByPath[repo.path]),
  )
  const activeStatus = config.path ? statusByPath[config.path] : null
  useEffect(() => {
    const unsubscribe = api.onState((next) => {
      setState(next)
      if (!next.repos) return
      setRepos(next.repos)
      setConfig(
        (current) =>
          next.repos.find((repo) => repo.path === current.path) ?? { path: '', branch: '', minutes: 15 },
      )
    })
    const current = selection.current
    const revision = progressRevision.current
    api
      .initial()
      .then((data) => {
        if (revision === progressRevision.current) {
          setTasks(data.state.tasks || [])
          setJournalWarning(data.state.journalWarning || '')
        }
        setRepos(data.config.repos)
        setState(data.state)
        if (selection.current === current && data.config.repos.length) selectRepo(data.config.repos[0], null, true)
      })
      .catch((err) => setError(ipcMessage(err)))
    return unsubscribe
  }, [])
  useEffect(() => {
    setFiles([])
    setSelectedFiles([])
    setPendingChange(null)
    setViewer(null)
    setFileError('')
    fileRequest.current++
    listRequest.current++
    setBranchData(null)
    setBranchError('')
    setBranchLoading(false)
    setBranchBase('')
  }, [config.path])
  useEffect(() => {
    if (page === 'changes' && config.path && !job.busy) refreshFiles()
  }, [config.path, job.busy, page])
  useEffect(() => {
    setBranchData(null)
    setBranchUpdatedAt(null)
    setBranchError('')
    if (page === 'branches' && config.path) refreshBranchList()
    const unsubscribe = api.onBranchIndex(({ folder, base, result }) => {
      if (folder === config.path && base === branchBase) applyBranchResult(result)
    })
    return () => {
      branchRequest.current++
      unsubscribe()
    }
  }, [page, config.path, config.branch, branchBase])
  function applyBranchResult(result: BranchResult) {
    setBranchData(result.data)
    setBranchUpdatedAt(result.updatedAt)
    setBranchLoading(result.refreshing)
    setBranchError(result.error || '')
  }
  async function refreshBranchList(force = false) {
    const request = ++branchRequest.current
    setBranchLoading(true)
    setBranchError('')
    try {
      const result = await api.branches(config.path, branchBase, force)
      if (request === branchRequest.current) applyBranchResult(result)
    } catch {
      if (request === branchRequest.current) {
        setBranchLoading(false)
        setBranchError('无法读取分支，请检查仓库是否可用。')
      }
    }
  }
  async function openBranch(remote: string, name: string) {
    try {
      await api.openBranch(config.path, remote, name)
    } catch (e) {
      setBranchError(ipcMessage(e))
    }
  }
  async function refreshFiles() {
    const request = ++listRequest.current
    try {
      const items = await api.changes(config.path)
      if (request === listRequest.current) {
        setFiles(items)
        setSelectedFiles((selected) =>
          selected.filter((name) => items.some((item) => item.path === name && canSelectFile(item))),
        )
      }
    } catch (e) {
      if (request === listRequest.current) setFileError('无法读取工作区变更，请检查仓库是否可用。')
    }
  }
  async function openFile(file: Change, side: string) {
    const request = ++fileRequest.current
    setViewerMode('preview')
    setViewer({ file, side, loading: true })
    try {
      const data = await api.changeContent(config.path, file.path, side)
      if (request === fileRequest.current) setViewer({ file, side, ...data })
    } catch (e) {
      if (request === fileRequest.current) setViewer({ file, side, error: ipcMessage(e) })
    }
  }
  function requestChange(items: Change[], kind: ChangeRequest['kind']) {
    if (!items.length || changing || job.busy) return
    const request = { folder: config.path, files: items, kind }
    // The legacy Electron backend supplies its own native confirmation.
    if (items.every((file) => file.version === undefined)) void applyChanges(request)
    else setPendingChange(request)
  }
  async function applyChanges({ folder, files: items, kind }: ChangeRequest) {
    if (folder !== config.path || changing || job.busy) return
    const current = selection.current
    setPendingChange(null)
    setChanging(true)
    setFileError('')
    try {
      const first = items[0]
      const result = kind === 'batch'
        ? await api.trashBatch(folder, items.map((item) => item.path), items.map((item) => item.version ?? ''))
        : await api.changeAction(folder, first.path, kind, first.version)
      if (!result || selection.current !== current) return
      fileRequest.current++
      setViewer(null)
      if (typeof result !== 'boolean') {
        setSelectedFiles(result.failed.map((item) => item.file))
        if (result.failed.length)
          setFileError(
            `已处理 ${result.moved.length} 个文件；${result.failed.length} 个失败：${result.failed.map((item) => `${item.file}（${item.message}）`).join('；')}`,
          )
      }
      if (first.version) {
        const { state } = await api.initial()
        if (selection.current === current) applyBackendState(state)
      }
    } catch (e) {
      if (selection.current === current) setFileError(ipcMessage(e))
    } finally {
      if (selection.current === current) await refreshFiles()
      setChanging(false)
    }
  }
  function applyBackendState(next: GitState) {
    if (!next || typeof next !== 'object') return
    if (next.tasks) setTasks(next.tasks)
    if (next.jobs || next.history) setState((current) => ({ ...current, ...next }))
    if (Array.isArray(next.repos)) {
      setRepos(next.repos)
      setConfig((current) => next.repos.find((repo) => repo.path === current.path) ?? current)
    }
  }
  function showCleanupTask(id: string) {
    setTaskId(id)
    // A native job may finish before the first event. A stale initial()
    // response must never erase progress received before or during this read.
    const revision = progressRevision.current
    api
      .initial()
      .then(({ state }) => {
        if (revision !== progressRevision.current) return
        const latest = state.tasks?.find((task) => task.id === id)
        if (!latest) return
        setTasks((previous) => {
          const active = previous.find((task) => task.id === id)
          if (active && (active.ended || active.processed > latest.processed)) return previous
          return [latest, ...previous.filter((task) => task.id !== id)]
        })
      })
      .catch((error) => setError(ipcMessage(error)))
  }
  async function runSync(path: string, manual = false) {
    setState((current) => ({
      ...current,
      jobs: { ...current.jobs, [path]: { ...(current.jobs?.[path] || {}), busy: true } },
    }))
    try {
      const result = await api.sync(path, manual)
      if (result?.state) applyBackendState(result.state)
      else
        setState((current) => ({
          ...current,
          jobs: { ...current.jobs, [path]: { ...(current.jobs?.[path] || {}), busy: false } },
        }))
    } catch (e) {
      setState((current) => ({
        ...current,
        jobs: { ...current.jobs, [path]: { ...(current.jobs?.[path] || {}), busy: false } },
      }))
      throw e
    }
  }
  async function toggleSync(path: string) {
    const next = await api.toggle(path)
    if (next?.jobs) {
      applyBackendState(next)
      if (next.jobs?.[path]?.running) {
        await runSync(path, true)
      }
    }
  }
  useEffect(() => {
    const timers = repos
      .filter((repo) => repo.enabled && state.jobs?.[repo.path]?.running)
      .map((repo) =>
        setInterval(
          () => {
            runSync(repo.path).catch((e) => setError(ipcMessage(e)))
          },
          Math.max(1, Number(repo.minutes) || 15) * 60_000,
        ),
      )
    return () => timers.forEach(clearInterval)
  }, [repos.map((r) => `${r.path}:${r.enabled}:${r.minutes}`).join('|')])
  async function action(fn: () => Promise<unknown>) {
    setError('')
    try {
      await fn()
    } catch (e) {
      setError(ipcMessage(e))
    }
  }
  async function refreshRepoInfo(folder: string, current = selection.current) {
    try {
      const info = await api.inspect(folder)
      if (selection.current === current) setRepoInfo(info)
    } catch (e) {
      if (selection.current === current) setError('无法打开仓库：' + ipcMessage(e))
    }
  }
  function selectRepo(repo: Repository, info: RepositoryInfo | null = null, fromInitial = false) {
    const current = ++selection.current
    if (!fromInitial) {
      setDeskProject(null)
      setDetectedRepo(null)
    }
    setPage('sync')
    setError('')
    setConfig(repo)
    setRepoInfo(info)
    if (!info) return refreshRepoInfo(repo.path, current)
  }
  async function choose(folder?: string) {
    await action(async () => {
      const result = await (folder ? api.choose(folder) : api.choose())
      if (result) {
        setRepos(result.config.repos)
        selectRepo(result.repo, result)
      }
    })
  }
  async function remove() {
    await action(async () => {
      const result = await api.remove(config.path)
      setRepos(result.repos)
      if (result.repos.length) await selectRepo(result.repos[0])
      else {
        selection.current++
        setConfig({ path: '', branch: '', minutes: 15 })
        setRepoInfo(null)
      }
    })
  }
  async function chooseLogo() {
    await action(async () => {
      if (await api.chooseRepoLogo(config.path)) setLogoRevision((value) => value + 1)
    })
  }
  async function resetLogo() {
    await action(async () => {
      await api.resetRepoLogo(config.path)
      setLogoRevision((value) => value + 1)
    })
  }
  async function save(next: Repository) {
    const current = selection.current
    setConfigSaving(true)
    try {
      await action(async () => {
        const saved = await api.configure(next)
        if (selection.current === current) setConfig(saved)
        setRepos((items) => items.map((item) => (item.path === saved.path ? saved : item)))
      })
    } finally {
      setConfigSaving(false)
    }
  }
  useEffect(
    () =>
      window.desk?.on('project', (value) => {
        setDetectedRepo(null)
        setDeskProject({ folder: typeof value === 'string' ? value : value?.project })
      }),
    [],
  )
  useEffect(
    () =>
      window.desk?.on('visibility', (visible) => {
        if (visible && config.path) refreshRepoInfo(config.path)
      }),
    [config.path],
  )
  useEffect(() => {
    if (!deskProject?.folder) return
    let current = true
    api
      .inspect(deskProject.folder)
      .then((info) => {
        if (current) setDetectedRepo(info)
      })
      .catch(() => {})
    return () => {
      current = false
    }
  }, [deskProject])
  useEffect(() => {
    if (!deskProject || !detectedRepo) return
    const match = repos.find((repo) => pathKey(repo.path) === pathKey(detectedRepo.root))
    if (match) {
      setQuery('')
      selectRepo(match, detectedRepo)
    }
  }, [deskProject, detectedRepo, repos])
  const branches = repoInfo?.branches || []
  const remoteBranches = repoInfo?.remoteBranches || []
  const automaticUpstream = repoInfo?.syncUpstreams?.[config.branch]
  const syncUnavailable =
    configSaving || !repoInfo || !branches.includes(config.branch) || !(config.upstream || automaticUpstream)
  const matchingRepos = repos.filter((repo) => repo.path.toLowerCase().includes(query.trim().toLowerCase()))
  const selectableFiles = files.filter(canSelectFile)
  const visibleBranches = (branchData?.branches || []).filter(
    (b) =>
      (branchFilter === 'all' || (branchFilter === 'local' ? b.local : b.remotes.length)) &&
      (b.name.toLocaleLowerCase().includes(branchSearch.trim().toLocaleLowerCase()) ||
        b.remotes.some((r) =>
          `${r.remote}/${b.name}`.toLocaleLowerCase().includes(branchSearch.trim().toLocaleLowerCase()),
        )),
  )
  const name = config.path ? config.path.split(/[\\/]/).filter(Boolean).pop() : ''
  return (
    <div className="shell">
      <aside className="sidebar">
        <div className="brand">
          <img className="brand-logo" src={brandIcon} alt="" />
          <span>主工作区</span>
          {window.desk?.previewImport && (
            <Button
              variant="outline"
              size="sm"
              disabled={importing}
              onClick={() => migrate(false)}
              title="从旧版导入主工作区"
            >
              导入
            </Button>
          )}
          <Button
            variant="outline"
            size="sm"
            className="add-repo"
            aria-label="添加主工作区"
            title="添加主工作区"
            onClick={() => choose()}
          >
            <Plus size={18} />
          </Button>
        </div>
        <div className="repo-filter">
          <Search size={15} />
          <Input
            type="search"
            className="repo-search"
            aria-label="搜索主工作区"
            placeholder="搜索主工作区"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
        <div className="nav-title">
          <span>已绑定工作区</span>
          <span>{matchingRepos.length}</span>
        </div>
        <nav className="repo-nav" aria-label="主工作区列表">
          {matchingRepos.map((repo) => {
            const st = statusByPath[repo.path] || getRepoSyncStatus(repo, state.jobs?.[repo.path], state.history)
            const repoName = repo.path.split(/[\\/]/).filter(Boolean).pop()
            const tooltip = [
              repo.path,
              `${st.branch || '未选分支'} · ${st.label}`,
              st.detail,
              st.stamp ? `更新于 ${st.stamp}` : '',
            ]
              .filter(Boolean)
              .join('\n')
            return (
              <button
                key={repo.path}
                className={'repo-tab' + (repo.path === config.path ? ' selected' : '')}
                aria-current={repo.path === config.path ? 'page' : undefined}
                title={tooltip}
                onClick={() => selectRepo(repo)}
              >
                <RepoLogo logo={logos[repo.path]} />
                <span className="repo-tab-body">
                  <span className="repo-tab-top">
                    <strong className="repo-tab-name">{repoName}</strong>
                    {st.tone === 'busy' ? (
                      <RefreshCw size={12} className="status-spin" aria-label={st.label} />
                    ) : (
                      <i className={'status-dot ' + st.tone} aria-label={st.label} />
                    )}
                  </span>
                  <span className={'repo-tab-meta ' + st.tone}>
                    <span>{st.branch ? `${st.branch} · ${st.short}` : st.short}</span>
                    {st.stamp && st.tone !== 'idle' && <time>{st.stamp}</time>}
                  </span>
                </span>
              </button>
            )
          })}
          {!matchingRepos.length && (
            <div className="nav-empty">{query ? '没有匹配的主工作区' : '尚未添加主工作区'}</div>
          )}
        </nav>

        <TaskDock tasks={tasks} open={setTaskId} />
        <div className="sidebar-bottom">
          <div className="side-status">
            <span className={'status-dot ' + sidebarSummary.tone} />
            {sidebarSummary.text}
          </div>
          <div className="side-caption">关闭窗口后继续在托盘运行</div>
        </div>
      </aside>
      <main>
        {pendingChange && pendingChange.folder === config.path && (
          <ChangeConfirmation
            request={pendingChange}
            busy={!!job.busy || changing}
            cancel={() => setPendingChange(null)}
            confirm={() => applyChanges(pendingChange)}
          />
        )}
        {migration && (
          <dialog
            open
            aria-label="导入旧版仓库"
            style={{ zIndex: 20, maxWidth: '80%', color: 'inherit', background: 'var(--panel, Canvas)' }}
          >
            <h3>旧版仓库</h3>
            {migration.message || (
              <>
                <p>仅补充以下仓库。同步与清理保持关闭。</p>
                <ul style={{ maxHeight: '40vh', overflow: 'auto' }}>
                  {migration.paths?.map((p) => (
                    <li key={p}>{p}</li>
                  ))}
                </ul>
                <Button
                  variant="default"
                  size="sm"
                  className="primary"
                  disabled={importing}
                  onClick={() => migrate(true)}
                >
                  确认导入
                </Button>
              </>
            )}{' '}
            <Button variant="outline" size="sm" disabled={importing} onClick={() => setMigration(null)}>
              关闭
            </Button>
          </dialog>
        )}
        {detectedRepo && deskProject ? (
          <div className="welcome">
            <FolderGit2 size={40} aria-hidden="true" />
            <h1>检测到当前 Git 仓库</h1>
            <p>{detectedRepo.root}</p>
            <p>当前检出 {detectedRepo.currentBranch || '分离 HEAD'}</p>
            <Button
              variant="default"
              size="sm"
              className="primary"
              type="button"
              onClick={() => choose(detectedRepo.root)}
            >
              <Plus size={16} />
              添加当前仓库
            </Button>
            {error && (
              <div role="alert" className="error">
                {error}
              </div>
            )}
          </div>
        ) : !config.path ? (
          <div className="welcome">
            <img src={brandIcon} width="48" height="48" alt="" />
            <h1>{repos.length ? '选择一个主工作区' : '绑定第一个主工作区'}</h1>
            <p>
              {repos.length
                ? '从左侧选择主工作区，查看分支与工作区变更。'
                : '选择本地 Git 项目作为主工作区，默认跟随主分支同步，也可查看全部工作树与远端分支。'}
            </p>
            <Button variant="default" size="sm" className="primary" onClick={() => choose()}>
              <Plus size={16} />
              添加主工作区
            </Button>
            <Button variant="outline" size="sm" className="secondary" onClick={() => setMultiCleanup(true)}>
              跨仓库清理审查
            </Button>
            {error && (
              <div role="alert" className="error">
                {error}
              </div>
            )}
          </div>
        ) : (
          <>
            <header>
              <div className="breadcrumb">
                <RepoLogo logo={logos[config.path]} size={17} />
                <strong title={config.path}>{name}</strong>
              </div>
              <OpenProject repo={config.path} folder={config.path} onError={setOpenError} />
            </header>
            {openError && (
              <div className="error" role="alert">
                {openError}
              </div>
            )}
            <nav className="page-nav" aria-label="仓库页面">
              <button
                aria-current={page === 'sync' ? 'page' : undefined}
                onClick={() => {
                  setPage('sync')
                  refreshRepoInfo(config.path)
                }}
              >
                同步概览
              </button>
              <button
                aria-current={page === 'branches' ? 'page' : undefined}
                disabled={!config.path}
                onClick={() => setPage('branches')}
              >
                分支
              </button>
              <button
                aria-current={page === 'requests' ? 'page' : undefined}
                disabled={!config.path}
                onClick={() => setPage('requests')}
              >
                合并请求
              </button>
              <button
                aria-current={page === 'changes' ? 'page' : undefined}
                disabled={!config.path}
                onClick={() => setPage('changes')}
              >
                工作区变更
              </button>
            </nav>
            <div
              className={'content-scroll' + (page === 'branches' && config.path ? ' branch-content-scroll' : '')}
            >
              <div className={'content' + (page === 'branches' && config.path ? ' branch-content' : '')}>
                {page !== 'branches' || !config.path ? (
                  <>
                    {page === 'requests' && config.path && (
                      <ReviewRequests key={config.path} folder={config.path} />
                    )}
                    {page === 'sync' && (
                      <section className="panel repository">
                        <div className="section-top">
                          <h2>主工作区同步</h2>
                          <span className={'pill ' + (activeStatus?.tone || (job.running ? 'ok' : 'idle'))}>
                            <span
                              className={'status-dot ' + (activeStatus?.tone || (job.running ? 'ok' : 'idle'))}
                            />
                            {activeStatus ? activeStatus.label : job.running ? '运行中' : '未启动'}
                          </span>
                        </div>
                        <label>主工作区</label>
                        <div className="repo-select">
                          <div className="folder-icon">
                            <RepoLogo logo={logos[config.path]} size={21} />
                          </div>
                          <div className="repo-text">
                            <strong>{name || '绑定一个主工作区'}</strong>
                            <span title={config.path}>{config.path || '从左侧添加本地 Git 项目作为主工作区'}</span>
                          </div>
                          {config.path && (
                            <Button
                              variant="outline"
                              size="sm"
                              className="secondary"
                              disabled={locked}
                              onClick={remove}
                            >
                              移除
                            </Button>
                          )}
                        </div>
                        <div className="repo-logo-actions">
                          <Button variant="outline" size="sm" type="button" onClick={chooseLogo}>
                            选择 Logo
                          </Button>
                          {config.logoPath && (
                            <Button variant="outline" size="sm" type="button" onClick={resetLogo}>
                              恢复自动识别
                            </Button>
                          )}
                          <span>
                            {logos[config.path]?.customUnavailable
                              ? '自定义 Logo 不可用，已尝试自动识别'
                              : logos[config.path]?.source === 'custom'
                                ? '自定义 Logo'
                                : logos[config.path]?.source === 'auto'
                                  ? '已自动识别 Logo'
                                  : '未找到 Logo，使用默认图标'}
                          </span>
                        </div>
                        {repoInfo && (
                          <p className="checkout-branch">
                            主工作区当前检出 <strong>{repoInfo.currentBranch || '分离 HEAD'}</strong>
                          </p>
                        )}
                        <div className="fields">
                          <div>
                            <label htmlFor="branch">主工作区分支</label>
                            <div className="select-wrap">
                              <GitBranch size={16} />
                              <select
                                id="branch"
                                disabled={!repoInfo || locked || configSaving}
                                value={config.branch}
                                onChange={(e) => save({ ...config, branch: e.target.value, upstream: '' })}
                              >
                                {!branches.includes(config.branch) && (
                                  <option value={config.branch}>{config.branch || '请选择主分支'}</option>
                                )}
                                {branches.map((branch) => (
                                  <option key={branch} value={branch}>
                                    {branch}
                                  </option>
                                ))}
                              </select>
                              <ChevronDown size={15} />
                            </div>
                          </div>
                          <div>
                            <label htmlFor="upstream">同步远端分支</label>
                            <div className="select-wrap">
                              <Cloud size={16} />
                              <select
                                id="upstream"
                                disabled={!repoInfo || locked || configSaving}
                                value={config.upstream || ''}
                                onChange={(e) => save({ ...config, upstream: e.target.value })}
                              >
                                <option value="">
                                  {!repoInfo
                                    ? '正在读取分支…'
                                    : automaticUpstream
                                      ? `${automaticUpstream}（默认主分支/同名）`
                                      : '自动 · 无可用同名分支'}
                                </option>
                                {config.upstream && !remoteBranches.includes(config.upstream) && (
                                  <option value={config.upstream}>{config.upstream}（本地未缓存）</option>
                                )}
                                {remoteBranches.map((branch) => (
                                  <option key={branch} value={branch}>
                                    {branch}
                                  </option>
                                ))}
                              </select>
                              <ChevronDown size={15} />
                            </div>
                          </div>
                          <div>
                            <label htmlFor="interval">检查间隔</label>
                            <div className="select-wrap">
                              <Clock3 size={16} />
                              <select
                                id="interval"
                                disabled={locked || configSaving}
                                value={config.minutes}
                                onChange={(e) => save({ ...config, minutes: Number(e.target.value) })}
                              >
                                {[1, 5, 15, 30, 60, 120, 360, 720, 1440].map((n) => (
                                  <option value={n} key={n}>
                                    {n < 60 ? `${n} 分钟` : `${n / 60} 小时`}
                                  </option>
                                ))}
                              </select>
                              <ChevronDown size={15} />
                            </div>
                          </div>
                        </div>
                        <label className="sync-option">
                          <Switch
                            aria-label="有本地变更时允许无冲突同步"
                            checked={!!config.allowDirtySync}
                            disabled={locked || configSaving}
                            onCheckedChange={(allowDirtySync) => save({ ...config, allowDirtySync })}
                          />
                          <span>
                            有本地变更时允许无冲突同步
                            <small>{job.running ? '停止定时同步后可修改此设置。' : '仅在 Git 可以安全快进时更新，不会自动搁置本地改动。'}</small>
                          </span>
                        </label>
                        <div className="actions">
                          <Button
                            variant="default"
                            size="sm"
                            className="primary"
                            disabled={!job.running && (job.busy || syncUnavailable)}
                            onClick={() => action(() => toggleSync(config.path))}
                          >
                            {job.running ? (
                              <Square size={15} fill="currentColor" />
                            ) : (
                              <Play size={16} fill="currentColor" />
                            )}
                            {job.running ? '停止定时同步' : '开始定时同步'}
                          </Button>
                          <Button
                            variant="outline"
                            size="sm"
                            className="secondary"
                            disabled={job.busy || syncUnavailable}
                            onClick={() => action(() => runSync(config.path, true))}
                          >
                            <RefreshCw size={16} className={job.busy ? 'spin' : ''} />
                            立即检查
                          </Button>
                        </div>
                      </section>
                    )}
                    {error && (
                      <div className="error">
                        <AlertCircle size={16} />
                        {error}
                      </div>
                    )}
                    {page === 'changes' && config.path && (
                      <section className="changes">
                        <div className="activity-heading">
                          <div>
                            <h2>工作区变更</h2>
                            <p>{config.allowDirtySync ? '仅在快进不会覆盖本地改动时同步当前分支。' : '当前分支有变更时会跳过同步，可在同步概览中更改。'}</p>
                          </div>
                          <Button variant="outline" size="sm" className="secondary" onClick={refreshFiles}>
                            <RefreshCw size={14} />
                            刷新
                          </Button>
                        </div>
                        {fileError && <div className="error">{fileError}</div>}
                        {files.length ? (
                          <>
                            <div className="batch-actions">
                              <label>
                                <input
                                  type="checkbox"
                                  checked={
                                    selectableFiles.length > 0 && selectedFiles.length === selectableFiles.length
                                  }
                                  disabled={!selectableFiles.length || job.busy || changing}
                                  onChange={(e) =>
                                    setSelectedFiles(
                                      e.target.checked ? selectableFiles.map((file) => file.path) : [],
                                    )
                                  }
                                />
                                全选可丢弃的变更
                              </label>
                              <Button
                                variant="outline"
                                size="sm"
                                className="secondary"
                                disabled={!selectedFiles.length || job.busy || changing}
                                onClick={() => requestChange(selectableFiles.filter((item) => selectedFiles.includes(item.path)), 'batch')}
                              >
                                丢弃所选变更{selectedFiles.length > 0 ? `（${selectedFiles.length}）` : ''}
                              </Button>
                            </div>
                            <div className="file-list">
                              {files.map((file) => {
                                const canUnstage = file.version !== '' && /^(?:[MAT][ MD]|D )$/.test(file.status)
                                return (
                                  <div className="file-row" key={file.status + file.path}>
                                    <input
                                      type="checkbox"
                                      aria-label={'选择 ' + file.path}
                                      checked={canSelectFile(file) && selectedFiles.includes(file.path)}
                                      disabled={!canSelectFile(file) || job.busy || changing}
                                      onChange={(e) =>
                                        setSelectedFiles((items) =>
                                          e.target.checked
                                            ? [...items, file.path]
                                            : items.filter((item) => item !== file.path),
                                        )
                                      }
                                    />
                                    <span className="file-status">
                                      {file.status === '??' ? '新' : file.status.trim()}
                                    </span>
                                    <span className="file-path" title={file.path}>
                                      {file.path}
                                    </span>
                                    <div className="file-actions">
                                      {file.status !== '??' && file.status[0] !== ' ' && (
                                        <>
                                          <button onClick={() => openFile(file, 'staged')}>已暂存</button>
                                          {canUnstage && (
                                            <button
                                              disabled={job.busy || changing}
                                              onClick={() => requestChange([file], 'unstage')}
                                            >
                                              取消暂存
                                            </button>
                                          )}
                                        </>
                                      )}
                                      {(file.status === '??' || file.status[1] !== ' ') && (
                                        <>
                                          <button onClick={() => openFile(file, 'working')}>
                                            {file.status === '??' ? '查看' : '未暂存'}
                                          </button>
                                          {canSelectFile(file) && (
                                            <Button
                                              variant="destructive"
                                              size="sm"
                                              className="danger-action"
                                              disabled={job.busy || changing}
                                              onClick={() =>
                                                requestChange([file], file.status === '??' ? 'trash' : 'discard')
                                              }
                                            >
                                              {file.status === '??' ? '移入回收站' : '丢弃改动'}
                                            </Button>
                                          )}
                                        </>
                                      )}
                                    </div>
                                  </div>
                                )
                              })}
                            </div>
                          </>
                        ) : (
                          <div className="empty">工作区没有变更</div>
                        )}
                      </section>
                    )}
                    {page === 'sync' && (
                      <section className="activity">
                        <div className="activity-heading">
                          <h2>最近活动</h2>
                          <span>
                            {history.length ? `${history.length} 条记录` : '暂无记录'}
                            {job.lastChecked
                              ? ` · 上次检查 ${new Date(job.lastChecked).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })}`
                              : ''}
                          </span>
                        </div>
                        {history.length ? (
                          <div className="timeline">
                            {history.map((item, i) => (
                              <div className="event" key={item.time + i}>
                                <div className={'event-icon ' + (item.message.includes('失败') ? 'failed' : '')}>
                                  {item.message.includes('失败') ? (
                                    <AlertCircle size={15} />
                                  ) : (
                                    <CircleCheck size={15} />
                                  )}
                                </div>
                                <div>
                                  <strong>{item.message}</strong>
                                  <span>{new Date(item.time).toLocaleString('zh-CN', { hour12: false })}</span>
                                </div>
                              </div>
                            ))}
                          </div>
                        ) : (
                          <div className="empty">
                            <span>还没有同步记录</span>
                          </div>
                        )}
                      </section>
                    )}
                  </>
                ) : (
                  <section className="branches-page" aria-label="分支列表">
                    <div className="branch-main">
                      <div className="branches-heading">
                        <div>
                          <h2>仓库分支</h2>
                          <p>查看分支与基准的提交差异</p>
                        </div>
                        <div className="branches-heading-actions">
                          <Button
                            variant="outline"
                            size="sm"
                            className="secondary"
                            onClick={() => setMultiCleanup(true)}
                          >
                            跨仓库清理
                          </Button>
                          <Button
                            variant="outline"
                            size="sm"
                            className="secondary"
                            disabled={branchLoading}
                            onClick={() => refreshBranchList(true)}
                          >
                            <RefreshCw size={14} className={branchLoading ? 'spin' : ''} />
                            刷新列表
                          </Button>
                          <Button
                            variant="outline"
                            size="sm"
                            className="secondary"
                            aria-pressed={cleanupVisible}
                            onClick={() => setCleanupVisible((value) => !value)}
                          >
                            {cleanupVisible ? '隐藏清理栏' : '显示清理栏'}
                          </Button>
                        </div>
                      </div>
                      <div className="baseline-control">
                        <label htmlFor="branch-base">对比基准</label>
                        <div className="select-wrap">
                          <GitBranch size={15} />
                          <select
                            id="branch-base"
                            value={branchData?.base || ''}
                            disabled={!branchData || !branchData.baseOptions.length || branchLoading}
                            onChange={(e) => setBranchBase(e.target.value)}
                          >
                            {branchData && !branchData.baseExists && (
                              <option value={branchData.base}>{branchData.base}（不存在）</option>
                            )}
                            {branchData?.baseOptions.map((name) => (
                              <option key={name} value={name}>
                                {name}
                              </option>
                            ))}
                          </select>
                          <ChevronDown size={15} />
                        </div>
                        <span>仅影响此页面，不改变同步目标</span>
                      </div>
                      <p className="branches-note">
                        远程分支以本地最近一次获取为准；索引每 15 分钟后台更新。
                        {branchUpdatedAt &&
                          ` 更新于 ${new Date(branchUpdatedAt).toLocaleString('zh-CN', { hour12: false })}`}
                        {branchLoading && branchData && ' · 正在后台更新…'}
                      </p>
                      <div className="branch-tools">
                        <div className="branch-filters" aria-label="分支类型">
                          {[
                            ['all', '全部'],
                            ['local', '本地'],
                            ['remote', '远程'],
                          ].map(([key, text]) => (
                            <button
                              key={key}
                              aria-pressed={branchFilter === key}
                              onClick={() => setBranchFilter(key)}
                            >
                              {text}
                              {branchData && (
                                <span>
                                  {key === 'all'
                                    ? branchData.branches.length
                                    : branchData.branches.filter((b) =>
                                        key === 'local' ? b.local : b.remotes.length,
                                      ).length}
                                </span>
                              )}
                            </button>
                          ))}
                        </div>
                        <div className="branch-search">
                          <Search size={15} />
                          <Input
                            aria-label="搜索分支"
                            placeholder="搜索分支"
                            value={branchSearch}
                            onChange={(e) => setBranchSearch(e.target.value)}
                          />
                        </div>
                      </div>
                      {branchError && (
                        <div className="branch-message error" role="alert">
                          {branchError}
                        </div>
                      )}
                      {!branchData && branchLoading ? (
                        <div className="branch-message">正在建立分支索引…</div>
                      ) : (
                        branchData && (
                          <>
                            {!branchData.baseExists && (
                              <div className="branch-warning">
                                <AlertCircle size={16} />
                                基准分支不存在，请重新选择对比基准。
                              </div>
                            )}
                            <div className="branch-list">
                              <div className="branch-list-head">
                                <span>分支 / 位置</span>
                                <span>领先</span>
                                <span>落后</span>
                              </div>
                              <ReadingList
                                rows={visibleBranches}
                                key={JSON.stringify([config.path, branchBase, branchFilter, branchSearch])}
                                rowKey={(b) => b.name}
                                scrollParent=".branch-main"
                                estimate={115}
                              >
                                {(b) => (
                                  <div className="branch-group" key={b.name}>
                                    <div className="branch-group-title">
                                      <GitBranch size={16} />
                                      {b.remotes.length ? (
                                        <button
                                          className="branch-link"
                                          title="在浏览器打开远程分支"
                                          onClick={() =>
                                            openBranch(
                                              (b.remotes.find((r) => r.remote === 'origin') || b.remotes[0])
                                                .remote,
                                              b.name,
                                            )
                                          }
                                        >
                                          {b.name}
                                          <ExternalLink size={13} />
                                        </button>
                                      ) : (
                                        <strong title={b.name}>{b.name}</strong>
                                      )}
                                      {b.local?.current && <span className="branch-tag">当前</span>}
                                      {b.local && b.name === branchData.base && (
                                        <span className="branch-tag base">基准</span>
                                      )}
                                      {b.local?.worktree && pathKey(b.local.worktree) === pathKey(config.path) && (
                                        <span className="branch-tag">主工作区</span>
                                      )}
                                      {association('branch:' + b.name)}
                                      {b.local?.worktree && (
                                        <OpenProject
                                          compact
                                          repo={config.path}
                                          folder={b.local.worktree}
                                          onError={setOpenError}
                                        />
                                      )}
                                      <span
                                        className="branch-created"
                                        title="来自本地 Git reflog 的创建记录；记录可能过期，且不代表远程分支的创建时间。"
                                      >
                                        {b.local?.createdAt
                                          ? `本地创建 ${new Date(b.local.createdAt).toLocaleString()}`
                                          : '创建时间未知'}
                                      </span>
                                    </div>
                                    {[...(b.local ? [b.local] : []), ...b.remotes].map((ref) => (
                                      <div key={ref.ref} className="branch-ref">
                                        <div className="branch-ref-info">
                                          <span className="branch-ref-label">
                                            {ref.type === 'local' ? <HardDrive size={14} /> : <Cloud size={14} />}
                                            <span title={ref.type === 'local' ? '本地' : ref.remote}>
                                              {ref.type === 'local' ? '本地' : `远程 · ${ref.remote}`}
                                            </span>
                                          </span>
                                          {ref.type === 'remote' && (
                                            <button
                                              className="branch-open"
                                              aria-label={`在浏览器打开 ${ref.remote}/${b.name}`}
                                              title={`在浏览器打开 ${ref.remote}/${b.name}`}
                                              onClick={() => openBranch(ref.remote, b.name)}
                                            >
                                              <ExternalLink size={13} />
                                            </button>
                                          )}
                                          {ref.localComparison && (
                                            <small>
                                              {ref.localComparison.error ||
                                                `本地相对 ${ref.remote}：领先 ${ref.localComparison.ahead} · 落后 ${ref.localComparison.behind}`}
                                            </small>
                                          )}
                                        </div>
                                        {ref.comparison.error ? (
                                          <span className="branch-unavailable">{ref.comparison.error}</span>
                                        ) : (
                                          <>
                                            <span
                                              className="branch-count"
                                              aria-label={`相对基准领先 ${ref.comparison.ahead} 个提交`}
                                            >
                                              <ArrowUp size={13} />
                                              {ref.comparison.ahead}
                                            </span>
                                            <span
                                              className="branch-count"
                                              aria-label={`相对基准落后 ${ref.comparison.behind} 个提交`}
                                            >
                                              <ArrowDown size={13} />
                                              {ref.comparison.behind}
                                            </span>
                                          </>
                                        )}
                                      </div>
                                    ))}
                                  </div>
                                )}
                              </ReadingList>
                            </div>
                            {!visibleBranches.length && (
                              <div className="branch-message">
                                {branchData.branches.length ? '没有找到匹配的分支' : '暂无分支'}
                              </div>
                            )}
                          </>
                        )
                      )}
                    </div>
                    <Cleanup
                      association={association}
                      onState={applyBackendState}
                      onStart={showCleanupTask}
                      key={config.path}
                      repo={config}
                      job={job}
                      visible={cleanupVisible}
                      onChange={(saved) => {
                        setConfig(saved)
                        setRepos((items) => items.map((item) => (item.path === saved.path ? saved : item)))
                      }}
                    />
                  </section>
                )}
              </div>
            </div>
          </>
        )}
      </main>
      {taskId && <TaskDrawer tasks={tasks} id={taskId} setId={setTaskId} warning={journalWarning} />}
      {multiCleanup && (
        <MultiCleanup
          repos={repos}
          current={config.path}
          onClose={() => setMultiCleanup(false)}
          onStart={showCleanupTask}
        />
      )}
      {viewer && (
        <div
          className="viewer-backdrop"
          onClick={() => {
            fileRequest.current++
            setViewer(null)
          }}
        >
          <section
            className="viewer"
            role="dialog"
            aria-modal="true"
            aria-label="文件查看"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="viewer-header">
              <div>
                <strong title={viewer.file.path}>{viewer.file.path}</strong>
                <p>{viewer.side === 'staged' ? '已暂存版本' : '工作区版本'} · 只读</p>
              </div>
              {viewer.kind === 'html' && !viewer.missing && (
                <div className="preview-tabs">
                  <button
                    className={viewerMode === 'preview' ? 'selected' : ''}
                    onClick={() => setViewerMode('preview')}
                  >
                    效果预览
                  </button>
                  <button
                    className={viewerMode === 'diff' ? 'selected' : ''}
                    onClick={() => setViewerMode('diff')}
                  >
                    代码差异
                  </button>
                </div>
              )}
              <Button
                variant="outline"
                size="sm"
                className="secondary"
                onClick={() => {
                  fileRequest.current++
                  setViewer(null)
                }}
              >
                关闭
              </Button>
            </div>
            {viewer.loading ? (
              <div className="viewer-message">正在读取文件…</div>
            ) : viewer.error ? (
              <div className="viewer-message">{viewer.error}</div>
            ) : (
              <React.Suspense fallback={<div className="viewer-message">正在加载预览…</div>}>
                <FilePreview viewer={viewer} mode={viewerMode} />
              </React.Suspense>
            )}
          </section>
        </div>
      )}
    </div>
  )
}

createRoot(document.getElementById('root')!).render(<App />)

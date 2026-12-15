import React, { useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { GitBranch, Plus, RefreshCw, Clock3, CircleCheck, Square, Play, FolderGit2, AlertCircle, ChevronDown, ArrowUp, ArrowDown, Search, Cloud, HardDrive, ExternalLink } from 'lucide-react'
import { DiffEditor, loader } from '@monaco-editor/react'
import * as monaco from 'monaco-editor'
import EditorWorker from 'monaco-editor/esm/vs/editor/editor.worker?worker'
import * as pdfjs from 'pdfjs-dist'
import pdfWorker from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
import brandIcon from '../assets/icon.png'
import './style.css'

pdfjs.GlobalWorkerOptions.workerSrc = pdfWorker
self.MonacoEnvironment = { getWorker: () => new EditorWorker() }
loader.config({ monaco })
import { api } from './api.js'
const canSelectFile = file => !/[RCUD]/.test(file.status) && !['AA', 'DD'].includes(file.status)
function PdfPreview({ base64 }) {
  const canvas = useRef(null)
  const [doc, setDoc] = useState(null)
  const [page, setPage] = useState(1)
  const [failure, setFailure] = useState('')
  useEffect(() => {
    let active = true
    const bytes = Uint8Array.from(atob(base64), c => c.charCodeAt(0))
    const task = pdfjs.getDocument({ data: bytes, isEvalSupported: false, useSystemFonts: true })
    task.promise.then(value => { if (active) setDoc(value) }).catch(() => { if (active) setFailure('PDF 无法打开，文件可能已损坏或需要密码。') })
    return () => { active = false; task.destroy() }
  }, [base64])
  useEffect(() => {
    if (!doc) return
    let cancelled = false, render
    doc.getPage(page).then(pdfPage => {
      if (cancelled) return
      const viewport = pdfPage.getViewport({ scale: 1.5 }), target = canvas.current
      target.width = Math.ceil(viewport.width); target.height = Math.ceil(viewport.height)
      render = pdfPage.render({ canvas: target, canvasContext: target.getContext('2d'), viewport })
      return render.promise
    }).catch(() => { if (!cancelled) setFailure('无法渲染此 PDF 页面。') })
    return () => { cancelled = true; render?.cancel() }
  }, [doc, page])
  return <div className="preview-container">{failure ? <div className="viewer-message">{failure}</div> : <>{doc ? <div className="preview-toolbar"><button disabled={page <= 1} onClick={() => setPage(page - 1)}>上一页</button><span>{page} / {doc.numPages}</span><button disabled={page >= doc.numPages} onClick={() => setPage(page + 1)}>下一页</button></div> : <div className="viewer-message">正在加载 PDF…</div>}<div className="preview-scroll"><canvas ref={canvas}/></div></>}</div>
}
function FilePreview({ viewer, mode }) {
  if (viewer.missing) return <div className="viewer-message">此版本的文件已删除。</div>
  if (viewer.kind === 'html' && mode === 'preview') return <><div className="preview-note">预览已禁用脚本和外部资源；相对图片及样式可能无法显示。</div><iframe className="html-preview" title="HTML 效果预览" sandbox="" srcDoc={'<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; img-src data:; font-src data:">' + viewer.html}/></>
  if (viewer.kind === 'image') return <div className="preview-scroll image-preview"><img src={`data:${viewer.mime};base64,${viewer.base64}`} alt={viewer.file.path}/></div>
  if (viewer.kind === 'pdf') return <PdfPreview key={viewer.base64} base64={viewer.base64}/>
  const diff = viewer.kind === 'html' ? viewer.diff : viewer
  if (!diff) return <div className="viewer-message">文件过大或不是 UTF-8 文本，无法显示代码差异。</div>
  return <DiffEditor original={diff.original} modified={diff.modified} originalModelPath={'original/' + viewer.file.path} modifiedModelPath={'modified/' + viewer.file.path} theme={matchMedia('(prefers-color-scheme: dark)').matches?'vs-dark':'light'} options={{ readOnly: true, originalEditable: false, minimap: { enabled: false }, renderSideBySide: true, automaticLayout: true, scrollBeyondLastLine: false }}/>
}
function Cleanup({ repo, job, onChange, visible }) {
  const [selected, setSelected] = useState([])
  const [error, setError] = useState('')
  const [sort, setSort] = useState('default')
  const cleanup = job.cleanup || {}, candidates = cleanup.candidates || []
  const maxBehind = item => Math.max(0, ...[item.local, ...item.remotes].filter(Boolean).map(ref => ref.behind))
  const orderedCandidates = sort === 'default' ? candidates : [...candidates].sort((a, b) => (sort === 'desc' ? maxBehind(b) - maxBehind(a) : maxBehind(a) - maxBehind(b)) || a.name.localeCompare(b.name))
  const selectedIds = candidates.filter(item => selected.includes(item.id)).map(item => item.id)
  useEffect(() => { if (cleanup.scanning) setSelected([]) }, [cleanup.scanning])
  async function run(fn) { setError(''); try { await fn() } catch (e) { setError(e.message.replace(/^Error invoking remote method '[^']+': Error: /, '')) } }
  return <aside className="cleanup-panel" aria-label="可清理候选" hidden={!visible}>
    <div className="cleanup-header">
      <div className="cleanup-title"><div><h2>可清理候选 <span>{candidates.length}</span></h2><p>按仓库检查间隔自动扫描</p></div><button className="switch" role="switch" aria-label="自动检查可清理分支" aria-checked={!!repo.cleanupEnabled} disabled={job.busy} onClick={() => run(async () => { onChange(await api.cleanupToggle(repo.path, !repo.cleanupEnabled)); setSelected([]) })}><span/></button></div>
      <div className="cleanup-toolbar"><button className="secondary" disabled={!repo.cleanupEnabled || job.busy} onClick={() => run(() => api.cleanupRefresh(repo.path))}><RefreshCw size={14} className={cleanup.scanning ? 'spin' : ''}/>刷新</button><button className="secondary" disabled={!repo.cleanupEnabled || job.busy || !selectedIds.length} onClick={() => run(async () => { if (await api.cleanupConfirm(repo.path, selectedIds)) setSelected([]) })}>审查清理{selectedIds.length ? ` (${selectedIds.length})` : ''}</button></div>
      <label className="cleanup-sort">排序 <select value={sort} onChange={e => setSort(e.target.value)} aria-label="候选分支排序"><option value="default">默认顺序</option><option value="desc">落后提交数：多到少</option><option value="asc">落后提交数：少到多</option></select></label>
      <label className="cleanup-select-all"><input type="checkbox" ref={node => { if (node) node.indeterminate = selectedIds.length > 0 && selectedIds.length < candidates.length }} checked={candidates.length > 0 && selectedIds.length === candidates.length} disabled={!repo.cleanupEnabled || !candidates.length || job.busy} onChange={e => setSelected(e.target.checked ? candidates.map(item => item.id) : [])}/>全选候选 <span>已选 {selectedIds.length} 项</span></label>
    </div>
    <div className="cleanup-scroll" tabIndex={0} aria-label="清理候选列表">
      {repo.cleanupEnabled && <p className="cleanup-note">基准：{cleanup.base || 'origin 默认分支'}。仅列出已合并且符合条件的分支；排序采用该分支本地及远程中最大的落后数。清理前需再次确认，远程删除会影响其他人。</p>}
      {(error || cleanup.error) && <div className="error" role="alert">{error || cleanup.error}</div>}
      {!repo.cleanupEnabled ? <p className="cleanup-empty">开启自动检查后，在此审查可清理的分支和 worktree。</p> : cleanup.scanning ? <p className="cleanup-empty">正在检查远程分支和工作区…</p> : !candidates.length ? <p className="cleanup-empty">暂无可清理的分支</p> : <div className="cleanup-list">{orderedCandidates.map(item => <label className="cleanup-item" key={item.id}><input type="checkbox" disabled={job.busy} checked={selectedIds.includes(item.id)} onChange={e => setSelected(items => e.target.checked ? [...items, item.id] : items.filter(id => id !== item.id))}/><span><strong>{item.name}</strong><small>{[item.local && `本地 · 落后 ${item.local.behind} 个提交`, ...item.remotes.map(remote => `远端 ${remote.remote} · 落后 ${remote.behind} 个提交`)].filter(Boolean).join(' / ')}</small>{item.local?.worktree && <small>删除 worktree：{item.local.worktree}</small>}</span></label>)}</div>}
      {!!cleanup.queue?.length && <div className="cleanup-queue"><h2>删除队列</h2>{cleanup.queue.map(item => <div key={item.id}><span>{item.name} <small>{[item.local && '本地', ...item.remotes.map(remote => `远端 ${remote.remote}`)].filter(Boolean).join('、')}</small></span><span>{item.status}{item.error && `：${item.error}`}</span></div>)}</div>}
    </div>
  </aside>
}
function App() {
  const [config, setConfig] = useState({ path: '', branch: '', minutes: 15 })
  const [branches, setBranches] = useState([])
  const [repos, setRepos] = useState([])
  const [state, setState] = useState({ history: [], message: '选择一个 Git 仓库开始。', update: 'idle' })
  const [error, setError] = useState('')
  const [files, setFiles] = useState([])
  const [selectedFiles, setSelectedFiles] = useState([])
  const [fileError, setFileError] = useState('')
  const [viewer, setViewer] = useState(null)
  const [viewerMode, setViewerMode] = useState('preview')
  const [page, setPage] = useState('sync')
  const [query, setQuery] = useState('')
  const [branchData, setBranchData] = useState(null)
  const [branchError, setBranchError] = useState('')
  const [branchLoading, setBranchLoading] = useState(false)
  const [branchUpdatedAt, setBranchUpdatedAt] = useState(null)
  const [branchFilter, setBranchFilter] = useState('all')
  const [branchSearch, setBranchSearch] = useState('')
  const [branchBase, setBranchBase] = useState('')
  const [cleanupVisible, setCleanupVisible] = useState(true)
  const branchRequest = useRef(0)
  const fileRequest = useRef(0)
  const listRequest = useRef(0)
  const selection = useRef(0)
  const job = state.jobs?.[config.path] || {}
  const locked = job.running || job.busy
  const history = state.history.filter(item => item.repo === config.path)
  const runningCount = Object.values(state.jobs || {}).filter(item => item.running).length
  useEffect(() => {
    const unsubscribe = api.onState(next => {
      setState(next)
      if (!next.repos) return
      setRepos(next.repos)
      setConfig(current => next.repos.find(repo => repo.path === current.path) ?? {path:'',branch:'',minutes:15})
    })
    api.initial().then(async data => { setRepos(data.config.repos); setState(data.state); if (data.config.repos.length) await selectRepo(data.config.repos[0]) }).catch(err => setError(err.message))
    return unsubscribe
  }, [])
  useEffect(() => {
    setFiles([]); setSelectedFiles([]); setViewer(null); setFileError(''); fileRequest.current++; listRequest.current++
    setBranchData(null); setBranchError(''); setBranchLoading(false)
    setBranchBase('')
  }, [config.path])
  useEffect(() => { if (config.path && !job.busy) refreshFiles() }, [config.path, job.busy])
  useEffect(() => {
    setBranchData(null); setBranchUpdatedAt(null); setBranchError('')
    if (page === 'branches' && config.path) refreshBranchList()
    const unsubscribe = api.onBranchIndex(({ folder, base, result }) => {
      if (folder === config.path && base === branchBase) applyBranchResult(result)
    })
    return () => { branchRequest.current++; unsubscribe() }
  }, [page, config.path, config.branch, branchBase])
  function applyBranchResult(result) { setBranchData(result.data); setBranchUpdatedAt(result.updatedAt); setBranchLoading(result.refreshing); setBranchError(result.error || '') }
  async function refreshBranchList(force = false) {
    const request = ++branchRequest.current
    setBranchLoading(true); setBranchError('')
    try { const result = await api.branches(config.path, branchBase, force); if (request === branchRequest.current) applyBranchResult(result) }
    catch { if (request === branchRequest.current) { setBranchLoading(false); setBranchError('无法读取分支，请检查仓库是否可用。') } }
  }
  async function openBranch(remote, name) { try { await api.openBranch(config.path, remote, name) } catch (e) { setBranchError(e.message.replace(/^Error invoking remote method '[^']+': Error: /, '')) } }
  async function refreshFiles() { const request = ++listRequest.current; try { const items = await api.changes(config.path); if (request === listRequest.current) { setFiles(items); setSelectedFiles(selected => selected.filter(name => items.some(item => item.path === name && canSelectFile(item)))) } } catch (e) { if (request === listRequest.current) setFileError('无法读取工作区变更，请检查仓库是否可用。') } }
  async function openFile(file, side) {
    const request = ++fileRequest.current
    setViewerMode('preview')
    setViewer({ file, side, loading: true })
    try { const data = await api.changeContent(config.path, file.path, side); if (request === fileRequest.current) setViewer({ file, side, ...data }) }
    catch (e) { if (request === fileRequest.current) setViewer({ file, side, error: e.message.replace(/^Error invoking remote method '[^']+': Error: /, '') }) }
  }
  async function changeAction(file, kind) {
    const current = selection.current, folder = config.path
    try {
      setFileError('')
      const changed = await api.changeAction(folder, file.path, kind)
      if (changed && selection.current === current) { fileRequest.current++; setViewer(null); await refreshFiles() }
    } catch (e) { if (selection.current === current) { setFileError(e.message.replace(/^Error invoking remote method '[^']+': Error: /, '')); await refreshFiles().then(() => setFileError(e.message.replace(/^Error invoking remote method '[^']+': Error: /, ''))) } }
  }
  async function trashSelected() {
    const current = selection.current, folder = config.path
    try {
      setFileError('')
      const result = await api.trashBatch(folder, selectedFiles)
      if (result && selection.current === current) {
        setSelectedFiles(result.failed.map(item => item.file))
        await refreshFiles()
        if (result.failed.length) setFileError(`已移入 ${result.moved.length} 个文件；${result.failed.length} 个失败：${result.failed.map(item => `${item.file}（${item.message}）`).join('；')}`)
      }
    } catch (e) { if (selection.current === current) { await refreshFiles(); setFileError(e.message.replace(/^Error invoking remote method '[^']+': Error: /, '')) } }
  }
  async function action(fn) { setError(''); try { await fn() } catch (e) { setError(e.message.replace(/^Error invoking remote method '[^']+': Error: /, '')) } }
  async function selectRepo(repo) { const current = ++selection.current; setPage('sync'); setError(''); setConfig(repo); setBranches([]); try { const info = await api.inspect(repo.path); if (selection.current === current) setBranches(info.branches) } catch (e) { if (selection.current === current) setError('无法打开仓库：' + e.message) } }
  async function choose() { await action(async () => { const result = await api.choose(); if (result) { selection.current++; setPage('sync'); setRepos(result.config.repos); setConfig(result.repo); setBranches(result.branches) } }) }
  async function remove() { await action(async () => { const result = await api.remove(config.path); setRepos(result.repos); if (result.repos.length) await selectRepo(result.repos[0]); else { selection.current++; setConfig({ path: '', branch: '', minutes: 15 }); setBranches([]) } }) }
  async function save(next) { const current = selection.current; await action(async () => { const saved = await api.configure(next); if (selection.current === current) setConfig(saved); setRepos(items => items.map(item => item.path === saved.path ? saved : item)) }) }
  const [deskProject,setDeskProject]=useState('')
  useEffect(()=>window.desk?.on('project',({project})=>{setQuery(project||'');setDeskProject(project||'')}),[])
  useEffect(()=>{
    const match=repos.find(r=>r.path.replaceAll('\\','/').toLowerCase()===deskProject.replaceAll('\\','/').toLowerCase())
    if(match){selectRepo(match);setDeskProject('');setQuery('')}
  },[deskProject,repos])
  const matchingRepos = repos.filter(repo => repo.path.toLowerCase().includes(query.trim().toLowerCase()))
  const selectableFiles = files.filter(canSelectFile)
  const visibleBranches = (branchData?.branches || []).filter(b => (branchFilter === 'all' || (branchFilter === 'local' ? b.local : b.remotes.length)) && (b.name.toLocaleLowerCase().includes(branchSearch.trim().toLocaleLowerCase()) || b.remotes.some(r => `${r.remote}/${b.name}`.toLocaleLowerCase().includes(branchSearch.trim().toLocaleLowerCase()))))
  const name = config.path ? config.path.split(/[\\/]/).filter(Boolean).pop() : ''
  return <div className="shell">
    <aside className="sidebar">
      <div className="brand"><img className="brand-logo" src={brandIcon} alt=""/><span>Git 仓库</span><button className="add-repo" aria-label="添加仓库" title="添加仓库" onClick={choose}><Plus size={18}/></button></div>
      <div className="repo-filter"><Search size={15}/><input type="search" className="repo-search" aria-label="搜索仓库" placeholder="搜索仓库" value={query} onChange={e=>setQuery(e.target.value)}/></div>
      <div className="nav-title"><span>本地仓库</span><span>{matchingRepos.length}</span></div>
      <nav className="repo-nav" aria-label="仓库列表">
        {matchingRepos.map(repo => <button key={repo.path} className={'repo-tab' + (repo.path === config.path ? ' selected' : '')} aria-current={repo.path === config.path ? 'page' : undefined} title={repo.path} onClick={() => selectRepo(repo)}><FolderGit2 size={16}/><span>{repo.path.split(/[\\/]/).filter(Boolean).pop()}</span><i className={state.jobs?.[repo.path]?.running ? 'dot active' : 'dot'} aria-label={state.jobs?.[repo.path]?.running ? '运行中' : '未启动'}/></button>)}
        {!matchingRepos.length && <div className="nav-empty">{query ? "没有匹配的仓库" : "尚未添加仓库"}</div>}
      </nav>

      <div className="sidebar-bottom"><div className="side-status"><span className={runningCount ? 'dot active' : 'dot'}/>{runningCount ? `${runningCount} 个仓库同步中` : '定时同步已停止'}</div><div className="side-caption">关闭窗口后继续在托盘运行</div></div>
    </aside>
    <main>
      {!config.path ? <div className="welcome">
        <img src={brandIcon} width="48" height="48" alt=""/>
        <h1>{repos.length ? '选择一个仓库' : '添加第一个 Git 仓库'}</h1>
        <p>{repos.length ? '从左侧选择仓库，查看分支与工作区变更。' : '选择本地项目，查看分支、检查变更或设置定时同步。'}</p>
        <button className="primary" onClick={choose}><Plus size={16}/>添加本地仓库</button>
        {error && <div role="alert" className="error">{error}</div>}
      </div> : <>
      <header><div className="breadcrumb"><FolderGit2 size={17}/><strong title={config.path}>{name}</strong></div></header>
      <nav className="page-nav" aria-label="仓库页面"><button aria-current={page === 'sync' ? 'page' : undefined} onClick={() => setPage('sync')}>同步概览</button><button aria-current={page === 'branches' ? 'page' : undefined} disabled={!config.path} onClick={() => setPage('branches')}>分支</button><button aria-current={page === 'changes' ? 'page' : undefined} disabled={!config.path} onClick={() => setPage('changes')}>工作区变更</button></nav>
      <div className={'content-scroll' + (page === 'branches' && config.path ? ' branch-content-scroll' : '')}><div className={'content' + (page === 'branches' && config.path ? ' branch-content' : '')}>
        {page !== 'branches' || !config.path ? <>
        {page==='sync' && <section className="panel repository"><div className="section-top"><h2>同步设置</h2><span className={'pill ' + (job.running ? 'on' : '')}><span className="dot"/>{job.running ? '运行中' : '未启动'}</span></div>
          <label>当前仓库</label><div className="repo-select"><div className="folder-icon"><FolderGit2 size={21}/></div><div className="repo-text"><strong>{name || '添加一个本地仓库'}</strong><span title={config.path}>{config.path || '从左侧添加 Git 仓库'}</span></div>{config.path && <button className="secondary" disabled={locked} onClick={remove}>移除</button>}</div>
          <div className="fields"><div><label htmlFor="branch">目标分支</label><div className="select-wrap"><GitBranch size={16}/><select id="branch" disabled={!config.path || locked} value={config.branch} onChange={e => save({...config, branch:e.target.value})}>{branches.length === 0 && <option value="">选择仓库后显示</option>}{branches.map(b => <option key={b} value={b}>{b}</option>)}</select><ChevronDown size={15}/></div></div><div><label htmlFor="interval">检查间隔</label><div className="select-wrap"><Clock3 size={16}/><select id="interval" disabled={!config.path || locked} value={config.minutes} onChange={e => save({...config, minutes:Number(e.target.value)})}>{[1,5,15,30,60,120,360,720,1440].map(n => <option value={n} key={n}>{n < 60 ? `${n} 分钟` : `${n/60} 小时`}</option>)}</select><ChevronDown size={15}/></div></div></div>
          <div className="actions"><button className="primary" disabled={!config.path || (job.busy && !job.running)} onClick={() => action(() => api.toggle(config.path))}>{job.running ? <Square size={15} fill="currentColor"/> : <Play size={16} fill="currentColor"/>}{job.running ? '停止定时同步' : '开始定时同步'}</button><button className="secondary" disabled={!config.path || job.busy} onClick={() => action(() => api.sync(config.path))}><RefreshCw size={16} className={job.busy ? 'spin' : ''}/>立即检查</button></div>
        </section>}
        {error && <div className="error"><AlertCircle size={16}/>{error}</div>}
        {page==='changes' && config.path && <section className="changes"><div className="activity-heading"><div><h2>工作区变更</h2><p>有未提交或未跟踪的文件时，同步会跳过。</p></div><button className="secondary" onClick={refreshFiles}><RefreshCw size={14}/>刷新</button></div>
          {fileError && <div className="error">{fileError}</div>}
          {files.length ? <><div className="batch-actions"><label><input type="checkbox" checked={selectableFiles.length > 0 && selectedFiles.length === selectableFiles.length} disabled={!selectableFiles.length || job.busy} onChange={e => setSelectedFiles(e.target.checked ? selectableFiles.map(file => file.path) : [])}/>全选可回收文件</label><button className="secondary" disabled={!selectedFiles.length || job.busy} onClick={trashSelected}>移入回收站{selectedFiles.length > 0 ? `（${selectedFiles.length}）` : ''}</button></div><div className="file-list">{files.map(file => { const supported = !/[RCU]/.test(file.status) && !['AA', 'DD'].includes(file.status); return <div className="file-row" key={file.path}><input type="checkbox" aria-label={'选择 ' + file.path} checked={selectedFiles.includes(file.path)} disabled={!canSelectFile(file) || job.busy} onChange={e => setSelectedFiles(items => e.target.checked ? [...items, file.path] : items.filter(item => item !== file.path))}/><span className="file-status">{file.status === '??' ? '新' : file.status.trim()}</span><span className="file-path" title={file.path}>{file.path}</span><div className="file-actions">{file.status !== '??' && file.status[0] !== ' ' && <><button onClick={() => openFile(file, 'staged')}>已暂存</button>{supported && <button disabled={job.busy} onClick={() => changeAction(file, 'unstage')}>取消暂存</button>}</>}{(file.status === '??' || file.status[1] !== ' ') && <><button onClick={() => openFile(file, 'working')}>{file.status === '??' ? '查看' : '未暂存'}</button>{supported && <button className="danger-action" disabled={job.busy} onClick={() => changeAction(file, file.status === '??' ? 'trash' : 'discard')}>{file.status === '??' ? '移入回收站' : '丢弃改动'}</button>}</>}</div></div> })}</div></> : <div className="empty">工作区没有变更</div>}
        </section>}
        {page==='sync' && <section className="activity"><div className="activity-heading"><h2>最近活动</h2><span>{history.length ? `${history.length} 条记录` : '暂无记录'}</span></div>{history.length ? <div className="timeline">{history.map((item,i) => <div className="event" key={item.time+i}><div className={'event-icon ' + (item.message.includes('失败') ? 'failed' : '')}>{item.message.includes('失败') ? <AlertCircle size={15}/> : <CircleCheck size={15}/>}</div><div><strong>{item.message}</strong><span>{new Date(item.time).toLocaleString('zh-CN', {hour12:false})}</span></div></div>)}</div> : <div className="empty"><span>还没有同步记录</span></div>}</section>}
        </> : <section className="branches-page" aria-label="分支列表"><div className="branch-main">
          <div className="branches-heading"><div><h2>仓库分支</h2><p>查看分支与基准的提交差异</p></div><div className="branches-heading-actions"><button className="secondary" disabled={branchLoading} onClick={() => refreshBranchList(true)}><RefreshCw size={14} className={branchLoading ? 'spin' : ''}/>刷新列表</button><button className="secondary" aria-pressed={cleanupVisible} onClick={() => setCleanupVisible(value => !value)}>{cleanupVisible ? '隐藏清理栏' : '显示清理栏'}</button></div></div>
          <div className="baseline-control"><label htmlFor="branch-base">对比基准</label><div className="select-wrap"><GitBranch size={15}/><select id="branch-base" value={branchData?.base || ''} disabled={!branchData || !branchData.baseOptions.length || branchLoading} onChange={e => setBranchBase(e.target.value)}>{branchData && !branchData.baseExists && <option value={branchData.base}>{branchData.base}（不存在）</option>}{branchData?.baseOptions.map(name => <option key={name} value={name}>{name}</option>)}</select><ChevronDown size={15}/></div><span>仅影响此页面，不改变同步目标</span></div>
          <p className="branches-note">远程分支以本地最近一次获取为准；索引每 15 分钟后台更新。{branchUpdatedAt && ` 更新于 ${new Date(branchUpdatedAt).toLocaleString('zh-CN', {hour12:false})}`}{branchLoading && branchData && ' · 正在后台更新…'}</p>
          <div className="branch-tools"><div className="branch-filters" aria-label="分支类型">{[['all','全部'],['local','本地'],['remote','远程']].map(([key, text]) => <button key={key} aria-pressed={branchFilter === key} onClick={() => setBranchFilter(key)}>{text}{branchData && <span>{key === 'all' ? branchData.branches.length : branchData.branches.filter(b => key === 'local' ? b.local : b.remotes.length).length}</span>}</button>)}</div><div className="branch-search"><Search size={15}/><input aria-label="搜索分支" placeholder="搜索分支" value={branchSearch} onChange={e => setBranchSearch(e.target.value)}/></div></div>
          {branchError && <div className="branch-message error" role="alert">{branchError}</div>}
          {!branchData && branchLoading ? <div className="branch-message">正在建立分支索引…</div> : branchData && <>{!branchData.baseExists && <div className="branch-warning"><AlertCircle size={16}/>基准分支不存在，请重新选择对比基准。</div>}<div className="branch-list"><div className="branch-list-head"><span>分支 / 位置</span><span>领先</span><span>落后</span></div>{visibleBranches.map(b => <div className="branch-group" key={b.name}><div className="branch-group-title"><GitBranch size={16}/>{b.remotes.length ? <button className="branch-link" title="在浏览器打开远程分支" onClick={() => openBranch((b.remotes.find(r => r.remote === 'origin') || b.remotes[0]).remote, b.name)}>{b.name}<ExternalLink size={13}/></button> : <strong title={b.name}>{b.name}</strong>}{b.local?.current && <span className="branch-tag">当前</span>}{b.local && b.name === branchData.base && <span className="branch-tag base">基准</span>}<span className="branch-created" title="来自本地 Git reflog 的创建记录；记录可能过期，且不代表远程分支的创建时间。">{b.local?.createdAt ? `本地创建 ${new Date(b.local.createdAt).toLocaleString()}` : '创建时间未知'}</span></div>{[...(b.local ? [b.local] : []), ...b.remotes].map(ref => <div key={ref.ref} className="branch-ref"><div className="branch-ref-info"><span className="branch-ref-label">{ref.type === 'local' ? <HardDrive size={14}/> : <Cloud size={14}/>}<span title={ref.type === 'local' ? '本地' : ref.remote}>{ref.type === 'local' ? '本地' : `远程 · ${ref.remote}`}</span></span>{ref.type === 'remote' && <button className="branch-open" aria-label={`在浏览器打开 ${ref.remote}/${b.name}`} title={`在浏览器打开 ${ref.remote}/${b.name}`} onClick={() => openBranch(ref.remote, b.name)}><ExternalLink size={13}/></button>}{ref.localComparison && <small>{ref.localComparison.error || `本地相对 ${ref.remote}：领先 ${ref.localComparison.ahead} · 落后 ${ref.localComparison.behind}`}</small>}</div>{ref.comparison.error ? <span className="branch-unavailable">{ref.comparison.error}</span> : <><span className="branch-count" aria-label={`相对基准领先 ${ref.comparison.ahead} 个提交`}><ArrowUp size={13}/>{ref.comparison.ahead}</span><span className="branch-count" aria-label={`相对基准落后 ${ref.comparison.behind} 个提交`}><ArrowDown size={13}/>{ref.comparison.behind}</span></>}</div>)}</div>)}</div>{!visibleBranches.length && <div className="branch-message">{branchData.branches.length ? '没有找到匹配的分支' : '暂无分支'}</div>}</>}
        </div><Cleanup key={config.path} repo={config} job={job} visible={cleanupVisible} onChange={saved => { setConfig(saved); setRepos(items => items.map(item => item.path === saved.path ? saved : item)) }}/></section>}
      </div></div>
      </>}
    </main>
    {viewer && <div className="viewer-backdrop" onClick={() => { fileRequest.current++; setViewer(null) }}><section className="viewer" role="dialog" aria-modal="true" aria-label="文件查看" onClick={e => e.stopPropagation()}><div className="viewer-header"><div><strong title={viewer.file.path}>{viewer.file.path}</strong><p>{viewer.side === 'staged' ? '已暂存版本' : '工作区版本'} · 只读</p></div>{viewer.kind === 'html' && !viewer.missing && <div className="preview-tabs"><button className={viewerMode === 'preview' ? 'selected' : ''} onClick={() => setViewerMode('preview')}>效果预览</button><button className={viewerMode === 'diff' ? 'selected' : ''} onClick={() => setViewerMode('diff')}>代码差异</button></div>}<button className="secondary" onClick={() => { fileRequest.current++; setViewer(null) }}>关闭</button></div>{viewer.loading ? <div className="viewer-message">正在读取文件…</div> : viewer.error ? <div className="viewer-message">{viewer.error}</div> : <FilePreview viewer={viewer} mode={viewerMode}/>}</section></div>}
  </div>
}

createRoot(document.getElementById('root')).render(<App />)

import type {
  Job,
  Repository,
  Candidate,
  GitState,
  CleanupInfo,
  TaskItem as DetailItem,
  CleanupTask,
} from '../v2/api/client'
import type { Result } from '../v2/api'
import { Switch, Button } from './hd/controls'
import { invoke } from '../v2/api'
import React, { useEffect, useRef, useState } from 'react'
import {
  Copy,
  Check,
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  CircleAlert,
  Cloud,
  FolderGit2,
  RefreshCw,
  Terminal,
  X,
} from 'lucide-react'
import { api, ipcMessage } from './api.ts'
import './cleanup.css'

import { leaf, time, status, summary, percent, Progress } from './task-progress'
export { TaskDock } from './task-progress'

const scope = (item: Candidate, remote: boolean) =>
  [
    item.local && !item.detached && '本地分支',
    item.local?.worktree && '工作树',
    ...(remote ? item.remotes.map((r) => '远端 ' + r.remote) : []),
  ]
    .filter(Boolean)
    .join(' · ')

function RemoteReview({
  cleanup,
  busy,
  retry,
}: {
  cleanup: Partial<CleanupInfo>
  busy: boolean
  retry: (remote: string) => void
}) {
  const [expanded, setExpanded] = useState(false)
  const rows = cleanup.remotes || []
  if (!rows.length) return null
  const failed = rows.filter((r) => !r.ok)
  const stamp = (at: number) => new Date(at).toLocaleString('zh-CN', { hour12: false })
  return (
    <div className="remote-status">
      <div className="remote-line">
        <span>
          {rows.length - failed.length}/{rows.length} 个远端可用
        </span>
        <button
          className="branch-link"
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? '收起远端' : '远程管理'}
        </button>
      </div>
      {(expanded ? rows : failed).map((row) => (
        <div key={row.remote} className="remote-detail">
          <div className="remote-line">
            <strong>{row.remote}</strong>
            <Button
              variant="outline"
              size="sm"
              className="secondary"
              disabled={busy}
              onClick={() => retry(row.remote)}
            >
              {row.ok ? '单独检查' : '重试'}
            </Button>
          </div>
          <div className={row.ok ? '' : 'remote-failed'}>
            {row.ok ? row.defaultBranch + ' · ' + row.count + ' 个分支' : row.message}
          </div>
          <small>
            {row.reused ? '沿用检查结果 · ' : ''}
            {stamp(row.at)}
          </small>
          {row.stale && (
            <details>
              <summary>已过期 · 仅供查看 · {row.stale.branches.length} 个分支</summary>
              <small>
                {stamp(row.stale.at)} · {row.stale.defaultBranch}
              </small>
              <div className="remote-refs">{row.stale.branches.join(' · ')}</div>
            </details>
          )}
        </div>
      ))}
      {expanded && (
        <p>
          在仓库内用 <code>git remote -v</code> 检查地址，用{' '}
          <code>git remote set-url &lt;名称&gt; &lt;新地址&gt;</code> 调整配置后重试。请勿分享含凭据的地址。
        </p>
      )}
      {cleanup.staleAt ? (
        <p className="remote-failed">以下为 {stamp(cleanup.staleAt)} 的上次完整结果，已过期，仅供查看。</p>
      ) : (
        !!failed.length && <p>仅展示可核实的引用。未能核实所有默认分支，分支清理暂停。</p>
      )}
    </div>
  )
}

export function Cleanup({
  association,
  repo,
  job,
  onChange,
  onState,
  visible,
  onStart,
}: {
  association?: (id: string) => React.ReactNode
  repo: Repository
  job: Job
  onState: (state: GitState) => void
  onChange: (repo: Repository) => void
  visible: boolean
  onStart: (id: string) => void
}) {
  const [selected, setSelected] = useState<string[]>([])
  const [remote, setRemote] = useState(false)
  const [mode, setMode] = useState<'merged' | 'review' | 'blocked'>('merged')
  const [review, setReview] = useState(false)
  const [sort, setSort] = useState('rank')
  const [error, setError] = useState('')
  const cleanup: Partial<CleanupInfo> = job.cleanup || {}
  const busy = !!job.busy
  const candidates = cleanup.candidates || []
  const options = candidates.filter(
    (c) =>
      !cleanup.unavailable &&
      !c.readOnly &&
      !c.local?.worktree &&
      (!c.local || c.local.deletion?.status === 'safe') &&
      (remote || c.local),
  )
  const chosen = options.filter((c) => selected.includes(c.id))
  const rows = mode === 'merged' ? [...candidates] : cleanup[mode] || []
  if (mode === 'merged' && sort !== 'rank')
    rows.sort((a, b) => (sort === 'desc' ? 1 : -1) * (b.recommendation.behind - a.recommendation.behind))
  useEffect(() => {
    setSelected([])
    setReview(false)
    setRemote(false)
  }, [cleanup.scanId, cleanup.scanning])
  async function run(fn: () => Promise<unknown>) {
    setError('')
    try {
      await fn()
    } catch (e) {
      setError(ipcMessage(e))
    }
  }
  const confirm = () =>
    run(async () => {
      const id = await api.cleanupConfirm(
        repo.path,
        chosen.map((c) => c.id),
        cleanup.scanId ?? null,
        remote,
      )
      if (id) {
        setSelected([])
        setReview(false)
        setRemote(false)
        onStart(id)
      }
    })
  return (
    <aside className="cleanup-panel" aria-label="清理建议" hidden={!visible}>
      <div className="cleanup-header">
        <div className="cleanup-title">
          <div>
            <h2>{review ? '审查清理' : '清理建议'}</h2>
            <p>
              {cleanup.base || 'origin 默认分支'}
              {cleanup.scannedAt && ' · ' + time(cleanup.scannedAt)}
            </p>
          </div>
          {!review && (
            <Button
              variant="outline"
              size="sm"
              className="secondary"
              disabled={busy}
              onClick={() => run(async () => onState(await api.cleanupRefresh(repo.path)))}
            >
              <RefreshCw size={13} className={cleanup.scanning ? 'spin' : ''} />
              {cleanup.scannedAt ? '刷新' : '扫描'}
            </Button>
          )}
        </div>
        {!review && (
          <>
            <div className="cleanup-auto">
              定期检查{' '}
              <Switch
                aria-label="自动检查可清理分支"
                checked={!!repo.cleanupEnabled}
                disabled={busy}
                onCheckedChange={(next) => run(async () => onChange(await api.cleanupToggle(repo.path, next)))}
              />
            </div>
            <div className="cleanup-modes">
              {(
                [
                  ['merged', '已合并', candidates],
                  ['review', '需复核', cleanup.review],
                  ['blocked', '已保护', cleanup.blocked],
                ] as const
              ).map(([key, label, list]) => (
                <button key={key} aria-pressed={mode === key} onClick={() => setMode(key)}>
                  {label} {list?.length || 0}
                </button>
              ))}
            </div>
            {mode === 'merged' && (
              <div className="cleanup-filter">
                <label>
                  <input
                    type="checkbox"
                    disabled={busy || !options.length}
                    checked={!!options.length && chosen.length === options.length}
                    ref={(node) => {
                      if (node) node.indeterminate = chosen.length > 0 && chosen.length < options.length
                    }}
                    onChange={(e) => setSelected(e.target.checked ? options.map((c) => c.id) : [])}
                  />{' '}
                  全选可选项
                </label>
                <select aria-label="候选排序" value={sort} onChange={(e) => setSort(e.target.value)}>
                  <option value="rank">推荐优先</option>
                  <option value="desc">落后最多</option>
                  <option value="asc">落后最少</option>
                </select>
              </div>
            )}
          </>
        )}
      </div>
      <div className="cleanup-scroll" key={review ? 'confirm' : mode} tabIndex={0}>
        {!review && (
          <RemoteReview
            cleanup={cleanup}
            busy={busy}
            retry={(remote) => run(async () => onState(await api.cleanupRefresh(repo.path, remote)))}
          />
        )}
        {cleanup.staleAt && !cleanup.remotes && <p role="alert">上次结果已过期，仅供查看。</p>}
        {(error || cleanup.error) && (
          <div className="error" role="alert">
            {error || cleanup.error}
          </div>
        )}
        {cleanup.scanning && (
          <div className="scan-line" role="status">
            <RefreshCw className="spin" size={14} /> 正在检查引用与工作树…
          </div>
        )}
        {review ? (
          <>
            <p className="review-path">{repo.path}</p>
            <p className="danger-note">
              {remote
                ? '所列远端分支将从服务器删除，本地步骤先执行；远端被拒绝时不会自动撤销本地步骤。'
                : '远端分支全部保留。'}
              {chosen.some((c) => c.local?.worktree) ? '所列工作树目录会被移除。' : ''}删除前将逐项复核。
            </p>
            {chosen.map((c) => (
              <div key={c.id} className="candidate">
                <strong>{c.name}</strong>
                <p>{scope(c, remote)}</p>
                {!!c.local?.upstream?.ahead && (
                  <p>
                    已合入 {cleanup.base}，但领先上游 {c.local.upstream.remote}/
                    {c.local.upstream.ref.replace(/^refs\/heads\//, '')} {c.local.upstream.ahead}{' '}
                    个提交。执行前会重新查询远端并核对引用。
                  </p>
                )}
                {c.local?.worktree && <code>{c.local.worktree}</code>}
              </div>
            ))}
          </>
        ) : (
          <>
            {mode !== 'merged' && (
              <p className="cleanup-note">
                {mode === 'review'
                  ? '以下线索不能证明已合并，仅供人工复核。'
                  : '这些分支和工作树不会进入删除队列。'}
              </p>
            )}
            {!rows.length && !cleanup.scanning && !cleanup.error && (
              <p className="cleanup-empty">
                {cleanup.scannedAt ? '此分类暂无记录。' : '点击扫描检查当前仓库，无需启用定时任务。'}
              </p>
            )}
            {rows.map((c) =>
              mode !== 'merged' ? (
                <div className="candidate" key={c.id}>
                  <strong>{c.name}</strong>
                  {!cleanup.unavailable && !c.readOnly && association?.(c.id)}
                  <p>{c.reason}</p>
                  {c.worktree && <code>{c.worktree}</code>}
                </div>
              ) : (
                <label key={c.id} className="candidate">
                  <input
                    type="checkbox"
                    disabled={
                      busy ||
                      cleanup.unavailable ||
                      c.readOnly ||
                      !!c.local?.worktree ||
                      (!!c.local && c.local.deletion?.status !== 'safe') ||
                      (!remote && !c.local)
                    }
                    checked={selected.includes(c.id)}
                    onChange={(e) =>
                      setSelected(e.target.checked ? [...selected, c.id] : selected.filter((id) => id !== c.id))
                    }
                  />
                  <span>
                    <strong>{c.name}</strong>
                    {!cleanup.unavailable && !c.readOnly && association?.(c.id)}
                    <p>
                      {c.recommendation.reasons.join(' · ')} · 落后 {c.recommendation.behind}
                    </p>
                    {c.local?.worktree && <code>{c.local.worktree}</code>}
                    {c.local?.worktree && <small>工作树活动状态未知，默认保留</small>}
                    {c.local?.deletion?.status !== 'safe' && c.local?.deletion && (
                      <small>保留：{c.local.deletion.reason}</small>
                    )}
                    {c.local?.upstream?.leading && c.local.upstream.leading.count > 0 && (
                      <small>
                        领先上游 {c.local.upstream.leading.count} 个提交 ·{' '}
                        {c.local.upstream.leading.status === 'contained' ? '已包含在默认分支' : '需复核'}：
                        {c.local.upstream.leading.commits
                          .map((commit) => commit.oid.slice(0, 12) + ' ' + commit.subject)
                          .join('；')}
                      </small>
                    )}
                    {!!c.remotes.length && (
                      <small>
                        <Cloud size={12} /> {c.remotes.map((r) => r.remote).join(', ')} ·{' '}
                        {remote && !c.readOnly ? '将一并删除' : '保留远端'}
                      </small>
                    )}
                  </span>
                </label>
              ),
            )}
          </>
        )}
      </div>
      {mode === 'merged' && (
        <div className="cleanup-actions">
          {review ? (
            <>
              <Button
                variant="outline"
                size="sm"
                className="secondary"
                disabled={busy}
                onClick={() => setReview(false)}
              >
                <ArrowLeft size={14} />
                返回
              </Button>
              <Button
                variant="default"
                size="sm"
                className="primary"
                disabled={busy || !chosen.length}
                onClick={confirm}
              >
                确认范围 · {chosen.length} 项
              </Button>
            </>
          ) : (
            <>
              <label>
                <input
                  type="checkbox"
                  disabled={busy || cleanup.partial}
                  checked={remote}
                  onChange={(e) => {
                    setRemote(e.target.checked)
                    setSelected([])
                  }}
                />{' '}
                包含远端
              </label>
              <Button
                variant="default"
                size="sm"
                className="primary"
                disabled={!chosen.length || busy}
                onClick={() => setReview(true)}
              >
                审查清理 {chosen.length || ''}
                <ArrowRight size={14} />
              </Button>
            </>
          )}
        </div>
      )}
    </aside>
  )
}

function CopyFailure({ id, index }: { id: string; index: number }) {
  const [state, setState] = useState('')
  useEffect(() => {
    if (state !== 'done' && state !== 'failed') return
    const timer = setTimeout(() => setState(''), 2200)
    return () => clearTimeout(timer)
  }, [state])
  async function copy() {
    setState('busy')
    try {
      await invoke('cleanup-copy', id, index)
      setState('done')
    } catch {
      setState('failed')
    }
  }
  const message = state === 'done' ? '已复制' : state === 'failed' ? '复制失败，请手动选择日志' : ''
  return (
    <div className="copy-failure">
      <span role="status">{message}</span>
      <Button
        variant="outline"
        size="sm"
        type="button"
        disabled={state === 'busy'}
        onClick={copy}
        aria-label="复制错误日志"
        title="复制脱敏日志，包含本地路径、目标和失败命令"
      >
        {state === 'done' ? <Check size={15} /> : <Copy size={15} />}
      </Button>
    </div>
  )
}

function TaskItem({ item, id, index }: { item: DetailItem; id: string; index: number }) {
  const failure = item.failure
  return (
    <details className="task-item" open={!!failure || item.status === 'running'}>
      <summary>
        <span>{item.name}</span>
        <b data-state={item.status}>
          {item.status !== 'done' && item.completed?.length ? '部分完成' : status[item.status]}
        </b>
      </summary>
      {item.repo && <code>{item.repo}</code>}
      {item.worktree && <code>{item.worktree}</code>}
      {failure && (
        <div className="task-error">
          <div className="failure-title">
            <strong>{failure.hint}</strong>
            <CopyFailure id={id} index={index} />
          </div>
          {!!item.completed?.length && <p>已完成 · {item.completed.join('、')}</p>}
          <pre>{failure.output}</pre>
        </div>
      )}
      {item.status === 'running' && <p>结束后可展开查看本项的全部命令。</p>}
      {item.operations?.map((operation) => (
        <p key={operation.id}>
          {operation.kind === 'worktree'
            ? '工作树'
            : operation.kind === 'local'
              ? '本地分支'
              : '远端 ' + (operation.remote || '')}{' '}
          ·{' '}
          {{
            completed: '已完成',
            not_present: '计划时不存在',
            not_selected: '未选择',
            skipped: '已跳过',
            failed: '失败',
          }[operation.status] || operation.status}
          {operation.effect === 'absent_after_error'
            ? ' · 失败后引用已消失，需核对'
            : operation.effect === 'changed'
              ? ' · 引用已变化'
              : operation.effect === 'unknown'
                ? ' · 引用状态未知'
                : ''}
        </p>
      ))}
      {item.message && <p>{item.message}</p>}
      {item.steps?.map((step, i) => (
        <div key={i} className="task-step">
          <p>
            {time(step.started)} · {step.label} ·{' '}
            {step.ended
              ? step.ended - step.started + ' ms · 退出码 ' + (step.exit ?? '未知')
              : item.status === 'running'
                ? '执行中'
                : '结果未知'}
          </p>
          <code>{step.command}</code>
        </div>
      ))}
    </details>
  )
}

export function TaskDrawer({
  tasks,
  id,
  setId,
  warning,
}: {
  tasks: CleanupTask[]
  id: string | null
  setId: (id: string | null) => void
  warning: string
}) {
  const task = tasks.find((t) => t.id === id) || tasks[0]
  const [detail, setDetail] = useState<Result<'cleanup-log'> | null>(null)
  const [error, setError] = useState('')
  const [copyStatus, setCopyStatus] = useState('')
  const close = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    const previous = document.activeElement
    close.current?.focus()
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setId(null)
    }
    window.addEventListener('keydown', key)
    return () => {
      window.removeEventListener('keydown', key)
      if (previous instanceof HTMLElement) previous.focus()
    }
  }, [setId])
  useEffect(() => {
    if (!task) return
    let alive = true
    setError('')
    api
      .tasks(task.id)
      .then((data) => {
        if (alive) setDetail(data)
      })
      .catch(() => {
        if (alive) setError('无法加载这条记录。')
      })
    return () => {
      alive = false
    }
  }, [task?.id, task?.processed, task?.ended])
  if (!task) return null
  const current = task.current
  return (
    <aside className="task-drawer" aria-label="清理任务详情">
      <div className="task-title">
        <h2>清理任务</h2>
        <span role="status">{copyStatus}</span>
        {task.ended && (
          <Button
            variant="outline"
            size="sm"
            className="secondary"
            onClick={async () => {
              try {
                await api.cleanupCopyReport(task.id)
                setCopyStatus('报告已复制')
              } catch {
                setCopyStatus('复制失败')
              }
            }}
          >
            复制报告
          </Button>
        )}
        <Button variant="outline" size="sm" ref={close} className="secondary" onClick={() => setId(null)}>
          {!task.ended ? '转到后台' : '关闭'}
          <X size={14} />
        </Button>
      </div>
      <select aria-label="任务记录" value={task.id} onChange={(e) => setId(e.target.value)}>
        {tasks.map((t) => (
          <option key={t.id} value={t.id}>
            {leaf(t.repo)} · {new Date(t.started).toLocaleString('zh-CN', { hour12: false })} · {summary(t)}
          </option>
        ))}
      </select>
      <div className="task-main">
        <div className="task-title">
          <strong role="status">{summary(task)}</strong>
          <b>
            {task.processed} / {task.total} · {percent(task)}%
          </b>
        </div>
        <Progress task={task} />
        <div className="task-counts">
          <CheckCircle2 size={14} />
          成功 {task.done}
          <CircleAlert size={14} />
          失败 {task.failed} · 跳过 {task.skipped || 0}
          <span>{task.remote ? '含远端' : '仅本地'}</span>
        </div>
        <div className="task-now">
          {current && (
            <strong>
              {current.label} · {current.name}
            </strong>
          )}
          <p>
            <FolderGit2 size={14} />
            {current?.cwd || task.repo}
          </p>
          {current?.worktree && <code>工作树 · {current.worktree}</code>}
          {task.ended && !task.interrupted && (
            <strong>
              {task.failed || task.skipped ? '展开失败或跳过项查看原因，重新扫描后再操作。' : '所选项目均已处理。'}
            </strong>
          )}
          {current?.command && (
            <pre>
              <Terminal size={13} /> {current.command}
            </pre>
          )}
          {task.interrupted && <p>上次执行中断，未自动重试。请重新扫描确认实际状态。</p>}
        </div>
        {(error || warning) && <p role="alert">{error || warning}</p>}
        <h3>执行记录</h3>
        {detail?.id === task.id &&
          detail.items.map((item, i) => (
            <TaskItem
              id={task.id}
              index={i}
              item={current && i === task.processed ? { ...item, status: 'running', steps: [] } : item}
              key={task.id + i}
            />
          ))}
      </div>
    </aside>
  )
}

import { Button, Input } from './hd/controls'
import type { Repository, ReviewPlan } from '../v2/api/client'
import React, { useEffect, useMemo, useRef, useState } from 'react'
import { api, ipcMessage } from './api.ts'
import './multi-cleanup.css'

export function MultiCleanup({
  repos,
  current,
  onClose,
  onStart,
}: {
  repos: Repository[]
  current: string
  onClose: () => void
  onStart: (id: string) => void
}) {
  const [projects, setProjects] = useState<string[]>(current ? [current] : [])
  const [root, setRoot] = useState(''),
    [depth, setDepth] = useState('3'),
    [keeps, setKeeps] = useState<string[]>([])
  const [scope, setScope] = useState('local'),
    [prs, setPrs] = useState(true)
  const [plan, setPlan] = useState<ReviewPlan | null>(null),
    [selected, setSelected] = useState<string[]>([]),
    [remotes, setRemotes] = useState<string[]>([])
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('')
  const close = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    const previous = document.activeElement
    close.current?.focus()
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', key)
    return () => {
      window.removeEventListener('keydown', key)
      if (previous instanceof HTMLElement) previous.focus()
    }
  }, [])
  const remoteNames = useMemo(
    () => [
      ...new Set(
        (plan?.candidates || [])
          .filter((c) => selected.includes(c.id))
          .flatMap((c) => c.steps.filter((s) => s.kind === 'remote').map((s) => s.remote)),
      ),
    ],
    [plan, selected],
  )
  const chosen = (plan?.candidates || []).filter((c) => selected.includes(c.id))
  function reset() {
    setPlan(null)
    setSelected([])
    setRemotes([])
    setKeeps([])
    setError('')
  }
  async function scan(nextKeeps = keeps) {
    setBusy(true)
    setError('')
    setSelected([])
    setRemotes([])
    try {
      const options = {
        roots: root.trim() ? [root.trim()] : [],
        depth: Number(depth),
        prs,
        ...(nextKeeps.length && { keep: nextKeeps }),
      }
      setPlan(await api.cleanupPlan(projects, options, scope))
    } catch (e) {
      setError(ipcMessage(e))
    } finally {
      setBusy(false)
    }
  }
  async function execute() {
    if (!plan) return
    setBusy(true)
    setError('')
    try {
      const result = await api.cleanupExecute(plan, { ids: selected, scope, remotes, background: true })
      onStart(result.taskId)
      onClose()
    } catch (e) {
      setError(ipcMessage(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="multi-cleanup-backdrop">
      <section className="multi-cleanup" role="dialog" aria-modal="true" aria-label="跨仓库清理审查">
        <header>
          <div>
            <h2>跨仓库清理审查</h2>
            <p>先只读扫描；仅明确选择且通过复核的项目会执行。</p>
          </div>
          <Button variant="outline" size="sm" ref={close} type="button" className="secondary" onClick={onClose}>
            关闭
          </Button>
        </header>
        <div className="multi-cleanup-body">
          <fieldset disabled={busy}>
            <legend>选择项目</legend>
            <div className="multi-projects">
              {repos.map((repo) => (
                <label key={repo.path}>
                  <input
                    type="checkbox"
                    checked={projects.includes(repo.path)}
                    onChange={(e) => {
                      setProjects(
                        e.target.checked ? [...projects, repo.path] : projects.filter((p) => p !== repo.path),
                      )
                      reset()
                    }}
                  />
                  <span>{repo.path}</span>
                </label>
              ))}
            </div>
            {!repos.length && <p>没有已添加的仓库，可在下方指定发现目录。</p>}
            <label>
              发现目录（可选）
              <Input
                value={root}
                placeholder="绝对目录路径"
                onChange={(e) => {
                  setRoot(e.target.value)
                  reset()
                }}
              />
            </label>
            <label>
              搜索深度{' '}
              <Input
                type="number"
                min="0"
                max="8"
                value={depth}
                onChange={(e) => {
                  setDepth(e.target.value)
                  reset()
                }}
              />
            </label>
            <label>
              范围{' '}
              <select
                value={scope}
                onChange={(e) => {
                  setScope(e.target.value)
                  reset()
                }}
              >
                <option value="local">仅本地</option>
                <option value="remote">仅远端</option>
                <option value="both">本地和远端</option>
              </select>
            </label>
            <label>
              <input
                type="checkbox"
                checked={prs}
                onChange={(e) => {
                  setPrs(e.target.checked)
                  reset()
                }}
              />
              核实未完成的 PR / 合并请求
            </label>
            <Button
              variant="default"
              size="sm"
              className="primary"
              disabled={!projects.length && !root.trim()}
              onClick={() => scan()}
            >
              生成只读计划
            </Button>
          </fieldset>
          {busy && <p role="status">正在检查仓库和远端…</p>}
          {error && (
            <p className="error" role="alert">
              {error}
            </p>
          )}
          {plan && (
            <>
              {plan.warnings?.map((warning) => (
                <p className="error" role="alert" key={warning}>
                  {warning}
                </p>
              ))}
              {(plan.discovery.truncated ||
                plan.discovery.errors.length > 0 ||
                plan.discovery.skipped?.length > 0) && (
                <p className="error" role="alert">
                  发现范围不完整：{plan.discovery.truncated ? '目录数量达到上限。' : ''}
                  {plan.discovery.errors.map((e) => e.path + ' · ' + e.reason).join('；')}
                  {plan.discovery.skipped?.map((p) => p + ' · 已排除').join('；')}
                </p>
              )}
              {!!plan.independentClones.length && (
                <section className="multi-clones">
                  <h3>多个独立克隆</h3>
                  <p>仅用于比对，不会自动迁移或删除。未能证明已保留的文件、引用、stash、hooks 和配置均须保留。</p>
                  {plan.independentClones.map((group) => (
                    <div key={group.remote}>
                      <strong>{group.remote}</strong>
                      <p>{group.reason}</p>
                      <label>
                        选择保留路径{' '}
                        <select
                          value={keeps.find((p) => group.paths.includes(p)) || ''}
                          onChange={(e) => {
                            const next = [
                              ...keeps.filter((p) => !group.paths.includes(p)),
                              ...(e.target.value ? [e.target.value] : []),
                            ]
                            setKeeps(next)
                            scan(next)
                          }}
                        >
                          <option value="">按建议比较</option>
                          {group.comparisons
                            .filter((c) => c.checkoutType === 'independent-clone')
                            .map((c) => (
                              <option key={c.path} value={c.path}>
                                {c.path}
                              </option>
                            ))}
                        </select>
                      </label>
                      {group.comparisons.map((c) => (
                        <details key={c.path}>
                          <summary>
                            {c.checkoutType === 'linked-worktree' ? '关联工作树' : '独立克隆'} · {c.path} ·
                            不同引用 {c.changedRefs.length} · stash {c.stash?.count ?? '未知'} · hooks{' '}
                            {c.hooks?.status === 'known' ? c.hooks.files.length : '未知'} · 工作树{' '}
                            {c.worktreeCount}
                          </summary>
                          {c.worktrees.map((w) => (
                            <p key={w.path}>
                              {w.path} · 修改 {w.modified ?? '未知'} · 未跟踪 {w.untracked ?? '未知'} · 忽略{' '}
                              {w.ignored ?? '未知'} · 活动状态 {w.activity === 'unknown' ? '未知' : w.activity}
                            </p>
                          ))}
                          <p>不同引用：{c.changedRefs.map((r) => r.ref + ' ' + r.oid).join('；') || '无'}</p>
                          <p>
                            hooks：{c.hooks?.status === 'known' ? c.hooks.files.join('、') || '无' : '未知'}
                            {c.hooks?.customPath ? ' · 自定义路径' : ''}；配置键：
                            {c.config?.status === 'known' ? c.config.keys.join('、') : '未知'}（未比较值）
                          </p>
                        </details>
                      ))}
                    </div>
                  ))}
                </section>
              )}
              {plan.projects.map((project) => (
                <section className="multi-repo" key={project.path}>
                  <h3>{project.path}</h3>
                  <p>
                    {project.status === 'known' ? '已核验' : '未知 / 已阻止'} · 默认分支{' '}
                    {project.defaultBranch || '未知'} · 基准 <code>{project.baseOid || '未知'}</code>
                  </p>
                  <p>
                    本地主线 <code>{project.localDefault?.oid || '不存在或未知'}</code>
                    {Number.isSafeInteger(project.localDefault?.behind)
                      ? ' · 落后 ' + project.localDefault.behind + ' · 领先 ' + project.localDefault.ahead
                      : ''}
                    ；远端跟踪引用 <code>{project.trackingDefault?.oid || '不存在或未知'}</code>
                  </p>
                  {project.error && (
                    <p className="error">
                      {typeof project.error === 'string' ? project.error : String(project.error)}
                    </p>
                  )}
                  {project.remoteChecks?.map((remote) => (
                    <p key={remote.remote}>
                      {remote.remote} · {remote.ok ? '已核验 ' + remote.defaultBranch : '未知 · ' + remote.message}{' '}
                      · {new Date(remote.at).toLocaleString()}
                    </p>
                  ))}
                  <p>
                    合并请求：
                    {{ known: '已核实', unknown: '未知', not_requested: '未检查', not_applicable: '不适用' }[
                      project.pullRequests?.status
                    ] || '未知'}
                  </p>
                  {project.pullRequests?.checks
                    ?.filter((check) => check.status === 'unknown')
                    .map((check) => (
                      <p className="multi-blocked" key={check.remote}>
                        {check.remote} · {check.reason}
                      </p>
                    ))}
                  {project.pullRequests?.items?.map((pr) => (
                    <p key={pr.id}>
                      未完成 #{pr.id} · {pr.source} → {pr.target}
                    </p>
                  ))}
                  <details>
                    <summary>逐项查看工作树（{project.worktrees?.length || 0}）</summary>
                    {project.worktrees?.map((tree) => (
                      <div key={tree.path} className="multi-worktree">
                        <strong>
                          {tree.main ? '主工作树' : '关联工作树'} · {tree.path}
                        </strong>
                        <p>
                          分支 {tree.branch || '分离 HEAD'} · HEAD <code>{tree.oid || '未知'}</code> · 合并状态{' '}
                          {{ merged: '已合入默认分支', unmerged: '未合入', unknown: '未知' }[tree.merge] || '未知'}{' '}
                          · {tree.locked ? '已锁定' : '未锁定'}
                          {tree.lockReason ? ' · ' + tree.lockReason : ''}
                        </p>
                        <p>
                          修改 {tree.modified ?? '未知'} · 未跟踪 {tree.untracked ?? '未知'} · 忽略{' '}
                          {tree.ignored ?? '未知'} · 活动状态未知，继续保留
                        </p>
                        {Object.entries(tree.files || {}).map(
                          ([kind, files]) =>
                            files.length > 0 && (
                              <p key={kind}>
                                {{ modified: '修改', untracked: '未跟踪', ignored: '忽略' }[kind]}：
                                {files
                                  .map(
                                    (file) =>
                                      (file.from ? file.from + ' → ' : '') +
                                      file.path +
                                      (file.kind === 'common-cache'
                                        ? '（常见缓存，仍需确认）'
                                        : file.kind === 'unidentified'
                                          ? '（未识别，保留）'
                                          : ''),
                                  )
                                  .join('；')}
                              </p>
                            ),
                        )}
                        {tree.truncated && <p>文件列表已截断，不能据此认定内容已保留。</p>}
                        <small>
                          {tree.activityEvidence?.scope} · 检查时间 {tree.activityEvidence?.checkedAt || '未知'}
                        </small>
                        {tree.activityEvidence?.sources
                          ?.filter((source) => source.source === 'codex-index')
                          .map((source) => (
                            <p key={source.source}>
                              Codex 会话：
                              {source.status === 'known'
                                ? source.sessions
                                    .map(
                                      (session) =>
                                        session.id +
                                        ' · ' +
                                        (session.updatedAt
                                          ? new Date(session.updatedAt).toLocaleString()
                                          : '时间未知') +
                                        (session.archived ? ' · 已归档' : ''),
                                    )
                                    .join('；') || '未发现匹配记录'
                                : source.reason || '未知'}
                              {source.truncated ? ' · 已截断' : ''}
                            </p>
                          ))}
                      </div>
                    ))}
                  </details>
                  {plan.candidates
                    .filter((c) => c.project === project.path)
                    .map((candidate) => (
                      <label className="multi-candidate" key={candidate.id}>
                        <input
                          type="checkbox"
                          disabled={busy || !!candidate.blockers.length}
                          checked={selected.includes(candidate.id)}
                          onChange={(e) => {
                            setSelected(
                              e.target.checked
                                ? [...selected, candidate.id]
                                : selected.filter((id) => id !== candidate.id),
                            )
                            setRemotes([])
                          }}
                        />
                        <span>
                          <strong>{candidate.name}</strong>
                          <small>{candidate.recommendation || '未确认'}</small>
                          <small>
                            引用 {candidate.referenceOid || '未知'} · 基准 {candidate.baseOid || '未知'}
                          </small>
                          {candidate.local?.upstream && (
                            <small>
                              上游 {candidate.local.upstream.remote}/
                              {candidate.local.upstream.ref?.replace(/^refs\/heads\//, '')} ·{' '}
                              {{ present: '存在', missing: '已删除', unknown: '未知' }[
                                candidate.local.upstream.status
                              ] || '未知'}
                            </small>
                          )}
                          {candidate.local?.deletion && (
                            <small>
                              Git 安全删除基准：
                              {candidate.local.deletion.source === 'upstream' ? '上游' : '工作树 HEAD'} ·{' '}
                              {candidate.local.deletion.oid || '未知'} · {candidate.local.deletion.reason}
                            </small>
                          )}
                          {candidate.riskDetails?.map((risk) => (
                            <span key={risk.code}>
                              <small>
                                领先上游 {risk.count} 个提交 ·{' '}
                                {{
                                  contained: '已全部包含在默认分支',
                                  unmerged: '存在未合入提交',
                                  unknown: '无法确认',
                                }[risk.status] || risk.status}
                              </small>
                              {risk.commits?.map((commit) => (
                                <code key={commit.oid}>
                                  {commit.oid.slice(0, 12)} · {commit.subject} ·{' '}
                                  {commit.includedInDefault ? '已包含' : '未包含'}
                                </code>
                              ))}
                              {risk.truncated && <small>提交列表已截断。</small>}
                            </span>
                          ))}
                          {candidate.worktree && <code>{candidate.worktree}</code>}
                          {candidate.occupiedElsewhere?.map((w) => (
                            <code key={w.project + w.path}>其他检出占用 · {w.path} · 活动状态未知</code>
                          ))}
                          <small>
                            步骤：
                            {candidate.steps
                              .map((s) =>
                                s.kind === 'worktree'
                                  ? '工作树'
                                  : s.kind === 'local'
                                    ? '本地分支'
                                    : '远端 ' + s.remote,
                              )
                              .join(' → ') || '无'}
                          </small>
                          {!!candidate.blockers.length && (
                            <small className="multi-blocked">保留：{candidate.blockers.join('；')}</small>
                          )}
                          {!!candidate.risk?.length && <small>{candidate.risk.join('；')}</small>}
                        </span>
                      </label>
                    ))}
                </section>
              ))}
            </>
          )}
        </div>
        {plan && (
          <footer>
            {scope !== 'local' && (
              <div>
                <strong>单独选择远端：</strong>
                {remoteNames.map((name) => (
                  <label key={name}>
                    <input
                      type="checkbox"
                      checked={remotes.includes(name)}
                      onChange={(e) =>
                        setRemotes(e.target.checked ? [...remotes, name] : remotes.filter((x) => x !== name))
                      }
                    />
                    {name}
                  </label>
                ))}
                <p>本地步骤先执行；远端被拒绝时，已完成的本地步骤不会自动撤销。</p>
              </div>
            )}
            <Button
              variant="default"
              size="sm"
              className="primary"
              disabled={busy || !chosen.length || (remoteNames.length > 0 && !remotes.length)}
              onClick={execute}
            >
              确认所选 {chosen.length} 项
            </Button>
          </footer>
        )}
      </section>
    </div>
  )
}

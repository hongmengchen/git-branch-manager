import { Button } from './hd/controls'
import type { ReviewGroup } from '../v2/api/client'
import React, { useEffect, useRef, useState } from 'react'
import { ExternalLink, RefreshCw } from 'lucide-react'
import { api, ipcMessage } from './api.ts'

const labels: Record<string, string> = { open: '进行中', merged: '已合并', closed: '已关闭' }
export function ReviewRequests({ folder }: { folder: string }) {
  const [groups, setGroups] = useState<ReviewGroup[] | null>(null),
    [loading, setLoading] = useState(false),
    [error, setError] = useState(''),
    [filter, setFilter] = useState('open')
  const generation = useRef(0)
  function refresh() {
    const n = ++generation.current
    setLoading(true)
    setError('')
    api
      .reviewRequests(folder)
      .then((rows) => {
        if (n === generation.current) setGroups(rows)
      })
      .catch((e) => {
        if (n === generation.current) setError(ipcMessage(e))
      })
      .finally(() => {
        if (n === generation.current) setLoading(false)
      })
  }
  useEffect(() => {
    setGroups(null)
    refresh()
    return () => {
      generation.current++
    }
  }, [folder])
  const count =
    groups?.reduce((n, g) => n + g.items.filter((x) => filter === 'all' || x.state === filter).length, 0) || 0
  return (
    <section className="panel request-panel">
      <div className="section-top">
        <div>
          <h2>合并请求</h2>
          <p>查看各远程仓库的 GitHub PR 和 GitLab MR</p>
        </div>
        <Button
          variant="outline"
          size="sm"
          className="secondary request-refresh"
          onClick={refresh}
          disabled={loading}
        >
          <RefreshCw size={14} /> {loading ? '正在更新…' : '刷新'}
        </Button>
      </div>
      <div className="request-toolbar">
        <label htmlFor="request-state">状态</label>
        <select id="request-state" value={filter} onChange={(e) => setFilter(e.target.value)}>
          <option value="open">进行中</option>
          <option value="merged">已合并</option>
          <option value="closed">已关闭</option>
          <option value="all">全部</option>
        </select>
        <span>{groups ? `${count} 条` : '正在读取…'}</span>
      </div>
      {error && (
        <p className="request-error" role="alert">
          {error}
        </p>
      )}
      {!groups && loading && (
        <p className="branch-message" role="status">
          正在读取远程合并请求…
        </p>
      )}
      {groups?.length === 0 && <p className="branch-message">此仓库没有配置远程地址。</p>}
      {groups?.map((group) => {
        const rows = group.items.filter((x) => filter === 'all' || x.state === filter)
        return (
          <section className="request-group" key={group.name}>
            <div className="request-group-title">
              <strong>{group.name}</strong>
              {group.host && (
                <span title={`${group.host}/${group.project}`}>
                  {group.provider === 'github' ? 'GitHub' : 'GitLab'} · {group.host}/{group.project}
                </span>
              )}
              <small>{rows.length} 条</small>
            </div>
            {group.error ? (
              <p className="request-error" role="status">
                {group.error}
              </p>
            ) : rows.length ? (
              rows.map((row) => (
                <article className="request-row" key={row.id}>
                  <span className={'request-state ' + row.state}>
                    {labels[row.state] || row.state}
                    {row.draft ? ' · 草稿' : ''}
                  </span>
                  <div className="request-body">
                    <button
                      className="request-link"
                      onClick={() =>
                        api.openReviewRequest(folder, group.name, row.id).catch((e) => setError(ipcMessage(e)))
                      }
                      title="在浏览器打开"
                    >
                      {row.title} <ExternalLink size={13} />
                    </button>
                    <p>
                      #{row.id} · {row.author || '未知作者'} ·{' '}
                      <span title={`${row.source} → ${row.target}`}>
                        {row.source} → {row.target}
                      </span>
                      {row.updatedAt && ` · 更新于 ${new Date(row.updatedAt).toLocaleString()}`}
                    </p>
                  </div>
                </article>
              ))
            ) : (
              <p className="branch-message">此远程暂无符合条件的合并请求。</p>
            )}
          </section>
        )
      })}
    </section>
  )
}

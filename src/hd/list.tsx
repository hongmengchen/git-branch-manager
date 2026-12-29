import { Fragment, useCallback, useMemo, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { defaultRangeExtractor, useVirtualizer } from '@tanstack/react-virtual'
import { ArrowUp } from 'lucide-react'
import { Button } from './controls'
import { readingOrder } from './reading'

type Props<T, Row = T> = {
  rows: readonly T[]
  rowKey: (row: T) => string
  children: (row: Row) => ReactNode
  scrollParent: string
  estimate: number
  selected?: string
  threshold?: number
  reveal?: ReadonlySet<string>
}

// Reset with a React key when the user changes the data scope. Keep the
// scroll owner outside the virtualizer, including pinned rows and filters.
export function ReadingList<T>(props: Props<T>) {
  return (
    <ProjectedReadingList
      {...props}
      visibleKey={props.rowKey}
      project={(ordered) => ({ rows: ordered, selected: props.selected })}
    />
  )
}

// Apply the snapshot to the source entities before deriving headers, limits
// and expanded rows. Local disclosure changes must take effect immediately.
export function ProjectedReadingList<T, Row>({
  rows: latest,
  rowKey,
  children,
  scrollParent,
  estimate,
  selected: requested,
  reveal,
  threshold = 80,
  project,
  visibleKey,
}: Props<T, Row> & {
  project: (ordered: readonly T[]) => { rows: readonly Row[]; selected?: string }
  visibleKey: (row: Row) => string
}) {
  const box = useRef<HTMLDivElement>(null)
  const parent = () => box.current?.closest<HTMLElement>(scrollParent) ?? null
  const [snapshot, hold] = useState<readonly string[]>()
  const [focused, focus] = useState<string>()
  const [margin, setMargin] = useState(0)
  const { rows: ordered, pending } = useMemo(
    () => readingOrder(latest, snapshot, rowKey, reveal),
    [latest, snapshot, rowKey, reveal],
  )
  const { rows, selected } = useMemo(() => project(ordered), [project, ordered])
  const getItemKey = useCallback((index: number) => visibleKey(rows[index]), [visibleKey, rows])
  const canWindow = rows.length > threshold
  const focusedIndex = focused ? rows.findIndex((row) => visibleKey(row) === focused) : -1
  const selectedIndex = useMemo(
    () => (selected ? rows.findIndex((row) => visibleKey(row) === selected) : -1),
    [selected, rows, visibleKey],
  )
  const list = useVirtualizer({
    count: rows.length,
    getScrollElement: parent,
    estimateSize: () => estimate,
    getItemKey,
    enabled: canWindow,
    scrollMargin: margin,
    overscan: 7,
    rangeExtractor(range) {
      const indices = defaultRangeExtractor(range)
      if (focusedIndex >= 0 && !indices.includes(focusedIndex)) indices.push(focusedIndex)
      return indices.sort((a, b) => a - b)
    },
  })
  useLayoutEffect(() => {
    const node = box.current
    const scroller = parent()
    if (!scroller || !node) return
    function measure() {
      setMargin(
        Math.round(
          node!.getBoundingClientRect().top - scroller!.getBoundingClientRect().top + scroller!.scrollTop,
        ),
      )
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(scroller)
    if (node.parentElement) observer.observe(node.parentElement)
    return () => observer.disconnect()
  }, [scrollParent, canWindow, pending > 0])
  useLayoutEffect(() => {
    const scroller = parent()
    if (!scroller) return
    function update() {
      if (!scroller || !latest.length) return
      if (scroller.scrollTop > 8 || focused || requested) {
        if (!snapshot) hold(latest.map(rowKey))
      } else if (!pending && snapshot) hold(undefined)
    }
    update()
    scroller.addEventListener('scroll', update, { passive: true })
    return () => scroller.removeEventListener('scroll', update)
  }, [scrollParent, latest, snapshot, focused, requested, pending, rowKey])
  const lastSelection = useRef<string | undefined>(undefined)
  useLayoutEffect(() => {
    if (snapshot) {
      const ids = ordered.map(rowKey)
      const includeSelected =
        requested && !ids.includes(requested) && latest.some((row) => rowKey(row) === requested)
      if (includeSelected) ids.push(requested)
      // Remember earlier manual pages and forget removed keys on every refresh.
      if (ids.length !== snapshot.length || ids.some((key, i) => snapshot[i] !== key)) {
        hold(ids)
        return
      }
    }
    if (selected && selectedIndex >= 0 && canWindow && selected !== lastSelection.current) {
      list.scrollToIndex(selectedIndex, { align: 'auto' })
    }
    if (!selected || selectedIndex >= 0) lastSelection.current = selected
  }, [selected, requested, selectedIndex, canWindow, list, snapshot, rowKey, latest, ordered])

  const applying = useRef(false)
  useLayoutEffect(() => {
    if (!applying.current || snapshot) return
    applying.current = false
    // Tell the virtualizer about this deliberate jump after the new rows
    // commit. A raw DOM scroll can be undone by its size compensation.
    if (canWindow) list.scrollToOffset(0, { align: 'start' })
    else parent()?.scrollTo({ top: 0 })
  }, [snapshot, canWindow, list])
  function apply() {
    applying.current = true
    hold(undefined)
  }
  return (
    <>
      {pending > 0 && (
        <div className="hd-updates" role="status">
          <Button variant="secondary" size="sm" onClick={apply}>
            <ArrowUp aria-hidden="true" />有 {pending} 条更新
          </Button>
        </div>
      )}
      <div
        ref={box}
        data-hd-list={canWindow ? 'virtual' : 'plain'}
        style={
          canWindow ? { position: 'relative', height: list.getTotalSize(), overflowAnchor: 'none' } : undefined
        }
        onFocus={(event) => {
          const item = event.target.closest<HTMLElement>('[data-index]')
          const index = Number(item?.dataset.index)
          focus(rows[index] ? visibleKey(rows[index]) : '__list__')
        }}
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget)) focus(undefined)
        }}
      >
        {canWindow
          ? list.getVirtualItems().map((item) => (
              <div
                key={item.key}
                ref={list.measureElement}
                data-index={item.index}
                style={{
                  position: 'absolute',
                  width: '100%',
                  top: 0,
                  left: 0,
                  transform: 'translateY(' + (item.start - margin) + 'px)',
                }}
              >
                {children(rows[item.index])}
              </div>
            ))
          : rows.map((row) => <Fragment key={visibleKey(row)}>{children(row)}</Fragment>)}
      </div>
    </>
  )
}

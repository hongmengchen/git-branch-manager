import { QueryClient, type QueryKey } from '@tanstack/react-query'

// Only for local, idempotent reads. Never cache secrets, logs, or commands.
const client = new QueryClient({
  defaultOptions: {
    queries: {
      networkMode: 'always',
      retry: false,
      staleTime: 0,
      gcTime: 30_000,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
    },
  },
})

export function readOnce<T>(key: QueryKey, read: () => Promise<T>): Promise<T> {
  return client.fetchQuery({ queryKey: key, queryFn: () => read() })
}

type Visibility = { on?: (event: 'visibility', fn: (visible: boolean) => void) => (() => void) | undefined }
// CSS-hidden frames still share the visibility state of the host document.
export function onPageVisibility(
  receive: (visible: boolean) => void,
  host: Visibility | undefined = (window as Window & { desk?: Visibility }).desk,
) {
  let active = true
  let last: boolean | undefined
  const changed = () => {
    const visible = active && !document.hidden
    if (visible !== last) {
      last = visible
      receive(visible)
    }
  }
  const off = host?.on?.('visibility', (visible) => {
    active = visible !== false
    changed()
  })
  document.addEventListener('visibilitychange', changed)
  changed()
  return () => {
    off?.()
    document.removeEventListener('visibilitychange', changed)
  }
}

type Options<T> = {
  key: QueryKey
  interval: number
  read: () => Promise<T>
  result: (value: T) => void
  error: (reason: unknown) => void
  busy?: (pending: boolean) => void
  enabled?: () => boolean
  initial?: boolean
  host?: Visibility
}

// Work is scheduled from completion. Hiding a frame stops new page reads
// without aborting other observers, terminal sessions or background workers.
export function watchRead<T>(options: Options<T>) {
  let hostVisible = true
  let stopped = false
  let paused = false
  let started = false
  let busy: Promise<void> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let due = options.initial === false ? Date.now() + options.interval : 0
  const visible = () => hostVisible && !document.hidden && !stopped && !paused
  function schedule() {
    clearTimeout(timer)
    if (started && visible() && !busy) timer = setTimeout(tick, Math.max(0, due - Date.now()))
  }
  function tick() {
    if (!visible()) return
    if (options.enabled && !options.enabled()) {
      due = Date.now() + Math.min(options.interval, 2000)
      schedule()
      return
    }
    void refresh()
  }
  function refresh() {
    if (stopped) return Promise.resolve()
    if (busy) return busy
    clearTimeout(timer)
    options.busy?.(true)
    busy = readOnce(options.key, options.read)
      .then((value) => {
        if (!stopped) options.result(value)
      })
      .catch((reason) => {
        if (!stopped) options.error(reason)
      })
      .finally(() => {
        busy = undefined
        if (stopped) return
        due = Date.now() + options.interval
        options.busy?.(false)
        schedule()
      })
    return busy
  }
  const off = onPageVisibility((visible) => {
    hostVisible = visible
    schedule()
  }, options.host)
  window.addEventListener('focus', schedule)
  started = true
  schedule()
  return {
    refresh,
    settled: () => busy ?? Promise.resolve(),
    pause(value: boolean) {
      paused = value
      schedule()
    },
    stop() {
      stopped = true
      clearTimeout(timer)
      off()
      window.removeEventListener('focus', schedule)
    },
  }
}

import { unavailableTaskPanelData } from '../task-center/panel.js'
import type { TaskPanelData, TaskPanelSource, TaskPanelViewContext } from '../task-center/panel.js'
import type { DevworkRemoteNamespace } from '../task-center/remote.js'
import type { IntegrationRef, TaskArtifact } from '../task-center/types.js'

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'Remote task request failed'
}

/**
 * Client-side `TaskPanelSource` backed by the official `devwork/*` Typert Remote namespace.
 *
 * Keeps a shared snapshot and live `follow` stream across Session-scoped views,
 * gracefully degrading to `{ kind: 'unavailable' }` when no Remote carrier is attached.
 */
export class RemoteTaskPanelSource implements TaskPanelSource {
  private remote: DevworkRemoteNamespace | undefined
  private snapshot: TaskPanelData = unavailableTaskPanelData
  private readonly listeners = new Set<() => void>()
  private streamControl: AbortController | undefined
  private streamGeneration = 0
  private disposed = false

  readonly actions: TaskPanelSource['actions'] = {
    create: async (view, input) => {
      const remote = this.requireRemote()
      const sessionId = view.sessionId
      if (sessionId === undefined || sessionId.trim().length === 0) {
        throw new Error('Create requires a selected Session')
      }
      const result = await remote.create(input === undefined ? { sessionId } : { sessionId, input })
      if (!result.ok) throw result.error
      this.setSnapshot(result.value)
    },
    open: async (taskId, sessionId, view) => {
      const result = await this.requireRemote().open({ taskId, sessionId, view })
      if (!result.ok) throw result.error
    },
    continue: async (taskId, sessionId, view) => {
      const result = await this.requireRemote().continue({ taskId, sessionId, view })
      if (!result.ok) throw result.error
      this.setSnapshot(result.value)
    },
    view: async (target, view) => {
      const result = await this.requireRemote().view({ target, view })
      if (!result.ok) throw result.error
    },
    authorize: async (integrationId, view) => {
      const result = await this.requireRemote().authorize({ integrationId, view })
      if (!result.ok) throw result.error
    },
  }

  get isAttached(): boolean {
    return this.remote !== undefined && !this.disposed
  }

  attach(remote: DevworkRemoteNamespace): void {
    if (this.disposed) return
    this.stopStream()
    this.remote = remote
    this.setSnapshot({ kind: 'loading' })
    if (this.listeners.size > 0) this.startStream()
    else void this.fetchSnapshot()
  }

  detach(message = 'Task source unloaded.'): void {
    this.stopStream()
    this.remote = undefined
    this.setSnapshot({ kind: 'unavailable', message })
  }

  refresh(): void {
    if (!this.isAttached) return
    if (this.listeners.size > 0) this.startStream()
    else void this.fetchSnapshot()
  }

  forSession(sessionId: string): TaskPanelSource {
    const mergeView = (view: TaskPanelViewContext): TaskPanelViewContext =>
      view.sessionId === undefined ? { sessionId } : view
    const scoped: TaskPanelSource = {
      forSession: nextSessionId => this.forSession(nextSessionId),
      getSnapshot: view => this.getSnapshot(mergeView(view)),
      subscribe: (view, listener) => this.subscribe(mergeView(view), listener),
      actions: {
        create: (view, input) => this.actions.create?.(mergeView(view), input),
        open: (taskId, activeSessionId, view) => this.actions.open?.(taskId, activeSessionId, mergeView(view)),
        continue: (taskId, activeSessionId, view) => this.actions.continue?.(taskId, activeSessionId, mergeView(view)),
        view: (target: TaskArtifact | IntegrationRef, view) => this.actions.view?.(target, mergeView(view)),
        authorize: (integrationId, view) => this.actions.authorize?.(integrationId, mergeView(view)),
      },
    }
    return scoped
  }

  getSnapshot(view: TaskPanelViewContext): TaskPanelData {
    if (this.disposed || this.remote === undefined) return this.snapshot
    const selectedSessionId = view.sessionId
    if (this.snapshot.kind !== 'ready' || selectedSessionId === undefined) return this.snapshot
    const sessions = this.snapshot.projection.sessions
    const matches = (session: { readonly id: string; readonly externalSessionId: string | null }) =>
      session.id === selectedSessionId || session.externalSessionId === selectedSessionId
    if (sessions.length > 0 && !sessions.some(matches)) {
      return {
        kind: 'ready',
        projection: { ...this.snapshot.projection, tasks: [], sessions: [], attempts: [], artifacts: [], integrations: [], leases: [] },
      }
    }
    return this.snapshot
  }

  subscribe(_view: TaskPanelViewContext, listener: () => void): () => void {
    if (this.disposed) return () => {}
    this.listeners.add(listener)
    if (this.listeners.size === 1 && this.remote !== undefined && this.streamControl === undefined) {
      this.startStream()
    }
    return () => {
      this.listeners.delete(listener)
      if (this.listeners.size === 0) this.stopStream()
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.stopStream()
    this.remote = undefined
    this.snapshot = { kind: 'unavailable', message: 'Task source unloaded.' }
    this.listeners.clear()
  }

  private requireRemote(): DevworkRemoteNamespace {
    if (this.disposed || this.remote === undefined) {
      throw new Error('Task source unavailable; Host transport is not connected.')
    }
    return this.remote
  }

  private setSnapshot(next: TaskPanelData): void {
    this.snapshot = next
    for (const listener of [...this.listeners]) {
      try { listener() } catch { /* Listener errors must not break Remote sync. */ }
    }
  }

  private stopStream(): void {
    this.streamGeneration += 1
    this.streamControl?.abort()
    this.streamControl = undefined
  }

  private isStale(generation: number, signal?: AbortSignal): boolean {
    return this.disposed || generation !== this.streamGeneration || Boolean(signal?.aborted)
  }

  private async fetchSnapshot(): Promise<void> {
    const remote = this.remote
    if (remote === undefined || this.disposed) return
    const generation = this.streamGeneration
    try {
      const result = await remote.snapshot(undefined)
      if (this.isStale(generation)) return
      if (result.ok) this.setSnapshot(result.value)
      else this.setSnapshot({ kind: 'error', message: errorMessage(result.error) })
    } catch (error) {
      if (this.isStale(generation)) return
      this.setSnapshot({ kind: 'error', message: errorMessage(error) })
    }
  }

  private startStream(): void {
    const remote = this.remote
    if (remote === undefined || this.disposed) return
    this.stopStream()
    const control = new AbortController()
    const generation = this.streamGeneration
    this.streamControl = control
    void (async () => {
      try {
        const stream = remote.follow(undefined, control.signal)
        try {
          for await (const frame of stream) {
            if (this.isStale(generation, control.signal)) return
            this.setSnapshot(frame)
          }
        } finally {
          try { stream.dispose() } catch { /* Best-effort stream cleanup. */ }
        }
      } catch (error) {
        if (this.isStale(generation, control.signal)) return
        // Fall back to unary snapshot when streaming transport is unavailable.
        const fallback = await remote.snapshot(undefined, control.signal).catch(() => undefined)
        if (this.isStale(generation, control.signal)) return
        if (fallback?.ok) this.setSnapshot(fallback.value)
        else this.setSnapshot({ kind: 'error', message: errorMessage(fallback ? fallback.error : error) })
      } finally {
        if (this.streamControl === control) this.streamControl = undefined
      }
    })()
  }
}

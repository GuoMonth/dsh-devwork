import { isAbsolute, resolve } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import { Remote, bindTypertRemote } from '@deepseek-ai/dsh-typert-protocol'
import type { TypertGatewayBinding } from '@deepseek-ai/dsh-typert-protocol'
import { TaskDeliveryService, authorizeMerge } from './delivery.js'
import type { CleanupAdapter, CleanupReceipt, CleanupRequest, MergeAuthorization, MergeAuthorizationInput } from './delivery.js'
import { TaskExecutionEngine } from './execution.js'
import type { AgentProvider, SessionProvider, TaskDefinitionProvider } from './execution.js'
import { FileTaskLogStore } from './file-store.js'
import { parseTaskDefinition } from './intake.js'
import type { TaskDefinition } from './intake.js'
import type { TaskPanelData, TaskPanelSource, TaskPanelViewContext } from './panel.js'
import { DEVWORK_REMOTE_NAMESPACE } from './remote.js'
import type {
  DevworkRemoteAck,
  DevworkRemoteAuthorizeRequest,
  DevworkRemoteCreateRequest,
  DevworkRemoteTaskActionRequest,
  DevworkRemoteViewRequest,
} from './remote.js'
import { TaskDomainError } from './types.js'
import type { IntegrationRef, TaskArtifact, TaskProjection } from './types.js'
import { TaskRepository } from './store.js'
import type { DeliveryProvider } from './providers/types.js'

/** Explicit providers required to make a Host task source available. */
export interface TaskPanelHostProviders {
  readonly sessions: SessionProvider
  readonly agents: AgentProvider
  readonly planner?: TaskDefinitionProvider | undefined
  readonly delivery?: readonly DeliveryProvider[] | ReadonlyMap<'github' | 'gitlab', DeliveryProvider> | undefined
}

/** Optional bridges for navigation and presentation owned by the embedding Host. */
export interface TaskPanelHostOperations {
  /** Open the real external Session after the task identity has been checked. */
  readonly openSession?: (
    (externalSessionId: string, taskId: string, view: TaskPanelViewContext, signal: AbortSignal) => void | Promise<void>
  ) | undefined
  /** Open an Artifact or Integration URL in the Host-owned viewer. */
  readonly view?: (
    (target: TaskArtifact | IntegrationRef, view: TaskPanelViewContext, signal: AbortSignal) => void | Promise<void>
  ) | undefined
  /** Produce a validated task definition from the selected Session request. */
  readonly createInput?: ((sessionId: string, view: TaskPanelViewContext, signal: AbortSignal) => unknown) | undefined
  /** Called only after an explicit user action; the callback performs trusted handoff. */
  readonly authorizeMerge?: (
    (integration: IntegrationRef, view: TaskPanelViewContext, signal: AbortSignal) => void | Promise<void>
  ) | undefined
}

export interface TaskPanelHostOptions extends TaskPanelHostOperations {
  /** Existing repository is useful for tests; otherwise logPath is required. */
  readonly repository?: TaskRepository | undefined
  readonly logPath?: string | undefined
  /** Explicit name for the persisted task log path. */
  readonly taskLogPath?: string | undefined
  /** Explicit execution and delivery providers. No provider is created implicitly. */
  readonly providers?: TaskPanelHostProviders | undefined
  /** Alias accepted for embedders that keep execution and delivery configuration separate. */
  readonly execution?: Omit<TaskPanelHostProviders, 'delivery'> | undefined
  readonly deliveryProviders?: readonly DeliveryProvider[] | ReadonlyMap<'github' | 'gitlab', DeliveryProvider> | undefined
  readonly cleanup?: CleanupAdapter | undefined
  /** Fixed Leader directory source. A mismatch rejects task creation. */
  readonly workingDirectory?: string | ((sessionId: string, signal: AbortSignal) => string | Promise<string>) | undefined
  /** Optional clock/lifetime signal supplied by a Host test harness. */
  readonly signal?: AbortSignal | undefined
}

export type TaskPanelCreateInput = unknown

interface ScopedSource extends TaskPanelSource {
  readonly selectedSessionId: string | undefined
}

function errorMessage(error: unknown): string { return error instanceof Error ? error.message : 'Task Host operation failed' }

/**
 * Cordis-owned Host bridge for the public TaskPanel source and Typert Remote namespace (`devwork/*`).
 *
 * The bridge deliberately accepts providers instead of manufacturing a mock or
 * reaching into private DSH services. A configured FileTaskLogStore, execution
 * engine and delivery service are shared by every Session-scoped source.
 */
export class TaskPanelHost extends Service {
  static inject: readonly string[] = []
  readonly typertRemote: TypertGatewayBinding<this>
  readonly repository: TaskRepository | null
  readonly execution: TaskExecutionEngine | null
  readonly delivery: TaskDeliveryService | null
  readonly taskPanelSource: TaskPanelSource

  private readonly lifetime: AbortController
  private readonly listeners = new Set<() => void>()
  private readonly operations: TaskPanelHostOperations
  private readonly workingDirectory?: TaskPanelHostOptions['workingDirectory']
  private readonly planner: TaskDefinitionProvider | undefined
  private snapshot: TaskPanelData
  private disposed = false
  private readonly stopRepositorySubscription: (() => void) | undefined
  private readonly stopParentSignal: (() => void) | undefined
  private snapshotRevision = -1

  constructor(ctx: Context, options: TaskPanelHostOptions = {}) {
    super(ctx, 'taskPanelHost')
    this.typertRemote = bindTypertRemote(this, this.name, { namespace: DEVWORK_REMOTE_NAMESPACE })
    this.operations = {
      createInput: options.createInput,
      openSession: options.openSession,
      view: options.view,
      authorizeMerge: options.authorizeMerge,
    }
    this.workingDirectory = options.workingDirectory
    this.lifetime = new AbortController()
    const parentSignal = options.signal
    if (parentSignal === undefined || parentSignal.aborted) {
      this.stopParentSignal = undefined
      if (parentSignal?.aborted) this.lifetime.abort(parentSignal.reason)
    } else {
      const onAbort = () => { this.lifetime.abort(parentSignal.reason) }
      parentSignal.addEventListener('abort', onAbort, { once: true })
      this.stopParentSignal = () => { parentSignal.removeEventListener('abort', onAbort) }
    }

    const providers = options.providers ?? options.execution
    this.planner = providers?.planner
    const logPath = options.logPath ?? options.taskLogPath
    const repository = options.repository ?? (logPath === undefined ? null : new TaskRepository(new FileTaskLogStore(logPath)))
    this.repository = repository
    this.stopRepositorySubscription = repository === null ? undefined : repository.subscribe(() => { void this.loadSnapshot() })
    if (repository !== null && providers !== undefined) {
      const engineProviders = { sessions: providers.sessions, agents: providers.agents }
      const execution = new TaskExecutionEngine({ repository, providers: engineProviders, signal: this.lifetime.signal })
      this.execution = execution
      const deliveryProviders = options.deliveryProviders ?? options.providers?.delivery ?? []
      const deliveryOptions = options.cleanup === undefined ? {} : { cleanup: options.cleanup }
      this.delivery = new TaskDeliveryService(repository, deliveryProviders, deliveryOptions)
      this.snapshot = { kind: 'loading' }
      void this.loadSnapshot()
    } else {
      this.execution = null
      this.delivery = null
      this.snapshot = { kind: 'unavailable', message: 'Task source unavailable; configure a Host repository and providers.' }
    }

    this.taskPanelSource = this.makeSource(undefined)
    const dispose = ctx.provide('taskPanelSource', this.taskPanelSource)
    ctx.effect(() => () => {
      dispose()
      this.dispose()
    }, 'taskPanelHost.source')
  }

  /** Alias used by Host integrations that prefer a shorter injected property. */
  get source(): TaskPanelSource { return this.taskPanelSource }

  private async loadSnapshot(): Promise<void> {
    if (this.execution === null) return
    try {
      const value = await this.execution.snapshot()
      if (this.disposed || value.view.revision < this.snapshotRevision) return
      this.snapshotRevision = value.view.revision
      this.snapshot = { kind: 'ready', projection: value.view }
    } catch (error) {
      if (this.disposed) return
      this.snapshot = { kind: 'error', message: errorMessage(error) }
    }
    this.notify()
  }

  private makeSource(selectedSessionId: string | undefined): ScopedSource {
    const scoped: ScopedSource = {
      selectedSessionId,
      forSession: sessionId => this.makeSource(sessionId),
      getSnapshot: view => this.dataFor(selectedSessionId ?? view.sessionId),
      subscribe: (_view, listener) => this.subscribe(listener),
      actions: {
        create: async (view, input) => {
          const sessionId = selectedSessionId ?? view.sessionId ?? null
          await this.create(sessionId, input === undefined ? await this.createInput(sessionId, view) : input)
        },
        open: (taskId, sessionId, view) => this.open(taskId, sessionId, view),
        continue: async (taskId, sessionId, view) => { await this.continue(taskId, sessionId, view) },
        view: (target, view) => this.view(target, view),
        authorize: async (integrationId, view) => { await this.authorize(integrationId, view) },
        merge: async (integrationId, authorization, view) => { await this.merge(integrationId, authorization, view) },
      },
    }
    return scoped
  }

  private dataFor(selectedSessionId: string | undefined): TaskPanelData {
    if (this.disposed) return { kind: 'unavailable', message: 'Task source unloaded.' }
    if (this.snapshot.kind !== 'ready' || selectedSessionId === undefined) return this.snapshot
    const sessions = this.snapshot.projection.sessions
    const matchesSession = (session: { readonly id: string; readonly externalSessionId: string | null }) =>
      session.id === selectedSessionId || session.externalSessionId === selectedSessionId
    if (sessions.length > 0 && !sessions.some(matchesSession)) {
      return {
        kind: 'ready',
        projection: { ...this.snapshot.projection, tasks: [], sessions: [], attempts: [], artifacts: [], integrations: [], leases: [] },
      }
    }
    return this.snapshot
  }

  private subscribe(listener: () => void): () => void {
    if (this.disposed) return () => {}
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private notify(): void {
    if (this.disposed) return
    for (const listener of [...this.listeners]) {
      try { listener() } catch { /* Client listeners cannot break Host persistence. */ }
    }
  }

  private signal(signal?: AbortSignal): AbortSignal {
    return signal === undefined ? this.lifetime.signal : AbortSignal.any([signal, this.lifetime.signal])
  }

  private requireReady(): { readonly execution: TaskExecutionEngine; readonly repository: TaskRepository } {
    if (this.execution === null || this.repository === null) {
      throw new TaskDomainError('Task source unavailable; configure a Host repository and providers')
    }
    return { execution: this.execution, repository: this.repository }
  }

  private async resolveDirectory(sessionId: string, signal: AbortSignal): Promise<string | null> {
    if (this.workingDirectory === undefined) return null
    const value = typeof this.workingDirectory === 'function' ? await this.workingDirectory(sessionId, signal) : this.workingDirectory
    if (!isAbsolute(value)) throw new TaskDomainError('Task Host workingDirectory must be absolute')
    return resolve(value)
  }

  private async createInput(sessionId: string | null, view: TaskPanelViewContext, signal?: AbortSignal): Promise<unknown> {
    if (sessionId === null || sessionId.trim().length === 0) throw new TaskDomainError('Create requires a selected Leader Session')
    if (this.operations.createInput === undefined) {
      throw new TaskDomainError('Task creation input is unavailable; configure a Host planner or createInput adapter')
    }
    return await this.operations.createInput(sessionId, view, this.signal(signal))
  }

  private normalizeDefinition(value: TaskDefinition, workingDirectory: string | null): TaskDefinition {
    const normalize = (node: TaskDefinition): TaskDefinition => {
      if (workingDirectory !== null && node.workingDirectory !== null && resolve(node.workingDirectory) !== workingDirectory) {
        throw new TaskDomainError('Task workingDirectory differs from the fixed Leader Session directory')
      }
      return {
        ...node,
        workingDirectory: node.workingDirectory === null ? workingDirectory : resolve(node.workingDirectory),
        children: node.children.map(normalize),
      }
    }
    return normalize(value)
  }

  /** Create and provision one parent/children task tree from an explicit definition. */
  async create(sessionId: string | null, input: TaskPanelCreateInput, signal?: AbortSignal): Promise<TaskProjection> {
    const { execution } = this.requireReady()
    const fused = this.signal(signal)
    fused.throwIfAborted()
    if (sessionId === null || sessionId.trim().length === 0) throw new TaskDomainError('Create requires a selected Leader Session')
    const directory = await this.resolveDirectory(sessionId, fused)
    const planned = this.planner === undefined ? input : await this.planner.plan(input, fused)
    fused.throwIfAborted()
    const definition = this.normalizeDefinition(parseTaskDefinition(planned), directory)
    const result = await execution.intake(definition, fused)
    if (!this.disposed) {
      this.snapshotRevision = result.view.revision
      this.snapshot = { kind: 'ready', projection: result.view }
      this.notify()
    }
    return result.view
  }

  /** Open the selected task's external Session through the explicit Host adapter. */
  async open(taskId: string, sessionId: string | null, view: TaskPanelViewContext = {}, signal?: AbortSignal): Promise<void> {
    const { repository } = this.requireReady()
    const fused = this.signal(signal)
    fused.throwIfAborted()
    const current = await repository.snapshot()
    const task = current.tasks.find(value => value.id === taskId)
    if (task === undefined) throw new TaskDomainError(`Unknown task: ${taskId}`)
    const session = current.sessions.find(value => value.taskId === taskId)
    if (session === undefined || session.externalSessionId === null) throw new TaskDomainError(`Task Session is not provisioned: ${taskId}`)
    if (sessionId !== null && session.id !== sessionId && session.externalSessionId !== sessionId) {
      throw new TaskDomainError('Open Session does not match the selected task')
    }
    if (this.operations.openSession !== undefined) await this.operations.openSession(session.externalSessionId, taskId, view, fused)
  }

  /** Continue through the shared TaskExecutionEngine; provider results retain cancellation semantics. */
  async continue(taskId: string, sessionId: string | null, view: TaskPanelViewContext = {}, signal?: AbortSignal): Promise<TaskProjection> {
    const { execution, repository } = this.requireReady()
    const fused = this.signal(signal)
    fused.throwIfAborted()
    const current = await repository.snapshot()
    const session = current.sessions.find(value => value.taskId === taskId)
    if (session === undefined || (sessionId !== null && session.id !== sessionId && session.externalSessionId !== sessionId)) {
      throw new TaskDomainError('Continue Session does not match the selected task')
    }
    const result = await execution.continue(taskId, { signal: fused })
    if (!this.disposed) {
      this.snapshotRevision = result.view.revision
      this.snapshot = { kind: 'ready', projection: result.view }
      this.notify()
    }
    void view
    return result.view
  }

  /** Refresh integrations when a provider is configured, then delegate viewing to the Host. */
  async view(target: TaskArtifact | IntegrationRef, view: TaskPanelViewContext = {}, signal?: AbortSignal): Promise<void> {
    const fused = this.signal(signal)
    fused.throwIfAborted()
    let latest: TaskArtifact | IntegrationRef = target
    if ('provider' in target && this.delivery !== null) {
      const projection = await this.delivery.refresh(target.id, fused)
      latest = projection.integrations.find(value => value.id === target.id) ?? target
      if (!this.disposed) { this.snapshot = { kind: 'ready', projection }; this.notify() }
    }
    if (this.operations.view !== undefined) await this.operations.view(latest, view, fused)
  }

  /**
   * Explicit trusted authorization handoff. This factory never accepts an Agent
   * boolean or a Client-crafted object as authorization.
   */
  authorizeMerge(input: MergeAuthorizationInput): MergeAuthorization {
    return authorizeMerge(input)
  }

  /** Forward a selected Integration to trusted Host UI for explicit authorization. */
  async authorize(integrationId: string, view: TaskPanelViewContext = {}, signal?: AbortSignal): Promise<void> {
    const { repository } = this.requireReady()
    const fused = this.signal(signal)
    fused.throwIfAborted()
    const current = await repository.snapshot()
    const integration = current.integrations.find(value => value.id === integrationId)
    if (integration === undefined) throw new TaskDomainError(`Unknown integration: ${integrationId}`)
    if (this.operations.authorizeMerge !== undefined) await this.operations.authorizeMerge(integration, view, fused)
  }

  async merge(
    integrationId: string,
    authorization: unknown,
    _view: TaskPanelViewContext = {},
    signal?: AbortSignal,
  ): Promise<TaskProjection> {
    if (this.delivery === null) throw new TaskDomainError('Delivery provider unavailable; merge remains unavailable')
    const projection = await this.delivery.merge(integrationId, authorization, this.signal(signal))
    if (!this.disposed) { this.snapshot = { kind: 'ready', projection }; this.notify() }
    return projection
  }

  private async publishSnapshot(): Promise<TaskProjection> {
    const { repository } = this.requireReady()
    const next = await repository.snapshot()
    if (!this.disposed) { this.snapshotRevision = next.revision; this.snapshot = { kind: 'ready', projection: next }; this.notify() }
    return next
  }

  /** Gate workspace removal on TaskDeliveryService's persisted delivery checks. */
  async cleanup(request: CleanupRequest): Promise<CleanupReceipt> {
    if (this.delivery === null) throw new TaskDomainError('Delivery provider unavailable; cleanup remains visible')
    const receipt = await this.delivery.cleanup({ ...request, signal: this.signal(request.signal) })
    if (!this.disposed) await this.publishSnapshot()
    return receipt
  }

  /** Read the last Host-owned data without exposing the repository to Client code. */
  getSnapshot(): TaskPanelData { return this.snapshot }

  /** Typert Remote: read one point-in-time TaskPanelData snapshot. */
  @Remote('snapshot')
  remoteSnapshot(view: TaskPanelViewContext | undefined, signal: AbortSignal): TaskPanelData {
    this.signal(signal).throwIfAborted()
    return this.dataFor(view?.sessionId)
  }

  /** Typert Remote: stream TaskPanelData updates until the caller aborts or Host unloads. */
  @Remote({ name: 'follow', mode: 'stream' })
  async *remoteFollow(view: TaskPanelViewContext | undefined, signal: AbortSignal): AsyncIterable<TaskPanelData> {
    const fused = this.signal(signal)
    const sessionId = view?.sessionId
    const isStopped = (): boolean => fused.aborted || this.disposed
    if (isStopped()) return
    let pendingCount = 0
    let wake: (() => void) | undefined
    const hasUpdate = (): boolean => pendingCount > 0
    const pulse = () => {
      pendingCount += 1
      const pending = wake
      wake = undefined
      pending?.()
    }
    const stop = this.subscribe(pulse)
    const onAbort = () => {
      const pending = wake
      wake = undefined
      pending?.()
    }
    fused.addEventListener('abort', onAbort, { once: true })
    try {
      yield this.dataFor(sessionId)
      while (!isStopped()) {
        if (!hasUpdate()) {
          await new Promise<void>((resolveWait) => { wake = resolveWait })
        }
        if (isStopped()) break
        pendingCount = 0
        yield this.dataFor(sessionId)
      }
    } finally {
      fused.removeEventListener('abort', onAbort)
      stop()
    }
  }

  /** Typert Remote: create a task tree from a selected Session request. */
  @Remote('create')
  async remoteCreate(request: DevworkRemoteCreateRequest, signal: AbortSignal): Promise<TaskPanelData> {
    const view: TaskPanelViewContext = { sessionId: request.sessionId }
    const input = request.input === undefined ? await this.createInput(request.sessionId, view, signal) : request.input
    await this.create(request.sessionId, input, signal)
    return this.dataFor(request.sessionId)
  }

  /** Typert Remote: open a task external Session via Host adapter. */
  @Remote('open')
  async remoteOpen(request: DevworkRemoteTaskActionRequest, signal: AbortSignal): Promise<DevworkRemoteAck> {
    await this.open(request.taskId, request.sessionId, request.view ?? {}, signal)
    return { ok: true }
  }

  /** Typert Remote: continue a task execution via Host engine. */
  @Remote('continue')
  async remoteContinue(request: DevworkRemoteTaskActionRequest, signal: AbortSignal): Promise<TaskPanelData> {
    await this.continue(request.taskId, request.sessionId, request.view ?? {}, signal)
    return this.dataFor(request.view?.sessionId)
  }

  /** Typert Remote: view an Artifact or refreshed Integration via Host adapter. */
  @Remote('view')
  async remoteView(request: DevworkRemoteViewRequest, signal: AbortSignal): Promise<DevworkRemoteAck> {
    await this.view(request.target, request.view ?? {}, signal)
    return { ok: true }
  }

  /** Typert Remote: hand off an Integration to trusted Host UI for explicit merge authorization. */
  @Remote('authorize')
  async remoteAuthorize(request: DevworkRemoteAuthorizeRequest, signal: AbortSignal): Promise<DevworkRemoteAck> {
    await this.authorize(request.integrationId, request.view ?? {}, signal)
    return { ok: true }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.lifetime.abort(new Error('Task Panel Host unloaded'))
    this.stopParentSignal?.()
    this.stopRepositorySubscription?.()
    this.listeners.clear()
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    readonly taskPanelHost: TaskPanelHost
    readonly taskPanelSource?: TaskPanelSource | undefined
  }
}

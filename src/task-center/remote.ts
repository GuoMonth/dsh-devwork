import type {
  InvocationDescriptor,
  RemoteResult,
  RemoteStreamHandle,
  TypertCodec,
  TypertRemoteContribution,
} from '@deepseek-ai/dsh-typert-protocol'
import type { TaskPanelData, TaskPanelViewContext } from './panel.js'
import type { IntegrationRef, TaskArtifact } from './types.js'

export const DEVWORK_REMOTE_PACKAGE = '@guosheng_047/dsh-devwork'
export const DEVWORK_REMOTE_SERVICE = 'taskPanelHost'
export const DEVWORK_REMOTE_NAMESPACE = 'devwork'

export interface DevworkRemoteCreateRequest {
  readonly sessionId: string
  readonly input?: unknown
}

export interface DevworkRemoteTaskActionRequest {
  readonly taskId: string
  readonly sessionId: string | null
  readonly view?: TaskPanelViewContext | undefined
}

export interface DevworkRemoteViewRequest {
  readonly target: TaskArtifact | IntegrationRef
  readonly view?: TaskPanelViewContext | undefined
}

export interface DevworkRemoteAuthorizeRequest {
  readonly integrationId: string
  readonly view?: TaskPanelViewContext | undefined
}

export interface DevworkRemoteAck {
  readonly ok: true
}

/** Client-side typed RPC surface mounted under `ctx.remote.devwork` / `remote:devwork`. */
export interface DevworkRemoteNamespace {
  snapshot(view?: TaskPanelViewContext, signal?: AbortSignal): Promise<RemoteResult<TaskPanelData>>
  follow(view?: TaskPanelViewContext, signal?: AbortSignal): RemoteStreamHandle<TaskPanelData, never>
  create(request: DevworkRemoteCreateRequest, signal?: AbortSignal): Promise<RemoteResult<TaskPanelData>>
  open(request: DevworkRemoteTaskActionRequest, signal?: AbortSignal): Promise<RemoteResult<DevworkRemoteAck>>
  continue(request: DevworkRemoteTaskActionRequest, signal?: AbortSignal): Promise<RemoteResult<TaskPanelData>>
  view(request: DevworkRemoteViewRequest, signal?: AbortSignal): Promise<RemoteResult<DevworkRemoteAck>>
  authorize(request: DevworkRemoteAuthorizeRequest, signal?: AbortSignal): Promise<RemoteResult<DevworkRemoteAck>>
}

/** Minimal Client Remote carrier interface compatible with `@deepseek-ai/dsh-api-gateway/client`. */
export interface DevworkClientRemote {
  $mount(contribution: TypertRemoteContribution): Promise<() => void | Promise<void>>
  readonly devwork?: DevworkRemoteNamespace | undefined
}

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface TypertRemoteNamespaceMap {
    devwork: DevworkRemoteNamespace
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function requireString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) throw new TypeError(`devwork remote: ${label} must be a non-empty string`)
  return value
}

function parseOptionalView(value: unknown): TaskPanelViewContext | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value)) throw new TypeError('devwork remote: view must be an object')
  if (value.sessionId !== undefined && typeof value.sessionId !== 'string') {
    throw new TypeError('devwork remote: view.sessionId must be a string')
  }
  return value.sessionId === undefined ? {} : { sessionId: value.sessionId }
}

function parseCreateRequest(value: unknown): DevworkRemoteCreateRequest {
  if (!isRecord(value)) throw new TypeError('devwork remote: create request must be an object')
  const sessionId = requireString(value.sessionId, 'sessionId')
  return 'input' in value ? { sessionId, input: value.input } : { sessionId }
}

function parseTaskActionRequest(value: unknown): DevworkRemoteTaskActionRequest {
  if (!isRecord(value)) throw new TypeError('devwork remote: task action request must be an object')
  const taskId = requireString(value.taskId, 'taskId')
  if (value.sessionId !== null && typeof value.sessionId !== 'string') {
    throw new TypeError('devwork remote: sessionId must be a string or null')
  }
  const view = parseOptionalView(value.view)
  return view === undefined ? { taskId, sessionId: value.sessionId } : { taskId, sessionId: value.sessionId, view }
}

function parseViewRequest(value: unknown): DevworkRemoteViewRequest {
  if (!isRecord(value) || !isRecord(value.target)) {
    throw new TypeError('devwork remote: view request must carry a target object')
  }
  requireString(value.target.id, 'target.id')
  const view = parseOptionalView(value.view)
  const target = value.target as unknown as TaskArtifact | IntegrationRef
  return view === undefined ? { target } : { target, view }
}

function parseAuthorizeRequest(value: unknown): DevworkRemoteAuthorizeRequest {
  if (!isRecord(value)) throw new TypeError('devwork remote: authorize request must be an object')
  const integrationId = requireString(value.integrationId, 'integrationId')
  const view = parseOptionalView(value.view)
  return view === undefined ? { integrationId } : { integrationId, view }
}

export function isTaskPanelData(value: unknown): value is TaskPanelData {
  if (!isRecord(value) || typeof value.kind !== 'string') return false
  if (value.kind === 'loading') return true
  if (value.kind === 'unavailable') return value.message === undefined || typeof value.message === 'string'
  if (value.kind === 'error') return typeof value.message === 'string'
  if (value.kind === 'ready') return isRecord(value.projection) && Array.isArray(value.projection.tasks)
  return false
}

function parseTaskPanelData(value: unknown): TaskPanelData {
  if (!isTaskPanelData(value)) throw new TypeError('devwork remote: invalid TaskPanelData payload')
  return value
}

function parseAck(value: unknown): DevworkRemoteAck {
  if (!isRecord(value) || value.ok !== true) throw new TypeError('devwork remote: expected { ok: true }')
  return { ok: true }
}

function strictCodec<Value>(typeSymbol: string, parse: (value: unknown) => Value): TypertCodec<Value> {
  const schema = { parse }
  return {
    mode: 'strict',
    typeSymbol: `${DEVWORK_REMOTE_PACKAGE}#${typeSymbol}`,
    create: () => schema,
  }
}

const viewCodec = strictCodec('TaskPanelViewContext', parseOptionalView)
const dataCodec = strictCodec('TaskPanelData', parseTaskPanelData)
const ackCodec = strictCodec('DevworkRemoteAck', parseAck)

function descriptor(
  method: string,
  implementation: string,
  parameters: InvocationDescriptor['parameters'],
  result: TypertCodec,
  mode?: 'stream',
): InvocationDescriptor {
  return {
    id: `${DEVWORK_REMOTE_PACKAGE}#${DEVWORK_REMOTE_NAMESPACE}/${method}`,
    service: DEVWORK_REMOTE_SERVICE,
    namespace: DEVWORK_REMOTE_NAMESPACE,
    method,
    implementation,
    ...(mode === undefined ? {} : { mode }),
    invocation: { kind: 'direct' },
    parameters,
    cancellation: { parameter: 'signal' },
    result,
  }
}

/** Official Typert Remote contribution mounted by the Client when `ctx.remote` is present. */
export const devworkRemoteContribution: TypertRemoteContribution = {
  package: DEVWORK_REMOTE_PACKAGE,
  descriptors: [
    descriptor(
      'snapshot',
      'remoteSnapshot',
      [{ name: 'view', wire: 'view', source: 'json', codec: viewCodec, acceptsUndefined: true }],
      dataCodec,
    ),
    descriptor(
      'follow',
      'remoteFollow',
      [{ name: 'view', wire: 'view', source: 'json', codec: viewCodec, acceptsUndefined: true }],
      dataCodec,
      'stream',
    ),
    descriptor(
      'create',
      'remoteCreate',
      [{ name: 'request', wire: 'request', source: 'json', codec: strictCodec('DevworkRemoteCreateRequest', parseCreateRequest) }],
      dataCodec,
    ),
    descriptor(
      'open',
      'remoteOpen',
      [{ name: 'request', wire: 'request', source: 'json', codec: strictCodec('DevworkRemoteTaskActionRequest', parseTaskActionRequest) }],
      ackCodec,
    ),
    descriptor(
      'continue',
      'remoteContinue',
      [{ name: 'request', wire: 'request', source: 'json', codec: strictCodec('DevworkRemoteTaskActionRequest', parseTaskActionRequest) }],
      dataCodec,
    ),
    descriptor(
      'view',
      'remoteView',
      [{ name: 'request', wire: 'request', source: 'json', codec: strictCodec('DevworkRemoteViewRequest', parseViewRequest) }],
      ackCodec,
    ),
    descriptor(
      'authorize',
      'remoteAuthorize',
      [{ name: 'request', wire: 'request', source: 'json', codec: strictCodec('DevworkRemoteAuthorizeRequest', parseAuthorizeRequest) }],
      ackCodec,
    ),
  ],
}

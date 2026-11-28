import { Agent } from 'undici';
import { RedfishActionNotSupportedError, RedfishError, RedfishTaskError, RedfishTimeoutError } from './errors.js';
import type {
  Chassis,
  ComputerSystem,
  Manager,
  ODataId,
  Power,
  RedfishAction,
  RedfishCollection,
  RedfishErrorPayload,
  ResetType,
  ServiceRoot,
  Session,
  Task,
  Thermal,
} from './types.js';
import { VERSION } from './version.js';

export interface RedfishAuthBasic {
  type: 'basic';
  username: string;
  password: string;
}

export interface RedfishAuthSession {
  type: 'session';
  username: string;
  password: string;
}

export interface RedfishAuthToken {
  type: 'token';
  token: string;
}

export interface RedfishAuthNone {
  type: 'none';
}

export type RedfishAuth = RedfishAuthBasic | RedfishAuthSession | RedfishAuthToken | RedfishAuthNone;

export interface RedfishClientOptions {
  /** Base URL of the BMC, e.g. `https://10.0.0.5` */
  baseUrl: string;
  /** Authentication strategy. Defaults to `{ type: 'none' }`. */
  auth?: RedfishAuth;
  /**
   * Skip TLS certificate verification. Most BMCs ship a self-signed
   * certificate, so this is commonly needed. Defaults to `false`.
   */
  insecure?: boolean;
  /** Root service path. Defaults to `/redfish/v1`. */
  servicePath?: string;
  /** Per-request timeout in milliseconds. Defaults to 15000. */
  timeoutMs?: number;
  /**
   * `User-Agent` header sent with every request. Defaults to
   * `node-redfish/<version>`. Pass `false` to omit the header.
   */
  userAgent?: string | false;
  /** Override the fetch implementation (mainly for testing). */
  fetch?: typeof fetch;
}

export interface RedfishResponse<T> {
  data: T;
  status: number;
  /** The resource's ETag: the `ETag` response header, or `@odata.etag` from the body when the header is absent. */
  etag?: string;
  /**
   * The task monitor URI (from the `Location` header) when the service
   * accepted the request asynchronously with `202 Accepted`. Pass the whole
   * response to `waitForTask()` to wait for the operation to finish.
   */
  taskMonitor?: string;
  /** How long the service asked the client to wait before polling, from `Retry-After`. */
  retryAfterMs?: number;
}

/** The outcome of an asynchronous operation, as returned by `waitForTask()`. */
export interface RedfishTaskResult<T> extends RedfishResponse<T | undefined> {
  /**
   * The last Task representation seen while waiting. When the task monitor
   * was already gone and the outcome was read from the Task resource instead,
   * `data` is `undefined` and this holds the completed Task.
   */
  task?: Task;
}

export interface RequestOptions {
  method?: string;
  body?: unknown;
  etag?: string;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

export interface WaitForTaskOptions {
  /** Delay between polls when the service sends no `Retry-After`. Defaults to 2000 ms. */
  pollIntervalMs?: number;
  /** Give up and throw `RedfishTimeoutError` after this long. Defaults to 30 minutes. */
  timeoutMs?: number;
  /** Aborts the wait. */
  signal?: AbortSignal;
  /** Called with each Task snapshot the service reports while the operation runs. */
  onProgress?: (task: Task) => void;
}

export interface ActionOptions {
  /**
   * If the service runs the action asynchronously (`202 Accepted`), wait for
   * it to finish before resolving. Pass an object to tune the polling.
   * Defaults to `false`: resolve as soon as the service accepts the request.
   */
  wait?: boolean | WaitForTaskOptions;
}

const DEFAULT_SERVICE_PATH = '/redfish/v1';
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_POLL_INTERVAL_MS = 2_000;
const DEFAULT_TASK_TIMEOUT_MS = 30 * 60_000;
const FAILED_TASK_STATES = new Set(['Exception', 'Killed', 'Cancelled']);
const FINISHED_TASK_STATES = new Set(['Completed', ...FAILED_TASK_STATES]);

/**
 * Client for querying and managing Redfish-compliant BMCs.
 *
 * @example
 * ```ts
 * const client = new RedfishClient({
 *   baseUrl: 'https://10.0.0.5',
 *   auth: { type: 'session', username: 'admin', password: 'secret' },
 *   insecure: true,
 * });
 * await client.connect();
 * const systems = await client.getSystems();
 * await client.resetSystem(systems[0].Id!, 'GracefulRestart');
 * await client.disconnect();
 * ```
 */
export class RedfishClient {
  private readonly baseUrl: string;
  private readonly servicePath: string;
  private readonly auth: RedfishAuth;
  private readonly timeoutMs: number;
  private readonly userAgent: string | undefined;
  private readonly fetchImpl: typeof fetch;
  private readonly dispatcher: Agent | undefined;

  private token: string | undefined;
  private sessionLocation: string | undefined;

  constructor(options: RedfishClientOptions) {
    if (!options.baseUrl) {
      throw new TypeError('RedfishClient requires a `baseUrl`');
    }
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.servicePath = normalizeServicePath(options.servicePath ?? DEFAULT_SERVICE_PATH);
    this.auth = options.auth ?? { type: 'none' };
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.userAgent = options.userAgent === false ? undefined : (options.userAgent ?? `node-redfish/${VERSION}`);
    this.fetchImpl = options.fetch ?? fetch;
    this.dispatcher = options.insecure ? new Agent({ connect: { rejectUnauthorized: false } }) : undefined;

    if (this.auth.type === 'token') {
      this.token = this.auth.token;
    }
  }

  /** Whether the client currently holds a session token (from `connect()` or `type: 'token'` auth). */
  get isAuthenticated(): boolean {
    return Boolean(this.token) || this.auth.type === 'basic';
  }

  /**
   * Establishes a session for `{ type: 'session' }` auth by creating a
   * Redfish session and capturing the `X-Auth-Token`. No-op for other auth
   * types.
   */
  async connect(): Promise<void> {
    if (this.auth.type !== 'session') {
      return;
    }
    const url = this.resolve(`${this.servicePath}/SessionService/Sessions`);
    const response = await this.rawFetch(url, {
      method: 'POST',
      headers: { ...this.protocolHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ UserName: this.auth.username, Password: this.auth.password }),
    });
    if (!response.ok) {
      await throwRedfishError(response, url);
    }
    const token = response.headers.get('x-auth-token');
    if (!token) {
      throw new RedfishError('Session creation succeeded but no X-Auth-Token header was returned', {
        url,
        status: response.status,
        statusText: response.statusText,
      });
    }
    this.token = token;
    this.sessionLocation = response.headers.get('location') ?? undefined;
    // Drain the body so the connection can be reused.
    await response.text().catch(() => undefined);
  }

  /** Deletes the active session, if one was established via `connect()`. */
  async disconnect(): Promise<void> {
    if (!this.sessionLocation) {
      this.token = this.auth.type === 'token' ? this.auth.token : undefined;
      return;
    }
    const url = this.resolve(this.sessionLocation);
    await this.rawFetch(url, { method: 'DELETE', headers: { ...this.protocolHeaders(), ...this.authHeaders() } }).catch(
      () => undefined,
    );
    this.sessionLocation = undefined;
    this.token = this.auth.type === 'token' ? this.auth.token : undefined;
  }

  /** Fetches the service root document (`/redfish/v1/`). */
  getServiceRoot(): Promise<ServiceRoot> {
    return this.get<ServiceRoot>(this.servicePath);
  }

  // ---------------------------------------------------------------------
  // Systems
  // ---------------------------------------------------------------------

  getSystems(): Promise<ComputerSystem[]> {
    return this.getExpandedCollection<ComputerSystem>('Systems');
  }

  getSystemIds(): Promise<string[]> {
    return this.getCollectionIds('Systems');
  }

  getSystem(id: string): Promise<ComputerSystem> {
    return this.get<ComputerSystem>(`${this.servicePath}/Systems/${id}`);
  }

  /**
   * Invokes `#ComputerSystem.Reset` on the given system. The action target
   * is read from the system's `Actions` block so vendor-specific paths are
   * respected.
   */
  async resetSystem(id: string, resetType: ResetType, options: ActionOptions = {}): Promise<void> {
    const system = await this.getSystem(id);
    const action = system.Actions?.['#ComputerSystem.Reset'];
    await this.invokeAction(action, '#ComputerSystem.Reset', { ResetType: resetType }, id, options);
  }

  // ---------------------------------------------------------------------
  // Chassis
  // ---------------------------------------------------------------------

  getChassisCollection(): Promise<Chassis[]> {
    return this.getExpandedCollection<Chassis>('Chassis');
  }

  getChassisIds(): Promise<string[]> {
    return this.getCollectionIds('Chassis');
  }

  getChassis(id: string): Promise<Chassis> {
    return this.get<Chassis>(`${this.servicePath}/Chassis/${id}`);
  }

  async getPower(chassisId: string): Promise<Power> {
    const chassis = await this.getChassis(chassisId);
    const path = chassis.Power?.['@odata.id'] ?? `${this.servicePath}/Chassis/${chassisId}/Power`;
    return this.get<Power>(path);
  }

  async getThermal(chassisId: string): Promise<Thermal> {
    const chassis = await this.getChassis(chassisId);
    const path = chassis.Thermal?.['@odata.id'] ?? `${this.servicePath}/Chassis/${chassisId}/Thermal`;
    return this.get<Thermal>(path);
  }

  // ---------------------------------------------------------------------
  // Managers
  // ---------------------------------------------------------------------

  getManagers(): Promise<Manager[]> {
    return this.getExpandedCollection<Manager>('Managers');
  }

  getManagerIds(): Promise<string[]> {
    return this.getCollectionIds('Managers');
  }

  getManager(id: string): Promise<Manager> {
    return this.get<Manager>(`${this.servicePath}/Managers/${id}`);
  }

  /**
   * Invokes `#Manager.Reset`. With `{ wait: true }`, the client keeps polling
   * through the period the manager is offline and logs in again afterwards if
   * the service ended the session.
   */
  async resetManager(id: string, resetType: ResetType, options: ActionOptions = {}): Promise<void> {
    const manager = await this.getManager(id);
    const action = manager.Actions?.['#Manager.Reset'];
    await this.invokeAction(action, '#Manager.Reset', { ResetType: resetType }, id, options);
  }

  // ---------------------------------------------------------------------
  // Sessions
  // ---------------------------------------------------------------------

  getSessions(): Promise<Session[]> {
    return this.getExpandedCollection<Session>('SessionService/Sessions');
  }

  // ---------------------------------------------------------------------
  // Tasks
  // ---------------------------------------------------------------------

  /**
   * Waits for an asynchronous operation to finish and returns its outcome.
   *
   * Pass the response of a request the service answered with
   * `202 Accepted` (from `request()`), or a task monitor URI. A response that
   * was not asynchronous is returned unchanged, so
   * `await client.waitForTask(await client.request(...))` handles both cases.
   *
   * Follows the "Asynchronous operations" clause of the Redfish
   * Specification: polls the task monitor, honouring `Retry-After`, until it
   * stops returning `202` and then returns the operation's own status and
   * body. If the monitor is gone (`404`/`410`), it reads the Task resource
   * instead. While the service is temporarily offline (connection errors,
   * `503`) it keeps polling until `timeoutMs`, and with session auth it logs
   * in again if the service answers `401` afterwards.
   *
   * @throws RedfishTaskError if the task ends in `Exception`, `Killed` or `Cancelled`.
   * @throws RedfishError if the operation itself failed.
   * @throws RedfishTimeoutError if the task does not finish within `timeoutMs`.
   */
  async waitForTask<T = unknown>(
    accepted: RedfishResponse<unknown> | string,
    options: WaitForTaskOptions = {},
  ): Promise<RedfishTaskResult<T>> {
    if (typeof accepted !== 'string' && accepted.status !== 202) {
      return accepted as RedfishTaskResult<T>;
    }
    const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    const timeoutMs = options.timeoutMs ?? DEFAULT_TASK_TIMEOUT_MS;
    const deadline = Date.now() + timeoutMs;

    let monitor = typeof accepted === 'string' ? accepted : accepted.taskMonitor;
    let task = typeof accepted === 'string' ? undefined : asTask(accepted.data);
    let taskUri = task?.['@odata.id'];
    if (task) {
      options.onProgress?.(task);
    }
    if (!monitor && !taskUri) {
      throw new TypeError('waitForTask() needs a task monitor URI or a 202 response with a Location header or Task body');
    }
    let delay = (typeof accepted === 'string' ? undefined : accepted.retryAfterMs) ?? pollIntervalMs;
    let reauthenticated = false;

    for (;;) {
      await sleep(Math.max(0, Math.min(delay, deadline - Date.now())), options.signal);
      const url = monitor ?? taskUri!;
      if (Date.now() >= deadline) {
        throw new RedfishTimeoutError(url, timeoutMs);
      }
      delay = pollIntervalMs;

      let response: RedfishResponse<unknown>;
      try {
        response = await this.request<unknown>(url, { method: 'GET', signal: options.signal });
      } catch (error) {
        if (options.signal?.aborted) {
          throw error;
        }
        if (error instanceof RedfishError) {
          if ((error.status === 404 || error.status === 410) && monitor) {
            // The monitor is gone; the Task resource may still have the outcome.
            monitor = undefined;
            if (!taskUri) {
              throw new RedfishTaskError(`Task monitor ${url} is gone and no Task resource is known`, { url, task });
            }
            delay = 0;
            continue;
          }
          if (error.status === 404 || error.status === 410) {
            throw new RedfishTaskError(`Task ${url} no longer exists`, { url, task });
          }
          if (error.status === 401 && this.auth.type === 'session' && !reauthenticated) {
            // Services may require clients to log in again after going offline.
            reauthenticated = true;
            try {
              await this.connect();
            } catch (loginError) {
              if (loginError instanceof RedfishError && loginError.status < 500) {
                throw loginError;
              }
            }
            delay = 0;
            continue;
          }
          if (error.status === 503) {
            delay = error.retryAfterMs ?? pollIntervalMs;
            continue;
          }
          throw error;
        }
        // Connection refused/reset (fetch rejects with a TypeError) or a
        // per-request timeout: the service may be offline as part of the
        // operation, e.g. a manager reset. Anything else is a real failure.
        if (error instanceof TypeError || error instanceof RedfishTimeoutError) {
          continue;
        }
        throw error;
      }
      reauthenticated = false;

      const reported = asTask(response.data);
      if (reported) {
        task = reported;
        taskUri ??= reported['@odata.id'];
        options.onProgress?.(reported);
      }

      if (monitor) {
        if (response.status === 202) {
          delay = response.retryAfterMs ?? pollIntervalMs;
          continue;
        }
        // The monitor now answers as the original operation would have.
        if (reported && reported.TaskState && FAILED_TASK_STATES.has(reported.TaskState)) {
          throw taskFailed(url, reported);
        }
        return { ...response, data: response.data as T | undefined, task };
      }

      // Polling the Task resource directly.
      if (reported?.TaskState && FINISHED_TASK_STATES.has(reported.TaskState)) {
        if (FAILED_TASK_STATES.has(reported.TaskState)) {
          throw taskFailed(url, reported);
        }
        return { data: undefined, status: response.status, etag: response.etag, task: reported };
      }
    }
  }

  // ---------------------------------------------------------------------
  // Generic request helpers
  // ---------------------------------------------------------------------

  async get<T>(path: string): Promise<T> {
    const { data } = await this.request<T>(path, { method: 'GET' });
    return data;
  }

  /**
   * GETs a resource and returns it together with its ETag, for use with
   * `patch(path, body, etag)` / `put(path, body, etag)`.
   */
  getWithETag<T>(path: string): Promise<RedfishResponse<T>> {
    return this.request<T>(path, { method: 'GET' });
  }

  /** PATCH a resource. Pass `etag` to send `If-Match` (recommended by the Redfish spec for PATCH). */
  async patch<T>(path: string, body: unknown, etag?: string): Promise<T> {
    const { data } = await this.request<T>(path, { method: 'PATCH', body, etag });
    return data;
  }

  /** PUT a full resource replacement. Rarely used by Redfish services compared to PATCH. */
  async put<T>(path: string, body: unknown, etag?: string): Promise<T> {
    const { data } = await this.request<T>(path, { method: 'PUT', body, etag });
    return data;
  }

  async post<T>(path: string, body?: unknown): Promise<T> {
    const { data } = await this.request<T>(path, { method: 'POST', body });
    return data;
  }

  async delete<T = void>(path: string): Promise<T> {
    const { data } = await this.request<T>(path, { method: 'DELETE' });
    return data;
  }

  /** Fetches a Redfish collection resource (the `Members` array of `@odata.id` links), unexpanded. Returns only the first page. */
  getCollection(path: string): Promise<RedfishCollection> {
    return this.get<RedfishCollection>(this.withinService(path));
  }

  /** Returns the links to every member of a collection, following `Members@odata.nextLink` across pages. */
  async getCollectionMembers(path: string): Promise<ODataId[]> {
    const first = await this.getCollection(path);
    const members = [...(first.Members ?? [])];
    const seen = new Set<string>();
    let next = first['Members@odata.nextLink'];
    while (next && !seen.has(next)) {
      seen.add(next);
      const page = await this.get<RedfishCollection>(next);
      members.push(...(page.Members ?? []));
      next = page['Members@odata.nextLink'];
    }
    return members;
  }

  /** Fetches a collection (all pages) and resolves every member to its full resource body. */
  async getExpandedCollection<T>(path: string): Promise<T[]> {
    const members = await this.getCollectionMembers(path);
    return Promise.all(members.map((member) => this.get<T>(member['@odata.id'])));
  }

  private async getCollectionIds(path: string): Promise<string[]> {
    const members = await this.getCollectionMembers(path);
    return members.map((member) => idFromODataId(member['@odata.id']));
  }

  private async invokeAction(
    action: RedfishAction | undefined,
    actionName: string,
    body: unknown,
    resourceId: string,
    options: ActionOptions,
  ): Promise<void> {
    if (!action?.target) {
      throw new RedfishActionNotSupportedError(actionName, resourceId);
    }
    const response = await this.request(action.target, { method: 'POST', body });
    if (options.wait && response.status === 202) {
      await this.waitForTask(response, options.wait === true ? {} : options.wait);
    }
  }

  private withinService(path: string): string {
    if (path.startsWith('http://') || path.startsWith('https://') || path.startsWith('/')) {
      return path;
    }
    return `${this.servicePath}/${path}`;
  }

  private resolve(path: string): string {
    if (path.startsWith('http://') || path.startsWith('https://')) {
      return path;
    }
    return `${this.baseUrl}${path.startsWith('/') ? path : `/${path}`}`;
  }

  /** Headers the Redfish Specification asks clients to send on every request (Table 6). */
  private protocolHeaders(): Record<string, string> {
    const headers: Record<string, string> = { Accept: 'application/json', 'OData-Version': '4.0' };
    if (this.userAgent) {
      headers['User-Agent'] = this.userAgent;
    }
    return headers;
  }

  private authHeaders(): Record<string, string> {
    if (this.token) {
      return { 'X-Auth-Token': this.token };
    }
    if (this.auth.type === 'basic') {
      const encoded = base64Encode(`${this.auth.username}:${this.auth.password}`);
      return { Authorization: `Basic ${encoded}` };
    }
    return {};
  }

  /**
   * Sends a request and returns the full response: body, status, ETag and,
   * for `202 Accepted`, the task monitor to pass to `waitForTask()`.
   */
  async request<T>(path: string, options: RequestOptions = {}): Promise<RedfishResponse<T>> {
    const url = this.resolve(this.withinService(path));
    const headers: Record<string, string> = {
      ...this.protocolHeaders(),
      ...this.authHeaders(),
      ...options.headers,
    };
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    if (options.etag) {
      headers['If-Match'] = options.etag;
    }

    const response = await this.rawFetch(url, {
      method: options.method ?? 'GET',
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      signal: options.signal,
    });

    if (!response.ok) {
      await throwRedfishError(response, url);
    }

    const result: RedfishResponse<T> = { data: undefined as T, status: response.status };
    const retryAfterMs = parseRetryAfter(response.headers.get('retry-after'));
    if (retryAfterMs !== undefined) {
      result.retryAfterMs = retryAfterMs;
    }
    const location = response.headers.get('location');
    if (response.status === 202 && location) {
      result.taskMonitor = location;
    }

    if (response.status !== 204) {
      const text = await response.text();
      result.data = text.length > 0 ? (JSON.parse(text) as T) : (undefined as T);
    }

    const etag = response.headers.get('etag') ?? bodyETag(result.data);
    if (etag) {
      result.etag = etag;
    }
    return result;
  }

  private async rawFetch(
    url: string,
    init: { method: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal },
  ): Promise<Response> {
    const controller = new AbortController();
    const signals = init.signal ? [init.signal, controller.signal] : [controller.signal];
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      return await this.fetchImpl(url, {
        method: init.method,
        headers: init.headers,
        body: init.body,
        signal: combineSignals(signals),
        // `dispatcher` is an undici-specific extension used to control TLS
        // verification; not part of the standard fetch types.
        ...(this.dispatcher ? { dispatcher: this.dispatcher } : {}),
      } as RequestInit);
    } catch (error) {
      if (controller.signal.aborted) {
        throw new RedfishTimeoutError(url, this.timeoutMs);
      }
      throw error;
    } finally {
      clearTimeout(timeout);
    }
  }
}

function normalizeServicePath(path: string): string {
  const trimmed = path.replace(/\/+$/, '');
  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
}

function idFromODataId(odataId: string): string {
  const segments = odataId.replace(/\/+$/, '').split('/');
  return segments[segments.length - 1] ?? odataId;
}

function base64Encode(value: string): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(value, 'utf-8').toString('base64');
  }
  // Browser / edge runtime fallback.
  return btoa(value);
}

function bodyETag(data: unknown): string | undefined {
  if (data && typeof data === 'object') {
    const etag = (data as Record<string, unknown>)['@odata.etag'];
    if (typeof etag === 'string') {
      return etag;
    }
  }
  return undefined;
}

function asTask(data: unknown): Task | undefined {
  if (!data || typeof data !== 'object') {
    return undefined;
  }
  const resource = data as Record<string, unknown>;
  const type = resource['@odata.type'];
  if ((typeof type === 'string' && type.startsWith('#Task.')) || 'TaskState' in resource) {
    return resource as unknown as Task;
  }
  return undefined;
}

function taskFailed(url: string, task: Task): RedfishTaskError {
  const detail = task.Messages?.find((message) => message.Message)?.Message;
  const name = task.Id ?? task['@odata.id'] ?? url;
  return new RedfishTaskError(`Task ${name} ended in state ${task.TaskState}${detail ? `: ${detail}` : ''}`, { url, task });
}

/** Parses `Retry-After` (delay-seconds or an HTTP-date, RFC 7231 §7.1.3) into milliseconds. */
function parseRetryAfter(value: string | null): number | undefined {
  if (!value) {
    return undefined;
  }
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) {
    return Number(trimmed) * 1000;
  }
  const date = Date.parse(trimmed);
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function combineSignals(signals: AbortSignal[]): AbortSignal {
  if (signals.length === 1) {
    return signals[0] as AbortSignal;
  }
  if (typeof AbortSignal.any === 'function') {
    return AbortSignal.any(signals);
  }
  const controller = new AbortController();
  for (const signal of signals) {
    if (signal.aborted) {
      controller.abort();
      break;
    }
    signal.addEventListener('abort', () => controller.abort(), { once: true });
  }
  return controller.signal;
}

async function throwRedfishError(response: Response, requestUrl: string): Promise<never> {
  const text = await response.text().catch(() => '');
  let body: RedfishErrorPayload | string = text;
  try {
    body = text ? (JSON.parse(text) as RedfishErrorPayload) : text;
  } catch {
    // leave body as raw text
  }
  const message =
    (typeof body === 'object' && body.error?.message) || `Redfish request failed: ${response.status} ${response.statusText}`;
  throw new RedfishError(message, {
    url: response.url || requestUrl,
    status: response.status,
    statusText: response.statusText,
    body,
    retryAfterMs: parseRetryAfter(response.headers.get('retry-after')),
  });
}

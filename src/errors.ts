import type { RedfishErrorPayload, Task } from './types.js';

/** Thrown for any non-2xx response from a Redfish service. */
export class RedfishError extends Error {
  readonly url: string;
  readonly status: number;
  readonly statusText: string;
  readonly body?: RedfishErrorPayload | string;
  /** How long the service asked the client to wait before retrying, from `Retry-After` (typically on 503). */
  readonly retryAfterMs?: number;

  constructor(
    message: string,
    options: { url: string; status: number; statusText: string; body?: RedfishErrorPayload | string; retryAfterMs?: number },
  ) {
    super(message);
    this.name = 'RedfishError';
    this.url = options.url;
    this.status = options.status;
    this.statusText = options.statusText;
    this.body = options.body;
    this.retryAfterMs = options.retryAfterMs;
  }

  /** Extracted `@Message.ExtendedInfo` entries, if the service returned an extended-info error body. */
  get extendedInfo(): Array<{ MessageId?: string; Message?: string; Severity?: string }> {
    if (this.body && typeof this.body === 'object') {
      return this.body.error?.['@Message.ExtendedInfo'] ?? [];
    }
    return [];
  }
}

/** Thrown when a request exceeds the configured timeout. */
export class RedfishTimeoutError extends Error {
  readonly url: string;
  readonly timeoutMs: number;

  constructor(url: string, timeoutMs: number) {
    super(`Request to ${url} timed out after ${timeoutMs}ms`);
    this.name = 'RedfishTimeoutError';
    this.url = url;
    this.timeoutMs = timeoutMs;
  }
}

/**
 * Thrown by `waitForTask()` when an asynchronous operation ends without
 * succeeding (`TaskState` of `Exception`, `Killed` or `Cancelled`), or when
 * its status can no longer be read.
 */
export class RedfishTaskError extends Error {
  /** The last Task representation the client saw, if any. */
  readonly task?: Task;
  /** The task monitor or Task URI that was being polled. */
  readonly url: string;

  constructor(message: string, options: { url: string; task?: Task }) {
    super(message);
    this.name = 'RedfishTaskError';
    this.url = options.url;
    this.task = options.task;
  }

  /** The task's final state, if known. */
  get taskState(): string | undefined {
    return this.task?.TaskState;
  }
}

/** Thrown when a resource does not expose an action the client was asked to invoke. */
export class RedfishActionNotSupportedError extends Error {
  readonly action: string;
  readonly resourceId: string;

  constructor(action: string, resourceId: string) {
    super(`Resource "${resourceId}" does not support action "${action}"`);
    this.name = 'RedfishActionNotSupportedError';
    this.action = action;
    this.resourceId = resourceId;
  }
}

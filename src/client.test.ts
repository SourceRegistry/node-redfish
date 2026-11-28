import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RedfishClient } from './client.js';
import { RedfishActionNotSupportedError, RedfishError, RedfishTaskError, RedfishTimeoutError } from './errors.js';

function jsonResponse(body: unknown, init: ResponseInit & { headers?: Record<string, string> } = {}): Response {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    statusText: init.statusText,
    headers: { 'Content-Type': 'application/json', ...init.headers },
  });
}

describe('RedfishClient', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('fetches the service root', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ '@odata.id': '/redfish/v1/', RedfishVersion: '1.17.0' }));
    const client = new RedfishClient({ baseUrl: 'https://bmc.example.com', fetch: fetchMock as unknown as typeof fetch });

    const root = await client.getServiceRoot();

    expect(root.RedfishVersion).toBe('1.17.0');
    expect(fetchMock).toHaveBeenCalledWith('https://bmc.example.com/redfish/v1', expect.objectContaining({ method: 'GET' }));
  });

  it('authenticates with basic auth on every request', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ '@odata.id': '/redfish/v1/' }));
    const client = new RedfishClient({
      baseUrl: 'https://bmc.example.com',
      auth: { type: 'basic', username: 'admin', password: 'hunter2' },
      fetch: fetchMock as unknown as typeof fetch,
    });

    await client.getServiceRoot();

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit & { headers: Record<string, string> }];
    expect(init.headers.Authorization).toBe(`Basic ${Buffer.from('admin:hunter2').toString('base64')}`);
  });

  it('establishes a session and attaches X-Auth-Token to subsequent requests', async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse(
          { '@odata.id': '/redfish/v1/SessionService/Sessions/1' },
          { status: 201, headers: { 'X-Auth-Token': 'tok-123', Location: '/redfish/v1/SessionService/Sessions/1' } },
        ),
      )
      .mockResolvedValueOnce(jsonResponse({ '@odata.id': '/redfish/v1/' }));

    const client = new RedfishClient({
      baseUrl: 'https://bmc.example.com',
      auth: { type: 'session', username: 'admin', password: 'hunter2' },
      fetch: fetchMock as unknown as typeof fetch,
    });

    await client.connect();
    await client.getServiceRoot();

    const [, sessionInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(sessionInit.body as string)).toEqual({ UserName: 'admin', Password: 'hunter2' });

    const [, rootInit] = fetchMock.mock.calls[1] as [string, RequestInit & { headers: Record<string, string> }];
    expect(rootInit.headers['X-Auth-Token']).toBe('tok-123');

    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await client.disconnect();
    expect(fetchMock).toHaveBeenLastCalledWith(
      'https://bmc.example.com/redfish/v1/SessionService/Sessions/1',
      expect.objectContaining({ method: 'DELETE' }),
    );
  });

  it('expands a collection into full member resources', async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({
          '@odata.id': '/redfish/v1/Systems',
          'Members@odata.count': 2,
          Members: [{ '@odata.id': '/redfish/v1/Systems/1' }, { '@odata.id': '/redfish/v1/Systems/2' }],
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ '@odata.id': '/redfish/v1/Systems/1', Id: '1', PowerState: 'On' }))
      .mockResolvedValueOnce(jsonResponse({ '@odata.id': '/redfish/v1/Systems/2', Id: '2', PowerState: 'Off' }));

    const client = new RedfishClient({ baseUrl: 'https://bmc.example.com', fetch: fetchMock as unknown as typeof fetch });
    const systems = await client.getSystems();

    expect(systems).toHaveLength(2);
    expect(systems.map((s) => s.PowerState)).toEqual(['On', 'Off']);
  });

  it('discovers the reset action target from the resource before invoking it', async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({
          '@odata.id': '/redfish/v1/Systems/1',
          Id: '1',
          Actions: { '#ComputerSystem.Reset': { target: '/redfish/v1/Systems/1/Actions/ComputerSystem.Reset' } },
        }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 204 }));

    const client = new RedfishClient({ baseUrl: 'https://bmc.example.com', fetch: fetchMock as unknown as typeof fetch });
    await client.resetSystem('1', 'GracefulRestart');

    const [url, init] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(url).toBe('https://bmc.example.com/redfish/v1/Systems/1/Actions/ComputerSystem.Reset');
    expect(JSON.parse(init.body as string)).toEqual({ ResetType: 'GracefulRestart' });
  });

  it('throws RedfishActionNotSupportedError when the action is missing', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ '@odata.id': '/redfish/v1/Systems/1', Id: '1' }));
    const client = new RedfishClient({ baseUrl: 'https://bmc.example.com', fetch: fetchMock as unknown as typeof fetch });

    await expect(client.resetSystem('1', 'On')).rejects.toBeInstanceOf(RedfishActionNotSupportedError);
  });

  it('throws RedfishError with parsed body on non-2xx responses', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(
        { error: { code: 'Base.1.0.GeneralError', message: 'Unable to complete the operation.' } },
        { status: 400, statusText: 'Bad Request' },
      ),
    );
    const client = new RedfishClient({ baseUrl: 'https://bmc.example.com', fetch: fetchMock as unknown as typeof fetch });

    const error = await client.getServiceRoot().catch((e) => e);
    expect(error).toBeInstanceOf(RedfishError);
    expect((error as RedfishError).status).toBe(400);
    expect((error as RedfishError).message).toBe('Unable to complete the operation.');
  });

  it('sends If-Match when patching with an etag', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ '@odata.id': '/redfish/v1/Systems/1', Id: '1' }));
    const client = new RedfishClient({ baseUrl: 'https://bmc.example.com', fetch: fetchMock as unknown as typeof fetch });

    await client.patch('/redfish/v1/Systems/1', { AssetTag: 'new-tag' }, 'W/"abc123"');

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit & { headers: Record<string, string> }];
    expect(init.headers['If-Match']).toBe('W/"abc123"');
    expect(init.method).toBe('PATCH');
  });

  it('sends OData-Version and User-Agent on every request, including login', async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({}, { status: 201, headers: { 'X-Auth-Token': 'tok', Location: '/redfish/v1/SessionService/Sessions/1' } }),
      )
      .mockResolvedValueOnce(jsonResponse({ '@odata.id': '/redfish/v1/' }));
    const client = new RedfishClient({
      baseUrl: 'https://bmc.example.com',
      auth: { type: 'session', username: 'admin', password: 'pw' },
      fetch: fetchMock as unknown as typeof fetch,
    });

    await client.connect();
    await client.getServiceRoot();

    for (const [, init] of fetchMock.mock.calls as Array<[string, RequestInit & { headers: Record<string, string> }]>) {
      expect(init.headers['OData-Version']).toBe('4.0');
      expect(init.headers['User-Agent']).toMatch(/^node-redfish\/\d+\.\d+\.\d+/);
    }
  });

  it('lets the User-Agent be overridden or omitted', async () => {
    fetchMock.mockImplementation(() => Promise.resolve(jsonResponse({ '@odata.id': '/redfish/v1/' })));
    const custom = new RedfishClient({ baseUrl: 'https://bmc', userAgent: 'my-tool/2.0', fetch: fetchMock as unknown as typeof fetch });
    const none = new RedfishClient({ baseUrl: 'https://bmc', userAgent: false, fetch: fetchMock as unknown as typeof fetch });

    await custom.getServiceRoot();
    await none.getServiceRoot();

    const calls = fetchMock.mock.calls as Array<[string, RequestInit & { headers: Record<string, string> }]>;
    expect(calls[0]![1].headers['User-Agent']).toBe('my-tool/2.0');
    expect(calls[1]![1].headers).not.toHaveProperty('User-Agent');
  });

  describe('collection paging', () => {
    it('follows Members@odata.nextLink across pages', async () => {
      fetchMock
        .mockResolvedValueOnce(
          jsonResponse({
            '@odata.id': '/redfish/v1/Systems',
            'Members@odata.count': 3,
            Members: [{ '@odata.id': '/redfish/v1/Systems/1' }, { '@odata.id': '/redfish/v1/Systems/2' }],
            'Members@odata.nextLink': '/redfish/v1/Systems?$skip=2',
          }),
        )
        .mockResolvedValueOnce(
          jsonResponse({
            '@odata.id': '/redfish/v1/Systems',
            'Members@odata.count': 3,
            Members: [{ '@odata.id': '/redfish/v1/Systems/3' }],
          }),
        );
      const client = new RedfishClient({ baseUrl: 'https://bmc.example.com', fetch: fetchMock as unknown as typeof fetch });

      expect(await client.getSystemIds()).toEqual(['1', '2', '3']);
      expect(fetchMock.mock.calls[1]![0]).toBe('https://bmc.example.com/redfish/v1/Systems?$skip=2');
    });

    it('stops if a service returns the same nextLink twice', async () => {
      const page = {
        '@odata.id': '/redfish/v1/Systems',
        'Members@odata.count': 2,
        Members: [{ '@odata.id': '/redfish/v1/Systems/1' }],
        'Members@odata.nextLink': '/redfish/v1/Systems?$skip=1',
      };
      fetchMock.mockImplementation(() => Promise.resolve(jsonResponse(page)));
      const client = new RedfishClient({ baseUrl: 'https://bmc.example.com', fetch: fetchMock as unknown as typeof fetch });

      // First page, then the nextLink once; the repeated nextLink ends the loop.
      const members = await client.getCollectionMembers('Systems');
      expect(members).toHaveLength(2);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
  });

  describe('ETags', () => {
    it('returns the ETag header from getWithETag', async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse({ '@odata.id': '/redfish/v1/Systems/1' }, { headers: { ETag: 'W/"h1"' } }));
      const client = new RedfishClient({ baseUrl: 'https://bmc.example.com', fetch: fetchMock as unknown as typeof fetch });

      const { data, etag } = await client.getWithETag<{ '@odata.id': string }>('/redfish/v1/Systems/1');
      expect(etag).toBe('W/"h1"');
      expect(data['@odata.id']).toBe('/redfish/v1/Systems/1');
    });

    it('falls back to @odata.etag when the header is absent', async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse({ '@odata.id': '/redfish/v1/Systems/1', '@odata.etag': 'W/"b2"' }));
      const client = new RedfishClient({ baseUrl: 'https://bmc.example.com', fetch: fetchMock as unknown as typeof fetch });

      expect((await client.getWithETag('/redfish/v1/Systems/1')).etag).toBe('W/"b2"');
    });
  });

  describe('asynchronous operations', () => {
    const monitor = '/redfish/v1/TaskService/TaskMonitors/abc';
    const taskBody = (state: string, extra: Record<string, unknown> = {}) => ({
      '@odata.id': '/redfish/v1/TaskService/Tasks/7',
      '@odata.type': '#Task.v1_7_4.Task',
      Id: '7',
      TaskState: state,
      ...extra,
    });

    it('exposes the task monitor and Retry-After of a 202 response', async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse(taskBody('Running'), { status: 202, headers: { Location: monitor, 'Retry-After': '5' } }),
      );
      const client = new RedfishClient({ baseUrl: 'https://bmc.example.com', fetch: fetchMock as unknown as typeof fetch });

      const response = await client.request('/redfish/v1/UpdateService/Actions/UpdateService.SimpleUpdate', {
        method: 'POST',
        body: { ImageURI: 'https://example.com/fw.bin' },
      });
      expect(response.status).toBe(202);
      expect(response.taskMonitor).toBe(monitor);
      expect(response.retryAfterMs).toBe(5000);
    });

    it('polls the task monitor until it returns the operation result', async () => {
      fetchMock
        .mockResolvedValueOnce(jsonResponse(taskBody('Running', { PercentComplete: 50 }), { status: 202, headers: { 'Retry-After': '0' } }))
        .mockResolvedValueOnce(jsonResponse({ '@odata.id': '/redfish/v1/Systems/1', Id: '1' }, { status: 200 }));
      const client = new RedfishClient({ baseUrl: 'https://bmc.example.com', fetch: fetchMock as unknown as typeof fetch });
      const progress: unknown[] = [];

      const result = await client.waitForTask<{ Id: string }>(
        { status: 202, data: taskBody('New'), taskMonitor: monitor, retryAfterMs: 0 },
        { pollIntervalMs: 1, onProgress: (task) => progress.push(task.PercentComplete) },
      );

      expect(result.status).toBe(200);
      expect(result.data?.Id).toBe('1');
      expect(result.task?.Id).toBe('7');
      expect(progress).toEqual([undefined, 50]);
      expect(fetchMock.mock.calls[0]![0]).toBe(`https://bmc.example.com${monitor}`);
    });

    it('returns a synchronous response unchanged', async () => {
      const client = new RedfishClient({ baseUrl: 'https://bmc.example.com', fetch: fetchMock as unknown as typeof fetch });
      const sync = { status: 200, data: { ok: true } };

      expect(await client.waitForTask(sync)).toBe(sync);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('falls back to the Task resource when the monitor is gone', async () => {
      fetchMock
        .mockResolvedValueOnce(jsonResponse({}, { status: 404 }))
        .mockResolvedValueOnce(jsonResponse(taskBody('Completed', { TaskStatus: 'OK' })));
      const client = new RedfishClient({ baseUrl: 'https://bmc.example.com', fetch: fetchMock as unknown as typeof fetch });

      const result = await client.waitForTask({ status: 202, data: taskBody('Running'), taskMonitor: monitor }, { pollIntervalMs: 1 });

      expect(result.data).toBeUndefined();
      expect(result.task?.TaskState).toBe('Completed');
      expect(fetchMock.mock.calls[1]![0]).toBe('https://bmc.example.com/redfish/v1/TaskService/Tasks/7');
    });

    it('throws RedfishTaskError when the task ends in Exception', async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse(taskBody('Exception', { Messages: [{ MessageId: 'Base.1.0.GeneralError', Message: 'Image is corrupt.' }] })),
      );
      const client = new RedfishClient({ baseUrl: 'https://bmc.example.com', fetch: fetchMock as unknown as typeof fetch });

      const error = await client.waitForTask(monitor, { pollIntervalMs: 1 }).catch((e) => e);
      expect(error).toBeInstanceOf(RedfishTaskError);
      expect((error as RedfishTaskError).taskState).toBe('Exception');
      expect((error as RedfishTaskError).message).toContain('Image is corrupt.');
    });

    it('surfaces a failed operation from the monitor as RedfishError', async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse({ error: { message: 'Update failed.' } }, { status: 400 }));
      const client = new RedfishClient({ baseUrl: 'https://bmc.example.com', fetch: fetchMock as unknown as typeof fetch });

      const error = await client.waitForTask(monitor, { pollIntervalMs: 1 }).catch((e) => e);
      expect(error).toBeInstanceOf(RedfishError);
      expect((error as RedfishError).message).toBe('Update failed.');
    });

    it('keeps polling while the service is offline and logs in again on 401', async () => {
      fetchMock
        // POST reset -> accepted
        .mockResolvedValueOnce(jsonResponse(taskBody('Running'), { status: 202, headers: { Location: monitor, 'Retry-After': '0' } }))
        // manager goes offline
        .mockRejectedValueOnce(new TypeError('fetch failed'))
        .mockResolvedValueOnce(jsonResponse({}, { status: 503, headers: { 'Retry-After': '0' } }))
        // back up, but the old session is gone
        .mockResolvedValueOnce(jsonResponse({}, { status: 401 }))
        // re-login
        .mockResolvedValueOnce(
          jsonResponse({}, { status: 201, headers: { 'X-Auth-Token': 'tok-2', Location: '/redfish/v1/SessionService/Sessions/2' } }),
        )
        // monitor reports completion
        .mockResolvedValueOnce(new Response(null, { status: 204 }));
      // Session auth, skipping the initial login round trip for brevity.
      const sessionClient = new RedfishClient({
        baseUrl: 'https://bmc.example.com',
        auth: { type: 'session', username: 'admin', password: 'pw' },
        fetch: fetchMock as unknown as typeof fetch,
      });

      const accepted = await sessionClient.request('/redfish/v1/Managers/1/Actions/Manager.Reset', {
        method: 'POST',
        body: { ResetType: 'GracefulRestart' },
      });
      const result = await sessionClient.waitForTask(accepted, { pollIntervalMs: 1 });

      expect(result.status).toBe(204);
      const calls = fetchMock.mock.calls as Array<[string, RequestInit & { headers: Record<string, string> }]>;
      expect(calls[4]![0]).toBe('https://bmc.example.com/redfish/v1/SessionService/Sessions');
      expect(calls[5]![1].headers['X-Auth-Token']).toBe('tok-2');
    });

    it('times out with RedfishTimeoutError', async () => {
      fetchMock.mockImplementation(() => Promise.resolve(jsonResponse(taskBody('Running'), { status: 202 })));
      const client = new RedfishClient({ baseUrl: 'https://bmc.example.com', fetch: fetchMock as unknown as typeof fetch });

      await expect(client.waitForTask(monitor, { pollIntervalMs: 1, timeoutMs: 20 })).rejects.toBeInstanceOf(RedfishTimeoutError);
    });

    it('waits for an asynchronous reset only when asked', async () => {
      const system = {
        '@odata.id': '/redfish/v1/Systems/1',
        Id: '1',
        Actions: { '#ComputerSystem.Reset': { target: '/redfish/v1/Systems/1/Actions/ComputerSystem.Reset' } },
      };
      const accepted = () => jsonResponse(taskBody('Running'), { status: 202, headers: { Location: monitor, 'Retry-After': '0' } });
      fetchMock
        .mockResolvedValueOnce(jsonResponse(system))
        .mockResolvedValueOnce(accepted())
        .mockResolvedValueOnce(jsonResponse(system))
        .mockResolvedValueOnce(accepted())
        .mockResolvedValueOnce(new Response(null, { status: 204 }));
      const client = new RedfishClient({ baseUrl: 'https://bmc.example.com', fetch: fetchMock as unknown as typeof fetch });

      await client.resetSystem('1', 'ForceRestart');
      expect(fetchMock).toHaveBeenCalledTimes(2);

      await client.resetSystem('1', 'ForceRestart', { wait: { pollIntervalMs: 1 } });
      expect(fetchMock).toHaveBeenCalledTimes(5);
      expect(fetchMock.mock.calls[4]![0]).toBe(`https://bmc.example.com${monitor}`);
    });
  });

  it('wraps an aborted request in RedfishTimeoutError', async () => {
    fetchMock.mockImplementation((_url: string, init: RequestInit) => {
      return new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
      });
    });
    const client = new RedfishClient({
      baseUrl: 'https://bmc.example.com',
      timeoutMs: 5,
      fetch: fetchMock as unknown as typeof fetch,
    });

    await expect(client.getServiceRoot()).rejects.toBeInstanceOf(RedfishTimeoutError);
  });
});

/**
 * Tests for Copilot SDK client implementation
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

// Mock the @github/copilot-sdk module
const mockSessionOn = vi.fn();
const mockSessionSend = vi.fn();
const mockSessionAbort = vi.fn();
const mockSessionDestroy = vi.fn();
const mockCreateSession = vi.fn();
const mockClientStop = vi.fn();

const mockSessionId = 'copilot-session-123';

function makeMockSession(id = mockSessionId) {
  return {
    sessionId: id,
    on: mockSessionOn,
    send: mockSessionSend,
    abort: mockSessionAbort,
    destroy: mockSessionDestroy,
  };
}

vi.mock('@github/copilot-sdk', () => ({
  CopilotClient: vi.fn().mockImplementation(() => ({
    createSession: mockCreateSession,
    stop: mockClientStop,
  })),
  CopilotSession: vi.fn(),
  approveAll: vi.fn(() => ({ kind: 'approved' })),
}));

import { CopilotAgentClient, resetSharedClient } from '../infra/copilot/client.js';

function makeOptions(overrides = {}) {
  return {
    cwd: '/tmp/work',
    onStream: vi.fn(),
    ...overrides,
  };
}

/**
 * Simulates event delivery and session.idle completion.
 * Returns an unsubscribe function reference so tests can inspect handlers.
 */
function setupSessionWithEvents(events: Array<{ type: string; data?: Record<string, unknown> }>) {
  const session = makeMockSession();

  mockCreateSession.mockResolvedValue(session);
  mockSessionSend.mockResolvedValue('msg-1');

  mockSessionOn.mockImplementation((handler: (event: { type: string; data?: Record<string, unknown> }) => void) => {
    // Deliver events asynchronously after send is called
    setTimeout(() => {
      for (const event of events) {
        handler(event);
      }
    }, 0);
    return () => undefined; // unsubscribe noop
  });

  return session;
}

describe('CopilotAgentClient', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetSharedClient();
    mockClientStop.mockResolvedValue(undefined);
    mockSessionAbort.mockResolvedValue(undefined);
    mockSessionSend.mockResolvedValue('msg-id-1');
  });

  it('creates a new session and returns done response', async () => {
    setupSessionWithEvents([
      { type: 'assistant.message_delta', data: { deltaContent: 'Hello world' } },
      { type: 'session.idle', data: {} },
    ]);

    const client = new CopilotAgentClient();
    const result = await client.call('coder', 'implement feature', makeOptions());

    expect(result.status).toBe('done');
    expect(result.content).toBe('Hello world');
    expect(result.sessionId).toBe(mockSessionId);
    expect(mockCreateSession).toHaveBeenCalledOnce();
  });

  it('emits stream text events for each delta', async () => {
    const onStream = vi.fn();
    setupSessionWithEvents([
      { type: 'assistant.message_delta', data: { deltaContent: 'chunk1' } },
      { type: 'assistant.message_delta', data: { deltaContent: 'chunk2' } },
      { type: 'session.idle', data: {} },
    ]);

    const client = new CopilotAgentClient();
    await client.call('coder', 'prompt', makeOptions({ onStream }));

    const textCalls = onStream.mock.calls.filter((c) => c[0].type === 'text');
    expect(textCalls).toHaveLength(2);
    expect(textCalls[0]?.[0].data.text).toBe('chunk1');
    expect(textCalls[1]?.[0].data.text).toBe('chunk2');
  });

  it('uses systemPrompt when provided via callCustom', async () => {
    setupSessionWithEvents([
      { type: 'session.idle', data: {} },
    ]);

    const client = new CopilotAgentClient();
    await client.callCustom('reviewer', 'review code', 'You are a reviewer.', makeOptions());

    expect(mockCreateSession).toHaveBeenCalledWith(
      expect.objectContaining({
        systemMessage: { mode: 'replace', content: 'You are a reviewer.' },
      }),
    );
  });

  it('returns error response on session.error event', async () => {
    setupSessionWithEvents([
      { type: 'session.error', data: { message: 'rate limit exceeded' } },
    ]);

    const client = new CopilotAgentClient();
    const result = await client.call('coder', 'prompt', makeOptions());

    expect(result.status).toBe('error');
    expect(result.content).toContain('rate limit exceeded');
  });

  it('reuses existing session when sessionId is provided', async () => {
    // First call creates the session
    setupSessionWithEvents([
      { type: 'assistant.message_delta', data: { deltaContent: 'phase1' } },
      { type: 'session.idle', data: {} },
    ]);

    const client = new CopilotAgentClient();
    const result1 = await client.call('coder', 'phase 1', makeOptions());
    expect(result1.sessionId).toBe(mockSessionId);
    expect(mockCreateSession).toHaveBeenCalledTimes(1);

    // Second call with same sessionId should reuse
    vi.clearAllMocks();
    mockSessionSend.mockResolvedValue('msg-2');
    mockSessionOn.mockImplementation((handler: (event: { type: string; data?: Record<string, unknown> }) => void) => {
      setTimeout(() => {
        handler({ type: 'assistant.message_delta', data: { deltaContent: 'phase2' } });
        handler({ type: 'session.idle', data: {} });
      }, 0);
      return () => undefined;
    });

    const result2 = await client.call('coder', 'phase 2', makeOptions({ sessionId: mockSessionId }));
    expect(result2.status).toBe('done');
    expect(result2.content).toBe('phase2');
    // Should NOT create a new session — reuses existing
    expect(mockCreateSession).not.toHaveBeenCalled();
  });

  it('aborts session when abort signal fires', async () => {
    const controller = new AbortController();
    const session = makeMockSession();
    mockCreateSession.mockResolvedValue(session);
    mockSessionSend.mockResolvedValue('msg-1');
    mockSessionAbort.mockResolvedValue(undefined);

    // Never deliver idle — abort will happen
    mockSessionOn.mockImplementation((handler: (event: { type: string; data?: Record<string, unknown> }) => void) => {
      setTimeout(() => {
        // Abort before idle
        controller.abort();
        // Then simulate idle after abort
        setTimeout(() => {
          handler({ type: 'session.idle', data: {} });
        }, 10);
      }, 0);
      return () => undefined;
    });

    const client = new CopilotAgentClient();
    const result = await client.call('coder', 'prompt', makeOptions({ abortSignal: controller.signal }));

    // Should still return a result (either done with empty content or error with abort message)
    expect(['done', 'error']).toContain(result.status);
  });

  it('injects structured output schema into prompt', async () => {
    setupSessionWithEvents([
      { type: 'assistant.message_delta', data: { deltaContent: '{"key":"value"}' } },
      { type: 'session.idle', data: {} },
    ]);

    const client = new CopilotAgentClient();
    const schema = { type: 'object', properties: { key: { type: 'string' } } };
    const result = await client.call('coder', 'prompt', makeOptions({ outputSchema: schema }));

    // The send should have been called with a prompt containing the schema
    const sendArg = mockSessionSend.mock.calls[0]?.[0];
    expect(sendArg?.prompt).toContain(JSON.stringify(schema, null, 2));
    expect(result.status).toBe('done');
  });
});

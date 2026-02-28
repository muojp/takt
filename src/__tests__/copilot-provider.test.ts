/**
 * Tests for Copilot provider implementation
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  mockCallCopilot,
  mockCallCopilotCustom,
} = vi.hoisted(() => ({
  mockCallCopilot: vi.fn(),
  mockCallCopilotCustom: vi.fn(),
}));

vi.mock('../infra/copilot/index.js', () => ({
  callCopilot: mockCallCopilot,
  callCopilotCustom: mockCallCopilotCustom,
}));

import { CopilotProvider } from '../infra/providers/copilot.js';
import { ProviderRegistry } from '../infra/providers/index.js';

function doneResponse(persona: string) {
  return {
    persona,
    status: 'done' as const,
    content: 'ok',
    timestamp: new Date(),
  };
}

describe('CopilotProvider', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should throw when claudeAgent is specified', () => {
    const provider = new CopilotProvider();

    expect(() => provider.setup({
      name: 'test',
      claudeAgent: 'some-agent',
    })).toThrow('Claude Code agent calls are not supported by the Copilot provider');
  });

  it('should throw when claudeSkill is specified', () => {
    const provider = new CopilotProvider();

    expect(() => provider.setup({
      name: 'test',
      claudeSkill: 'some-skill',
    })).toThrow('Claude Code skill calls are not supported by the Copilot provider');
  });

  it('should delegate to callCopilot when no systemPrompt', async () => {
    mockCallCopilot.mockResolvedValue(doneResponse('coder'));

    const provider = new CopilotProvider();
    const agent = provider.setup({ name: 'coder' });

    await agent.call('implement feature', {
      cwd: '/tmp/work',
      model: 'gpt-4.1',
      sessionId: 'sess-1',
      permissionMode: 'edit',
    });

    expect(mockCallCopilot).toHaveBeenCalledWith(
      'coder',
      'implement feature',
      expect.objectContaining({
        cwd: '/tmp/work',
        model: 'gpt-4.1',
        sessionId: 'sess-1',
        permissionMode: 'edit',
      }),
    );
  });

  it('should delegate to callCopilotCustom when systemPrompt is specified', async () => {
    mockCallCopilotCustom.mockResolvedValue(doneResponse('reviewer'));

    const provider = new CopilotProvider();
    const agent = provider.setup({
      name: 'reviewer',
      systemPrompt: 'You are a strict reviewer.',
    });

    await agent.call('review this code', { cwd: '/tmp/work' });

    expect(mockCallCopilotCustom).toHaveBeenCalledWith(
      'reviewer',
      'review this code',
      'You are a strict reviewer.',
      expect.objectContaining({ cwd: '/tmp/work' }),
    );
  });

  it('should ignore allowedTools with a log warning', async () => {
    mockCallCopilot.mockResolvedValue(doneResponse('coder'));

    const provider = new CopilotProvider();
    const agent = provider.setup({ name: 'coder' });

    // Should not throw, just log
    await expect(
      agent.call('prompt', { cwd: '/tmp/work', allowedTools: ['Read', 'Write'] }),
    ).resolves.toBeDefined();
  });

  it('should ignore mcpServers with a log warning', async () => {
    mockCallCopilot.mockResolvedValue(doneResponse('coder'));

    const provider = new CopilotProvider();
    const agent = provider.setup({ name: 'coder' });

    await expect(
      agent.call('prompt', {
        cwd: '/tmp/work',
        mcpServers: { myServer: { command: 'npx', args: ['-y', 'some-server'], tools: ['*'] } },
      }),
    ).resolves.toBeDefined();
  });

  it('should pass outputSchema through to copilot options', async () => {
    mockCallCopilot.mockResolvedValue(doneResponse('coder'));

    const provider = new CopilotProvider();
    const agent = provider.setup({ name: 'coder' });
    const schema = { type: 'object', properties: { result: { type: 'string' } } };

    await agent.call('prompt', { cwd: '/tmp/work', outputSchema: schema });

    expect(mockCallCopilot).toHaveBeenCalledWith(
      'coder',
      'prompt',
      expect.objectContaining({ outputSchema: schema }),
    );
  });
});

describe('ProviderRegistry with Copilot', () => {
  it('should return Copilot provider from registry', () => {
    ProviderRegistry.resetInstance();
    const registry = ProviderRegistry.getInstance();
    const provider = registry.get('copilot');

    expect(provider).toBeDefined();
    expect(provider).toBeInstanceOf(CopilotProvider);
  });
});

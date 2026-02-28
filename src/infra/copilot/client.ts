/**
 * GitHub Copilot SDK integration for agent interactions
 *
 * Uses @github/copilot-sdk for native TypeScript integration.
 */

import { CopilotClient, CopilotSession, approveAll } from '@github/copilot-sdk';
import type { AgentResponse } from '../../core/models/index.js';
import { createLogger, getErrorMessage, parseStructuredOutput } from '../../shared/utils/index.js';
import type { CopilotCallOptions } from './types.js';

export type { CopilotCallOptions } from './types.js';

const log = createLogger('copilot-sdk');

const DEFAULT_MODEL = 'gpt-4.1';
const COPILOT_IDLE_TIMEOUT_MS = 10 * 60 * 1000;
const COPILOT_ABORTED_MESSAGE = 'Copilot execution aborted';
const COPILOT_RETRY_MAX_ATTEMPTS = 3;
const COPILOT_RETRY_BASE_DELAY_MS = 250;

interface SharedClient {
  client: CopilotClient;
  cliUrl: string | undefined;
}

let sharedClient: SharedClient | null = null;
// Map from TAKT session ID to CopilotSession (for session reuse across 3-phase execution)
const sessionMap = new Map<string, CopilotSession>();

function getOrCreateClient(cliUrl?: string): CopilotClient {
  if (sharedClient && sharedClient.cliUrl === cliUrl) {
    return sharedClient.client;
  }
  if (sharedClient) {
    void sharedClient.client.stop().catch(() => undefined);
  }
  const client = new CopilotClient({ cliUrl });
  sharedClient = { client, cliUrl };
  return client;
}

export function resetSharedClient(): void {
  if (sharedClient) {
    void sharedClient.client.stop().catch(() => undefined);
    sharedClient = null;
  }
  sessionMap.clear();
}

/** Build a prompt suffix that instructs the agent to return JSON matching the schema */
function buildStructuredOutputSuffix(schema: Record<string, unknown>): string {
  return [
    '',
    '---',
    'IMPORTANT: You MUST respond with ONLY a valid JSON object matching this schema. No other text, no markdown code blocks, no explanation.',
    '```',
    JSON.stringify(schema, null, 2),
    '```',
  ].join('\n');
}

/**
 * Client for GitHub Copilot SDK agent interactions.
 *
 * Handles session management, streaming event conversion,
 * permission auto-reply, and response processing.
 */
export class CopilotAgentClient {
  private isRetriableError(message: string, aborted: boolean): boolean {
    if (aborted) return false;
    const lower = message.toLowerCase();
    return [
      'transport error',
      'network error',
      'econnreset',
      'etimedout',
      'fetch failed',
      'timeout',
    ].some((pattern) => lower.includes(pattern));
  }

  private async waitForRetryDelay(attempt: number, signal?: AbortSignal): Promise<void> {
    const delayMs = COPILOT_RETRY_BASE_DELAY_MS * (2 ** Math.max(0, attempt - 1));
    await new Promise<void>((resolve, reject) => {
      const timeoutId = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, delayMs);

      const onAbort = (): void => {
        clearTimeout(timeoutId);
        signal?.removeEventListener('abort', onAbort);
        reject(new Error(COPILOT_ABORTED_MESSAGE));
      };

      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }
    });
  }

  async call(
    agentType: string,
    prompt: string,
    options: CopilotCallOptions,
  ): Promise<AgentResponse> {
    const model = options.model ?? DEFAULT_MODEL;
    const basePrompt = options.systemPrompt
      ? `${options.systemPrompt}\n\n${prompt}`
      : prompt;
    const fullPrompt = options.outputSchema
      ? `${basePrompt}${buildStructuredOutputSuffix(options.outputSchema)}`
      : basePrompt;

    for (let attempt = 1; attempt <= COPILOT_RETRY_MAX_ATTEMPTS; attempt++) {
      let idleTimeoutId: ReturnType<typeof setTimeout> | undefined;
      let aborted = false;
      let session: CopilotSession | undefined;
      let copilotSessionId: string | undefined = options.sessionId;

      const onExternalAbort = (): void => {
        aborted = true;
        if (session) {
          void session.abort().catch(() => undefined);
        }
      };

      if (options.abortSignal) {
        if (options.abortSignal.aborted) {
          aborted = true;
        } else {
          options.abortSignal.addEventListener('abort', onExternalAbort, { once: true });
        }
      }

      try {
        log.debug('Starting Copilot session', {
          agentType,
          model,
          hasSystemPrompt: !!options.systemPrompt,
          resumeSession: !!options.sessionId,
          attempt,
        });

        const client = getOrCreateClient(options.cliUrl);

        // Reuse existing session if sessionId is provided and present in map
        if (options.sessionId && sessionMap.has(options.sessionId)) {
          session = sessionMap.get(options.sessionId)!;
          copilotSessionId = session.sessionId;
          log.debug('Resuming existing Copilot session', { sessionId: copilotSessionId });
        } else {
          // Create a new session
          session = await client.createSession({
            model,
            streaming: true,
            workingDirectory: options.cwd,
            onPermissionRequest: approveAll,
            ...(options.systemPrompt
              ? { systemMessage: { mode: 'replace' as const, content: options.systemPrompt } }
              : {}),
          });
          copilotSessionId = session.sessionId;
          log.debug('Created new Copilot session', { sessionId: copilotSessionId });
        }

        // Store session for future phases
        if (copilotSessionId) {
          sessionMap.set(copilotSessionId, session);
        }

        let content = '';
        let success = true;
        let failureMessage = '';

        const result = await new Promise<{ content: string; success: boolean; failureMessage: string }>(
          (resolve, reject) => {
            const unsubscribe = session!.on((event) => {
              // Reset idle timeout on any event
              if (idleTimeoutId !== undefined) {
                clearTimeout(idleTimeoutId);
              }
              idleTimeoutId = setTimeout(() => {
                unsubscribe();
                resolve({
                  content,
                  success: false,
                  failureMessage: `Copilot stream timed out after ${Math.floor(COPILOT_IDLE_TIMEOUT_MS / 60000)} minutes`,
                });
              }, COPILOT_IDLE_TIMEOUT_MS);

              if (event.type === 'assistant.message_delta') {
                const delta = event.data.deltaContent;
                if (delta) {
                  content += delta;
                  options.onStream?.({ type: 'text', data: { text: delta } });
                }
              } else if (event.type === 'assistant.message') {
                // Use the final complete message if available
                if (event.data.content) {
                  content = event.data.content;
                }
              } else if (event.type === 'session.idle') {
                clearTimeout(idleTimeoutId);
                idleTimeoutId = undefined;
                unsubscribe();
                resolve({ content, success: true, failureMessage: '' });
              } else if (event.type === 'session.error') {
                const errorData = event.data as { message?: string };
                clearTimeout(idleTimeoutId);
                idleTimeoutId = undefined;
                unsubscribe();
                resolve({
                  content,
                  success: false,
                  failureMessage: errorData.message ?? 'Copilot session error',
                });
              }
            });

            // Start the idle timeout
            idleTimeoutId = setTimeout(() => {
              unsubscribe();
              resolve({
                content,
                success: false,
                failureMessage: `Copilot stream timed out after ${Math.floor(COPILOT_IDLE_TIMEOUT_MS / 60000)} minutes`,
              });
            }, COPILOT_IDLE_TIMEOUT_MS);

            // Send the message
            session!.send({ prompt: fullPrompt }).catch((err: unknown) => {
              clearTimeout(idleTimeoutId);
              idleTimeoutId = undefined;
              unsubscribe();
              reject(err);
            });
          }
        );

        content = result.content;
        success = result.success;
        failureMessage = result.failureMessage;

        if (!success) {
          const retriable = this.isRetriableError(failureMessage, aborted);
          if (retriable && attempt < COPILOT_RETRY_MAX_ATTEMPTS) {
            log.info('Retrying Copilot call after transient failure', { agentType, attempt, failureMessage });
            await this.waitForRetryDelay(attempt, options.abortSignal);
            continue;
          }

          const message = aborted ? COPILOT_ABORTED_MESSAGE : (failureMessage || 'Copilot execution failed');
          options.onStream?.({
            type: 'result',
            data: { result: '', success: false, error: message, sessionId: copilotSessionId ?? '' },
          });
          return {
            persona: agentType,
            status: 'error',
            content: message,
            timestamp: new Date(),
            sessionId: copilotSessionId,
          };
        }

        const trimmed = content.trim();
        const structuredOutput = parseStructuredOutput(trimmed, !!options.outputSchema);
        options.onStream?.({
          type: 'result',
          data: { result: trimmed, success: true, sessionId: copilotSessionId ?? '' },
        });

        return {
          persona: agentType,
          status: 'done',
          content: trimmed,
          timestamp: new Date(),
          sessionId: copilotSessionId,
          structuredOutput,
        };
      } catch (error) {
        const message = getErrorMessage(error);
        const errorMessage = aborted ? COPILOT_ABORTED_MESSAGE : message;

        const retriable = this.isRetriableError(errorMessage, aborted);
        if (retriable && attempt < COPILOT_RETRY_MAX_ATTEMPTS) {
          log.info('Retrying Copilot call after exception', { agentType, attempt, errorMessage });
          await this.waitForRetryDelay(attempt, options.abortSignal);
          continue;
        }

        if (copilotSessionId) {
          options.onStream?.({
            type: 'result',
            data: { result: '', success: false, error: errorMessage, sessionId: copilotSessionId },
          });
        }

        return {
          persona: agentType,
          status: 'error',
          content: errorMessage,
          timestamp: new Date(),
          sessionId: copilotSessionId,
        };
      } finally {
        if (idleTimeoutId !== undefined) {
          clearTimeout(idleTimeoutId);
        }
        options.abortSignal?.removeEventListener('abort', onExternalAbort);
      }
    }

    throw new Error('Unreachable: Copilot retry loop exhausted without returning');
  }

  async callCustom(
    agentName: string,
    prompt: string,
    systemPrompt: string,
    options: CopilotCallOptions,
  ): Promise<AgentResponse> {
    return this.call(agentName, prompt, { ...options, systemPrompt });
  }
}

const defaultClient = new CopilotAgentClient();

export async function callCopilot(
  agentType: string,
  prompt: string,
  options: CopilotCallOptions,
): Promise<AgentResponse> {
  return defaultClient.call(agentType, prompt, options);
}

export async function callCopilotCustom(
  agentName: string,
  prompt: string,
  systemPrompt: string,
  options: CopilotCallOptions,
): Promise<AgentResponse> {
  return defaultClient.callCustom(agentName, prompt, systemPrompt, options);
}

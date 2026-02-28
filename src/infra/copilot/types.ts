/**
 * Type definitions for GitHub Copilot SDK integration
 */

import type { StreamCallback } from '../claude/index.js';
import type { PermissionMode } from '../../core/models/index.js';

/** Options for calling the Copilot SDK */
export interface CopilotCallOptions {
  cwd: string;
  abortSignal?: AbortSignal;
  sessionId?: string;
  model?: string;
  systemPrompt?: string;
  permissionMode?: PermissionMode;
  onStream?: StreamCallback;
  /** URL of an existing Copilot CLI server (e.g. "localhost:4321") */
  cliUrl?: string;
  outputSchema?: Record<string, unknown>;
}

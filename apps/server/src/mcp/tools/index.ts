import type { McpTool } from '../tool.js';
import { answerQuestionsTool } from './answer-questions.js';
import { cancelRunTool } from './cancel-run.js';
import { getRunMetricsTool } from './get-run-metrics.js';
import { getRunStatusTool } from './get-run-status.js';
import { listRunsTool } from './list-runs.js';
import { resumeRunTool } from './resume-run.js';
import { startRunTool } from './start-run.js';
import { submitSignInCodeTool } from './submit-sign-in-code.js';
import { whoamiTool } from './whoami.js';

/** Every MCP tool the server offers. Add new tools here, one line each. */
export const tools: McpTool[] = [
  whoamiTool,
  startRunTool,
  getRunStatusTool,
  listRunsTool,
  answerQuestionsTool,
  submitSignInCodeTool,
  cancelRunTool,
  resumeRunTool,
  getRunMetricsTool,
];

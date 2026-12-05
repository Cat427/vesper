import { BashTool } from './bash.js';
import { EditTool, ReadTool, WriteTool } from './files.js';
import { ExitPlanModeTool, TodoTool, WebFetchTool } from './misc.js';
import { GlobTool, GrepTool, LsTool } from './search.js';
import type { AnyTool } from './types.js';

export const BUILTIN_TOOLS: AnyTool[] = [ReadTool, EditTool, WriteTool, BashTool, GlobTool, GrepTool, LsTool, TodoTool, WebFetchTool, ExitPlanModeTool];

export function toolSpecs(tools: AnyTool[]) {
  return tools.map((t) => ({
    type: 'function' as const,
    function: { name: t.name, description: t.description, parameters: t.parameters },
  }));
}

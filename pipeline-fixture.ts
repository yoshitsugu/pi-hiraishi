import type { ExtensionToolContext } from '@earendil-works/pi-coding-agent';
import { runToolCall } from '@earendil-works/pi-agent-core';

export const throughPi = (definition: any, ctx: ExtensionToolContext, input: unknown, argumentsError?: string): Promise<any> => {
  const tool = { ...definition, execute: (id: string, args: unknown, signal: AbortSignal | undefined, onUpdate: any) => definition.execute(id, args, signal, onUpdate, ctx) };
  return runToolCall({ type: 'toolCall', id: 'call-pipeline', name: definition.name, arguments: input as any, ...(argumentsError !== undefined ? { argumentsError } : {}) }, {
    tools: [tool], assistantMessage: { content: [] }, context: { messages: [], tools: [tool] },
  } as any);
};

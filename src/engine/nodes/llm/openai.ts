import OpenAI from 'openai';
import type { ChatMessage, ExecutionOptions, ResolvedProvider } from '../base.js';
import type { ToolDefinition } from '../../tools/index.js';
import { NodeExecutionError } from '../../../utils/errors.js';
import { extractImagesFromText } from '../../../utils/file-extractor.js';
import type { LLMNodeData, ProviderCallResult, ExecutedToolCall } from './types.js';
import {
  DEFAULT_OPENAI_MODEL,
  DEFAULT_TEMPERATURE,
  DEFAULT_MAX_TOKENS,
  DEFAULT_MAX_TOOL_CALLS,
  DEFAULT_TOOL_EXECUTION_MODE,
} from './constants.js';
import { applyExtraParams, callWithUnsupportedParamRetry, buildToolErrorSummary, withToolCalls, resolveTools, toToolBatchItem, runToolBatch, type ToolBatchItem, type LlmLoopState } from './utils.js';
import { RunSuspended } from '../../suspend.js';
import { config } from '../../../config/index.js';

/**
 * Build initial messages array with system prompt, history, and user message
 */
function buildInitialMessages(
  systemPrompt: string | undefined,
  conversationHistory: ChatMessage[],
  userPrompt: string
): OpenAI.Chat.ChatCompletionMessageParam[] {
  const messages: OpenAI.Chat.ChatCompletionMessageParam[] = [];

  if (systemPrompt) {
    messages.push({ role: 'system', content: systemPrompt });
  }

  for (const msg of conversationHistory) {
    messages.push({ role: msg.role, content: msg.content });
  }

  const { text: cleanedPrompt, images } = extractImagesFromText(userPrompt);
  if (images.length > 0) {
    const content: OpenAI.Chat.ChatCompletionContentPart[] = images.map((img) => ({
      type: 'image_url' as const,
      image_url: { url: `data:${img.mimeType};base64,${img.data}` },
    }));
    if (cleanedPrompt) {
      content.push({ type: 'text', text: cleanedPrompt });
    }
    messages.push({ role: 'user', content });
  }
  else {
    messages.push({ role: 'user', content: userPrompt });
  }

  return messages;
}

interface ApiCallParams {
  client: OpenAI;
  model: string;
  messages: OpenAI.Chat.ChatCompletionMessageParam[];
  temperature: number;
  maxTokens: number;
  usesLegacyMaxTokens: boolean;
  tools: OpenAI.Chat.ChatCompletionTool[] | undefined;
  extraParams: Record<string, unknown> | undefined;
}

/**
 * Make a single API call to OpenAI, wrapping errors
 */
async function makeApiCall(params: ApiCallParams): Promise<OpenAI.Chat.Completions.ChatCompletion> {
  const { client, model, messages, temperature, maxTokens, usesLegacyMaxTokens, tools, extraParams } = params;

  try {
    return await callWithUnsupportedParamRetry(
      model,
      applyExtraParams({
        model,
        messages,
        temperature,
        ...(usesLegacyMaxTokens ? { max_tokens: maxTokens } : { max_completion_tokens: maxTokens }),
        tools,
        stream: false as const,
      }, extraParams),
      (body) => client.chat.completions.create(body),
      (error) => (error instanceof OpenAI.APIError && error.status === 400 ? error.message : undefined)
    );
  }
  catch (error) {
    if (error instanceof OpenAI.APIError) {
      throw new NodeExecutionError(
        `OpenAI API error: ${error.status} ${error.message}`,
        { response: { status: error.status, body: error.message } }
      );
    }
    throw error;
  }
}

/**
 * Call OpenAI API with tool support
 */
export async function callOpenAI(
  data: LLMNodeData,
  provider: ResolvedProvider,
  systemPrompt: string | undefined,
  userPrompt: string,
  conversationHistory: ChatMessage[],
  options: ExecutionOptions,
  nodeId: string
): Promise<ProviderCallResult> {
  // Keyless OpenAI-compatible endpoints (local vLLM, LM Studio) still need a non-empty key for the SDK
  const client = new OpenAI({
    apiKey: provider.apiKey || 'not-needed',
    baseURL: provider.baseUrl,
  });

  // Resuming after an agent tool paused on human nodes: continue that tool batch
  const resume = options.resumeState as LlmLoopState<OpenAI.Chat.ChatCompletionMessageParam[], typeof initialUsage> | undefined;
  const initialUsage = {
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    reasoningTokens: 0,
  };
  const messages = resume?.conversation ?? buildInitialMessages(systemPrompt, conversationHistory, userPrompt);

  // Resolve builtin tools to get their full definitions (with parameters)
  const resolvedTools = resolveTools(data.tools, options.clientTools, nodeId);

  // Convert tools to OpenAI format
  const openaiTools: OpenAI.Chat.ChatCompletionTool[] | undefined = resolvedTools?.map((tool) => ({
    type: 'function' as const,
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    },
  }));

  const toolMap = new Map<string, ToolDefinition>();
  resolvedTools?.forEach((tool) => toolMap.set(tool.name, tool));

  // Prepare API call params
  const model = data.model || DEFAULT_OPENAI_MODEL;
  const usesLegacyMaxTokens = /^gpt-(3\.5|4(?!o))/.test(model);
  const apiParams: ApiCallParams = {
    client,
    model,
    messages,
    temperature: data.temperature ?? DEFAULT_TEMPERATURE,
    maxTokens: data.maxTokens ?? DEFAULT_MAX_TOKENS,
    usesLegacyMaxTokens,
    tools: openaiTools,
    extraParams: data.extraParams,
  };

  // Config limit overrides node settings if defined
  const nodeMaxToolCalls = data.maxToolCalls ?? DEFAULT_MAX_TOOL_CALLS;
  const maxIterations = config.llm.maxToolCalls !== undefined
    ? Math.min(nodeMaxToolCalls, config.llm.maxToolCalls)
    : nodeMaxToolCalls;
  const executionMode = data.toolExecutionMode ?? DEFAULT_TOOL_EXECUTION_MODE;
  const totalUsage = resume?.usage ?? initialUsage;
  const executedToolCalls: ExecutedToolCall[] = resume?.executedToolCalls ?? [];
  let iterations = resume?.iterations ?? 0;
  let batch: ToolBatchItem[] | undefined = resume?.batch;

  // Tool loop: call API until no more tool calls or max iterations
  while (true) {
    if (!batch) {
      // Guard: max iterations exceeded
      if (iterations >= maxIterations) {
        throw new NodeExecutionError(
          `Exceeded maximum tool call iterations (${maxIterations}).\nTools called:\n${buildToolErrorSummary(executedToolCalls)}`,
          { toolCalls: executedToolCalls }
        );
      }
      iterations++;

      const completion = await makeApiCall(apiParams).catch((error: unknown) => {
        throw withToolCalls(error, executedToolCalls);
      });
      totalUsage.inputTokens += completion.usage?.prompt_tokens ?? 0;
      totalUsage.outputTokens += completion.usage?.completion_tokens ?? 0;
      // OpenAI-specific: cached and reasoning tokens
      const promptDetails = completion.usage?.prompt_tokens_details as { cached_tokens?: number } | undefined;
      const completionDetails = completion.usage?.completion_tokens_details as { reasoning_tokens?: number } | undefined;
      // DeepSeek reports cache hits as a top-level field instead of prompt_tokens_details
      const deepseekUsage = completion.usage as { prompt_cache_hit_tokens?: number } | undefined;
      totalUsage.cachedTokens += promptDetails?.cached_tokens ?? deepseekUsage?.prompt_cache_hit_tokens ?? 0;
      totalUsage.reasoningTokens += completionDetails?.reasoning_tokens ?? 0;

      const choice = completion.choices[0];
      if (!choice) {
        throw new NodeExecutionError('OpenAI returned no choices', { toolCalls: executedToolCalls });
      }

      const assistantMessage = choice.message;
      // Only function tool calls are supported (we never register custom tools)
      const toolCalls = (assistantMessage.tool_calls ?? []).filter(
        (tc): tc is OpenAI.Chat.ChatCompletionMessageFunctionToolCall => tc.type === 'function'
      );

      // Done: no tool calls requested
      if (toolCalls.length === 0) {
        // Build usage object, only include optional fields if non-zero
        const usage: ProviderCallResult['usage'] = {
          inputTokens: totalUsage.inputTokens,
          outputTokens: totalUsage.outputTokens,
        };
        if (totalUsage.cachedTokens > 0) usage.cachedTokens = totalUsage.cachedTokens;
        if (totalUsage.reasoningTokens > 0) usage.reasoningTokens = totalUsage.reasoningTokens;

        return {
          response: assistantMessage.content ?? '',
          usage,
          toolCalls: executedToolCalls.length > 0 ? executedToolCalls : undefined,
        };
      }

      messages.push(assistantMessage);
      batch = toolCalls.map((toolCall) => toToolBatchItem(toolCall.id, toolCall.function.name, toolCall.function.arguments, toolMap));
    }

    // Execute tools; an agent tool waiting on a human pauses the node with the loop state
    const requests = await runToolBatch(batch, executionMode, toolMap, options, nodeId);
    if (requests.length > 0) {
      const state: LlmLoopState<OpenAI.Chat.ChatCompletionMessageParam[], typeof totalUsage> = { conversation: messages, iterations, usage: totalUsage, executedToolCalls, batch };
      throw new RunSuspended(requests, state);
    }

    for (const item of batch) {
      executedToolCalls.push({ id: item.id, name: item.name, input: item.input, result: item.result });
      messages.push({
        role: 'tool',
        tool_call_id: item.id,
        content: JSON.stringify(item.result),
      });
    }
    batch = undefined;
  }
}

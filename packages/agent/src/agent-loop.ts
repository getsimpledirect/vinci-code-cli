/**
 * Agent loop that works with AgentMessage throughout.
 * Transforms to Message[] only at the LLM call boundary.
 */

import {
	type AssistantMessage,
	type Context,
	EventStream,
	streamSimple,
	type ToolResultMessage,
	validateToolArguments,
} from "@earendil-works/pi-ai/compat";
import type {
	AgentContext,
	AgentEvent,
	AgentLoopConfig,
	AgentMessage,
	AgentTool,
	AgentToolCall,
	AgentToolResult,
	StreamFn,
} from "./types.ts";
import { vinciCoerceArguments } from "./vinci-coerce.ts";

export type AgentEventSink = (event: AgentEvent) => Promise<void> | void;

/**
 * VINCI_CODE only: small models occasionally emit a *synonym* for a real tool name — `editor` or
 * `edit_file` for `edit`, `write_file` for `write`, `run_command` for `bash`, and so on. Upstream
 * then fails the call with "Tool <name> not found", which for a non-programmer surfaces as an
 * alarming red error plus a wasted round-trip (the model usually recovers on the next try, but the
 * user has already seen the mess). We fold a known synonym onto the REAL tool name *before* the tool
 * is resolved and before any extension tool hook fires. Two properties matter:
 *   1. The call then succeeds on the first try (and the tool's own prepareArguments — e.g. edit's
 *      JSON-string `edits` coercion — runs, which it can't when resolution fails on the name).
 *   2. The guard / scope / loop-break hooks still see the CANONICAL name, so their name-keyed checks
 *      (block bash `rm -rf`, confirm a wholesale `write` overwrite…) are NOT bypassed. An additive
 *      alias *tool* would route around them — this deliberately does not.
 * It only ever rewrites when the canonical tool actually exists in this turn's tool list, so it can
 * never invent a capability. Fully gated: with VINCI_CODE unset, upstream Pi behavior is unchanged.
 */
const VINCI_TOOL_SYNONYMS: Record<string, string> = {
	// → edit
	editor: "edit",
	edit_file: "edit",
	editfile: "edit",
	str_replace_editor: "edit",
	str_replace_based_edit_tool: "edit",
	apply_patch: "edit",
	// → write
	write_file: "write",
	writefile: "write",
	create_file: "write",
	createfile: "write",
	// → read
	read_file: "read",
	readfile: "read",
	view_file: "read",
	// → ls
	list_files: "ls",
	list_directory: "ls",
	// → bash
	run_command: "bash",
	execute_command: "bash",
	shell: "bash",
};

// START is time-to-first-content, which legitimately includes gateway queue-wait behind the shared
// inference cluster's concurrency ceiling, big-context prefill, and a reasoning model thinking before
// its first visible token. A live 0.0.10 customer saw a false "provider stopped responding" here while
// the request was slow-but-alive (measured: DeepInfra itself is fast, so the delay is queue/prefill).
// Give the first token generous room. IDLE was 60s on the measurement that "once tokens flow, gaps
// are tiny (max ~5s)" — true for chat-shaped turns, FALSE for one large tool call. Measured in a live
// session on 2026-07-21 (a React/SVG build): 8 idle timeouts against 2 start timeouts, all clustered
// on generating one big file. The deadline below refreshes only on a CONTENT event, so a provider
// composing a long tool-call argument without streaming partials reads as dead air and a healthy
// request is killed mid-generation — exactly on the "build me a whole thing" tasks that show the
// product at its best.
//
// 180s is a threshold change, not a cure: it buys headroom for large generations while still catching
// a provider that has genuinely gone away. The real fix is a gateway heartbeat during dead-air (#23),
// and a client that can tell "composing" from "gone" rather than inferring it from silence.
const VINCI_STREAM_START_TIMEOUT_MS = 210_000;
export const VINCI_STREAM_IDLE_TIMEOUT_MS = 180_000;

function vinciTimeout(name: string, fallback: number): number {
	const parsed = Number.parseInt(process.env[name] ?? "", 10);
	return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function isVinciContentEvent(event: unknown): boolean {
	if (typeof event !== "object" || event === null) return false;
	const type = (event as { type?: unknown }).type;
	if (type === "text_delta" || type === "thinking_delta") {
		const delta = (event as { delta?: unknown }).delta;
		return typeof delta === "string" && delta.length > 0;
	}
	return type === "toolcall_start" || type === "toolcall_delta" || type === "toolcall_end";
}

async function* withVinciStreamWatchdog<T>(source: AsyncIterable<T>, controller: AbortController): AsyncGenerator<T> {
	const iterator = source[Symbol.asyncIterator]();
	const startTimeoutMs = vinciTimeout("VINCI_STREAM_START_TIMEOUT_MS", VINCI_STREAM_START_TIMEOUT_MS);
	const idleTimeoutMs = vinciTimeout("VINCI_STREAM_IDLE_TIMEOUT_MS", VINCI_STREAM_IDLE_TIMEOUT_MS);
	let timeoutMs = startTimeoutMs;
	let deadline = Date.now() + timeoutMs;
	while (true) {
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			const next = await Promise.race([
				iterator.next(),
				new Promise<never>((_resolve, reject) => {
					timer = setTimeout(
						() => reject(new Error(`Provider stream timed out after ${timeoutMs}ms without a content event`)),
						Math.max(0, deadline - Date.now()),
					);
				}),
			]);
			if (next.done) return;
			if (isVinciContentEvent(next.value)) {
				timeoutMs = idleTimeoutMs;
				deadline = Date.now() + timeoutMs;
			}
			yield next.value;
		} catch (error) {
			controller.abort();
			throw error;
		} finally {
			if (timer) clearTimeout(timer);
		}
	}
}

/**
 * [vinci] The built-in tool a tool-name synonym stands for (case-insensitive), or `name` itself when it is
 * not a synonym. Pure: it does not look at which tools exist (the streamed-output mask classifies a call
 * by it from the moment its name is known, before the end-of-stream fold below).
 */
export function vinciCanonicalToolName(name: string): string {
	const key = name.toLowerCase();
	return Object.hasOwn(VINCI_TOOL_SYNONYMS, key) ? VINCI_TOOL_SYNONYMS[key] : name;
}

export function vinciNormalizeToolName(name: string, tools: readonly AgentTool[] | undefined): string {
	const canonical = VINCI_TOOL_SYNONYMS[name.toLowerCase()];
	if (canonical && canonical !== name && tools?.some((t) => t.name === canonical)) {
		return canonical;
	}
	return name;
}

/**
 * Fold every tool call in a freshly produced assistant message onto the real tool name, in place,
 * BEFORE the message is emitted — so the settled render, the transcript, tool resolution and the
 * extension guard hooks all see the canonical name. No-op unless VINCI_CODE=1.
 */
function vinciNormalizeToolCalls(message: AssistantMessage, tools: readonly AgentTool[] | undefined): void {
	if (process.env.VINCI_CODE !== "1") {
		return;
	}
	for (const part of message.content) {
		if (part.type === "toolCall") {
			const canonical = vinciNormalizeToolName(part.name, tools);
			if (canonical !== part.name) {
				part.name = canonical;
			}
		}
	}
}

/**
 * Start an agent loop with a new prompt message.
 * The prompt is added to the context and events are emitted for it.
 */
export function agentLoop(
	prompts: AgentMessage[],
	context: AgentContext,
	config: AgentLoopConfig,
	signal?: AbortSignal,
	streamFn?: StreamFn,
): EventStream<AgentEvent, AgentMessage[]> {
	const stream = createAgentStream();

	void runAgentLoop(
		prompts,
		context,
		config,
		async (event) => {
			stream.push(event);
		},
		signal,
		streamFn,
	).then((messages) => {
		stream.end(messages);
	});

	return stream;
}

/**
 * Continue an agent loop from the current context without adding a new message.
 * Used for retries - context already has user message or tool results.
 *
 * **Important:** The last message in context must convert to a `user` or `toolResult` message
 * via `convertToLlm`. If it doesn't, the LLM provider will reject the request.
 * This cannot be validated here since `convertToLlm` is only called once per turn.
 */
export function agentLoopContinue(
	context: AgentContext,
	config: AgentLoopConfig,
	signal?: AbortSignal,
	streamFn?: StreamFn,
): EventStream<AgentEvent, AgentMessage[]> {
	if (context.messages.length === 0) {
		throw new Error("Cannot continue: no messages in context");
	}

	if (context.messages[context.messages.length - 1].role === "assistant") {
		throw new Error("Cannot continue from message role: assistant");
	}

	const stream = createAgentStream();

	void runAgentLoopContinue(
		context,
		config,
		async (event) => {
			stream.push(event);
		},
		signal,
		streamFn,
	).then((messages) => {
		stream.end(messages);
	});

	return stream;
}

export async function runAgentLoop(
	prompts: AgentMessage[],
	context: AgentContext,
	config: AgentLoopConfig,
	emit: AgentEventSink,
	signal?: AbortSignal,
	streamFn?: StreamFn,
): Promise<AgentMessage[]> {
	const newMessages: AgentMessage[] = [...prompts];
	const currentContext: AgentContext = {
		...context,
		messages: [...context.messages, ...prompts],
	};

	await emit({ type: "agent_start" });
	await emit({ type: "turn_start" });
	for (const prompt of prompts) {
		await emit({ type: "message_start", message: prompt });
		await emit({ type: "message_end", message: prompt });
	}

	await runLoop(currentContext, newMessages, config, signal, emit, streamFn);
	return newMessages;
}

export async function runAgentLoopContinue(
	context: AgentContext,
	config: AgentLoopConfig,
	emit: AgentEventSink,
	signal?: AbortSignal,
	streamFn?: StreamFn,
): Promise<AgentMessage[]> {
	if (context.messages.length === 0) {
		throw new Error("Cannot continue: no messages in context");
	}

	if (context.messages[context.messages.length - 1].role === "assistant") {
		throw new Error("Cannot continue from message role: assistant");
	}

	const newMessages: AgentMessage[] = [];
	const currentContext: AgentContext = { ...context };

	await emit({ type: "agent_start" });
	await emit({ type: "turn_start" });

	await runLoop(currentContext, newMessages, config, signal, emit, streamFn);
	return newMessages;
}

function createAgentStream(): EventStream<AgentEvent, AgentMessage[]> {
	return new EventStream<AgentEvent, AgentMessage[]>(
		(event: AgentEvent) => event.type === "agent_end",
		(event: AgentEvent) => (event.type === "agent_end" ? event.messages : []),
	);
}

/**
 * Main loop logic shared by agentLoop and agentLoopContinue.
 */
async function runLoop(
	initialContext: AgentContext,
	newMessages: AgentMessage[],
	initialConfig: AgentLoopConfig,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
	streamFn?: StreamFn,
): Promise<void> {
	let currentContext = initialContext;
	let config = initialConfig;
	let firstTurn = true;
	// Check for steering messages at start (user may have typed while waiting)
	let pendingMessages: AgentMessage[] = (await config.getSteeringMessages?.()) || [];

	// Outer loop: continues when queued follow-up messages arrive after agent would stop
	while (true) {
		let hasMoreToolCalls = true;

		// Inner loop: process tool calls and steering messages
		while (hasMoreToolCalls || pendingMessages.length > 0) {
			if (!firstTurn) {
				await emit({ type: "turn_start" });
			} else {
				firstTurn = false;
			}

			// Process pending messages (inject before next assistant response)
			if (pendingMessages.length > 0) {
				for (const message of pendingMessages) {
					await emit({ type: "message_start", message });
					await emit({ type: "message_end", message });
					currentContext.messages.push(message);
					newMessages.push(message);
				}
				pendingMessages = [];
			}

			// Stream assistant response
			const message = await streamAssistantResponse(currentContext, config, signal, emit, streamFn);
			newMessages.push(message);

			if (message.stopReason === "error" || message.stopReason === "aborted") {
				await emit({ type: "turn_end", message, toolResults: [] });
				await emit({ type: "agent_end", messages: newMessages });
				return;
			}

			// Check for tool calls. (Under VINCI_CODE, hallucinated tool-name synonyms were already
			// folded onto the real tool inside streamAssistantResponse, before this message was emitted.)
			const toolCalls = message.content.filter((c) => c.type === "toolCall");

			const toolResults: ToolResultMessage[] = [];
			hasMoreToolCalls = false;
			if (toolCalls.length > 0) {
				const executedToolBatch = await executeToolCalls(currentContext, message, config, signal, emit);
				toolResults.push(...executedToolBatch.messages);
				hasMoreToolCalls = !executedToolBatch.terminate;

				for (const result of toolResults) {
					currentContext.messages.push(result);
					newMessages.push(result);
				}
			}

			await emit({ type: "turn_end", message, toolResults });

			const nextTurnContext = {
				message,
				toolResults,
				context: currentContext,
				newMessages,
			};
			const nextTurnSnapshot = await config.prepareNextTurn?.(nextTurnContext);
			if (nextTurnSnapshot) {
				currentContext = nextTurnSnapshot.context ?? currentContext;
				config = {
					...config,
					model: nextTurnSnapshot.model ?? config.model,
					reasoning:
						nextTurnSnapshot.thinkingLevel === undefined
							? config.reasoning
							: nextTurnSnapshot.thinkingLevel === "off"
								? undefined
								: nextTurnSnapshot.thinkingLevel,
				};
			}

			if (
				await config.shouldStopAfterTurn?.({
					message,
					toolResults,
					context: currentContext,
					newMessages,
				})
			) {
				await emit({ type: "agent_end", messages: newMessages });
				return;
			}

			pendingMessages = (await config.getSteeringMessages?.()) || [];
		}

		// Agent would stop here. Check for follow-up messages.
		const followUpMessages = (await config.getFollowUpMessages?.()) || [];
		if (followUpMessages.length > 0) {
			// Set as pending so inner loop processes them
			pendingMessages = followUpMessages;
			continue;
		}

		// No more messages, exit
		break;
	}

	await emit({ type: "agent_end", messages: newMessages });
}

/**
 * Stream an assistant response from the LLM.
 * This is where AgentMessage[] gets transformed to Message[] for the LLM.
 */
async function streamAssistantResponse(
	context: AgentContext,
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
	streamFn?: StreamFn,
): Promise<AssistantMessage> {
	// Apply context transform if configured (AgentMessage[] → AgentMessage[])
	let messages = context.messages;
	if (config.transformContext) {
		messages = await config.transformContext(messages, signal);
	}

	// Convert to LLM-compatible messages (AgentMessage[] → Message[])
	const llmMessages = await config.convertToLlm(messages);

	// Build LLM context
	const llmContext: Context = {
		systemPrompt: context.systemPrompt,
		messages: llmMessages,
		tools: context.tools,
	};

	const streamFunction = streamFn || streamSimple;

	// Resolve API key (important for expiring tokens)
	const resolvedApiKey =
		(config.getApiKey ? await config.getApiKey(config.model.provider) : undefined) || config.apiKey;

	const vinciStreamController = config.model.provider === "vinci" ? new AbortController() : undefined;
	const responseSignal = vinciStreamController
		? signal
			? AbortSignal.any([signal, vinciStreamController.signal])
			: vinciStreamController.signal
		: signal;
	const response = await streamFunction(config.model, llmContext, {
		...config,
		apiKey: resolvedApiKey,
		signal: responseSignal,
	});
	const eventSource = vinciStreamController ? withVinciStreamWatchdog(response, vinciStreamController) : response;

	let partialMessage: AssistantMessage | null = null;
	let addedPartial = false;

	for await (const event of eventSource) {
		switch (event.type) {
			case "start":
				partialMessage = event.partial;
				context.messages.push(partialMessage);
				addedPartial = true;
				await emit({ type: "message_start", message: { ...partialMessage } });
				break;

			case "text_start":
			case "text_delta":
			case "text_end":
			case "thinking_start":
			case "thinking_delta":
			case "thinking_end":
			case "toolcall_start":
			case "toolcall_delta":
			case "toolcall_end":
				if (partialMessage) {
					partialMessage = event.partial;
					context.messages[context.messages.length - 1] = partialMessage;
					await emit({
						type: "message_update",
						assistantMessageEvent: event,
						message: { ...partialMessage },
					});
				}
				break;

			case "done":
			case "error": {
				const finalMessage = await response.result();
				vinciNormalizeToolCalls(finalMessage, context.tools); // [vinci] canonicalize hallucinated tool-name synonyms before emit
				if (addedPartial) {
					context.messages[context.messages.length - 1] = finalMessage;
				} else {
					context.messages.push(finalMessage);
				}
				if (!addedPartial) {
					await emit({ type: "message_start", message: { ...finalMessage } });
				}
				await emit({ type: "message_end", message: finalMessage });
				return finalMessage;
			}
		}
	}

	const finalMessage = await response.result();
	vinciNormalizeToolCalls(finalMessage, context.tools); // [vinci] canonicalize hallucinated tool-name synonyms before emit
	if (addedPartial) {
		context.messages[context.messages.length - 1] = finalMessage;
	} else {
		context.messages.push(finalMessage);
		await emit({ type: "message_start", message: { ...finalMessage } });
	}
	await emit({ type: "message_end", message: finalMessage });
	return finalMessage;
}

/**
 * Execute tool calls from an assistant message.
 */
async function executeToolCalls(
	currentContext: AgentContext,
	assistantMessage: AssistantMessage,
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
): Promise<ExecutedToolCallBatch> {
	const toolCalls = assistantMessage.content.filter((c) => c.type === "toolCall");
	const hasSequentialToolCall = toolCalls.some(
		(tc) => currentContext.tools?.find((t) => t.name === tc.name)?.executionMode === "sequential",
	);
	if (config.toolExecution === "sequential" || hasSequentialToolCall) {
		return executeToolCallsSequential(currentContext, assistantMessage, toolCalls, config, signal, emit);
	}
	return executeToolCallsParallel(currentContext, assistantMessage, toolCalls, config, signal, emit);
}

type ExecutedToolCallBatch = {
	messages: ToolResultMessage[];
	terminate: boolean;
};

async function executeToolCallsSequential(
	currentContext: AgentContext,
	assistantMessage: AssistantMessage,
	toolCalls: AgentToolCall[],
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
): Promise<ExecutedToolCallBatch> {
	const finalizedCalls: FinalizedToolCallOutcome[] = [];
	const messages: ToolResultMessage[] = [];

	for (const toolCall of toolCalls) {
		await emit({
			type: "tool_execution_start",
			toolCallId: toolCall.id,
			toolName: toolCall.name,
			args: toolCall.arguments,
		});

		const preparation = await prepareToolCall(currentContext, assistantMessage, toolCall, config, signal);
		let finalized: FinalizedToolCallOutcome;
		if (preparation.kind === "immediate") {
			// Immediate results skip finalizeExecutedToolCall, so no tool_hooks_start is emitted:
			// no hooks run, and the tool_execution_end alone closes the watchdog's execution window.
			finalized = {
				toolCall,
				result: preparation.result,
				isError: preparation.isError,
			};
		} else {
			const executed = await executePreparedToolCall(preparation, signal, emit);
			finalized = await finalizeExecutedToolCall(
				currentContext,
				assistantMessage,
				preparation,
				executed,
				config,
				signal,
				emit,
			);
		}

		await emitToolExecutionEnd(finalized, emit);
		const toolResultMessage = createToolResultMessage(finalized);
		await emitToolResultMessage(toolResultMessage, emit);
		finalizedCalls.push(finalized);
		messages.push(toolResultMessage);

		if (signal?.aborted) {
			break;
		}
	}

	return {
		messages,
		terminate: shouldTerminateToolBatch(finalizedCalls),
	};
}

async function executeToolCallsParallel(
	currentContext: AgentContext,
	assistantMessage: AssistantMessage,
	toolCalls: AgentToolCall[],
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
): Promise<ExecutedToolCallBatch> {
	const finalizedCalls: FinalizedToolCallEntry[] = [];

	for (const toolCall of toolCalls) {
		await emit({
			type: "tool_execution_start",
			toolCallId: toolCall.id,
			toolName: toolCall.name,
			args: toolCall.arguments,
		});

		const preparation = await prepareToolCall(currentContext, assistantMessage, toolCall, config, signal);
		if (preparation.kind === "immediate") {
			const finalized = {
				toolCall,
				result: preparation.result,
				isError: preparation.isError,
			} satisfies FinalizedToolCallOutcome;
			await emitToolExecutionEnd(finalized, emit);
			finalizedCalls.push(finalized);
			if (signal?.aborted) {
				break;
			}
			continue;
		}

		finalizedCalls.push(async () => {
			const executed = await executePreparedToolCall(preparation, signal, emit);
			const finalized = await finalizeExecutedToolCall(
				currentContext,
				assistantMessage,
				preparation,
				executed,
				config,
				signal,
				emit,
			);
			await emitToolExecutionEnd(finalized, emit);
			return finalized;
		});
		if (signal?.aborted) {
			break;
		}
	}

	const orderedFinalizedCalls = await Promise.all(
		finalizedCalls.map((entry) => (typeof entry === "function" ? entry() : Promise.resolve(entry))),
	);
	const messages: ToolResultMessage[] = [];
	for (const finalized of orderedFinalizedCalls) {
		const toolResultMessage = createToolResultMessage(finalized);
		await emitToolResultMessage(toolResultMessage, emit);
		messages.push(toolResultMessage);
	}

	return {
		messages,
		terminate: shouldTerminateToolBatch(orderedFinalizedCalls),
	};
}

type PreparedToolCall = {
	kind: "prepared";
	toolCall: AgentToolCall;
	tool: AgentTool<any>;
	args: unknown;
};

type ImmediateToolCallOutcome = {
	kind: "immediate";
	result: AgentToolResult<any>;
	isError: boolean;
};

type ExecutedToolCallOutcome = {
	result: AgentToolResult<any>;
	isError: boolean;
};

type FinalizedToolCallOutcome = {
	toolCall: AgentToolCall;
	result: AgentToolResult<any>;
	isError: boolean;
};

type FinalizedToolCallEntry = FinalizedToolCallOutcome | (() => Promise<FinalizedToolCallOutcome>);

function shouldTerminateToolBatch(finalizedCalls: FinalizedToolCallOutcome[]): boolean {
	return finalizedCalls.length > 0 && finalizedCalls.every((finalized) => finalized.result.terminate === true);
}

function prepareToolCallArguments(tool: AgentTool<any>, toolCall: AgentToolCall): AgentToolCall {
	if (!tool.prepareArguments) {
		return toolCall;
	}
	const preparedArguments = tool.prepareArguments(toolCall.arguments);
	if (preparedArguments === toolCall.arguments) {
		return toolCall;
	}
	return {
		...toolCall,
		arguments: preparedArguments as Record<string, any>,
	};
}

async function prepareToolCall(
	currentContext: AgentContext,
	assistantMessage: AssistantMessage,
	toolCall: AgentToolCall,
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
): Promise<PreparedToolCall | ImmediateToolCallOutcome> {
	const tool = currentContext.tools?.find((t) => t.name === toolCall.name);
	if (!tool) {
		return {
			kind: "immediate",
			result: createErrorToolResult(`Tool ${toolCall.name} not found`),
			isError: true,
		};
	}

	try {
		// [vinci] Repair double-encoded arguments (a nested array arriving as a JSON string) before
		// validation — a complete, correct edit was observed failing on exactly this. Schema-aware;
		// no-op unless VINCI_CODE=1. See vinci-coerce.ts.
		const coercedArguments = vinciCoerceArguments(tool.parameters, toolCall.arguments);
		const coercedToolCall =
			coercedArguments === toolCall.arguments ? toolCall : { ...toolCall, arguments: coercedArguments };
		const preparedToolCall = prepareToolCallArguments(tool, coercedToolCall);
		const validatedArgs = validateToolArguments(tool, preparedToolCall);
		if (config.beforeToolCall) {
			const beforeResult = await config.beforeToolCall(
				{
					assistantMessage,
					toolCall,
					args: validatedArgs,
					context: currentContext,
				},
				signal,
			);
			if (signal?.aborted) {
				return {
					kind: "immediate",
					result: createErrorToolResult("Operation aborted"),
					isError: true,
				};
			}
			if (beforeResult?.block) {
				// [vinci] Mark blocked results so the TUI can replace private hook guidance with safe copy.
				// The model still receives the real reason; upstream behavior is unchanged when Vinci is off.
				return {
					kind: "immediate",
					result: createErrorToolResult(
						beforeResult.reason || "Tool execution was blocked",
						process.env.VINCI_CODE === "1" ? { vinciBlocked: true } : undefined,
					),
					isError: true,
				};
			}
		}
		if (signal?.aborted) {
			return {
				kind: "immediate",
				result: createErrorToolResult("Operation aborted"),
				isError: true,
			};
		}
		return {
			kind: "prepared",
			toolCall,
			tool,
			args: validatedArgs,
		};
	} catch (error) {
		return {
			kind: "immediate",
			result: createErrorToolResult(error instanceof Error ? error.message : String(error)),
			isError: true,
		};
	}
}

async function executePreparedToolCall(
	prepared: PreparedToolCall,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
): Promise<ExecutedToolCallOutcome> {
	const updateEvents: Promise<void>[] = [];
	let acceptingUpdates = true;

	try {
		const result = await prepared.tool.execute(
			prepared.toolCall.id,
			prepared.args as never,
			signal,
			(partialResult) => {
				if (!acceptingUpdates) return;
				updateEvents.push(
					Promise.resolve(
						emit({
							type: "tool_execution_update",
							toolCallId: prepared.toolCall.id,
							toolName: prepared.toolCall.name,
							args: prepared.toolCall.arguments,
							partialResult,
						}),
					),
				);
			},
		);
		acceptingUpdates = false;
		await Promise.all(updateEvents);
		return { result, isError: false };
	} catch (error) {
		acceptingUpdates = false;
		await Promise.all(updateEvents);
		// [vinci] Forward plain-object error.details (e.g. BashExecutionError's sandboxDenied signal)
		// through tool_execution_end and persisted toolResult messages so downstream status logic sees
		// structured failure metadata without parsing output text (#149).
		const rawDetails =
			error && typeof error === "object" && "details" in error
				? (error as { details?: unknown }).details
				: undefined;
		const errorDetails =
			rawDetails && typeof rawDetails === "object" && !Array.isArray(rawDetails)
				? (rawDetails as Record<string, unknown>)
				: {};
		return {
			result: createErrorToolResult(error instanceof Error ? error.message : String(error), errorDetails),
			isError: true,
		};
	} finally {
		acceptingUpdates = false;
	}
}

async function finalizeExecutedToolCall(
	currentContext: AgentContext,
	assistantMessage: AssistantMessage,
	prepared: PreparedToolCall,
	executed: ExecutedToolCallOutcome,
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
): Promise<FinalizedToolCallOutcome> {
	await emit({
		type: "tool_hooks_start",
		toolCallId: prepared.toolCall.id,
		toolName: prepared.toolCall.name,
	});

	let result = executed.result;
	let isError = executed.isError;

	if (config.afterToolCall) {
		try {
			const afterResult = await config.afterToolCall(
				{
					assistantMessage,
					toolCall: prepared.toolCall,
					args: prepared.args,
					result,
					isError,
					context: currentContext,
				},
				signal,
			);
			if (afterResult) {
				result = {
					content: afterResult.content ?? result.content,
					details: afterResult.details ?? result.details,
					terminate: afterResult.terminate ?? result.terminate,
				};
				isError = afterResult.isError ?? isError;
			}
		} catch (error) {
			result = createErrorToolResult(error instanceof Error ? error.message : String(error));
			isError = true;
		}
	}

	return {
		toolCall: prepared.toolCall,
		result,
		isError,
	};
}

function createErrorToolResult(message: string, details: Record<string, unknown> = {}): AgentToolResult<any> {
	return {
		content: [{ type: "text", text: message }],
		details,
	};
}

async function emitToolExecutionEnd(finalized: FinalizedToolCallOutcome, emit: AgentEventSink): Promise<void> {
	await emit({
		type: "tool_execution_end",
		toolCallId: finalized.toolCall.id,
		toolName: finalized.toolCall.name,
		result: finalized.result,
		isError: finalized.isError,
	});
}

function createToolResultMessage(finalized: FinalizedToolCallOutcome): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: finalized.toolCall.id,
		toolName: finalized.toolCall.name,
		// Untyped tools (JS extensions) can return results without content; normalize
		// so the null never enters session history or provider payloads.
		content: finalized.result.content ?? [],
		details: finalized.result.details,
		isError: finalized.isError,
		timestamp: Date.now(),
	};
}

async function emitToolResultMessage(toolResultMessage: ToolResultMessage, emit: AgentEventSink): Promise<void> {
	await emit({ type: "message_start", message: toolResultMessage });
	await emit({ type: "message_end", message: toolResultMessage });
}

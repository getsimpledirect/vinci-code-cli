/**
 * AgentSession - Core abstraction for agent lifecycle and session management.
 *
 * This class is shared between all run modes (interactive, print, rpc).
 * It encapsulates:
 * - Agent state access
 * - Event subscription with automatic session persistence
 * - Model and thinking level management
 * - Compaction (manual and auto)
 * - Bash execution
 * - Session switching and branching
 *
 * Modes use this class and add their own I/O layer on top.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import type {
	Agent,
	AgentEvent,
	AgentMessage,
	AgentState,
	AgentTool,
	PrepareNextTurnContext,
	ThinkingLevel,
} from "@earendil-works/pi-agent-core";
import type { AssistantMessage, ImageContent, Model, TextContent } from "@earendil-works/pi-ai/compat";
import {
	clampThinkingLevel,
	cleanupSessionResources,
	getSupportedThinkingLevels,
	isContextOverflow,
	isRetryableAssistantError,
	modelsAreEqual,
	resetApiProviders,
	streamSimple,
} from "@earendil-works/pi-ai/compat";
import { getThemeByName, theme } from "../modes/interactive/theme/theme.ts";
import { stripFrontmatter } from "../utils/frontmatter.ts";
import { resolvePath } from "../utils/paths.ts";
import { sleep } from "../utils/sleep.ts";
import { formatNoApiKeyFoundMessage, formatNoModelSelectedMessage } from "./auth-guidance.ts";
import { type BashResult, executeBashWithOperations } from "./bash-executor.ts";
import {
	type CompactionResult,
	calculateContextTokens,
	collectEntriesForBranchSummary,
	compact,
	estimateContextTokens,
	estimateTokens,
	generateBranchSummary,
	prepareCompaction,
	shouldCompact,
} from "./compaction/index.ts";
import { DEFAULT_THINKING_LEVEL } from "./defaults.ts";
import { exportSessionToHtml, type ToolHtmlRenderer } from "./export-html/index.ts";
import { createToolHtmlRenderer } from "./export-html/tool-renderer.ts";
import {
	type AgentEndEvent,
	type ContextUsage,
	type ExtensionCommandContextActions,
	type ExtensionErrorListener,
	type ExtensionMode,
	ExtensionRunner,
	type ExtensionUIContext,
	type InputSource,
	type MessageEndEvent,
	type MessageStartEvent,
	type MessageUpdateEvent,
	type ReplacedSessionContext,
	type SessionBeforeCompactResult,
	type SessionBeforeTreeResult,
	type SessionStartEvent,
	type ShutdownHandler,
	type ToolCallEventResult,
	type ToolDefinition,
	type ToolExecutionEndEvent,
	type ToolExecutionStartEvent,
	type ToolExecutionUpdateEvent,
	type ToolInfo,
	type TreePreparation,
	type TurnEndEvent,
	type TurnStartEvent,
	wrapRegisteredTools,
} from "./extensions/index.ts";
import { emitSessionShutdownEvent } from "./extensions/runner.ts";
import type { BashExecutionMessage, CustomMessage } from "./messages.ts";
import type { ModelRegistry } from "./model-registry.ts";
import { canonicalizeManagedVinciModel, findModelWithVinciAlias, requestedModelId } from "./model-resolver.ts";
import { expandPromptTemplate, type PromptTemplate } from "./prompt-templates.ts";
import type { ResourceExtensionPaths, ResourceLoader } from "./resource-loader.ts";
import type { BranchSummaryEntry, CompactionEntry, SessionEntry, SessionManager } from "./session-manager.ts";
import { CURRENT_SESSION_VERSION, getLatestCompactionEntry, type SessionHeader } from "./session-manager.ts";
import type { SettingsManager } from "./settings-manager.ts";
import type { SlashCommandInfo } from "./slash-commands.ts";
import { createSyntheticSourceInfo, type SourceInfo } from "./source-info.ts";
import { type BuildSystemPromptOptions, buildSystemPrompt } from "./system-prompt.ts";
import { type BashOperations, createLocalBashOperations } from "./tools/bash.ts";
import { createAllToolDefinitions } from "./tools/index.ts";
import { createToolDefinitionFromAgentTool } from "./tools/tool-definition-wrapper.ts";
// [vinci] Verification system Phase 2 — turn-end completion-claim gate. See vinci/docs/verification.md.
import {
	type GraderVerdict,
	gatherDiff,
	looksLikeCompletionClaim,
	parseGraderVerdict,
	runReview,
	taskFromBranch,
	verificationEvidenceFromBranch,
} from "./vinci-grader.ts";
import { vinciMaskEnabled, vinciMaskSecrets } from "./vinci-mask-secrets.ts";

// ============================================================================
// Skill Block Parsing
// ============================================================================

/** Parsed skill block from a user message */
export interface ParsedSkillBlock {
	name: string;
	location: string;
	content: string;
	userMessage: string | undefined;
}

/**
 * Parse a skill block from message text.
 * Returns null if the text doesn't contain a skill block.
 */
export function parseSkillBlock(text: string): ParsedSkillBlock | null {
	const match = text.match(/^<skill name="([^"]+)" location="([^"]+)">\n([\s\S]*?)\n<\/skill>(?:\n\n([\s\S]+))?$/);
	if (!match) return null;
	return {
		name: match[1],
		location: match[2],
		content: match[3],
		userMessage: match[4]?.trim() || undefined,
	};
}

/** Session-specific events that extend the core AgentEvent */
export type AgentSessionEvent =
	| Exclude<AgentEvent, { type: "agent_end" }>
	| {
			type: "agent_end";
			messages: AgentMessage[];
			willRetry: boolean;
	  }
	| {
			type: "queue_update";
			steering: readonly string[];
			followUp: readonly string[];
	  }
	| { type: "compaction_start"; reason: "manual" | "threshold" | "overflow"; tokens?: number }
	| { type: "entry_appended"; entry: SessionEntry }
	| { type: "session_info_changed"; name: string | undefined }
	| { type: "thinking_level_changed"; level: ThinkingLevel }
	| {
			type: "compaction_end";
			reason: "manual" | "threshold" | "overflow";
			result: CompactionResult | undefined;
			aborted: boolean;
			willRetry: boolean;
			errorMessage?: string;
	  }
	| { type: "auto_retry_start"; attempt: number; maxAttempts: number; delayMs: number; errorMessage: string }
	| { type: "auto_retry_end"; success: boolean; attempt: number; finalError?: string };

/** Listener function for agent session events */
export type AgentSessionEventListener = (event: AgentSessionEvent) => void;

// ============================================================================
// Types
// ============================================================================

export interface AgentSessionConfig {
	agent: Agent;
	sessionManager: SessionManager;
	settingsManager: SettingsManager;
	cwd: string;
	/** Models to cycle through with Ctrl+P (from --models flag) */
	scopedModels?: Array<{ model: Model<any>; thinkingLevel?: ThinkingLevel }>;
	/** Resource loader for skills, prompts, themes, context files, system prompt */
	resourceLoader: ResourceLoader;
	/** SDK custom tools registered outside extensions */
	customTools?: ToolDefinition[];
	/** Model registry for API key resolution and model discovery */
	modelRegistry: ModelRegistry;
	/** Initial active built-in tool names. Default: [read, bash, edit, write] */
	initialActiveToolNames?: string[];
	/** Optional allowlist of tool names. When provided, only these tool names are exposed. */
	allowedToolNames?: string[];
	/** Optional denylist of tool names. When provided, these tool names are not exposed. */
	excludedToolNames?: string[];
	/**
	 * Override base tools (useful for custom runtimes).
	 *
	 * These are synthesized into minimal ToolDefinitions internally so AgentSession can keep
	 * a definition-first registry even when callers provide plain AgentTool instances.
	 */
	baseToolsOverride?: Record<string, AgentTool>;
	/** Mutable ref used by Agent to access the current ExtensionRunner */
	extensionRunnerRef?: { current?: ExtensionRunner };
	/** Session start event metadata emitted when extensions bind to this runtime. */
	sessionStartEvent?: SessionStartEvent;
}

export interface ExtensionBindings {
	uiContext?: ExtensionUIContext;
	headlessNotify?: (message: string, type?: "info" | "warning" | "error") => void;
	mode?: ExtensionMode;
	commandContextActions?: ExtensionCommandContextActions;
	abortHandler?: (keepVinciFreshFollowUps: boolean) => void;
	shutdownHandler?: ShutdownHandler;
	onError?: ExtensionErrorListener;
}

/** Options for AgentSession.prompt() */
export interface PromptOptions {
	/** Whether to expand file-based prompt templates (default: true) */
	expandPromptTemplates?: boolean;
	/** Image attachments */
	images?: ImageContent[];
	/** When streaming, how to queue the message: "steer" (interrupt) or "followUp" (wait). Required if streaming. */
	streamingBehavior?: "steer" | "followUp";
	/** Source of input for extension input event handlers. Defaults to "interactive". */
	source?: InputSource;
	/** Internal hook used by RPC mode to observe prompt preflight acceptance or rejection. */
	preflightResult?: (success: boolean) => void;
}

/** Result from cycleModel() */
export interface ModelCycleResult {
	model: Model<any>;
	thinkingLevel: ThinkingLevel;
	/** Whether cycling through scoped models (--models flag) or all available */
	isScoped: boolean;
}

/** Session statistics for /session command */
export interface SessionStats {
	sessionFile: string | undefined;
	sessionId: string;
	userMessages: number;
	assistantMessages: number;
	toolCalls: number;
	toolResults: number;
	totalMessages: number;
	tokens: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		total: number;
	};
	cost: number;
	contextUsage?: ContextUsage;
}

interface ToolDefinitionEntry {
	definition: ToolDefinition;
	sourceInfo: SourceInfo;
}

function estimateMessagesTokens(messages: AgentMessage[]): number {
	let tokens = 0;
	for (const message of messages) {
		tokens += estimateTokens(message);
	}
	return tokens;
}

// ============================================================================
// Constants
// ============================================================================

/** Standard thinking levels */
const THINKING_LEVELS: ThinkingLevel[] = ["off", "minimal", "low", "medium", "high"];
const DISPOSE_INVALIDATION_TIMEOUT_MS = 5_000;
/** The terminal deliveries whose handlers the current async call chain runs inside, if any. */
const heldAgentEndDelivery = new AsyncLocalStorage<ReadonlySet<Promise<void>>>();

interface DeferredNestedPrompt {
	ready: boolean;
	text?: string;
	images?: ImageContent[];
	streamingBehavior?: "steer" | "followUp";
	source?: InputSource;
	cancelled?: boolean;
	consumed?: boolean;
}

interface HeldPreflightPrompt {
	text: string;
	streamingBehavior: "steer" | "followUp";
	cancelled: boolean;
}

interface PromptPreflightState {
	token: object;
	nested: DeferredNestedPrompt[];
}

/** Metadata on a tool refusal from vinci-loopbreak. */
interface VinciActionLimitStop {
	limit?: number;
	continuePattern: RegExp;
	turnstopSignal?: AbortSignal;
	turnstopSignals?: Set<AbortSignal>;
}

function isTurnstopSignal(stop: VinciActionLimitStop | undefined, signal: AbortSignal | undefined): boolean {
	return Boolean(signal && stop && (stop.turnstopSignals?.has(signal) || stop.turnstopSignal === signal));
}

function hasAnyTurnstopSignal(stop: VinciActionLimitStop | undefined): boolean {
	return Boolean(
		stop && ((stop.turnstopSignals && stop.turnstopSignals.size > 0) || stop.turnstopSignal !== undefined),
	);
}

interface VinciFreshFollowUp {
	text: string;
	options: PromptOptions;
	signal?: AbortSignal;
	signals?: Set<AbortSignal>;
	stop: VinciActionLimitStop;
}

/** The prompt preflight scopes whose handlers the current async call chain runs inside, if any. */
const promptPreflightContext = new AsyncLocalStorage<ReadonlySet<object>>();

// ============================================================================
// AgentSession Class
// ============================================================================

export class AgentSession {
	readonly agent: Agent;
	/** [vinci] The next agent_start begins a separate request (sendCustomMessage newRequest, #170). */
	private _nextAgentStartNewRequest = false;
	readonly sessionManager: SessionManager;
	readonly settingsManager: SettingsManager;

	private _scopedModels: Array<{ model: Model<any>; thinkingLevel?: ThinkingLevel }>;

	// Event subscription state
	private _unsubscribeAgent?: () => void;
	private _eventListeners: AgentSessionEventListener[] = [];

	/** Tracks pending steering messages for UI display. Removed when delivered. */
	private _steeringMessages: string[] = [];
	/** Parallel origins for pending steering messages so delivery identifies user vs extension inputs. */
	private _steeringSources: InputSource[] = [];
	/** Exact message object references matching _steeringMessages/_steeringSources to avoid identical-text collisions. */
	private _steeringObjects: AgentMessage[] = [];
	/** Tracks pending follow-up messages for UI display. Removed when delivered. */
	private _followUpMessages: string[] = [];
	/** Parallel origins for pending follow-up messages so delivery identifies user vs extension inputs. */
	private _followUpSources: InputSource[] = [];
	/** Exact message object references matching _followUpMessages/_followUpSources to avoid identical-text collisions. */
	private _followUpObjects: AgentMessage[] = [];
	/** Exact input origin (and whether message_start must emit it) for direct _runAgentPrompt messages. */
	private _directPromptSources = new WeakMap<AgentMessage, { source: InputSource; emitOnMessageStart: boolean }>();
	/** A capped prompt owns its pending fresh continue, active signals, and cap stop until the prompt settles. */
	private _vinciPrompt?: {
		followUp?: VinciFreshFollowUp;
		actionLimitStop?: VinciActionLimitStop;
		signals?: Set<AbortSignal>;
	};
	private _vinciActionLimitStop?: VinciActionLimitStop;
	private _nextAgentStartFreshUserFollowUp = false;
	/** Messages queued to be included with the next user prompt as context ("asides"). */
	private _pendingNextTurnMessages: CustomMessage[] = [];
	/** FIFO gate serializing prompt preflight in submission order without holding across LLM streaming (#188). */
	private _promptPreflightTail: Promise<void> = Promise.resolve();
	/** Currently active preflight scope owning the FIFO gate, if any. */
	private _activePromptPreflight: PromptPreflightState | undefined = undefined;
	/** [vinci] Number of prompts currently preparing or queued behind preflight serialization (#190). */
	private _preflightInFlight = 0;
	/** [vinci] External prompts held behind an earlier prompt's preflight for queue visibility & clearQueue (#190). */
	private _heldPreflightPrompts: HeldPreflightPrompt[] = [];
	/** [vinci] Active preflight states from outermost to innermost so queue getters/clearQueue inspect nested prompts (#190). */
	private _preflightStack: PromptPreflightState[] = [];

	// Compaction state
	private _compactionAbortController: AbortController | undefined = undefined;
	private _autoCompactionAbortController: AbortController | undefined = undefined;
	private _overflowRecoveryAttempted = false;

	// Branch summarization state
	private _branchSummaryAbortController: AbortController | undefined = undefined;

	// Retry state
	private _retryAbortController: AbortController | undefined = undefined;
	private _retryAttempt = 0;
	private _retryGeneration = 0;
	/** Messages held until this request's retry finishes or is cancelled. */
	private _heldRetryAgentEndMessages: AgentMessage[] | undefined = undefined;
	private _heldRetrySourceLeafId: string | null | undefined = undefined;
	private _heldRetryBranchRevision: number | undefined = undefined;
	private _heldRetryAgentEndRelease: Promise<void> | undefined = undefined;
	/** Retry generation when the current run's agent_end was held; a later settle changes it. */
	private _heldRetryGeneration: number | undefined = undefined;
	/** Every terminal agent_end delivery still running (retried or direct); disposal, teardown,
	 *  compaction, and tree navigation wait for all of them, bounded. */
	private _activeHeldDeliveries = new Set<Promise<void>>();
	private _suppressEventEmit = false;

	// Bash execution state
	private readonly _bashAbortControllers = new Set<AbortController>();
	private _pendingBashMessages: BashExecutionMessage[] = [];

	// Extension system
	private _extensionRunner!: ExtensionRunner;
	private _turnIndex = 0;

	private _resourceLoader: ResourceLoader;
	private _customTools: ToolDefinition[];
	private _baseToolDefinitions: Map<string, ToolDefinition> = new Map();
	private _cwd: string;
	private _extensionRunnerRef?: { current?: ExtensionRunner };
	private _initialActiveToolNames?: string[];
	private _allowedToolNames?: Set<string>;
	private _excludedToolNames?: Set<string>;
	private _baseToolsOverride?: Record<string, AgentTool>;
	private _sessionStartEvent: SessionStartEvent;
	private _extensionUIContext?: ExtensionUIContext;
	private _extensionHeadlessNotify?: (message: string, type?: "info" | "warning" | "error") => void;
	private _extensionMode: ExtensionMode = "print";
	private _extensionCommandContextActions?: ExtensionCommandContextActions;
	private _extensionAbortHandler?: ExtensionBindings["abortHandler"];
	private _extensionShutdownHandler?: ShutdownHandler;
	private _extensionErrorListener?: ExtensionErrorListener;
	private _extensionErrorUnsubscriber?: () => void;

	// Model registry for API key resolution
	private _modelRegistry: ModelRegistry;

	// Tool registry for extension getTools/setTools
	private _toolRegistry: Map<string, AgentTool> = new Map();
	private _toolDefinitions: Map<string, ToolDefinitionEntry> = new Map();
	private _toolPromptSnippets: Map<string, string> = new Map();
	private _toolPromptGuidelines: Map<string, string[]> = new Map();

	// Base system prompt (without extension appends) - used to apply fresh appends each turn
	private _baseSystemPrompt = "";
	private _baseSystemPromptOptions!: BuildSystemPromptOptions;
	private _systemPromptOverride?: string;

	constructor(config: AgentSessionConfig) {
		this.agent = config.agent;
		this.sessionManager = config.sessionManager;
		this.settingsManager = config.settingsManager;
		this._scopedModels = config.scopedModels ?? [];
		this._resourceLoader = config.resourceLoader;
		this._customTools = config.customTools ?? [];
		this._cwd = config.cwd;
		this._modelRegistry = config.modelRegistry;
		this._extensionRunnerRef = config.extensionRunnerRef;
		this._initialActiveToolNames = config.initialActiveToolNames;
		this._allowedToolNames = config.allowedToolNames ? new Set(config.allowedToolNames) : undefined;
		this._excludedToolNames = config.excludedToolNames ? new Set(config.excludedToolNames) : undefined;
		this._baseToolsOverride = config.baseToolsOverride;
		this._sessionStartEvent = config.sessionStartEvent ?? { type: "session_start", reason: "startup" };

		// Always subscribe to agent events for internal handling
		// (session persistence, extensions, auto-compaction, retry logic)
		this._unsubscribeAgent = this.agent.subscribe(this._handleAgentEvent);
		this._installAgentToolHooks();
		this._installAgentNextTurnRefresh();
		this._installAgentFollowUpDeferral();

		this._buildRuntime({
			activeToolNames: this._initialActiveToolNames,
			includeAllExtensionTools: true,
		});
	}

	/** Model registry for API key resolution and model discovery */
	get modelRegistry(): ModelRegistry {
		return this._modelRegistry;
	}

	private async _getRequiredRequestAuth(model: Model<any>): Promise<{
		apiKey: string;
		headers?: Record<string, string>;
		env?: Record<string, string>;
	}> {
		const result = await this._modelRegistry.getApiKeyAndHeaders(model);
		if (!result.ok) {
			if (result.error.startsWith("No API key found")) {
				throw new Error(formatNoApiKeyFoundMessage(model.provider));
			}
			throw new Error(result.error);
		}
		if (result.apiKey) {
			return { apiKey: result.apiKey, headers: result.headers, env: result.env };
		}

		const isOAuth = this._modelRegistry.isUsingOAuth(model);
		if (isOAuth) {
			throw new Error(
				`Authentication failed for "${model.provider}". ` +
					`Credentials may have expired or network is unavailable. ` +
					`Run '/login ${model.provider}' to re-authenticate.`,
			);
		}
		throw new Error(formatNoApiKeyFoundMessage(model.provider));
	}

	private async _getCompactionRequestAuth(model: Model<any>): Promise<{
		apiKey?: string;
		headers?: Record<string, string>;
		env?: Record<string, string>;
	}> {
		if (this.agent.streamFn === streamSimple) {
			return this._getRequiredRequestAuth(model);
		}

		const result = await this._modelRegistry.getApiKeyAndHeaders(model);
		return result.ok ? { apiKey: result.apiKey, headers: result.headers, env: result.env } : {};
	}

	/**
	 * Install tool hooks once on the Agent instance.
	 *
	 * The callbacks read `this._extensionRunner` at execution time, so extension reload swaps in the
	 * new runner without reinstalling hooks. Extension-specific tool wrappers are still used to adapt
	 * registered tool execution to the extension context. Tool call and tool result interception now
	 * happens here instead of in wrappers.
	 */
	private _installAgentToolHooks(): void {
		this.agent.beforeToolCall = async ({ toolCall, args }) => {
			const runner = this._extensionRunner;
			if (!runner.hasHandlers("tool_call")) {
				return undefined;
			}

			try {
				const result = (await runner.emitToolCall({
					type: "tool_call",
					toolName: toolCall.name,
					toolCallId: toolCall.id,
					input: args as Record<string, unknown>,
				})) as (ToolCallEventResult & { vinciActionLimitStop?: VinciActionLimitStop }) | undefined;
				if (result?.block && result.vinciActionLimitStop) {
					this._vinciActionLimitStop = result.vinciActionLimitStop;
					if (this._vinciPrompt) this._vinciPrompt.actionLimitStop = result.vinciActionLimitStop;
				}
				return result;
			} catch (err) {
				if (err instanceof Error) {
					throw err;
				}
				throw new Error(`Extension failed, blocking execution: ${String(err)}`);
			}
		};

		this.agent.afterToolCall = async ({ toolCall, args, result, isError }) => {
			const runner = this._extensionRunner;
			if (!runner.hasHandlers("tool_result")) {
				return undefined;
			}

			const hookResult = await runner.emitToolResult({
				type: "tool_result",
				toolName: toolCall.name,
				toolCallId: toolCall.id,
				input: args as Record<string, unknown>,
				content: result.content,
				details: result.details,
				isError,
			});

			if (!hookResult) {
				return undefined;
			}

			return {
				content: hookResult.content,
				details: hookResult.details,
				isError: hookResult.isError ?? isError,
			};
		};
	}

	private _installAgentNextTurnRefresh(): void {
		const previousPrepareNextTurnWithContext =
			this.agent.prepareNextTurnWithContext ??
			(this.agent.prepareNextTurn
				? async (_turn: PrepareNextTurnContext, signal?: AbortSignal) => await this.agent.prepareNextTurn?.(signal)
				: undefined);
		this.agent.prepareNextTurnWithContext = async (turn, signal) => {
			const previousSnapshot = await previousPrepareNextTurnWithContext?.(turn, signal);
			const previousContext = previousSnapshot?.context ?? turn.context;

			return {
				...previousSnapshot,
				context: {
					...previousContext,
					systemPrompt: this._systemPromptOverride ?? this._baseSystemPrompt,
					tools: this.agent.state.tools.slice(),
				},
				model: this.agent.state.model,
				thinkingLevel: this.agent.state.thinkingLevel,
			};
		};
	}

	// =========================================================================
	// Event Subscription
	// =========================================================================

	/** Emit an event to all listeners */
	private _emit(event: AgentSessionEvent): void {
		if (this._suppressEventEmit) return;
		for (const l of this._eventListeners) {
			l(event);
		}
	}

	/** [vinci] Collect queued, deferred-nested, and held-preflight messages in execution order (#190). */
	private _collectVisibleQueueMessages(behavior: "steer" | "followUp"): string[] {
		const messages = [...(behavior === "steer" ? this._steeringMessages : this._followUpMessages)];
		for (let i = this._preflightStack.length - 1; i >= 0; i--) {
			for (const entry of this._preflightStack[i].nested) {
				if (!entry.cancelled && !entry.consumed && entry.text !== undefined) {
					if ((entry.streamingBehavior ?? "followUp") === behavior) {
						messages.push(entry.text);
					}
				}
			}
		}
		for (const entry of this._heldPreflightPrompts) {
			if (!entry.cancelled && entry.streamingBehavior === behavior) {
				messages.push(entry.text);
			}
		}
		return messages;
	}

	/** [vinci] Remove a held preflight entry if still tracked (#190). */
	private _removeHeldPreflightPrompt(entry: HeldPreflightPrompt, emitUpdate: boolean): boolean {
		const idx = this._heldPreflightPrompts.indexOf(entry);
		if (idx === -1) return false;
		this._heldPreflightPrompts.splice(idx, 1);
		if (emitUpdate) {
			this._emitQueueUpdate();
		}
		return true;
	}

	/** [vinci] Remove a preflight scope from the active stack and notify if visible entries dropped (#190). */
	private _popPreflightState(state: PromptPreflightState): void {
		const idx = this._preflightStack.lastIndexOf(state);
		if (idx === -1) return;
		this._preflightStack.splice(idx, 1);
		if (state.nested.some((entry) => !entry.cancelled && !entry.consumed && entry.text !== undefined)) {
			this._emitQueueUpdate();
		}
	}

	private _emitQueueUpdate(): void {
		this._emit({
			type: "queue_update",
			steering: [...this.getSteeringMessages()],
			followUp: [...this.getFollowUpMessages()],
		});
	}

	// Track last assistant message for auto-compaction check
	private _lastAssistantMessage: AssistantMessage | undefined = undefined;

	/** Internal handler for agent events - shared by subscribe and reconnect */
	private _handleAgentEvent = async (event: AgentEvent): Promise<void> => {
		// [vinci] Mask malformed-argument diagnostics before listeners, persistence, and validation echo them.
		if (
			vinciMaskEnabled() &&
			(event.type === "message_start" || event.type === "message_update" || event.type === "message_end") &&
			event.message.role === "assistant"
		) {
			for (const content of event.message.content) {
				if (content.type === "toolCall" && content.argumentsError) {
					content.argumentsError = vinciMaskSecrets(content.argumentsError);
				}
			}
		}

		// When a user message starts, check if it's from either queue and remove it BEFORE emitting
		// This ensures the UI sees the updated queue state
		let queuedInputSource: InputSource | undefined;
		if (event.type === "message_start" && event.message.role === "user") {
			this._overflowRecoveryAttempted = false;
			const isDirectPrompt = this._directPromptSources.has(event.message);
			if (!isDirectPrompt) {
				const steeringObjIndex = this._steeringObjects.indexOf(event.message);
				if (steeringObjIndex !== -1) {
					this._steeringMessages.splice(steeringObjIndex, 1);
					queuedInputSource = this._steeringSources.splice(steeringObjIndex, 1)[0];
					this._steeringObjects.splice(steeringObjIndex, 1);
					this._emitQueueUpdate();
				} else {
					const followUpObjIndex = this._followUpObjects.indexOf(event.message);
					if (followUpObjIndex !== -1) {
						this._followUpMessages.splice(followUpObjIndex, 1);
						queuedInputSource = this._followUpSources.splice(followUpObjIndex, 1)[0];
						this._followUpObjects.splice(followUpObjIndex, 1);
						this._emitQueueUpdate();
					}
				}
			}
		}

		let agentEndWillRetry = false;
		try {
			// Emit to extensions first, then notify session listeners.
			await this._emitExtensionEvent(event, queuedInputSource);
			if (event.type === "agent_end") {
				agentEndWillRetry = this._willRetryAfterAgentEnd(event);
				this._emit({ ...event, willRetry: agentEndWillRetry });
			} else {
				this._emit(event);
			}
		} finally {
			// Print/JSON listeners read the marker during terminal agent_end delivery; keep across retries.
			if (event.type === "agent_end" && !agentEndWillRetry) this._vinciActionLimitStop = undefined;
		}

		// Handle session persistence
		if (event.type === "message_end") {
			// Check if this is a custom message from extensions
			if (event.message.role === "custom") {
				// Persist as CustomMessageEntry
				this.sessionManager.appendCustomMessageEntry(
					event.message.customType,
					event.message.content,
					event.message.display,
					event.message.details,
				);
			} else if (
				event.message.role === "user" ||
				event.message.role === "assistant" ||
				event.message.role === "toolResult"
			) {
				// Regular LLM message - persist as SessionMessageEntry
				this.sessionManager.appendMessage(event.message);
			}
			// Other message types (bashExecution, compactionSummary, branchSummary) are persisted elsewhere

			// Track assistant message for auto-compaction (checked on agent_end)
			if (event.message.role === "assistant") {
				this._lastAssistantMessage = event.message;

				const assistantMsg = event.message as AssistantMessage;
				if (assistantMsg.stopReason !== "error") {
					this._overflowRecoveryAttempted = false;
				}

				// Reset retry counter immediately on successful assistant response
				// This prevents accumulation across multiple LLM calls within a turn
				if (assistantMsg.stopReason !== "error" && this._retryAttempt > 0) {
					this._emit({
						type: "auto_retry_end",
						success: true,
						attempt: this._retryAttempt,
					});
					this._retryAttempt = 0;
				}
			}
		}
	};

	/** Emit the terminal agent_end for a run that was held for a retry that will not happen. */
	private _releaseHeldAgentEnd(
		fallback: AgentMessage[],
		retryCancelled?: AgentEndEvent["retryCancelled"],
	): Promise<void> | undefined {
		const held = this._heldRetryAgentEndMessages;
		if (!held) {
			// A run started from inside the held delivery's handlers must not wait on that delivery.
			const release = this._heldRetryAgentEndRelease;
			if (release !== undefined && heldAgentEndDelivery.getStore()?.has(release)) return undefined;
			return release;
		}
		this._heldRetryAgentEndMessages = undefined;
		const sourceLeafId =
			this._heldRetrySourceLeafId !== undefined ? this._heldRetrySourceLeafId : this.sessionManager.getLeafId();
		const sourceBranchRevision = this._heldRetryBranchRevision ?? this.sessionManager.getBranchRevision();
		this._heldRetrySourceLeafId = undefined;
		this._heldRetryBranchRevision = undefined;
		// Publish the delivery before any handler runs: a handler that disposes synchronously must
		// still see it in flight.
		let settle!: { resolve: () => void; reject: (error: unknown) => void };
		const release = new Promise<void>((resolve, reject) => {
			settle = { resolve, reject };
		});
		this._heldRetryAgentEndRelease = release;
		this._activeHeldDeliveries.add(release);
		const finish = () => {
			if (this._heldRetryAgentEndRelease === release) this._heldRetryAgentEndRelease = undefined;
			this._activeHeldDeliveries.delete(release);
		};
		const chain = new Set(heldAgentEndDelivery.getStore());
		chain.add(release);
		let emitted: Promise<unknown>;
		try {
			emitted = heldAgentEndDelivery.run(chain, () =>
				this._extensionRunner.emit({
					type: "agent_end",
					messages: held.length > 0 ? held : fallback,
					willRetry: false,
					sourceLeafId,
					sourceBranchRevision,
					// [vinci] Say why the pending retry ended, so the receipt names it (#166).
					...(retryCancelled ? { retryCancelled } : {}),
				}),
			);
		} catch (error) {
			emitted = Promise.reject(error);
		}
		emitted.then(
			() => {
				finish();
				settle.resolve();
			},
			(error) => {
				finish();
				settle.reject(error);
			},
		);
		return release;
	}

	/** Run a terminal delivery published as in flight before its handlers run (see _releaseHeldAgentEnd). */
	private async _runTrackedDelivery(emit: () => Promise<unknown>): Promise<void> {
		let done!: () => void;
		const release = new Promise<void>((resolve) => {
			done = resolve;
		});
		this._activeHeldDeliveries.add(release);
		const chain = new Set(heldAgentEndDelivery.getStore());
		chain.add(release);
		try {
			await heldAgentEndDelivery.run(chain, emit);
		} finally {
			this._activeHeldDeliveries.delete(release);
			done();
		}
	}

	/** Total tries when this run ended on a retryable error after auto-retries ran out; undefined
	 *  otherwise (including a non-retryable error that followed a retried one). */
	private _exhaustedRetryTries(event: Extract<AgentEvent, { type: "agent_end" }>): number | undefined {
		if (this._retryAttempt <= 0) return undefined;
		for (let i = event.messages.length - 1; i >= 0; i--) {
			const message = event.messages[i];
			if (message.role !== "assistant") continue;
			return this._isRetryableError(message as AssistantMessage) ? this._retryAttempt + 1 : undefined;
		}
		return undefined;
	}

	private _willRetryAfterAgentEnd(event: Extract<AgentEvent, { type: "agent_end" }>): boolean {
		const settings = this.settingsManager.getRetrySettings();
		if (!settings.enabled || this._retryAttempt >= settings.maxRetries) {
			return false;
		}

		for (let i = event.messages.length - 1; i >= 0; i--) {
			const message = event.messages[i];
			if (message.role === "assistant") {
				return this._isRetryableError(message as AssistantMessage);
			}
		}
		return false;
	}

	/** Find the last assistant message in agent state (including aborted ones) */
	private _findLastAssistantMessage(): AssistantMessage | undefined {
		const messages = this.agent.state.messages;
		for (let i = messages.length - 1; i >= 0; i--) {
			const msg = messages[i];
			if (msg.role === "assistant") {
				return msg as AssistantMessage;
			}
		}
		return undefined;
	}

	private _replaceMessageInPlace(target: AgentMessage, replacement: AgentMessage): void {
		// Agent-core stores the finalized message object in its state before emitting message_end.
		// SessionManager persistence happens later in _handleAgentEvent() with event.message.
		// Mutating this object in place keeps agent state, later turn/agent events, listeners,
		// and the eventual SessionManager.appendMessage(event.message) persistence in sync.
		if (target === replacement) {
			return;
		}

		const targetRecord = target as unknown as Record<string, unknown>;
		for (const key of Object.keys(targetRecord)) {
			delete targetRecord[key];
		}
		Object.assign(targetRecord, replacement);
	}

	/** Emit extension events based on agent events */
	private async _emitExtensionEvent(event: AgentEvent, queuedInputSource?: InputSource): Promise<void> {
		if (event.type === "agent_start") {
			this._turnIndex = 0;
			if (this._retryAttempt === 0 && !this._vinciAutoContinuation) {
				this._vinciActionLimitStop = undefined;
			}
			// [vinci] A custom turn sent with newRequest starts a separate request (#170).
			const newRequest = this._nextAgentStartNewRequest;
			this._nextAgentStartNewRequest = false;
			const freshUserFollowUp = this._nextAgentStartFreshUserFollowUp;
			this._nextAgentStartFreshUserFollowUp = false;
			if (this._vinciPrompt && !freshUserFollowUp && this.agent.signal) {
				this._vinciPrompt.signals ??= new Set();
				this._vinciPrompt.signals.add(this.agent.signal);
			}
			await this._extensionRunner.emit({
				type: "agent_start",
				continuesRetry: this._retryAttempt > 0,
				...(this._vinciAutoContinuation ? { autoContinuation: true } : {}),
				...(newRequest ? { newRequest: true } : {}),
				...(freshUserFollowUp ? { freshUserFollowUp: true } : {}),
			});
		} else if (event.type === "agent_end") {
			// Surface the pending auto-retry so extensions do not record a terminal outcome
			// while the same turn is still going to resume after backoff.
			const willRetry = this._willRetryAfterAgentEnd(event);
			const held = this._heldRetryAgentEndMessages;
			if (willRetry) {
				this._heldRetryGeneration ??= this._retryGeneration;
				this._heldRetryAgentEndMessages = [...(held ?? []), ...event.messages];
				this._heldRetrySourceLeafId = this.sessionManager.getLeafId();
				this._heldRetryBranchRevision = this.sessionManager.getBranchRevision();
				await this._extensionRunner.emit({ type: "agent_end", messages: event.messages, willRetry: true });
			} else {
				this._heldRetryAgentEndMessages = undefined;
				this._heldRetrySourceLeafId = undefined;
				this._heldRetryBranchRevision = undefined;
				const sourceLeafId = this.sessionManager.getLeafId();
				const sourceBranchRevision = this.sessionManager.getBranchRevision();
				const emitFinal = () =>
					this._extensionRunner.emit({
						type: "agent_end",
						messages: event.messages,
						willRetry: false,
						heldRunMessages: held,
						exhaustedRetryTries: this._exhaustedRetryTries(event),
						sourceLeafId,
						sourceBranchRevision,
					});
				// Every terminal agent_end delivery is tracked so disposal, teardown, compaction, and
				// tree navigation wait for in-flight handlers (bounded) before changing session state.
				await this._runTrackedDelivery(emitFinal);
			}
		} else if (event.type === "turn_start") {
			const extensionEvent: TurnStartEvent = {
				type: "turn_start",
				turnIndex: this._turnIndex,
				timestamp: Date.now(),
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "turn_end") {
			const extensionEvent: TurnEndEvent = {
				type: "turn_end",
				turnIndex: this._turnIndex,
				message: event.message,
				toolResults: event.toolResults,
			};
			await this._extensionRunner.emit(extensionEvent);
			this._turnIndex++;
		} else if (event.type === "message_start") {
			let effectiveInputSource = queuedInputSource;
			if (effectiveInputSource === undefined && event.message.role === "user") {
				const directEntry = this._directPromptSources.get(event.message);
				if (directEntry?.emitOnMessageStart) {
					effectiveInputSource = directEntry.source;
				}
			}
			const extensionEvent: MessageStartEvent = {
				type: "message_start",
				message: event.message,
				...(effectiveInputSource !== undefined ? { inputSource: effectiveInputSource } : {}),
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "message_update") {
			const extensionEvent: MessageUpdateEvent = {
				type: "message_update",
				message: event.message,
				assistantMessageEvent: event.assistantMessageEvent,
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "message_end") {
			const extensionEvent: MessageEndEvent = {
				type: "message_end",
				message: event.message,
			};
			const replacement = await this._extensionRunner.emitMessageEnd(extensionEvent);
			if (replacement) {
				// Untyped extension handlers can return messages with null/missing content;
				// normalize so it never enters agent state or session history.
				const normalized =
					(replacement.role === "user" ||
						replacement.role === "assistant" ||
						replacement.role === "toolResult" ||
						replacement.role === "custom") &&
					replacement.content == null
						? ({ ...replacement, content: [] } as AgentMessage)
						: replacement;
				this._replaceMessageInPlace(event.message, normalized);
			}
		} else if (event.type === "tool_execution_start") {
			const extensionEvent: ToolExecutionStartEvent = {
				type: "tool_execution_start",
				toolCallId: event.toolCallId,
				toolName: event.toolName,
				args: event.args,
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "tool_execution_update") {
			const extensionEvent: ToolExecutionUpdateEvent = {
				type: "tool_execution_update",
				toolCallId: event.toolCallId,
				toolName: event.toolName,
				args: event.args,
				partialResult: event.partialResult,
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "tool_execution_end") {
			const extensionEvent: ToolExecutionEndEvent = {
				type: "tool_execution_end",
				toolCallId: event.toolCallId,
				toolName: event.toolName,
				result: event.result,
				isError: event.isError,
			};
			await this._extensionRunner.emit(extensionEvent);
		}
	}

	/**
	 * Subscribe to agent events.
	 * Session persistence is handled internally (saves messages on message_end).
	 * Multiple listeners can be added. Returns unsubscribe function for this listener.
	 */
	subscribe(listener: AgentSessionEventListener): () => void {
		this._eventListeners.push(listener);

		// Return unsubscribe function for this specific listener
		return () => {
			const index = this._eventListeners.indexOf(listener);
			if (index !== -1) {
				this._eventListeners.splice(index, 1);
			}
		};
	}

	/**
	 * Temporarily disconnect from agent events.
	 * User listeners are preserved and will receive events again after resubscribe().
	 * Used internally during operations that need to pause event processing.
	 */
	private _disconnectFromAgent(): void {
		if (this._unsubscribeAgent) {
			this._unsubscribeAgent();
			this._unsubscribeAgent = undefined;
		}
	}

	/**
	 * Reconnect to agent events after _disconnectFromAgent().
	 * Preserves all existing listeners.
	 */
	private _reconnectToAgent(): void {
		if (this._unsubscribeAgent) return; // Already connected
		this._unsubscribeAgent = this.agent.subscribe(this._handleAgentEvent);
	}

	/**
	 * Remove all listeners and disconnect from agent.
	 * Call this when completely done with the session.
	 */
	dispose(): void {
		this._vinciPrompt = undefined;
		const runner = this._extensionRunner;
		const hasHeldAgentEnd =
			this._heldRetryAgentEndMessages !== undefined ||
			this._heldRetryAgentEndRelease !== undefined ||
			this._activeHeldDeliveries.size > 0;
		// Called from a handler of an in-flight delivery, the settle below returns at once; the
		// invalidation still waits (bounded) for every delivery in flight, including an outer one
		// whose handler started the request now being delivered, so their later handlers run.
		const inFlightDeliveries = [...this._activeHeldDeliveries];
		const settled = Promise.allSettled([this._settleIdleHeldRetry(), ...inFlightDeliveries]);
		try {
			this.abortCompaction();
			this.abortBranchSummary();
			this.abortBash();
			this.agent.abort();
		} catch {
			// Dispose must succeed even if an abort hook throws.
		}

		const invalidate = () => {
			runner.invalidate(
				"This extension ctx is stale after session replacement or reload. Do not use a captured pi or command ctx after ctx.newSession(), ctx.fork(), ctx.switchSession(), or ctx.reload(). For newSession, fork, and switchSession, move post-replacement work into withSession and use the ctx passed to withSession. For reload, do not use the old ctx after await ctx.reload().",
			);
		};
		// Allow terminal delivery before invalidation, with a limit for stalled handlers.
		if (hasHeldAgentEnd) {
			const timeout = setTimeout(invalidate, DISPOSE_INVALIDATION_TIMEOUT_MS);
			timeout.unref();
			const finishInvalidation = () => {
				clearTimeout(timeout);
				invalidate();
			};
			void settled.then(finishInvalidation, finishInvalidation);
		} else invalidate();
		this._disconnectFromAgent();
		this._eventListeners = [];
		cleanupSessionResources(this.sessionId);
	}

	// =========================================================================
	// Read-only State Access
	// =========================================================================

	/** Full agent state */
	get state(): AgentState {
		return this.agent.state;
	}

	/** Current model (may be undefined if not yet selected) */
	get model(): Model<any> | undefined {
		return this.agent.state.model;
	}

	/** Current thinking level */
	get thinkingLevel(): ThinkingLevel {
		return this.agent.state.thinkingLevel;
	}

	/** Whether agent is currently streaming a response */
	get isStreaming(): boolean {
		return this.agent.state.isStreaming;
	}

	/** [vinci] Whether a prompt is currently in preflight preparation (#190). */
	get isPreparingPrompt(): boolean {
		return this._preflightInFlight > 0;
	}

	get vinciActionLimit(): number | undefined {
		return this._vinciActionLimitStop?.limit;
	}

	/** Current effective system prompt (includes any per-turn extension modifications) */
	get systemPrompt(): string {
		return this.agent.state.systemPrompt;
	}

	/** Current retry attempt (0 if not retrying) */
	get retryAttempt(): number {
		return this._retryAttempt;
	}

	/**
	 * Get the names of currently active tools.
	 * Returns the names of tools currently set on the agent.
	 */
	getActiveToolNames(): string[] {
		return this.agent.state.tools.map((t) => t.name);
	}

	/**
	 * Get all configured tools with name, description, parameter schema, prompt guidelines, and source metadata.
	 */
	getAllTools(): ToolInfo[] {
		return Array.from(this._toolDefinitions.values()).map(({ definition, sourceInfo }) => ({
			name: definition.name,
			description: definition.description,
			parameters: definition.parameters,
			promptGuidelines: definition.promptGuidelines,
			sourceInfo,
		}));
	}

	getToolDefinition(name: string): ToolDefinition | undefined {
		return this._toolDefinitions.get(name)?.definition;
	}

	/**
	 * Set active tools by name.
	 * Only tools in the registry can be enabled. Unknown tool names are ignored.
	 * Also rebuilds the system prompt to reflect the new tool set.
	 * Changes take effect on the next agent turn.
	 */
	setActiveToolsByName(toolNames: string[]): void {
		const tools: AgentTool[] = [];
		const validToolNames: string[] = [];
		for (const name of toolNames) {
			const tool = this._toolRegistry.get(name);
			if (tool) {
				tools.push(tool);
				validToolNames.push(name);
			}
		}
		this.agent.state.tools = tools;

		// Rebuild base system prompt with new tool set
		this._baseSystemPrompt = this._rebuildSystemPrompt(validToolNames);
		this.agent.state.systemPrompt = this._systemPromptOverride ?? this._baseSystemPrompt;
	}

	/** Whether compaction or branch summarization is currently running */
	get isCompacting(): boolean {
		return (
			this._autoCompactionAbortController !== undefined ||
			this._compactionAbortController !== undefined ||
			this._branchSummaryAbortController !== undefined
		);
	}

	/** All messages including custom types like BashExecutionMessage */
	get messages(): AgentMessage[] {
		return this.agent.state.messages;
	}

	/** Current steering mode */
	get steeringMode(): "all" | "one-at-a-time" {
		return this.agent.steeringMode;
	}

	/** Current follow-up mode */
	get followUpMode(): "all" | "one-at-a-time" {
		return this.agent.followUpMode;
	}

	/** Current session file path, or undefined if sessions are disabled */
	get sessionFile(): string | undefined {
		return this.sessionManager.getSessionFile();
	}

	/** Current session ID */
	get sessionId(): string {
		return this.sessionManager.getSessionId();
	}

	/** Current session display name, if set */
	get sessionName(): string | undefined {
		return this.sessionManager.getSessionName();
	}

	/** Scoped models for cycling (from --models flag) */
	get scopedModels(): ReadonlyArray<{ model: Model<any>; thinkingLevel?: ThinkingLevel }> {
		return this._scopedModels;
	}

	/** Update scoped models for cycling */
	setScopedModels(scopedModels: Array<{ model: Model<any>; thinkingLevel?: ThinkingLevel }>): void {
		this._scopedModels = scopedModels;
	}

	/** File-based prompt templates */
	get promptTemplates(): ReadonlyArray<PromptTemplate> {
		return this._resourceLoader.getPrompts().prompts;
	}

	private _normalizePromptSnippet(text: string | undefined): string | undefined {
		if (!text) return undefined;
		const oneLine = text
			.replace(/[\r\n]+/g, " ")
			.replace(/\s+/g, " ")
			.trim();
		return oneLine.length > 0 ? oneLine : undefined;
	}

	private _normalizePromptGuidelines(guidelines: string[] | undefined): string[] {
		if (!guidelines || guidelines.length === 0) {
			return [];
		}

		const unique = new Set<string>();
		for (const guideline of guidelines) {
			const normalized = guideline.trim();
			if (normalized.length > 0) {
				unique.add(normalized);
			}
		}
		return Array.from(unique);
	}

	private _rebuildSystemPrompt(toolNames: string[]): string {
		const validToolNames = toolNames.filter((name) => this._toolRegistry.has(name));
		const toolSnippets: Record<string, string> = {};
		const promptGuidelines: string[] = [];
		for (const name of validToolNames) {
			const snippet = this._toolPromptSnippets.get(name);
			if (snippet) {
				toolSnippets[name] = snippet;
			}

			const toolGuidelines = this._toolPromptGuidelines.get(name);
			if (toolGuidelines) {
				promptGuidelines.push(...toolGuidelines);
			}
		}

		const loaderSystemPrompt = this._resourceLoader.getSystemPrompt();
		const loaderAppendSystemPrompt = this._resourceLoader.getAppendSystemPrompt();
		const appendSystemPrompt =
			loaderAppendSystemPrompt.length > 0 ? loaderAppendSystemPrompt.join("\n\n") : undefined;
		const loadedSkills = this._resourceLoader.getSkills().skills;
		const loadedContextFiles = this._resourceLoader.getAgentsFiles().agentsFiles;

		this._baseSystemPromptOptions = {
			cwd: this._cwd,
			skills: loadedSkills,
			contextFiles: loadedContextFiles,
			customPrompt: loaderSystemPrompt,
			appendSystemPrompt,
			selectedTools: validToolNames,
			toolSnippets,
			promptGuidelines,
		};
		return buildSystemPrompt(this._baseSystemPromptOptions);
	}

	// =========================================================================
	// Prompting
	// =========================================================================

	// [vinci] Set when a THRESHOLD compaction ends a turn; consumed by the auto-continue loop below.
	private _vinciThresholdCompacted = false;
	private _vinciAutoContinuation = false;
	private _vinciOverflowRetry = false;

	private static readonly _continueishQueuedPrompt =
		/^\s*(?:(?:ok(?:ay)?|yes|yeah|yep|sure)[,\s]+)?(?:continue|keep going|go on|carry on|resume|finish(?:\s+it)?)[\s.!…]*$/i;

	private _isUserQueuedPrompt(
		message: AgentMessage,
		objects: AgentMessage[],
		sources: InputSource[],
		messages: string[],
	): boolean {
		const idx = objects.indexOf(message);
		if (idx === -1) return false;
		if (sources[idx] === "extension") return false;
		// Queued "continue"-style prompts (streamingBehavior followUp/steer or RPC continue)
		// must not clear an active auto-continuation action budget (N1b/N5).
		return !AgentSession._continueishQueuedPrompt.test(messages[idx] ?? "");
	}

	private _installAgentFollowUpDeferral(): void {
		this.agent.shouldDeferFollowUp = (nextFollowUps) =>
			process.env.VINCI_CODE === "1" &&
			this._vinciAutoContinuation &&
			nextFollowUps.some((msg) =>
				this._isUserQueuedPrompt(msg, this._followUpObjects, this._followUpSources, this._followUpMessages),
			);
	}

	private _willRunUserPromptNext(): boolean {
		const lastMessage = this.agent.state.messages[this.agent.state.messages.length - 1];
		if (lastMessage?.role !== "assistant") {
			return false;
		}
		const nextSteering = this.agent.peekNextSteeringMessages();
		if (nextSteering.length > 0) {
			return nextSteering.some((msg) =>
				this._isUserQueuedPrompt(msg, this._steeringObjects, this._steeringSources, this._steeringMessages),
			);
		}
		const nextFollowUp = this.agent.peekNextFollowUpMessages();
		return nextFollowUp.some((msg) =>
			this._isUserQueuedPrompt(msg, this._followUpObjects, this._followUpSources, this._followUpMessages),
		);
	}

	private _nextContinuationAutoState(continuation: "retry" | "overflow" | "queued", currentlyAuto: boolean): boolean {
		if (process.env.VINCI_CODE !== "1") return false;
		if (continuation === "retry") return currentlyAuto;
		if (continuation === "overflow") return true;
		return !this._willRunUserPromptNext();
	}

	private async _runWithAutoContinuationMarker(run: () => Promise<void>, autoContinuation: boolean): Promise<void> {
		if (!autoContinuation) {
			await run();
			return;
		}
		this._vinciAutoContinuation = true;
		try {
			await run();
		} finally {
			this._vinciAutoContinuation = false;
		}
	}

	private async _drainPostRunContinuations(initialAuto: boolean): Promise<void> {
		let inAuto = initialAuto;
		while (true) {
			const continuation = await this._handlePostAgentRunKind();
			if (!continuation) break;
			const nextAuto = this._nextContinuationAutoState(continuation, inAuto);
			this._nextAgentStartFreshUserFollowUp =
				process.env.VINCI_CODE === "1" && continuation === "queued" && !nextAuto;
			if (this._nextAgentStartFreshUserFollowUp && this._vinciPrompt) {
				this._vinciPrompt.actionLimitStop = undefined;
			}
			inAuto = nextAuto;
			try {
				await this._runWithAutoContinuationMarker(() => this.agent.continue(), inAuto);
			} finally {
				this._nextAgentStartFreshUserFollowUp = false;
			}
		}
	}

	private async _runVinciAutoContinuation(message: AgentMessage): Promise<void> {
		await this._runWithAutoContinuationMarker(() => this.agent.prompt(message), true);
		await this._drainPostRunContinuations(true);
	}

	/**
	 * [vinci] Did the current turn actually change files (call the edit or write tool)? Scans back to
	 * the start of this turn (the last real user message; auto-continue nudges are role "custom", so
	 * they don't end the scan). Used by the Phase 2 verification gate so it only grades work this turn
	 * produced — never pre-existing uncommitted WIP that a conversational completion claim happens to
	 * coincide with.
	 */
	private _vinciTurnMadeEdits(): boolean {
		const msgs = this.agent.state.messages;
		for (let i = msgs.length - 1; i >= 0; i--) {
			const m = msgs[i];
			if (m.role === "user") break; // reached the start of this turn
			if (m.role === "assistant") {
				for (const c of m.content) {
					if (c.type === "toolCall" && (c.name === "edit" || c.name === "write")) return true;
				}
			}
		}
		return false;
	}

	private async _runAgentPrompt(
		messages: AgentMessage | AgentMessage[],
		source?: InputSource,
		emitNonExtensionSource = false,
	): Promise<void> {
		const prompt: {
			followUp?: VinciFreshFollowUp;
			actionLimitStop?: VinciActionLimitStop;
			signals: Set<AbortSignal>;
		} = {
			signals: new Set(),
		};
		const replacedFollowUp = this._vinciPrompt?.followUp;
		this._vinciPrompt = prompt;
		const resolvedDirectSource: InputSource = source ?? "interactive";
		const emitOnMessageStart = resolvedDirectSource === "extension" || emitNonExtensionSource;
		for (const msg of Array.isArray(messages) ? messages : [messages]) {
			if (msg.role === "user") {
				this._directPromptSources.set(msg, { source: resolvedDirectSource, emitOnMessageStart });
			}
		}
		let followUp: VinciFreshFollowUp | undefined;
		try {
			if (replacedFollowUp) this._emitQueueUpdate();
			this._vinciThresholdCompacted = false; // [vinci] fresh per user turn
			await this.agent.prompt(messages);
			await this._drainPostRunContinuations(false);
			// [vinci] Auto-continue after a threshold compaction ended the turn mid-task, so the user
			// doesn't have to type "continue". SAFE BY CONSTRUCTION: only runs when a threshold
			// compaction was flagged this turn (otherwise this block is a no-op → identical to
			// upstream); bounded by a small cap so it can't loop; and self-limiting — the flag only
			// re-arms if the "continue" turn is itself big enough to threshold-compact (i.e. still
			// doing heavy work), so it stops once work winds down. Opt out with VINCI_NO_AUTOCONTINUE=1.
			if (process.env.VINCI_CODE === "1") {
				// Auto-continue nudges are MACHINERY, not conversation — send them as display:false custom
				// messages so the model reads them (convertToLlm maps custom → user) but the transcript
				// stays clean (the "continuing…" notice on the cut message is the only visible seam).
				const vinciAutoNudge = (text: string): CustomMessage => ({
					role: "custom",
					customType: "vinci-auto-continue",
					content: text,
					display: false,
					timestamp: Date.now(),
				});
				if (process.env.VINCI_NO_AUTOCONTINUE !== "1") {
					let autoContinues = 0;
					while (this._vinciThresholdCompacted && autoContinues < 3) {
						this._vinciThresholdCompacted = false;
						autoContinues++;
						await this._runVinciAutoContinuation(vinciAutoNudge("continue"));
					}
					// [vinci] Finish a length-cut reply: when the turn ended because the reply hit the
					// output-token limit (stopReason "length") on a TEXT answer (a cut mid-tool-call isn't
					// resumable prose), auto-continue with a PRECISE resume nudge. A bare "continue" makes a
					// small model re-run its habits instead of resuming (observed live: three identical todo
					// calls, then nothing); naming exactly what to do resumes the text. Observed cause: the
					// gateway clamps some replies to 256 output tokens (documented in the internal ops repository) — each
					// continue buys another budget until the answer completes. Bounded; same kill switch.
					let lengthContinues = 0;
					while (lengthContinues < 3) {
						const last = [...this.agent.state.messages]
							.reverse()
							.find((m): m is AssistantMessage => m.role === "assistant");
						if (!last || last.stopReason !== "length") break;
						if (last.content.some((c) => c.type === "toolCall")) break;
						lengthContinues++;
						await this._runVinciAutoContinuation(
							vinciAutoNudge(
								"Your previous reply was cut off by the reply-length limit. Continue EXACTLY where it stopped — do not repeat anything you already wrote, do not call tools, and do not restate the plan. Just write the rest of the answer, and keep it tight.",
							),
						);
					}
				}

				// [vinci] Verification system Phase 2 (vinci/docs/verification.md): the turn-end
				// completion-claim gate. A 9B's most dangerous move is announcing "done / all correct / up
				// to date" on work it did NOT verify — and outside the todo flow (Phase 1) nothing catches
				// it. When the turn settles on such a claim WITH uncommitted changes, run the INDEPENDENT
				// grader on the REAL diff (untracked included) and, if it says "needs work", inject the
				// concrete findings and continue the turn so the model must address them before it can
				// finish. This is the sticky, non-todo path: the check runs whether or not a plan is in
				// play, and a verdict — not a rationalization — decides. SAFE BY CONSTRUCTION: only grades
				// a SETTLED text claim (never a cut mid-tool-call or a length-cut), only when a claim
				// phrase is present AND there are real uncommitted changes (otherwise a no-op ≈ upstream);
				// bounded by a small cap; and fail-safe — any grader error/unavailability lets the turn
				// end rather than blocking it. Opt out with VINCI_NO_VERIFY=1.
				if (process.env.VINCI_NO_VERIFY !== "1" && this.model) {
					let verifyReprompts = 0;
					while (verifyReprompts < 2) {
						const last = [...this.agent.state.messages]
							.reverse()
							.find((m): m is AssistantMessage => m.role === "assistant");
						if (!last || last.stopReason === "length") break;
						if (last.content.some((c) => c.type === "toolCall")) break;
						const claimText = last.content
							.filter((c): c is TextContent => c.type === "text")
							.map((c) => c.text)
							.join("\n");
						if (!looksLikeCompletionClaim(claimText)) break;
						// Only grade work THIS turn actually produced. Otherwise a conversational "all done"
						// (e.g. answering a question) with unrelated pre-existing WIP sitting in the working
						// tree would drag that WIP into the grader and nudge the model to "fix" changes it
						// never authored. If the turn made no edits, any diff is not ours → claim stands.
						if (!this._vinciTurnMadeEdits()) break;

						let verdict: GraderVerdict = "none";
						let findings = "";
						try {
							const diff = gatherDiff(this._cwd);
							if (!diff) break; // no uncommitted changes → nothing to verify, claim stands
							const auth = await this._getCompactionRequestAuth(this.model);
							if (!auth.apiKey) break; // can't grade without auth → don't block the turn
							const branch = this.sessionManager.getBranch() as ReadonlyArray<{
								type?: string;
								customType?: string;
								data?: unknown;
								message?: { role?: string; content?: unknown };
							}>;
							const task = taskFromBranch(branch);
							const verificationEvidence = verificationEvidenceFromBranch(branch);
							// Pass the turn's abort signal so ESC / a stalled gateway can't hang the turn here
							// (the gateway is known to occasionally accept a connection and never respond).
							findings = await runReview(
								this.model,
								{ apiKey: auth.apiKey, headers: auth.headers, env: auth.env, signal: this.agent.signal },
								task,
								diff,
								verificationEvidence,
							);
							verdict = parseGraderVerdict(findings);
						} catch {
							break; // fail-safe: a grader error never blocks the turn
						}
						if (process.env.VINCI_VERIFY_DEBUG === "1") {
							process.stderr.write(`[vinci-verify] completion claim graded → verdict=${verdict}\n`);
						}
						if (verdict !== "needs-work") break; // ships / risky / none → claim stands

						verifyReprompts++;
						await this._runVinciAutoContinuation(
							vinciAutoNudge(
								"You told the user the work is done, but an INDEPENDENT review of your ACTUAL uncommitted " +
									"changes found concrete problems. Do not claim it's finished yet. Address only the demonstrated " +
									"needs-work findings below. Use at most one focused inspection before making the smallest owning " +
									"edit, then rerun the existing focused check directly. Do not broaden into speculative risks, add " +
									"tests merely to demonstrate an already-passing seeded regression, or modify a new file unless the " +
									"review demonstrates an actual defect in that file. A request to confirm evidence calls for inspection, not a new edit. " +
									"If a point is a factual/currency claim, verify " +
									"it with a tool (web_answer/library_docs) rather than asserting it:\n\n" +
									findings,
							),
						);
					}
				}
			}
		} finally {
			this._systemPromptOverride = undefined;
			if (this._vinciPrompt === prompt) {
				followUp = prompt.followUp;
				this._vinciPrompt = undefined;
				this._vinciActionLimitStop = undefined;
				if (followUp) this._emitQueueUpdate();
			}
			this._flushPendingBashMessages();
		}
		const activeSignals = prompt.signals ?? followUp?.signals ?? (followUp?.signal ? [followUp.signal] : []);
		if (followUp && [...activeSignals].every((s) => !s.aborted || isTurnstopSignal(followUp.stop, s))) {
			await this.prompt(followUp.text, followUp.options);
		}
	}

	private async _handlePostAgentRunKind(): Promise<"retry" | "overflow" | "queued" | false> {
		const msg = this._lastAssistantMessage;
		this._lastAssistantMessage = undefined;
		if (!msg) {
			return false;
		}

		// Compare against the generation at the moment the run was held, so a settle that ran
		// between the end of the run and this point (an idle waiter) cancels the retry.
		const heldGeneration = this._heldRetryGeneration;
		this._heldRetryGeneration = undefined;
		if (this._isRetryableError(msg)) {
			if (heldGeneration !== undefined && heldGeneration !== this._retryGeneration) {
				await this._releaseHeldAgentEnd([msg]);
				return false;
			}
			const generation = this._retryGeneration;
			const willRetry = await this._prepareRetry(msg);
			if (generation !== this._retryGeneration) return false;
			if (willRetry) return "retry";
		}
		// Any path that declines the pending retry (retries disabled during the wait, budget
		// re-checked, cancellation) must still give extensions one terminal agent_end.
		await this._releaseHeldAgentEnd([msg]);

		if (msg.stopReason === "error" && this._retryAttempt > 0) {
			this._emit({
				type: "auto_retry_end",
				success: false,
				attempt: this._retryAttempt,
				finalError: msg.errorMessage,
			});
			this._retryAttempt = 0;
		}

		this._vinciOverflowRetry = false;
		if (await this._checkCompaction(msg)) {
			const isOverflow = this._vinciOverflowRetry;
			this._vinciOverflowRetry = false;
			return isOverflow ? "overflow" : "queued";
		}

		// The agent loop drains both queues before emitting agent_end. Any messages
		// here were queued by agent_end extension handlers and need a continuation.
		return this.agent.hasQueuedMessages() ? "queued" : false;
	}

	/**
	 * Send a prompt to the agent.
	 * - Handles extension commands (registered via pi.registerCommand) immediately, even during streaming
	 * - Expands file-based prompt templates by default
	 * - During streaming, queues via steer() or followUp() based on streamingBehavior option
	 * - Validates model and API key before sending (when not streaming)
	 * @throws Error if streaming and no streamingBehavior specified
	 * @throws Error if no model selected or no API key available (when not streaming)
	 */
	async prompt(text: string, options?: PromptOptions): Promise<void> {
		const expandPromptTemplates = options?.expandPromptTemplates ?? true;
		const preflightResult = options?.preflightResult;

		// Handle extension commands first (execute immediately, even during streaming)
		// Extension commands manage their own LLM interaction via pi.sendMessage()
		if (expandPromptTemplates && text.startsWith("/")) {
			try {
				const handled = await this._tryExecuteExtensionCommand(text);
				if (handled) {
					preflightResult?.(true);
					return;
				}
			} catch (error) {
				preflightResult?.(false);
				throw error;
			}
		}

		const cappedPrompt = this._vinciPrompt;
		const actionLimitStop = this._vinciActionLimitStop ?? cappedPrompt?.actionLimitStop;
		// Once a continue is queued, also recognize a repeat request with an appended instruction.
		const continueText = cappedPrompt?.followUp ? (text.split(/\s+and\s+/i, 1)[0] ?? text) : text;
		if (
			this._extensionMode === "tui" &&
			this.isStreaming &&
			cappedPrompt &&
			options?.streamingBehavior &&
			(options.source ?? "interactive") === "interactive" &&
			actionLimitStop?.continuePattern.test(continueText)
		) {
			// The agent's follow-up queue is drained inside the current run. Hold this input
			// until the run settles so the idle input hook can grant a fresh budget.
			const signal = this.agent.signal;
			if (cappedPrompt.followUp) {
				this._extensionUIContext?.notify(
					"A continue is already queued. Resend any additional instructions after the next turn starts.",
					"warning",
				);
			} else if (signal && !signal.aborted) {
				cappedPrompt.signals ??= new Set();
				cappedPrompt.signals.add(signal);
				cappedPrompt.followUp = {
					text,
					options: { expandPromptTemplates, images: options.images },
					signal,
					signals: cappedPrompt.signals,
					stop: actionLimitStop,
				};
				this._emitQueueUpdate();
			}
			preflightResult?.(true);
			return;
		}

		// Nested prompt() invoked from inside an active preflight handler (e.g. `input` or
		// `before_agent_start`) cannot await the outer preflight gate without deadlocking (#188).
		const store = promptPreflightContext.getStore();
		const activePreflight = this._activePromptPreflight;
		const inActivePreflight = activePreflight !== undefined && store?.has(activePreflight.token) === true;
		if (inActivePreflight) {
			if (options?.streamingBehavior) {
				// Reserve submission order before any await (recursive nested calls append behind).
				// [vinci] Expose deferred nested prompts in the visible queue so clearQueue/abort can cancel them (#190).
				const slot: DeferredNestedPrompt = {
					ready: false,
					text,
					streamingBehavior: options.streamingBehavior,
					source: options.source ?? "interactive",
					cancelled: false,
					consumed: false,
				};
				activePreflight.nested.push(slot);
				this._emitQueueUpdate();
				try {
					const resolved = await this._runInputAndExpand(text, options, expandPromptTemplates, true);
					if (slot.cancelled) {
						preflightResult?.(true);
						return;
					}
					if (!resolved) {
						slot.cancelled = true;
						this._emitQueueUpdate();
						preflightResult?.(true);
						return;
					}
					if (!this.isStreaming) {
						this._validateModelAndAuth();
					}
					slot.text = resolved.text;
					slot.images = resolved.images;
					slot.streamingBehavior = options.streamingBehavior;
					slot.ready = true;
					if (resolved.text !== text) {
						this._emitQueueUpdate();
					}
					preflightResult?.(true);
					return;
				} catch (error) {
					if (!slot.cancelled) {
						slot.cancelled = true;
						this._emitQueueUpdate();
					}
					preflightResult?.(false);
					throw error;
				}
			}

			// Nested plain prompt (no streamingBehavior) gets its own isolated preflight token so
			// follow-ups queued from its own input/before_agent_start attach to it, while its
			// subsequent agent_end handlers (once _activePromptPreflight is restored) do not match
			// the suspended outer preflight and still avoid deadlocking on _promptPreflightTail (#188).
			const childState: PromptPreflightState = { token: {}, nested: [] };
			const childChain = new Set<object>([childState.token]);
			this._activePromptPreflight = childState;
			this._preflightStack.push(childState);
			let runPromise: Promise<void> | undefined;
			let caughtError: { error: unknown } | undefined;
			try {
				({ runPromise, caughtError } = await promptPreflightContext.run(childChain, () =>
					this._executePromptBody(
						text,
						options,
						expandPromptTemplates,
						preflightResult,
						childState,
						activePreflight,
					),
				));
			} finally {
				if (this._activePromptPreflight === childState) {
					this._activePromptPreflight = activePreflight;
				}
				this._popPreflightState(childState);
			}
			if (runPromise) await runPromise;
			if (caughtError) throw caughtError.error;
			return;
		}

		// If invoked from inside a suspended outer preflight (for example, `agent_end` of a nested
		// plain prompt started inside an outer `input` handler), do not wait on `_promptPreflightTail`,
		// which the outer prompt is still holding while awaiting the nested prompt.
		if (store && store.size > 0) {
			const { runPromise, caughtError } = await this._executePromptBody(
				text,
				options,
				expandPromptTemplates,
				preflightResult,
				undefined,
				undefined,
			);
			if (runPromise) await runPromise;
			if (caughtError) throw caughtError.error;
			return;
		}

		// Serialize preflight in submission order (released as soon as agent streaming begins or the
		// input is handled/queued), so concurrent prompts do not overtake across async handlers (#188).
		// [vinci] Track prompts held behind preflight serialization so they appear in queues and can be cleared (#190).
		const isHeld = this._preflightInFlight > 0;
		this._preflightInFlight++;
		const heldEntry: HeldPreflightPrompt | undefined = isHeld
			? {
					text,
					streamingBehavior: options?.streamingBehavior ?? "followUp",
					cancelled: false,
				}
			: undefined;
		if (heldEntry) {
			this._heldPreflightPrompts.push(heldEntry);
			this._emitQueueUpdate();
		}

		const prior = this._promptPreflightTail;
		let releasePreflight!: () => void;
		this._promptPreflightTail = new Promise<void>((resolve) => {
			releasePreflight = resolve;
		});

		let runPromise: Promise<void> | undefined;
		let caughtError: { error: unknown } | undefined;
		try {
			await prior;
			if (heldEntry?.cancelled) {
				this._removeHeldPreflightPrompt(heldEntry, true);
				preflightResult?.(true);
				return;
			}

			const keepHeldDuringInput =
				heldEntry !== undefined && this.isStreaming && options?.streamingBehavior !== undefined;
			if (heldEntry && !keepHeldDuringInput) {
				this._removeHeldPreflightPrompt(heldEntry, true);
			}

			const preflightState: PromptPreflightState = { token: {}, nested: [] };
			const prevActive = this._activePromptPreflight;
			this._activePromptPreflight = preflightState;
			this._preflightStack.push(preflightState);
			const chain = new Set(promptPreflightContext.getStore());
			chain.add(preflightState.token);

			try {
				({ runPromise, caughtError } = await promptPreflightContext.run(chain, () =>
					this._executePromptBody(
						text,
						options,
						expandPromptTemplates,
						preflightResult,
						preflightState,
						prevActive,
						keepHeldDuringInput ? heldEntry : undefined,
					),
				));
			} finally {
				if (this._activePromptPreflight === preflightState) {
					this._activePromptPreflight = prevActive;
				}
				this._popPreflightState(preflightState);
			}
		} finally {
			if (heldEntry) {
				this._removeHeldPreflightPrompt(heldEntry, true);
			}
			this._preflightInFlight--;
			releasePreflight();
		}

		if (runPromise) {
			await runPromise;
		}
		if (caughtError) {
			throw caughtError.error;
		}
	}

	private async _runInputAndExpand(
		text: string,
		options: PromptOptions | undefined,
		expandPromptTemplates: boolean,
		passStreamingBehavior: boolean,
	): Promise<{ text: string; images: ImageContent[] | undefined } | undefined> {
		let currentText = text;
		let currentImages = options?.images;
		if (this._extensionRunner.hasHandlers("input")) {
			const inputResult = await this._extensionRunner.emitInput(
				currentText,
				currentImages,
				options?.source ?? "interactive",
				passStreamingBehavior ? options?.streamingBehavior : undefined,
			);
			if (inputResult.action === "handled") {
				return undefined;
			}
			if (inputResult.action === "transform") {
				currentText = inputResult.text;
				currentImages = inputResult.images ?? currentImages;
			}
		}

		let expandedText = currentText;
		if (expandPromptTemplates) {
			expandedText = this._expandSkillCommand(expandedText);
			expandedText = expandPromptTemplate(expandedText, [...this.promptTemplates]);
		}
		return { text: expandedText, images: currentImages };
	}

	private _validateModelAndAuth(): void {
		if (!this.model) {
			throw new Error(formatNoModelSelectedMessage());
		}

		if (!this._modelRegistry.hasConfiguredAuth(this.model)) {
			const isOAuth = this._modelRegistry.isUsingOAuth(this.model);
			if (isOAuth) {
				throw new Error(
					`Authentication failed for "${this.model.provider}". ` +
						`Credentials may have expired or network is unavailable. ` +
						`Run '/login ${this.model.provider}' to re-authenticate.`,
				);
			}
			throw new Error(formatNoApiKeyFoundMessage(this.model.provider));
		}
	}

	private async _preparePromptMessages(expandedText: string, currentImages?: ImageContent[]): Promise<AgentMessage[]> {
		// Flush any pending bash messages before the new prompt
		this._flushPendingBashMessages();

		// Validate model and auth
		this._validateModelAndAuth();

		// Backoff is idle: a submitted prompt starts a separate request.
		// Usually a no-op after the settle before emitInput; it covers a held retry that an input handler started.
		if (this._heldRetryAgentEndMessages || this._heldRetryAgentEndRelease) {
			await this._settleIdleHeldRetry("new-input");
		}

		// Check if we need to compact before sending (catches aborted responses).
		// The user's new prompt is sent below, so do not call agent.continue() here.
		const lastAssistant = this._findLastAssistantMessage();
		if (lastAssistant) {
			await this._checkCompaction(lastAssistant, false);
		}

		const messages: AgentMessage[] = [];
		const userContent: (TextContent | ImageContent)[] = [{ type: "text", text: expandedText }];
		if (currentImages) {
			userContent.push(...currentImages);
		}
		messages.push({
			role: "user",
			content: userContent,
			timestamp: Date.now(),
		});

		// Inject any pending "nextTurn" messages as context alongside the user message
		for (const msg of this._pendingNextTurnMessages) {
			messages.push(msg);
		}
		this._pendingNextTurnMessages = [];

		// Emit before_agent_start extension event
		const result = await this._extensionRunner.emitBeforeAgentStart(
			expandedText,
			currentImages,
			this._baseSystemPrompt,
			this._baseSystemPromptOptions,
		);
		// Add all custom messages from extensions
		if (result?.messages) {
			for (const msg of result.messages) {
				messages.push({
					role: "custom",
					customType: msg.customType,
					// Untyped extensions can pass null/missing content; normalize at ingestion.
					content: msg.content ?? [],
					display: msg.display,
					details: msg.details,
					timestamp: Date.now(),
				});
			}
		}
		// Apply extension-modified system prompt, or reset to base
		if (result?.systemPrompt !== undefined) {
			this._systemPromptOverride = result.systemPrompt;
			this.agent.state.systemPrompt = result.systemPrompt;
		} else {
			// Ensure we're using the base prompt (in case previous turn had modifications)
			this._systemPromptOverride = undefined;
			this.agent.state.systemPrompt = this._baseSystemPrompt;
		}
		return messages;
	}

	private _queueNestedSync(preflightState: PromptPreflightState | undefined, startIndex: number): void {
		if (!preflightState) return;
		let i = startIndex;
		while (i < preflightState.nested.length) {
			const entry = preflightState.nested[i++];
			if (entry.cancelled || entry.consumed || !entry.ready || entry.text === undefined) continue;
			entry.consumed = true;
			if (entry.streamingBehavior === "followUp") {
				this._queueFollowUpSync(entry.text, entry.images, entry.source ?? "interactive");
			} else {
				this._queueSteerSync(entry.text, entry.images, entry.source ?? "interactive");
			}
		}
	}

	private _launchRunAndDrainNested(
		messages: AgentMessage[],
		preflightState: PromptPreflightState | undefined,
		restoreActive: PromptPreflightState | undefined,
		nestedStartIndex: number,
		source?: InputSource,
		promoted = false,
	): Promise<void> {
		// Clear _activePromptPreflight before starting the agent loop so synchronous/microtask
		// agent_end handlers never observe this completed preflight as active, and queue all
		// deferred nested prompts synchronously before yielding so fast streams see them in time.
		if (preflightState && this._activePromptPreflight === preflightState) {
			this._activePromptPreflight = restoreActive;
		}
		const runPromise = this._runAgentPrompt(messages, source, promoted);
		runPromise.catch(() => {});
		this._queueNestedSync(preflightState, nestedStartIndex);
		return runPromise;
	}

	private async _prepareFirstReadyNested(
		preflightState: PromptPreflightState | undefined,
	): Promise<{ firstIdx: number; messages: AgentMessage[]; source: InputSource } | undefined> {
		if (!preflightState || preflightState.nested.length === 0) {
			return undefined;
		}
		const firstIdx = preflightState.nested.findIndex(
			(entry) => !entry.cancelled && !entry.consumed && entry.ready && entry.text !== undefined,
		);
		if (firstIdx === -1) {
			return undefined;
		}
		const first = preflightState.nested[firstIdx];
		first.consumed = true;
		this._emitQueueUpdate();
		const messages = await this._preparePromptMessages(first.text!, first.images);
		return { firstIdx, messages, source: first.source ?? "interactive" };
	}

	private async _executePromptBody(
		text: string,
		options: PromptOptions | undefined,
		expandPromptTemplates: boolean,
		preflightResult: ((success: boolean) => void) | undefined,
		preflightState: PromptPreflightState | undefined,
		restoreActive: PromptPreflightState | undefined,
		heldEntry?: HeldPreflightPrompt,
	): Promise<{ runPromise?: Promise<void>; caughtError?: { error: unknown } }> {
		let messages: AgentMessage[] | undefined;
		let promoted: { firstIdx: number; messages: AgentMessage[]; source: InputSource } | undefined;
		let wasHandled = false;
		let wasQueued = false;

		try {
			// Backoff is idle: settle the held run before input handlers see the new prompt, so its
			// terminal outcome is classified with its own state (a handler may reset per-request state).
			if (!this.isStreaming && (this._heldRetryAgentEndMessages || this._heldRetryAgentEndRelease)) {
				await this._settleIdleHeldRetry("new-input");
			}

			const resolved = await this._runInputAndExpand(text, options, expandPromptTemplates, this.isStreaming);
			if (heldEntry?.cancelled) {
				this._removeHeldPreflightPrompt(heldEntry, true);
				preflightResult?.(true);
				return {};
			}
			if (!resolved) {
				if (heldEntry) {
					this._removeHeldPreflightPrompt(heldEntry, true);
				}
				wasHandled = true;
				if (!this.isStreaming) {
					promoted = await this._prepareFirstReadyNested(preflightState);
				}
				preflightResult?.(true);
			} else if (this.isStreaming) {
				// If streaming, queue via steer() or followUp() based on option
				if (!options?.streamingBehavior) {
					throw new Error(
						"Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.",
					);
				}
				if (heldEntry) {
					this._removeHeldPreflightPrompt(heldEntry, false);
				}
				if (options.streamingBehavior === "followUp") {
					this._queueFollowUpSync(resolved.text, resolved.images, options.source ?? "interactive");
				} else {
					this._queueSteerSync(resolved.text, resolved.images, options.source ?? "interactive");
				}
				preflightResult?.(true);
				wasQueued = true;
			} else {
				if (heldEntry) {
					this._removeHeldPreflightPrompt(heldEntry, true);
				}
				messages = await this._preparePromptMessages(resolved.text, resolved.images);
				preflightResult?.(true);
			}
		} catch (error) {
			if (heldEntry) {
				this._removeHeldPreflightPrompt(heldEntry, true);
			}
			preflightResult?.(false);
			if (!this.isStreaming && !wasHandled && preflightState) {
				try {
					const fallbackPromoted = await this._prepareFirstReadyNested(preflightState);
					if (fallbackPromoted) {
						const runPromise = this._launchRunAndDrainNested(
							fallbackPromoted.messages,
							preflightState,
							restoreActive,
							fallbackPromoted.firstIdx + 1,
							fallbackPromoted.source,
							true,
						);
						return { runPromise, caughtError: { error } };
					}
				} catch {
					// Keep the primary preflight error.
				}
			}
			return { caughtError: { error } };
		}

		if (wasHandled) {
			if (this.isStreaming) {
				this._queueNestedSync(preflightState, 0);
				return {};
			}
			if (!promoted) {
				return {};
			}
			return {
				runPromise: this._launchRunAndDrainNested(
					promoted.messages,
					preflightState,
					restoreActive,
					promoted.firstIdx + 1,
					promoted.source,
					true,
				),
			};
		}
		if (wasQueued) {
			this._queueNestedSync(preflightState, 0);
			return {};
		}
		if (!messages) {
			return {};
		}

		return {
			runPromise: this._launchRunAndDrainNested(messages, preflightState, restoreActive, 0, options?.source),
		};
	}

	/**
	 * Try to execute an extension command. Returns true if command was found and executed.
	 */
	private async _tryExecuteExtensionCommand(text: string): Promise<boolean> {
		// Parse command name and args
		const spaceIndex = text.indexOf(" ");
		const commandName = spaceIndex === -1 ? text.slice(1) : text.slice(1, spaceIndex);
		const args = spaceIndex === -1 ? "" : text.slice(spaceIndex + 1);

		const command = this._extensionRunner.getCommand(commandName);
		if (!command) return false;

		if (!this.isStreaming && (this._heldRetryAgentEndMessages || this._heldRetryAgentEndRelease)) {
			await this._settleIdleHeldRetry("new-input");
		}

		// Get command context from extension runner (includes session control methods)
		const ctx = this._extensionRunner.createCommandContext();

		try {
			await command.handler(args, ctx);
			return true;
		} catch (err) {
			// Emit error via extension runner
			this._extensionRunner.emitError({
				extensionPath: `command:${commandName}`,
				event: "command",
				error: err instanceof Error ? err.message : String(err),
			});
			return true;
		}
	}

	/**
	 * Expand skill commands (/skill:name args) to their full content.
	 * Returns the expanded text, or the original text if not a skill command or skill not found.
	 * Emits errors via extension runner if file read fails.
	 */
	private _expandSkillCommand(text: string): string {
		if (!text.startsWith("/skill:")) return text;

		const spaceIndex = text.indexOf(" ");
		const skillName = spaceIndex === -1 ? text.slice(7) : text.slice(7, spaceIndex);
		const args = spaceIndex === -1 ? "" : text.slice(spaceIndex + 1).trim();

		const skill = this.resourceLoader.getSkills().skills.find((s) => s.name === skillName);
		if (!skill) return text; // Unknown skill, pass through

		try {
			const content = readFileSync(skill.filePath, "utf-8");
			const body = stripFrontmatter(content).trim();
			const skillBlock = `<skill name="${skill.name}" location="${skill.filePath}">\nReferences are relative to ${skill.baseDir}.\n\n${body}\n</skill>`;
			return args ? `${skillBlock}\n\n${args}` : skillBlock;
		} catch (err) {
			// Emit error like extension commands do
			this._extensionRunner.emitError({
				extensionPath: skill.filePath,
				event: "skill_expansion",
				error: err instanceof Error ? err.message : String(err),
			});
			return text; // Return original on error
		}
	}

	/**
	 * Queue a steering message while the agent is running.
	 * Delivered after the current assistant turn finishes executing its tool calls,
	 * before the next LLM call.
	 * Expands skill commands and prompt templates. Errors on extension commands.
	 * @param images Optional image attachments to include with the message
	 * @throws Error if text is an extension command
	 */
	async steer(text: string, images?: ImageContent[], source: InputSource = "interactive"): Promise<void> {
		// Check for extension commands (cannot be queued)
		if (text.startsWith("/")) {
			this._throwIfExtensionCommand(text);
		}

		if (!this.isStreaming && (this._heldRetryAgentEndMessages || this._heldRetryAgentEndRelease)) {
			await this._settleIdleHeldRetry("new-input");
			await this.prompt(text, { images, streamingBehavior: "steer", source });
			return;
		}

		// Expand skill commands and prompt templates
		let expandedText = this._expandSkillCommand(text);
		expandedText = expandPromptTemplate(expandedText, [...this.promptTemplates]);

		await this._queueSteer(expandedText, images, source);
	}

	/**
	 * Queue a follow-up message to be processed after the agent finishes.
	 * Delivered only when agent has no more tool calls or steering messages.
	 * Expands skill commands and prompt templates. Errors on extension commands.
	 * @param images Optional image attachments to include with the message
	 * @throws Error if text is an extension command
	 */
	async followUp(text: string, images?: ImageContent[], source: InputSource = "interactive"): Promise<void> {
		// Check for extension commands (cannot be queued)
		if (text.startsWith("/")) {
			this._throwIfExtensionCommand(text);
		}

		if (!this.isStreaming && (this._heldRetryAgentEndMessages || this._heldRetryAgentEndRelease)) {
			await this._settleIdleHeldRetry("new-input");
			await this.prompt(text, { images, streamingBehavior: "followUp", source });
			return;
		}

		// Expand skill commands and prompt templates
		let expandedText = this._expandSkillCommand(text);
		expandedText = expandPromptTemplate(expandedText, [...this.promptTemplates]);

		await this._queueFollowUp(expandedText, images, source);
	}

	/**
	 * Internal: Queue a steering message (already expanded, no extension command check).
	 */
	private _queueSteerSync(text: string, images?: ImageContent[], source: InputSource = "interactive"): void {
		const content: (TextContent | ImageContent)[] = [{ type: "text", text }];
		if (images) {
			content.push(...images);
		}
		const message: AgentMessage = {
			role: "user",
			content,
			timestamp: Date.now(),
		};
		this._steeringMessages.push(text);
		this._steeringSources.push(source);
		this._steeringObjects.push(message);
		this._emitQueueUpdate();
		this.agent.steer(message);
	}

	private async _queueSteer(
		text: string,
		images?: ImageContent[],
		source: InputSource = "interactive",
	): Promise<void> {
		this._queueSteerSync(text, images, source);
	}

	/**
	 * Internal: Queue a follow-up message (already expanded, no extension command check).
	 */
	private _queueFollowUpSync(text: string, images?: ImageContent[], source: InputSource = "interactive"): void {
		const content: (TextContent | ImageContent)[] = [{ type: "text", text }];
		if (images) {
			content.push(...images);
		}
		const message: AgentMessage = {
			role: "user",
			content,
			timestamp: Date.now(),
		};
		this._followUpMessages.push(text);
		this._followUpSources.push(source);
		this._followUpObjects.push(message);
		this._emitQueueUpdate();
		this.agent.followUp(message);
	}

	private async _queueFollowUp(
		text: string,
		images?: ImageContent[],
		source: InputSource = "interactive",
	): Promise<void> {
		this._queueFollowUpSync(text, images, source);
	}

	/**
	 * Throw an error if the text is an extension command.
	 */
	private _throwIfExtensionCommand(text: string): void {
		const spaceIndex = text.indexOf(" ");
		const commandName = spaceIndex === -1 ? text.slice(1) : text.slice(1, spaceIndex);
		const command = this._extensionRunner.getCommand(commandName);

		if (command) {
			throw new Error(
				`Extension command "/${commandName}" cannot be queued. Use prompt() or execute the command when not streaming.`,
			);
		}
	}

	/**
	 * Send a custom message to the session. Creates a CustomMessageEntry.
	 *
	 * Handles three cases:
	 * - Streaming: queues message, processed when loop pulls from queue
	 * - Not streaming + triggerTurn: appends to state/session, starts new turn
	 * - Not streaming + no trigger: appends to state/session, no turn
	 *
	 * @param message Custom message with customType, content, display, details
	 * @param options.triggerTurn If true and not streaming, triggers a new LLM turn
	 * @param options.deliverAs Delivery mode: "steer", "followUp", or "nextTurn"
	 */
	async sendCustomMessage<T = unknown>(
		message: Pick<CustomMessage<T>, "customType" | "content" | "display" | "details">,
		options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn"; newRequest?: boolean },
	): Promise<void> {
		const appMessage = {
			role: "custom" as const,
			customType: message.customType,
			// Untyped extensions can pass null/missing content; normalize at ingestion.
			content: message.content ?? [],
			display: message.display,
			details: message.details,
			timestamp: Date.now(),
		} satisfies CustomMessage<T>;
		if (options?.deliverAs === "nextTurn") {
			this._pendingNextTurnMessages.push(appMessage);
		} else if (this.isStreaming) {
			if (options?.deliverAs === "followUp") {
				this.agent.followUp(appMessage);
			} else {
				this.agent.steer(appMessage);
			}
		} else if (options?.triggerTurn) {
			if (!this.isStreaming && (this._heldRetryAgentEndMessages || this._heldRetryAgentEndRelease)) {
				await this._settleIdleHeldRetry("extension-turn");
			}
			this._nextAgentStartNewRequest = options.newRequest === true;
			try {
				await this._runAgentPrompt(appMessage);
			} finally {
				this._nextAgentStartNewRequest = false;
			}
		} else {
			if (!this.isStreaming && (this._heldRetryAgentEndMessages || this._heldRetryAgentEndRelease)) {
				await this._settleIdleHeldRetry();
			}
			this.agent.state.messages.push(appMessage);
			this.sessionManager.appendCustomMessageEntry(
				message.customType,
				message.content,
				message.display,
				message.details,
			);
			this._emit({ type: "message_start", message: appMessage });
			this._emit({ type: "message_end", message: appMessage });
		}
	}

	/**
	 * Send a user message to the agent. Always triggers a turn.
	 * When the agent is streaming, use deliverAs to specify how to queue the message.
	 *
	 * @param content User message content (string or content array)
	 * @param options.deliverAs Delivery mode when streaming: "steer" or "followUp"
	 */
	async sendUserMessage(
		content: string | (TextContent | ImageContent)[],
		options?: { deliverAs?: "steer" | "followUp" },
	): Promise<void> {
		// Normalize content to text string + optional images
		let text: string;
		let images: ImageContent[] | undefined;

		if (typeof content === "string") {
			text = content;
		} else {
			const textParts: string[] = [];
			images = [];
			for (const part of content) {
				if (part.type === "text") {
					textParts.push(part.text);
				} else {
					images.push(part);
				}
			}
			text = textParts.join("\n");
			if (images.length === 0) images = undefined;
		}

		// Use prompt() with expandPromptTemplates: false to skip command handling and template expansion
		await this.prompt(text, {
			expandPromptTemplates: false,
			streamingBehavior: options?.deliverAs,
			images,
			source: "extension",
		});
	}

	/**
	 * Clear all queued messages and return them.
	 * An abort restores ordinary queued messages to the editor and drops a pending cap recovery
	 * unless the action cap itself requested the abort.
	 * @returns Object with steering and followUp arrays
	 */
	clearQueue(keepVinciFreshFollowUps = false, aborting = false): { steering: string[]; followUp: string[] } {
		// [vinci] Snapshot and cancel deferred nested + held preflight prompts too (#190).
		const steering = [...this.getSteeringMessages()];
		const followUp =
			aborting || keepVinciFreshFollowUps
				? this._collectVisibleQueueMessages("followUp")
				: [...this.getFollowUpMessages()];
		if (!keepVinciFreshFollowUps && this._vinciPrompt) this._vinciPrompt.followUp = undefined;
		this._steeringMessages = [];
		this._steeringSources = [];
		this._steeringObjects = [];
		this._followUpMessages = [];
		this._followUpSources = [];
		this._followUpObjects = [];
		for (const state of this._preflightStack) {
			for (const entry of state.nested) {
				if (!entry.consumed) {
					entry.cancelled = true;
				}
			}
		}
		for (const entry of this._heldPreflightPrompts) {
			entry.cancelled = true;
		}
		this._heldPreflightPrompts = [];
		this.agent.clearAllQueues();
		this._emitQueueUpdate();
		return { steering, followUp };
	}

	discardVinciFreshFollowUp(): void {
		if (!this._vinciPrompt?.followUp) return;
		this._vinciPrompt.followUp = undefined;
		this._emitQueueUpdate();
	}

	/** Number of pending messages (includes both steering and follow-up) */
	get pendingMessageCount(): number {
		return this.getSteeringMessages().length + this.getFollowUpMessages().length;
	}

	/** Get pending steering messages (read-only) */
	getSteeringMessages(): readonly string[] {
		return this._collectVisibleQueueMessages("steer");
	}

	/** Get pending follow-up messages (read-only) */
	getFollowUpMessages(): readonly string[] {
		const messages = this._collectVisibleQueueMessages("followUp");
		const followUp = this._vinciPrompt?.followUp;
		if (followUp) messages.push(followUp.text);
		return messages;
	}

	get resourceLoader(): ResourceLoader {
		return this._resourceLoader;
	}

	/**
	 * Abort current operation and wait for agent to become idle.
	 */
	async abort(): Promise<void> {
		this.discardVinciFreshFollowUp();
		this.abortRetry();
		this.agent.abort();
		await this.agent.waitForIdle();
	}

	// =========================================================================
	// Model Management
	// =========================================================================

	private async _emitModelSelect(
		nextModel: Model<any>,
		previousModel: Model<any> | undefined,
		source: "set" | "cycle" | "restore",
	): Promise<void> {
		if (modelsAreEqual(previousModel, nextModel)) return;
		await this._extensionRunner.emit({
			type: "model_select",
			model: nextModel,
			previousModel,
			source,
		});
	}

	/**
	 * Set model directly.
	 * Validates that auth is configured, saves to session and settings.
	 * @throws Error if no auth is configured for the model
	 */
	async setModel(model: Model<any>): Promise<void> {
		model = canonicalizeManagedVinciModel(model, this._modelRegistry);
		if (!this._modelRegistry.hasConfiguredAuth(model)) {
			throw new Error(`No API key for ${model.provider}/${model.id}`);
		}

		const previousModel = this.model;
		const thinkingLevel = this._getThinkingLevelForModelSwitch();
		this.agent.state.model = model;
		this.sessionManager.appendModelChange(model.provider, requestedModelId(model));
		if (process.env.VINCI_CODE !== "1") {
			this.settingsManager.setDefaultModelAndProvider(model.provider, requestedModelId(model));
		}

		// Re-clamp thinking level for new model's capabilities
		this.setThinkingLevel(thinkingLevel);

		await this._emitModelSelect(model, previousModel, "set");
	}

	/**
	 * Cycle to next/previous model.
	 * Uses scoped models (from --models flag) if available, otherwise all available models.
	 * @param direction - "forward" (default) or "backward"
	 * @returns The new model info, or undefined if only one model available
	 */
	async cycleModel(direction: "forward" | "backward" = "forward"): Promise<ModelCycleResult | undefined> {
		if (this._scopedModels.length > 0) {
			return this._cycleScopedModel(direction);
		}
		return this._cycleAvailableModel(direction);
	}

	private async _cycleScopedModel(direction: "forward" | "backward"): Promise<ModelCycleResult | undefined> {
		const scopedModels = this._scopedModels.filter((scoped) => this._modelRegistry.hasConfiguredAuth(scoped.model));
		if (scopedModels.length <= 1) return undefined;

		const currentModel = this.model;
		let currentIndex = scopedModels.findIndex((sm) => modelsAreEqual(sm.model, currentModel));

		if (currentIndex === -1) currentIndex = 0;
		const len = scopedModels.length;
		const nextIndex = direction === "forward" ? (currentIndex + 1) % len : (currentIndex - 1 + len) % len;
		const next = scopedModels[nextIndex];
		const thinkingLevel = this._getThinkingLevelForModelSwitch(next.thinkingLevel);

		// Apply model
		this.agent.state.model = next.model;
		this.sessionManager.appendModelChange(next.model.provider, requestedModelId(next.model));
		this.settingsManager.setDefaultModelAndProvider(next.model.provider, requestedModelId(next.model));

		// Apply thinking level.
		// - Explicit scoped model thinking level overrides current session level
		// - Undefined scoped model thinking level inherits the current session preference
		// setThinkingLevel clamps to model capabilities.
		this.setThinkingLevel(thinkingLevel);

		await this._emitModelSelect(next.model, currentModel, "cycle");

		return { model: next.model, thinkingLevel: this.thinkingLevel, isScoped: true };
	}

	private async _cycleAvailableModel(direction: "forward" | "backward"): Promise<ModelCycleResult | undefined> {
		const availableModels = await this._modelRegistry.getAvailable();
		if (availableModels.length <= 1) return undefined;

		const currentModel = this.model;
		let currentIndex = availableModels.findIndex((m) => modelsAreEqual(m, currentModel));

		if (currentIndex === -1) currentIndex = 0;
		const len = availableModels.length;
		const nextIndex = direction === "forward" ? (currentIndex + 1) % len : (currentIndex - 1 + len) % len;
		const nextModel = availableModels[nextIndex];

		const thinkingLevel = this._getThinkingLevelForModelSwitch();
		this.agent.state.model = nextModel;
		this.sessionManager.appendModelChange(nextModel.provider, nextModel.id);
		this.settingsManager.setDefaultModelAndProvider(nextModel.provider, nextModel.id);

		// Re-clamp thinking level for new model's capabilities
		this.setThinkingLevel(thinkingLevel);

		await this._emitModelSelect(nextModel, currentModel, "cycle");

		return { model: nextModel, thinkingLevel: this.thinkingLevel, isScoped: false };
	}

	// =========================================================================
	// Thinking Level Management
	// =========================================================================

	/**
	 * Set thinking level.
	 * Clamps to model capabilities based on available thinking levels.
	 * Saves to session and settings only if the level actually changes.
	 */
	setThinkingLevel(level: ThinkingLevel): void {
		const availableLevels = this.getAvailableThinkingLevels();
		const effectiveLevel = availableLevels.includes(level) ? level : this._clampThinkingLevel(level, availableLevels);

		// Only persist if actually changing
		const previousLevel = this.agent.state.thinkingLevel;
		const isChanging = effectiveLevel !== previousLevel;

		this.agent.state.thinkingLevel = effectiveLevel;

		if (isChanging) {
			this.sessionManager.appendThinkingLevelChange(effectiveLevel);
			if (this.supportsThinking() || effectiveLevel !== "off") {
				this.settingsManager.setDefaultThinkingLevel(effectiveLevel);
			}
			this._emit({ type: "thinking_level_changed", level: effectiveLevel });
			void this._extensionRunner.emit({
				type: "thinking_level_select",
				level: effectiveLevel,
				previousLevel,
			});
		}
	}

	/**
	 * Cycle to next thinking level.
	 * @returns New level, or undefined if model doesn't support thinking
	 */
	cycleThinkingLevel(): ThinkingLevel | undefined {
		if (!this.supportsThinking()) return undefined;

		const levels = this.getAvailableThinkingLevels();
		const currentIndex = levels.indexOf(this.thinkingLevel);
		const nextIndex = (currentIndex + 1) % levels.length;
		const nextLevel = levels[nextIndex];

		this.setThinkingLevel(nextLevel);
		return nextLevel;
	}

	/**
	 * Get available thinking levels for current model.
	 * The provider will clamp to what the specific model supports internally.
	 */
	getAvailableThinkingLevels(): ThinkingLevel[] {
		if (!this.model) return THINKING_LEVELS;
		return getSupportedThinkingLevels(this.model) as ThinkingLevel[];
	}

	/**
	 * Check if current model supports thinking/reasoning.
	 */
	supportsThinking(): boolean {
		return !!this.model?.reasoning;
	}

	private _getThinkingLevelForModelSwitch(explicitLevel?: ThinkingLevel): ThinkingLevel {
		if (explicitLevel !== undefined) {
			return explicitLevel;
		}
		if (!this.supportsThinking()) {
			return this.settingsManager.getDefaultThinkingLevel() ?? DEFAULT_THINKING_LEVEL;
		}
		return this.thinkingLevel;
	}

	private _clampThinkingLevel(level: ThinkingLevel, _availableLevels: ThinkingLevel[]): ThinkingLevel {
		return this.model ? (clampThinkingLevel(this.model, level) as ThinkingLevel) : "off";
	}

	// =========================================================================
	// Queue Mode Management
	// =========================================================================

	private syncQueueModesFromSettings(): void {
		this.agent.steeringMode = this.settingsManager.getSteeringMode();
		this.agent.followUpMode = this.settingsManager.getFollowUpMode();
	}

	/**
	 * Set steering message mode.
	 * Saves to settings.
	 */
	setSteeringMode(mode: "all" | "one-at-a-time"): void {
		this.agent.steeringMode = mode;
		this.settingsManager.setSteeringMode(mode);
	}

	/**
	 * Set follow-up message mode.
	 * Saves to settings.
	 */
	setFollowUpMode(mode: "all" | "one-at-a-time"): void {
		this.agent.followUpMode = mode;
		this.settingsManager.setFollowUpMode(mode);
	}

	// =========================================================================
	// Compaction
	// =========================================================================

	/**
	 * Manually compact the session context.
	 * Aborts current agent operation first.
	 * @param customInstructions Optional instructions for the compaction summary
	 */
	async compact(customInstructions?: string): Promise<CompactionResult> {
		// Wait (bounded) for any idle held retry and every outer terminal delivery still in flight
		// before rewriting history, so late outcomes land before the compaction entry (#193).
		if (!this.isStreaming) {
			await this.settleRetry("compaction");
		}

		this._disconnectFromAgent();
		await this.abort();
		// If streaming was active when compact() started (e.g. an outer terminal handler awaiting a
		// nested streaming turn), settle any outer delivery that can now complete after abort().
		await this.settleRetry("compaction");
		this._compactionAbortController = new AbortController();
		this._emit({
			type: "compaction_start",
			reason: "manual",
			tokens: this.getContextUsage()?.tokens ?? undefined,
		});

		try {
			if (!this.model) {
				throw new Error(formatNoModelSelectedMessage());
			}

			const { apiKey, headers, env } = await this._getCompactionRequestAuth(this.model);

			const pathEntries = this.sessionManager.getBranch();
			const settings = this.settingsManager.getCompactionSettings();

			const preparation = prepareCompaction(pathEntries, settings);
			if (!preparation) {
				// Check why we can't compact
				const lastEntry = pathEntries[pathEntries.length - 1];
				if (lastEntry?.type === "compaction") {
					throw new Error("Already compacted");
				}
				throw new Error("Nothing to compact (session too small)");
			}

			let extensionCompaction: CompactionResult | undefined;
			let fromExtension = false;

			if (this._extensionRunner.hasHandlers("session_before_compact")) {
				const result = (await this._extensionRunner.emit({
					type: "session_before_compact",
					preparation,
					branchEntries: pathEntries,
					customInstructions,
					reason: "manual",
					willRetry: false,
					signal: this._compactionAbortController.signal,
				})) as SessionBeforeCompactResult | undefined;

				if (result?.cancel) {
					throw new Error("Compaction cancelled");
				}

				if (result?.compaction) {
					extensionCompaction = result.compaction;
					fromExtension = true;
				}
			}

			let summary: string;
			let firstKeptEntryId: string;
			let tokensBefore: number;
			let details: unknown;

			if (extensionCompaction) {
				// Extension provided compaction content
				summary = extensionCompaction.summary;
				firstKeptEntryId = extensionCompaction.firstKeptEntryId;
				tokensBefore = extensionCompaction.tokensBefore;
				details = extensionCompaction.details;
			} else {
				// Generate compaction result
				const result = await compact(
					preparation,
					this.model,
					apiKey,
					headers,
					customInstructions,
					this._compactionAbortController.signal,
					this.thinkingLevel,
					this.agent.streamFn,
					env,
				);
				summary = result.summary;
				firstKeptEntryId = result.firstKeptEntryId;
				tokensBefore = result.tokensBefore;
				details = result.details;
			}

			if (this._compactionAbortController.signal.aborted) {
				throw new Error("Compaction cancelled");
			}

			this.sessionManager.appendCompaction(summary, firstKeptEntryId, tokensBefore, details, fromExtension);
			const newEntries = this.sessionManager.getEntries();
			const sessionContext = this.sessionManager.buildSessionContext();
			this.agent.state.messages = sessionContext.messages;
			const estimatedTokensAfter = estimateMessagesTokens(sessionContext.messages);

			// Get the saved compaction entry for the extension event
			const savedCompactionEntry = newEntries.find((e) => e.type === "compaction" && e.summary === summary) as
				| CompactionEntry
				| undefined;

			if (this._extensionRunner && savedCompactionEntry) {
				await this._extensionRunner.emit({
					type: "session_compact",
					compactionEntry: savedCompactionEntry,
					fromExtension,
					reason: "manual",
					willRetry: false,
				});
			}

			const compactionResult: CompactionResult = {
				summary,
				firstKeptEntryId,
				tokensBefore,
				estimatedTokensAfter,
				details,
			};
			this._emit({
				type: "compaction_end",
				reason: "manual",
				result: compactionResult,
				aborted: false,
				willRetry: false,
			});
			return compactionResult;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			const aborted = message === "Compaction cancelled" || (error instanceof Error && error.name === "AbortError");
			this._emit({
				type: "compaction_end",
				reason: "manual",
				result: undefined,
				aborted,
				willRetry: false,
				errorMessage: aborted ? undefined : `Compaction failed: ${message}`,
			});
			throw error;
		} finally {
			this._compactionAbortController = undefined;
			this._reconnectToAgent();
		}
	}

	/**
	 * Cancel in-progress compaction (manual or auto).
	 */
	abortCompaction(): void {
		this._compactionAbortController?.abort();
		this._autoCompactionAbortController?.abort();
	}

	/**
	 * Cancel in-progress branch summarization.
	 */
	abortBranchSummary(): void {
		this._branchSummaryAbortController?.abort();
	}

	/**
	 * Check if compaction is needed and run it.
	 * Called after agent_end and before prompt submission.
	 *
	 * Two cases:
	 * 1. Overflow: LLM returned context overflow error, remove error message from agent state, compact, auto-retry
	 * 2. Threshold: Context over threshold, compact, NO auto-retry (user continues manually)
	 *
	 * @param assistantMessage The assistant message to check
	 * @param skipAbortedCheck If false, include aborted messages (for pre-prompt check). Default: true
	 */
	private async _checkCompaction(assistantMessage: AssistantMessage, skipAbortedCheck = true): Promise<boolean> {
		const settings = this.settingsManager.getCompactionSettings();
		if (!settings.enabled) return false;

		// Skip if message was aborted (user cancelled) - unless skipAbortedCheck is false
		if (skipAbortedCheck && assistantMessage.stopReason === "aborted") return false;

		const contextWindow = this.model?.contextWindow ?? 0;

		// Skip overflow check if the message came from a different model.
		// This handles the case where user switched from a smaller-context model (e.g. opus)
		// to a larger-context model (e.g. codex) - the overflow error from the old model
		// shouldn't trigger compaction for the new model.
		const sameModel =
			this.model && assistantMessage.provider === this.model.provider && assistantMessage.model === this.model.id;

		// Skip compaction checks if this assistant message is older than the latest
		// compaction boundary. This prevents a stale pre-compaction usage/error
		// from retriggering compaction on the first prompt after compaction.
		const compactionEntry = getLatestCompactionEntry(this.sessionManager.getBranch());
		const assistantIsFromBeforeCompaction =
			compactionEntry !== null && assistantMessage.timestamp <= new Date(compactionEntry.timestamp).getTime();
		if (assistantIsFromBeforeCompaction) {
			return false;
		}

		// Case 1: Overflow - LLM returned context overflow error, or reported usage exceeded
		// the configured window. A successful response over the configured window should compact
		// but must not retry: the assistant answer already completed and agent.continue() cannot
		// continue from an assistant message.
		if (sameModel && isContextOverflow(assistantMessage, contextWindow)) {
			const willRetry = assistantMessage.stopReason !== "stop";

			if (!willRetry) {
				return await this._runAutoCompaction("overflow", false);
			}

			if (this._overflowRecoveryAttempted) {
				this._emit({
					type: "compaction_end",
					reason: "overflow",
					result: undefined,
					aborted: false,
					willRetry: false,
					errorMessage:
						"Context overflow recovery failed after one compact-and-retry attempt. Try reducing context or switching to a larger-context model.",
				});
				return false;
			}

			this._overflowRecoveryAttempted = true;
			// Remove the error message from agent state (it IS saved to session for history,
			// but we don't want it in context for the retry)
			const messages = this.agent.state.messages;
			if (messages.length > 0 && messages[messages.length - 1].role === "assistant") {
				this.agent.state.messages = messages.slice(0, -1);
			}
			return await this._runAutoCompaction("overflow", willRetry);
		}

		// Case 2: Threshold - context is getting large
		// For error messages or all-zero usage messages, estimate from the last valid response.
		// This ensures sessions that hit persistent API errors (e.g. 529) or malformed zero-usage
		// responses can still compact and do not reset context accounting.
		let contextTokens: number;
		const directContextTokens = assistantMessage.usage ? calculateContextTokens(assistantMessage.usage) : 0;
		if (assistantMessage.stopReason === "error" || directContextTokens === 0) {
			const messages = this.agent.state.messages;
			const estimate = estimateContextTokens(messages);
			if (estimate.lastUsageIndex === null) return false; // No usage data at all
			// Verify the usage source is post-compaction. Kept pre-compaction messages
			// have stale usage reflecting the old (larger) context and would falsely
			// trigger compaction right after one just finished.
			const usageMsg = messages[estimate.lastUsageIndex];
			if (
				compactionEntry &&
				usageMsg.role === "assistant" &&
				(usageMsg as AssistantMessage).timestamp <= new Date(compactionEntry.timestamp).getTime()
			) {
				return false;
			}
			contextTokens = estimate.tokens;
		} else {
			contextTokens = directContextTokens;
		}
		if (shouldCompact(contextTokens, contextWindow, settings)) {
			// [vinci] Flag a threshold compaction so _runAgentPrompt can auto-continue the turn (the
			// turn ends here and Pi normally waits for the user to type "continue"). VINCI_CODE only.
			if (process.env.VINCI_CODE === "1") this._vinciThresholdCompacted = true;
			return await this._runAutoCompaction("threshold", false);
		}
		return false;
	}

	/**
	 * Internal: Run auto-compaction with events.
	 */
	private async _runAutoCompaction(reason: "overflow" | "threshold", willRetry: boolean): Promise<boolean> {
		const settings = this.settingsManager.getCompactionSettings();
		// [vinci] Pi's default keepRecentTokens (20k) is tuned for 128k models. On a small window
		// (piccolo = 32k) it can't fit post-compaction context — so overflow recovery compacts,
		// retries, still overflows, and hard-errors. Scale keepRecent to the actual window so the
		// retry fits. min() → no-op on large windows (128k → floor(0.3*128k)=39k > 20k default).
		if (process.env.VINCI_CODE === "1" && this.model?.contextWindow) {
			settings.keepRecentTokens = Math.min(settings.keepRecentTokens, Math.floor(this.model.contextWindow * 0.3));
		}
		let started = false;

		try {
			if (!this.model) {
				return false;
			}

			let apiKey: string | undefined;
			let headers: Record<string, string> | undefined;
			let env: Record<string, string> | undefined;
			if (this.agent.streamFn === streamSimple) {
				const authResult = await this._modelRegistry.getApiKeyAndHeaders(this.model);
				if (!authResult.ok || !authResult.apiKey) {
					return false;
				}
				apiKey = authResult.apiKey;
				headers = authResult.headers;
				env = authResult.env;
			} else {
				({ apiKey, headers, env } = await this._getCompactionRequestAuth(this.model));
			}

			const pathEntries = this.sessionManager.getBranch();

			const preparation = prepareCompaction(pathEntries, settings);
			if (!preparation) {
				return false;
			}

			this._emit({ type: "compaction_start", reason, tokens: preparation.tokensBefore });
			this._autoCompactionAbortController = new AbortController();
			started = true;

			let extensionCompaction: CompactionResult | undefined;
			let fromExtension = false;

			if (this._extensionRunner.hasHandlers("session_before_compact")) {
				const extensionResult = (await this._extensionRunner.emit({
					type: "session_before_compact",
					preparation,
					branchEntries: pathEntries,
					customInstructions: undefined,
					reason,
					willRetry,
					signal: this._autoCompactionAbortController.signal,
				})) as SessionBeforeCompactResult | undefined;

				if (extensionResult?.cancel) {
					this._emit({
						type: "compaction_end",
						reason,
						result: undefined,
						aborted: true,
						willRetry: false,
					});
					return false;
				}

				if (extensionResult?.compaction) {
					extensionCompaction = extensionResult.compaction;
					fromExtension = true;
				}
			}

			let summary: string;
			let firstKeptEntryId: string;
			let tokensBefore: number;
			let details: unknown;

			if (extensionCompaction) {
				// Extension provided compaction content
				summary = extensionCompaction.summary;
				firstKeptEntryId = extensionCompaction.firstKeptEntryId;
				tokensBefore = extensionCompaction.tokensBefore;
				details = extensionCompaction.details;
			} else {
				// Generate compaction result
				const compactResult = await compact(
					preparation,
					this.model,
					apiKey,
					headers,
					undefined,
					this._autoCompactionAbortController.signal,
					this.thinkingLevel,
					this.agent.streamFn,
					env,
				);
				summary = compactResult.summary;
				firstKeptEntryId = compactResult.firstKeptEntryId;
				tokensBefore = compactResult.tokensBefore;
				details = compactResult.details;
			}

			if (this._autoCompactionAbortController.signal.aborted) {
				this._emit({
					type: "compaction_end",
					reason,
					result: undefined,
					aborted: true,
					willRetry: false,
				});
				return false;
			}

			this.sessionManager.appendCompaction(summary, firstKeptEntryId, tokensBefore, details, fromExtension);
			const newEntries = this.sessionManager.getEntries();
			const sessionContext = this.sessionManager.buildSessionContext();
			this.agent.state.messages = sessionContext.messages;
			const estimatedTokensAfter = estimateMessagesTokens(sessionContext.messages);

			// Get the saved compaction entry for the extension event
			const savedCompactionEntry = newEntries.find((e) => e.type === "compaction" && e.summary === summary) as
				| CompactionEntry
				| undefined;

			if (this._extensionRunner && savedCompactionEntry) {
				await this._extensionRunner.emit({
					type: "session_compact",
					compactionEntry: savedCompactionEntry,
					fromExtension,
					reason,
					willRetry,
				});
			}

			const result: CompactionResult = {
				summary,
				firstKeptEntryId,
				tokensBefore,
				estimatedTokensAfter,
				details,
			};
			this._emit({ type: "compaction_end", reason, result, aborted: false, willRetry });

			if (willRetry) {
				const messages = this.agent.state.messages;
				const lastMsg = messages[messages.length - 1];
				if (lastMsg?.role === "assistant" && (lastMsg as AssistantMessage).stopReason === "error") {
					this.agent.state.messages = messages.slice(0, -1);
				}
				this._vinciOverflowRetry = reason === "overflow";
				return true;
			}

			// Auto-compaction can complete while follow-up/steering/custom messages are waiting.
			// Continue once so queued messages are delivered.
			return this.agent.hasQueuedMessages();
		} catch (error) {
			const errorMessage = error instanceof Error ? error.message : "compaction failed";
			if (started) {
				this._emit({
					type: "compaction_end",
					reason,
					result: undefined,
					aborted: false,
					willRetry: false,
					errorMessage:
						reason === "overflow"
							? `Context overflow recovery failed: ${errorMessage}`
							: `Auto-compaction failed: ${errorMessage}`,
				});
			}
			return false;
		} finally {
			this._autoCompactionAbortController = undefined;
		}
	}

	/**
	 * Toggle auto-compaction setting.
	 */
	setAutoCompactionEnabled(enabled: boolean): void {
		this.settingsManager.setCompactionEnabled(enabled);
	}

	/** Whether auto-compaction is enabled */
	get autoCompactionEnabled(): boolean {
		return this.settingsManager.getCompactionEnabled();
	}

	async bindExtensions(bindings: ExtensionBindings): Promise<void> {
		if (bindings.uiContext !== undefined) {
			this._extensionUIContext = bindings.uiContext;
		}
		if (bindings.headlessNotify !== undefined) {
			this._extensionHeadlessNotify = bindings.headlessNotify;
		}
		if (bindings.mode !== undefined) {
			this._extensionMode = bindings.mode;
		}
		if (bindings.commandContextActions !== undefined) {
			this._extensionCommandContextActions = bindings.commandContextActions;
		}
		if (bindings.abortHandler !== undefined) {
			this._extensionAbortHandler = bindings.abortHandler;
		}
		if (bindings.shutdownHandler !== undefined) {
			this._extensionShutdownHandler = bindings.shutdownHandler;
		}
		if (bindings.onError !== undefined) {
			this._extensionErrorListener = bindings.onError;
		}

		this._applyExtensionBindings(this._extensionRunner);
		await this._extensionRunner.emit(this._sessionStartEvent);
		await this.extendResourcesFromExtensions(this._sessionStartEvent.reason === "reload" ? "reload" : "startup");
	}

	private async extendResourcesFromExtensions(reason: "startup" | "reload"): Promise<void> {
		if (!this._extensionRunner.hasHandlers("resources_discover")) {
			return;
		}

		const { skillPaths, promptPaths, themePaths } = await this._extensionRunner.emitResourcesDiscover(
			this._cwd,
			reason,
		);

		if (skillPaths.length === 0 && promptPaths.length === 0 && themePaths.length === 0) {
			return;
		}

		const extensionPaths: ResourceExtensionPaths = {
			skillPaths: this.buildExtensionResourcePaths(skillPaths),
			promptPaths: this.buildExtensionResourcePaths(promptPaths),
			themePaths: this.buildExtensionResourcePaths(themePaths),
		};

		this._resourceLoader.extendResources(extensionPaths);
		this._baseSystemPrompt = this._rebuildSystemPrompt(this.getActiveToolNames());
		this.agent.state.systemPrompt = this._baseSystemPrompt;
	}

	private buildExtensionResourcePaths(entries: Array<{ path: string; extensionPath: string }>): Array<{
		path: string;
		metadata: { source: string; scope: "temporary"; origin: "top-level"; baseDir?: string };
	}> {
		return entries.map((entry) => {
			const source = this.getExtensionSourceLabel(entry.extensionPath);
			const baseDir = entry.extensionPath.startsWith("<") ? undefined : dirname(entry.extensionPath);
			return {
				path: entry.path,
				metadata: {
					source,
					scope: "temporary",
					origin: "top-level",
					baseDir,
				},
			};
		});
	}

	private getExtensionSourceLabel(extensionPath: string): string {
		if (extensionPath.startsWith("<")) {
			return `extension:${extensionPath.replace(/[<>]/g, "")}`;
		}
		const base = basename(extensionPath);
		const name = base.replace(/\.(ts|js)$/, "");
		return `extension:${name}`;
	}

	private _applyExtensionBindings(runner: ExtensionRunner): void {
		runner.setUIContext(this._extensionUIContext, this._extensionMode, this._extensionHeadlessNotify);
		runner.bindCommandContext(this._extensionCommandContextActions);

		this._extensionErrorUnsubscriber?.();
		this._extensionErrorUnsubscriber = this._extensionErrorListener
			? runner.onError(this._extensionErrorListener)
			: undefined;
	}

	private _refreshCurrentModelFromRegistry(): void {
		const currentModel = this.model;
		if (!currentModel) {
			return;
		}

		const refreshedModel = findModelWithVinciAlias(
			this._modelRegistry,
			currentModel.provider,
			currentModel.id,
			requestedModelId(currentModel),
		);
		if (!refreshedModel || refreshedModel === currentModel) {
			return;
		}

		this.agent.state.model = refreshedModel;
	}

	private _bindExtensionCore(runner: ExtensionRunner): void {
		const getCommands = (): SlashCommandInfo[] => {
			const extensionCommands: SlashCommandInfo[] = runner.getRegisteredCommands().map((command) => ({
				name: command.invocationName,
				description: command.description,
				source: "extension",
				sourceInfo: command.sourceInfo,
			}));

			const templates: SlashCommandInfo[] = this.promptTemplates.map((template) => ({
				name: template.name,
				description: template.description,
				source: "prompt",
				sourceInfo: template.sourceInfo,
			}));

			const skills: SlashCommandInfo[] = this._resourceLoader.getSkills().skills.map((skill) => ({
				name: `skill:${skill.name}`,
				description: skill.description,
				source: "skill",
				sourceInfo: skill.sourceInfo,
			}));

			return [...extensionCommands, ...templates, ...skills];
		};

		runner.bindCore(
			{
				sendMessage: (message, options) => {
					this.sendCustomMessage(message, options).catch((err) => {
						runner.emitError({
							extensionPath: "<runtime>",
							event: "send_message",
							error: err instanceof Error ? err.message : String(err),
						});
					});
				},
				sendUserMessage: (content, options) => {
					this.sendUserMessage(content, options).catch((err) => {
						runner.emitError({
							extensionPath: "<runtime>",
							event: "send_user_message",
							error: err instanceof Error ? err.message : String(err),
						});
					});
				},
				appendEntry: (customType, data, options) => {
					const entryId = this.sessionManager.appendCustomEntry(customType, data, options);
					if (options?.keepLeaf) return;
					const entry = this.sessionManager.getEntry(entryId);
					if (entry) {
						this._emit({ type: "entry_appended", entry });
					}
				},
				setSessionName: (name) => {
					this.setSessionName(name);
				},
				getSessionName: () => {
					return this.sessionManager.getSessionName();
				},
				setLabel: (entryId, label) => {
					this.sessionManager.appendLabelChange(entryId, label);
				},
				getActiveTools: () => this.getActiveToolNames(),
				getAllTools: () => this.getAllTools(),
				setActiveTools: (toolNames) => this.setActiveToolsByName(toolNames),
				refreshTools: () => this._refreshToolRegistry(),
				getCommands,
				setModel: async (model) => {
					if (!this.modelRegistry.hasConfiguredAuth(model)) return false;
					await this.setModel(model);
					return true;
				},
				getThinkingLevel: () => this.thinkingLevel,
				setThinkingLevel: (level) => this.setThinkingLevel(level),
			},
			{
				getModel: () => this.model,
				isIdle: () => !this.isStreaming,
				isProjectTrusted: () => this.settingsManager.isProjectTrusted(),
				getSignal: () => this.agent.signal,
				abort: () => {
					if (this._extensionAbortHandler) {
						const signal = this.agent.signal;
						const vinciPrompt = this._vinciPrompt;
						const followUp = vinciPrompt?.followUp;
						const stop = followUp?.stop;
						const promptSignals =
							vinciPrompt?.signals ?? followUp?.signals ?? new Set(followUp?.signal ? [followUp.signal] : []);
						const keepFollowUp =
							!!vinciPrompt &&
							!!followUp &&
							hasAnyTurnstopSignal(stop) &&
							(!signal
								? [...promptSignals].some((s) => isTurnstopSignal(stop, s))
								: isTurnstopSignal(stop, signal) && promptSignals.has(signal)) &&
							[...promptSignals].every((s) => !s.aborted || isTurnstopSignal(stop, s));
						this._extensionAbortHandler(keepFollowUp);
						return;
					}
					void this.abort();
				},
				hasPendingMessages: () => this.pendingMessageCount > 0,
				pendingMessageCount: () => this.pendingMessageCount,
				shutdown: () => {
					this._extensionShutdownHandler?.();
				},
				getContextUsage: () => this.getContextUsage(),
				compact: (options) => {
					void (async () => {
						try {
							const result = await this.compact(options?.customInstructions);
							options?.onComplete?.(result);
						} catch (error) {
							const err = error instanceof Error ? error : new Error(String(error));
							options?.onError?.(err);
						}
					})();
				},
				getSystemPrompt: () => this.systemPrompt,
				getSystemPromptOptions: () => this._baseSystemPromptOptions,
			},
			{
				registerProvider: (name, config) => {
					this._modelRegistry.registerProvider(name, config);
					this._refreshCurrentModelFromRegistry();
				},
				unregisterProvider: (name) => {
					this._modelRegistry.unregisterProvider(name);
					this._refreshCurrentModelFromRegistry();
				},
			},
		);
	}

	private _refreshToolRegistry(options?: { activeToolNames?: string[]; includeAllExtensionTools?: boolean }): void {
		const previousRegistryNames = new Set(this._toolRegistry.keys());
		const previousActiveToolNames = this.getActiveToolNames();
		const allowedToolNames = this._allowedToolNames;
		const excludedToolNames = this._excludedToolNames;
		const isAllowedTool = (name: string): boolean =>
			(!allowedToolNames || allowedToolNames.has(name)) && !excludedToolNames?.has(name);

		const registeredTools = this._extensionRunner.getAllRegisteredTools();
		const allCustomTools = [
			...registeredTools,
			...this._customTools.map((definition) => ({
				definition,
				sourceInfo: createSyntheticSourceInfo(`<sdk:${definition.name}>`, { source: "sdk" }),
			})),
		].filter((tool) => isAllowedTool(tool.definition.name));
		const definitionRegistry = new Map<string, ToolDefinitionEntry>(
			Array.from(this._baseToolDefinitions.entries())
				.filter(([name]) => isAllowedTool(name))
				.map(([name, definition]) => [
					name,
					{
						definition,
						sourceInfo: createSyntheticSourceInfo(`<builtin:${name}>`, { source: "builtin" }),
					},
				]),
		);
		for (const tool of allCustomTools) {
			definitionRegistry.set(tool.definition.name, {
				definition: tool.definition,
				sourceInfo: tool.sourceInfo,
			});
		}
		this._toolDefinitions = definitionRegistry;
		this._toolPromptSnippets = new Map(
			Array.from(definitionRegistry.values())
				.map(({ definition }) => {
					const snippet = this._normalizePromptSnippet(definition.promptSnippet);
					return snippet ? ([definition.name, snippet] as const) : undefined;
				})
				.filter((entry): entry is readonly [string, string] => entry !== undefined),
		);
		this._toolPromptGuidelines = new Map(
			Array.from(definitionRegistry.values())
				.map(({ definition }) => {
					const guidelines = this._normalizePromptGuidelines(definition.promptGuidelines);
					return guidelines.length > 0 ? ([definition.name, guidelines] as const) : undefined;
				})
				.filter((entry): entry is readonly [string, string[]] => entry !== undefined),
		);
		const runner = this._extensionRunner;
		const wrappedExtensionTools = wrapRegisteredTools(allCustomTools, runner);
		const wrappedBuiltInTools = wrapRegisteredTools(
			Array.from(this._baseToolDefinitions.values())
				.filter((definition) => isAllowedTool(definition.name))
				.map((definition) => ({
					definition,
					sourceInfo: createSyntheticSourceInfo(`<builtin:${definition.name}>`, { source: "builtin" }),
				})),
			runner,
		);

		const toolRegistry = new Map(wrappedBuiltInTools.map((tool) => [tool.name, tool]));
		for (const tool of wrappedExtensionTools as AgentTool[]) {
			toolRegistry.set(tool.name, tool);
		}
		this._toolRegistry = toolRegistry;

		const nextActiveToolNames = (
			options?.activeToolNames ? [...options.activeToolNames] : [...previousActiveToolNames]
		).filter((name) => isAllowedTool(name));

		if (allowedToolNames) {
			for (const toolName of this._toolRegistry.keys()) {
				if (allowedToolNames.has(toolName)) {
					nextActiveToolNames.push(toolName);
				}
			}
		} else if (options?.includeAllExtensionTools) {
			for (const tool of wrappedExtensionTools) {
				nextActiveToolNames.push(tool.name);
			}
		} else if (!options?.activeToolNames) {
			for (const toolName of this._toolRegistry.keys()) {
				if (!previousRegistryNames.has(toolName)) {
					nextActiveToolNames.push(toolName);
				}
			}
		}

		this.setActiveToolsByName([...new Set(nextActiveToolNames)]);
	}

	private _buildRuntime(options: {
		activeToolNames?: string[];
		flagValues?: Map<string, boolean | string>;
		includeAllExtensionTools?: boolean;
	}): void {
		const autoResizeImages = this.settingsManager.getImageAutoResize();
		const shellCommandPrefix = this.settingsManager.getShellCommandPrefix();
		const shellPath = this.settingsManager.getShellPath();
		const baseToolDefinitions = this._baseToolsOverride
			? Object.fromEntries(
					Object.entries(this._baseToolsOverride).map(([name, tool]) => [
						name,
						createToolDefinitionFromAgentTool(tool),
					]),
				)
			: createAllToolDefinitions(this._cwd, {
					read: { autoResizeImages },
					bash: { commandPrefix: shellCommandPrefix, shellPath },
				});

		this._baseToolDefinitions = new Map(
			Object.entries(baseToolDefinitions).map(([name, tool]) => [name, tool as ToolDefinition]),
		);

		const extensionsResult = this._resourceLoader.getExtensions();
		if (options.flagValues) {
			for (const [name, value] of options.flagValues) {
				extensionsResult.runtime.flagValues.set(name, value);
			}
		}

		this._extensionRunner = new ExtensionRunner(
			extensionsResult.extensions,
			extensionsResult.runtime,
			this._cwd,
			this.sessionManager,
			this._modelRegistry,
		);
		if (this._extensionRunnerRef) {
			this._extensionRunnerRef.current = this._extensionRunner;
		}
		this._bindExtensionCore(this._extensionRunner);
		this._applyExtensionBindings(this._extensionRunner);

		// [vinci] Enable the structured search tools by default too — the friendly render layer already
		// wraps them, and a small model navigates a codebase far better with grep/find/ls than by
		// shelling out. Only the ACTIVE built-in set; extension tools are unaffected. Upstream when unset.
		const defaultActiveToolNames = this._baseToolsOverride
			? Object.keys(this._baseToolsOverride)
			: process.env.VINCI_CODE === "1"
				? ["read", "bash", "edit", "write", "grep", "find", "ls"]
				: ["read", "bash", "edit", "write"];
		const baseActiveToolNames = options.activeToolNames ?? defaultActiveToolNames;
		this._refreshToolRegistry({
			activeToolNames: baseActiveToolNames,
			includeAllExtensionTools: options.includeAllExtensionTools,
		});
	}

	async reload(options?: { beforeSessionStart?: () => void | Promise<void> }): Promise<void> {
		await this.settleRetry();
		const previousRunner = this._extensionRunner;
		const previousFlagValues = previousRunner.getFlagValues();
		await emitSessionShutdownEvent(previousRunner, { type: "session_shutdown", reason: "reload" });
		await this.settingsManager.reload();
		this.syncQueueModesFromSettings();
		resetApiProviders();
		await this._resourceLoader.reload();
		try {
			this._buildRuntime({
				activeToolNames: this.getActiveToolNames(),
				flagValues: previousFlagValues,
				includeAllExtensionTools: true,
			});
		} finally {
			if (this._extensionRunner !== previousRunner) {
				previousRunner.invalidate(undefined, {
					skipRuntime: previousRunner.sharesRuntimeWith(this._extensionRunner),
					stopPendingEmit: true,
				});
			}
		}

		const hasBindings =
			this._extensionUIContext ||
			this._extensionHeadlessNotify ||
			this._extensionCommandContextActions ||
			this._extensionShutdownHandler ||
			this._extensionErrorListener;
		if (hasBindings) {
			await options?.beforeSessionStart?.();
			await this._extensionRunner.emit({ type: "session_start", reason: "reload" });
			await this.extendResourcesFromExtensions("reload");
		}
	}

	// =========================================================================
	// Auto-Retry
	// =========================================================================

	/**
	 * Check if an error is retryable (overloaded, rate limit, server errors).
	 * Context overflow errors are NOT retryable (handled by compaction instead).
	 */
	private _isRetryableError(message: AssistantMessage): boolean {
		// Context overflow is handled by compaction, not retry.
		if (isContextOverflow(message, this.model?.contextWindow ?? 0)) return false;
		return isRetryableAssistantError(message);
	}

	/**
	 * Prepare a retryable error for continuation with exponential backoff.
	 * @returns true if the caller should continue the agent, false otherwise
	 */
	private async _prepareRetry(message: AssistantMessage): Promise<boolean> {
		const settings = this.settingsManager.getRetrySettings();
		if (!settings.enabled) {
			return false;
		}

		this._retryAttempt++;

		if (this._retryAttempt > settings.maxRetries) {
			// Preserve the completed attempt count so post-run handling can emit the final failure.
			this._retryAttempt--;
			return false;
		}

		const delayMs = settings.baseDelayMs * 2 ** (this._retryAttempt - 1);

		// Remove error message from agent state (keep in session for history)
		const messages = this.agent.state.messages;
		if (messages.length > 0 && messages[messages.length - 1].role === "assistant") {
			this.agent.state.messages = messages.slice(0, -1);
		}

		// Wait with exponential backoff (abortable)
		const controller = new AbortController();
		this._retryAbortController = controller;
		const generation = this._retryGeneration;
		const attempt = this._retryAttempt;
		this._emit({
			type: "auto_retry_start",
			attempt,
			maxAttempts: settings.maxRetries,
			delayMs,
			errorMessage: message.errorMessage || "Unknown error",
		});
		try {
			await sleep(delayMs, controller.signal);
		} catch {
			// Aborted during sleep - emit end event so UI can clean up
			if (generation === this._retryGeneration) this._retryAttempt = 0;
			this._emit({
				type: "auto_retry_end",
				success: false,
				attempt,
				finalError: "Retry cancelled",
			});
			// A cancelled retry ends the turn without another agent loop: release the held run now
			// (idempotent; _handlePostAgentRun releases it too when this returns false).
			await (generation === this._retryGeneration
				? this._releaseHeldAgentEnd([message])
				: this._heldRetryAgentEndRelease);
			return false;
		} finally {
			if (this._retryAbortController === controller) this._retryAbortController = undefined;
		}

		return generation === this._retryGeneration && !controller.signal.aborted && this.autoRetryEnabled;
	}

	/** A retry is held while idle: backoff is pending or the held terminal run is still being delivered. */
	private _hasIdleHeldRetry(): boolean {
		return (
			!this.isStreaming &&
			(this._retryAbortController !== undefined ||
				this._heldRetryAgentEndMessages !== undefined ||
				this._heldRetryAgentEndRelease !== undefined)
		);
	}

	/** [vinci] `retryCancelled` names why the held request ends when new input, compaction, or an extension turn supersedes it. */
	private async _settleIdleHeldRetry(retryCancelled?: AgentEndEvent["retryCancelled"]): Promise<void> {
		// A terminal handler must not wait on the delivery that is awaiting that handler. Only calls
		// made from inside that delivery skip; any other caller waits for it (bounded where public).
		const release = this._heldRetryAgentEndRelease;
		if (
			this._heldRetryAgentEndMessages === undefined &&
			this._retryAbortController === undefined &&
			release !== undefined &&
			heldAgentEndDelivery.getStore()?.has(release)
		) {
			return;
		}
		this._retryGeneration++;
		this.abortRetry();
		this._retryAttempt = 0;
		await this._releaseHeldAgentEnd([], retryCancelled);
	}

	/** Synchronously flush opt-in emergency held-retry outcome handlers before a dead-terminal exit (#179). */
	flushHeldRetryOutcomeSync(budgetMs = 500): boolean {
		const held = this._heldRetryAgentEndMessages;
		if (!held || held.length === 0) return false;
		this._heldRetryAgentEndMessages = undefined;
		this._heldRetrySourceLeafId = undefined;
		this._heldRetryBranchRevision = undefined;
		this._heldRetryGeneration = undefined;
		try {
			this._retryAbortController?.abort();
		} catch {}
		const boundedMs = Number.isFinite(budgetMs) ? Math.max(0, budgetMs) : 500;
		const deadlineMs = Date.now() + boundedMs;
		const previousSuppress = this._suppressEventEmit;
		this._suppressEventEmit = true;
		try {
			this._extensionRunner.emitEmergencyHeldRetryFlushSync({
				type: "agent_end_emergency_flush",
				messages: held,
				willRetry: false,
				deadlineMs,
			});
		} finally {
			this._suppressEventEmit = previousSuppress;
		}
		return true;
	}

	/** Cancel backoff and allow bounded terminal delivery before reload, teardown, compaction, or tree navigation. */
	async settleRetry(retryCancelled?: AgentEndEvent["retryCancelled"]): Promise<void> {
		const currentDeliveries = heldAgentEndDelivery.getStore();
		const otherDeliveries = () =>
			[...this._activeHeldDeliveries].filter((release) => !currentDeliveries?.has(release));
		// A live retry run owns its terminal agent_end and retry budget; only an idle held retry settles here.
		if (!this._hasIdleHeldRetry()) {
			// A terminal agent_end delivery is still in flight: teardown (quit, reload, session switch),
			// compaction, and tree navigation wait for it, bounded, so its receipt persists on its source
			// branch first. Calls from inside that delivery do not wait on it.
			const awaited = otherDeliveries();
			if (awaited.length > 0) {
				let bound: ReturnType<typeof setTimeout> | undefined;
				let timedOut = false;
				try {
					await Promise.race([
						Promise.allSettled(awaited),
						new Promise<void>((resolve) => {
							bound = setTimeout(() => {
								timedOut = true;
								resolve();
							}, DISPOSE_INVALIDATION_TIMEOUT_MS);
						}),
					]);
				} finally {
					clearTimeout(bound);
				}
				// As in the idle branch: deliveries still stalled past the bound are detached, so a later
				// teardown or disposal does not wait the bound on them again.
				if (timedOut) for (const release of awaited) this._activeHeldDeliveries.delete(release);
			}
			return;
		}
		let timeout: ReturnType<typeof setTimeout> | undefined;
		let timedOut = false;
		const priorDeliveries = otherDeliveries();
		const settling = this._settleIdleHeldRetry(retryCancelled);
		// The held delivery this call waits on (started by the settle above, or already in flight).
		const release = this._heldRetryAgentEndRelease;
		try {
			await Promise.race([
				Promise.allSettled([settling, ...priorDeliveries]),
				new Promise<void>((resolve) => {
					timeout = setTimeout(() => {
						timedOut = true;
						resolve();
					}, DISPOSE_INVALIDATION_TIMEOUT_MS);
				}),
			]);
		} finally {
			clearTimeout(timeout);
		}
		// The stalled delivery this call waited on is detached past the bound: later runs never wait
		// on it, and it may still finish on its own. Held state of a newer run (for example one its
		// handler started) is kept, so that run still gets its own terminal agent_end.
		if (timedOut) {
			// Disposal does not wait the bound again on a delivery already detached here.
			for (const prior of priorDeliveries) this._activeHeldDeliveries.delete(prior);
			if (release !== undefined && !currentDeliveries?.has(release)) {
				this._activeHeldDeliveries.delete(release);
				if (this._heldRetryAgentEndRelease === release) this._heldRetryAgentEndRelease = undefined;
			}
		}
	}

	/**
	 * Cancel in-progress retry.
	 */
	abortRetry(): void {
		this._retryAbortController?.abort();
	}

	/** Whether auto-retry is currently in progress */
	get isRetrying(): boolean {
		return this._retryAbortController !== undefined;
	}

	/** Whether auto-retry is enabled */
	get autoRetryEnabled(): boolean {
		return this.settingsManager.getRetryEnabled();
	}

	/**
	 * Toggle auto-retry setting.
	 */
	setAutoRetryEnabled(enabled: boolean): void {
		this.settingsManager.setRetryEnabled(enabled);
		if (!enabled) this.abortRetry();
	}

	// =========================================================================
	// Bash Execution
	// =========================================================================

	/**
	 * Execute a bash command.
	 * Adds result to agent context and session.
	 * @param command The bash command to execute
	 * @param onChunk Optional streaming callback for output
	 * @param options.excludeFromContext If true, command output won't be sent to LLM (!! prefix)
	 * @param options.operations Custom BashOperations for remote execution
	 */
	async executeBash(
		command: string,
		onChunk?: (chunk: string) => void,
		options?: { excludeFromContext?: boolean; operations?: BashOperations },
	): Promise<BashResult> {
		const abortController = new AbortController();
		this._bashAbortControllers.add(abortController);

		// Apply command prefix if configured (e.g., "shopt -s expand_aliases" for alias support)
		const prefix = this.settingsManager.getShellCommandPrefix();
		const shellPath = this.settingsManager.getShellPath();
		const resolvedCommand = prefix ? `${prefix}\n${command}` : command;

		try {
			const result = await executeBashWithOperations(
				resolvedCommand,
				this.sessionManager.getCwd(),
				options?.operations ?? createLocalBashOperations({ shellPath }),
				{
					onChunk,
					signal: abortController.signal,
				},
			);

			this.recordBashResult(command, result, options);
			return result;
		} finally {
			this._bashAbortControllers.delete(abortController);
		}
	}

	/**
	 * Record a bash execution result in session history.
	 * Used by executeBash and by extensions that handle bash execution themselves.
	 */
	recordBashResult(command: string, result: BashResult, options?: { excludeFromContext?: boolean }): void {
		const bashMessage: BashExecutionMessage = {
			role: "bashExecution",
			command,
			output: result.output,
			exitCode: result.exitCode,
			cancelled: result.cancelled,
			truncated: result.truncated,
			fullOutputPath: result.fullOutputPath,
			timestamp: Date.now(),
			excludeFromContext: options?.excludeFromContext,
		};

		// If agent is streaming, defer adding to avoid breaking tool_use/tool_result ordering
		if (this.isStreaming) {
			// Queue for later - will be flushed on agent_end
			this._pendingBashMessages.push(bashMessage);
		} else {
			// Add to agent state immediately
			this.agent.state.messages.push(bashMessage);

			// Save to session
			this.sessionManager.appendMessage(bashMessage);
		}
	}

	/**
	 * Cancel running bash command.
	 */
	abortBash(): void {
		for (const abortController of [...this._bashAbortControllers]) {
			abortController.abort();
		}
	}

	/** Whether a bash command is currently running */
	get isBashRunning(): boolean {
		return this._bashAbortControllers.size > 0;
	}

	/** Whether there are pending bash messages waiting to be flushed */
	get hasPendingBashMessages(): boolean {
		return this._pendingBashMessages.length > 0;
	}

	/**
	 * Flush pending bash messages to agent state and session.
	 * Called after agent turn completes to maintain proper message ordering.
	 */
	private _flushPendingBashMessages(): void {
		if (this._pendingBashMessages.length === 0) return;

		for (const bashMessage of this._pendingBashMessages) {
			// Add to agent state
			this.agent.state.messages.push(bashMessage);

			// Save to session
			this.sessionManager.appendMessage(bashMessage);
		}

		this._pendingBashMessages = [];
	}

	// =========================================================================
	// Session Management
	// =========================================================================

	/**
	 * Set a display name for the current session.
	 */
	setSessionName(name: string): void {
		this.sessionManager.appendSessionInfo(name);
		const event = { type: "session_info_changed", name: this.sessionManager.getSessionName() } as const;
		this._emit(event);
		void this._extensionRunner.emit(event);
	}

	// =========================================================================
	// Tree Navigation
	// =========================================================================

	/**
	 * Navigate to a different node in the session tree.
	 * Unlike fork() which creates a new session file, this stays in the same file.
	 *
	 * @param targetId The entry ID to navigate to
	 * @param options.summarize Whether user wants to summarize abandoned branch
	 * @param options.customInstructions Custom instructions for summarizer
	 * @param options.replaceInstructions If true, customInstructions replaces the default prompt
	 * @param options.label Label to attach to the branch summary entry
	 * @returns Result with editorText (if user message) and cancelled status
	 */
	async navigateTree(
		targetId: string,
		options: { summarize?: boolean; customInstructions?: string; replaceInstructions?: boolean; label?: string } = {},
	): Promise<{ editorText?: string; cancelled: boolean; aborted?: boolean; summaryEntry?: BranchSummaryEntry }> {
		await this.settleRetry();
		const oldLeafId = this.sessionManager.getLeafId();

		// No-op if already at target
		if (targetId === oldLeafId) {
			return { cancelled: false };
		}

		// Model required for summarization
		if (options.summarize && !this.model) {
			throw new Error("No model available for summarization");
		}

		const targetEntry = this.sessionManager.getEntry(targetId);
		if (!targetEntry) {
			throw new Error(`Entry ${targetId} not found`);
		}

		// Collect entries to summarize (from old leaf to common ancestor)
		const { entries: entriesToSummarize, commonAncestorId } = collectEntriesForBranchSummary(
			this.sessionManager,
			oldLeafId,
			targetId,
		);

		// Prepare event data - mutable so extensions can override
		let customInstructions = options.customInstructions;
		let replaceInstructions = options.replaceInstructions;
		let label = options.label;

		const preparation: TreePreparation = {
			targetId,
			oldLeafId,
			commonAncestorId,
			entriesToSummarize,
			userWantsSummary: options.summarize ?? false,
			customInstructions,
			replaceInstructions,
			label,
		};

		// Set up abort controller for summarization
		this._branchSummaryAbortController = new AbortController();

		try {
			let extensionSummary: { summary: string; details?: unknown } | undefined;
			let fromExtension = false;

			// Emit session_before_tree event
			if (this._extensionRunner.hasHandlers("session_before_tree")) {
				const result = (await this._extensionRunner.emit({
					type: "session_before_tree",
					preparation,
					signal: this._branchSummaryAbortController.signal,
				})) as SessionBeforeTreeResult | undefined;

				if (result?.cancel) {
					return { cancelled: true };
				}

				if (result?.summary && options.summarize) {
					extensionSummary = result.summary;
					fromExtension = true;
				}

				// Allow extensions to override instructions and label
				if (result?.customInstructions !== undefined) {
					customInstructions = result.customInstructions;
				}
				if (result?.replaceInstructions !== undefined) {
					replaceInstructions = result.replaceInstructions;
				}
				if (result?.label !== undefined) {
					label = result.label;
				}
			}

			// Run default summarizer if needed
			let summaryText: string | undefined;
			let summaryDetails: unknown;
			if (options.summarize && entriesToSummarize.length > 0 && !extensionSummary) {
				const model = this.model!;
				const { apiKey, headers, env } = await this._getRequiredRequestAuth(model);
				const branchSummarySettings = this.settingsManager.getBranchSummarySettings();
				const result = await generateBranchSummary(entriesToSummarize, {
					model,
					apiKey,
					headers,
					env,
					signal: this._branchSummaryAbortController.signal,
					customInstructions,
					replaceInstructions,
					reserveTokens: branchSummarySettings.reserveTokens,
					streamFn: this.agent.streamFn,
				});
				if (result.aborted) {
					return { cancelled: true, aborted: true };
				}
				if (result.error) {
					throw new Error(result.error);
				}
				summaryText = result.summary;
				summaryDetails = {
					readFiles: result.readFiles || [],
					modifiedFiles: result.modifiedFiles || [],
				};
			} else if (extensionSummary) {
				summaryText = extensionSummary.summary;
				summaryDetails = extensionSummary.details;
			}

			// Determine the new leaf position based on target type
			let newLeafId: string | null;
			let editorText: string | undefined;

			if (targetEntry.type === "message" && targetEntry.message.role === "user") {
				// User message: leaf = parent (null if root), text goes to editor
				newLeafId = targetEntry.parentId;
				editorText = this._extractUserMessageText(targetEntry.message.content);
			} else if (targetEntry.type === "custom_message") {
				// Custom message: leaf = parent (null if root), text goes to editor
				newLeafId = targetEntry.parentId;
				editorText =
					typeof targetEntry.content === "string"
						? targetEntry.content
						: targetEntry.content
								.filter((c): c is { type: "text"; text: string } => c.type === "text")
								.map((c) => c.text)
								.join("");
			} else {
				// Non-user message: leaf = selected node
				newLeafId = targetId;
			}

			// Switch leaf (with or without summary)
			// Summary is attached at the navigation target position (newLeafId), not the old branch
			let summaryEntry: BranchSummaryEntry | undefined;
			if (summaryText) {
				// Create summary at target position (can be null for root)
				const summaryId = this.sessionManager.branchWithSummary(
					newLeafId,
					summaryText,
					summaryDetails,
					fromExtension,
				);
				summaryEntry = this.sessionManager.getEntry(summaryId) as BranchSummaryEntry;

				// Attach label to the summary entry
				if (label) {
					this.sessionManager.appendLabelChange(summaryId, label);
				}
			} else if (newLeafId === null) {
				// No summary, navigating to root - reset leaf
				this.sessionManager.resetLeaf();
			} else {
				// No summary, navigating to non-root
				this.sessionManager.branch(newLeafId);
			}

			// Attach label to target entry when not summarizing (no summary entry to label)
			if (label && !summaryText) {
				this.sessionManager.appendLabelChange(targetId, label);
			}

			// Update agent state
			const sessionContext = this.sessionManager.buildSessionContext();
			this.agent.state.messages = sessionContext.messages;

			// Emit session_tree event
			await this._extensionRunner.emit({
				type: "session_tree",
				newLeafId: this.sessionManager.getLeafId(),
				oldLeafId,
				summaryEntry,
				fromExtension: summaryText ? fromExtension : undefined,
			});

			// Emit to custom tools

			return { editorText, cancelled: false, summaryEntry };
		} finally {
			this._branchSummaryAbortController = undefined;
		}
	}

	/**
	 * Get all user messages from session for fork selector.
	 */
	getUserMessagesForForking(): Array<{ entryId: string; text: string }> {
		const entries = this.sessionManager.getEntries();
		const result: Array<{ entryId: string; text: string }> = [];

		for (const entry of entries) {
			if (entry.type !== "message") continue;
			if (entry.message.role !== "user") continue;

			const text = this._extractUserMessageText(entry.message.content);
			if (text) {
				result.push({ entryId: entry.id, text });
			}
		}

		return result;
	}

	private _extractUserMessageText(content: string | Array<{ type: string; text?: string }>): string {
		if (typeof content === "string") return content;
		if (Array.isArray(content)) {
			return content
				.filter((c): c is { type: "text"; text: string } => c.type === "text")
				.map((c) => c.text)
				.join("");
		}
		return "";
	}

	/**
	 * Get session statistics.
	 */
	getSessionStats(): SessionStats {
		const state = this.state;
		const userMessages = state.messages.filter((m) => m.role === "user").length;
		const assistantMessages = state.messages.filter((m) => m.role === "assistant").length;
		const toolResults = state.messages.filter((m) => m.role === "toolResult").length;

		let toolCalls = 0;
		let totalInput = 0;
		let totalOutput = 0;
		let totalCacheRead = 0;
		let totalCacheWrite = 0;
		let totalCost = 0;

		for (const message of state.messages) {
			if (message.role === "assistant") {
				const assistantMsg = message as AssistantMessage;
				toolCalls += assistantMsg.content.filter((c) => c.type === "toolCall").length;
				totalInput += assistantMsg.usage.input;
				totalOutput += assistantMsg.usage.output;
				totalCacheRead += assistantMsg.usage.cacheRead;
				totalCacheWrite += assistantMsg.usage.cacheWrite;
				totalCost += assistantMsg.usage.cost.total;
			}
		}

		return {
			sessionFile: this.sessionFile,
			sessionId: this.sessionId,
			userMessages,
			assistantMessages,
			toolCalls,
			toolResults,
			totalMessages: state.messages.length,
			tokens: {
				input: totalInput,
				output: totalOutput,
				cacheRead: totalCacheRead,
				cacheWrite: totalCacheWrite,
				total: totalInput + totalOutput + totalCacheRead + totalCacheWrite,
			},
			cost: totalCost,
			contextUsage: this.getContextUsage(),
		};
	}

	getContextUsage(): ContextUsage | undefined {
		const model = this.model;
		if (!model) return undefined;

		const contextWindow = model.contextWindow ?? 0;
		if (contextWindow <= 0) return undefined;

		// After compaction, the last assistant usage reflects pre-compaction context size.
		// We can only trust usage from an assistant that responded after the latest compaction.
		// If no such assistant exists, context token count is unknown until the next LLM response.
		const streamingMessage =
			process.env.VINCI_CODE === "1" && this.state.streamingMessage?.role === "assistant"
				? (this.state.streamingMessage as AssistantMessage)
				: undefined;
		const branchEntries = this.sessionManager.getBranch();
		const latestCompaction = getLatestCompactionEntry(branchEntries);
		let useContentOnlyEstimate = false;

		if (latestCompaction) {
			// Check if there's a valid assistant usage after the compaction boundary
			const compactionIndex = branchEntries.lastIndexOf(latestCompaction);
			let hasPostCompactionUsage = false;
			for (let i = branchEntries.length - 1; i > compactionIndex; i--) {
				const entry = branchEntries[i];
				if (entry.type === "message" && entry.message.role === "assistant") {
					const assistant = entry.message;
					if (assistant.stopReason !== "aborted" && assistant.stopReason !== "error") {
						const contextTokens = calculateContextTokens(assistant.usage);
						if (contextTokens > 0) {
							hasPostCompactionUsage = true;
							break;
						}
					}
				}
			}

			if (!hasPostCompactionUsage) {
				if (!streamingMessage) return { tokens: null, contextWindow, percent: null };
				useContentOnlyEstimate = true;
			}
		}

		const estimate = estimateContextTokens(this.messages);
		const estimatedStreamingTokens = streamingMessage ? estimateTokens(streamingMessage) : 0;
		const reportedStreamingTokens = streamingMessage ? calculateContextTokens(streamingMessage.usage) : 0;
		const baseTokens = useContentOnlyEstimate
			? this.messages.reduce((total, message) => total + estimateTokens(message), 0)
			: estimate.tokens;
		const tokens = streamingMessage
			? Math.max(baseTokens + estimatedStreamingTokens, reportedStreamingTokens)
			: estimate.tokens;
		const percent = (tokens / contextWindow) * 100;

		return {
			tokens,
			contextWindow,
			percent,
		};
	}

	/**
	 * Export session to HTML.
	 * @param outputPath Optional output path (defaults to session directory)
	 * @returns Path to exported file
	 */
	async exportToHtml(outputPath?: string): Promise<string> {
		const configuredThemeName = this.settingsManager.getTheme();
		const themeName = configuredThemeName && getThemeByName(configuredThemeName) ? configuredThemeName : undefined;

		// Create tool renderer if we have an extension runner (for custom tool HTML rendering)
		const toolRenderer: ToolHtmlRenderer = createToolHtmlRenderer({
			getToolDefinition: (name) => this.getToolDefinition(name),
			theme,
			cwd: this.sessionManager.getCwd(),
		});

		return await exportSessionToHtml(this.sessionManager, this.state, {
			outputPath,
			themeName,
			toolRenderer,
		});
	}

	/**
	 * Export the current session branch to a JSONL file.
	 * Writes the session header followed by all entries on the current branch path.
	 * @param outputPath Target file path. If omitted, generates a timestamped file in cwd.
	 * @returns The resolved output file path.
	 */
	exportToJsonl(outputPath?: string): string {
		const filePath = resolvePath(
			outputPath ?? `session-${new Date().toISOString().replace(/[:.]/g, "-")}.jsonl`,
			process.cwd(),
		);
		const dir = dirname(filePath);
		if (!existsSync(dir)) {
			mkdirSync(dir, { recursive: true });
		}

		const header: SessionHeader = {
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id: this.sessionManager.getSessionId(),
			timestamp: new Date().toISOString(),
			cwd: this.sessionManager.getCwd(),
		};

		const branchEntries = this.sessionManager.getBranch();
		const lines = [JSON.stringify(header)];

		// Re-chain parentIds to form a linear sequence
		let prevId: string | null = null;
		for (const entry of branchEntries) {
			const linear = { ...entry, parentId: prevId };
			lines.push(JSON.stringify(linear));
			prevId = entry.id;
		}

		writeFileSync(filePath, `${lines.join("\n")}\n`);
		return filePath;
	}

	// =========================================================================
	// Utilities
	// =========================================================================

	/**
	 * Get text content of last assistant message.
	 * Useful for /copy command.
	 * @returns Text content, or undefined if no assistant message exists
	 */
	getLastAssistantText(): string | undefined {
		const lastAssistant = this.messages
			.slice()
			.reverse()
			.find((m) => {
				if (m.role !== "assistant") return false;
				const msg = m as AssistantMessage;
				// Skip aborted messages with no content
				if (msg.stopReason === "aborted" && msg.content.length === 0) return false;
				return true;
			});

		if (!lastAssistant) return undefined;

		let text = "";
		for (const content of (lastAssistant as AssistantMessage).content) {
			if (content.type === "text") {
				text += content.text;
			}
		}

		return text.trim() || undefined;
	}

	// =========================================================================
	// Extension System
	// =========================================================================

	createReplacedSessionContext(): ReplacedSessionContext {
		const context = Object.defineProperties(
			{},
			Object.getOwnPropertyDescriptors(this._extensionRunner.createCommandContext()),
		) as ReplacedSessionContext;
		context.sendMessage = (message, options) => this.sendCustomMessage(message, options);
		context.sendUserMessage = (content, options) => this.sendUserMessage(content, options);
		return context;
	}

	/**
	 * Check if extensions have handlers for a specific event type.
	 */
	hasExtensionHandlers(eventType: string): boolean {
		return this._extensionRunner.hasHandlers(eventType);
	}

	/**
	 * Get the extension runner (for setting UI context and error handlers).
	 */
	get extensionRunner(): ExtensionRunner {
		return this._extensionRunner;
	}
}

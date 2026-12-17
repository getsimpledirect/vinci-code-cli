// [vinci] CLI-120: Exercise the real OpenAI SDK's stream and HTTP error handling.
import { afterEach, describe, expect, it, vi } from "vitest";
import { stream } from "../src/api/openai-completions.ts";
import type { AssistantMessage, Model } from "../src/types.ts";
import { isRetryableAssistantError } from "../src/utils/retry.ts";

const model: Model<"openai-completions"> = {
	id: "test-model",
	name: "Test Model",
	api: "openai-completions",
	provider: "vinci",
	baseUrl: "https://gateway.invalid/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1000,
	maxTokens: 100,
};

const timeout = {
	message: "The request exceeded the 120 second limit. Use a shorter max_tokens or retry later.",
	type: "api_error",
	code: "timeout",
};
const unavailable = "The service is temporarily unavailable.";

function streamError(error: { message: string }) {
	const chunk = { id: "chatcmpl-test", choices: [{ index: 0, delta: { content: "Hello" }, finish_reason: null }] };
	return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: ${JSON.stringify({ error })}\n\n`, {
		headers: { "content-type": "text/event-stream" },
	});
}

async function receive(response: Response) {
	vi.spyOn(globalThis, "fetch").mockResolvedValue(response);
	const messages = [{ role: "user" as const, content: "Say hello.", timestamp: 0 }];
	const message = await stream(model, { messages }, { apiKey: "test" }).result();
	expect(message.stopReason).toBe("error");
	return message;
}

describe("Vinci gateway timeout retries", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("S: preserves the mid-stream timeout and stops retries regardless of wording", async () => {
		const message = await receive(streamError(timeout));
		expect(message.content).toEqual([{ type: "text", text: "Hello" }]);
		expect(message.errorCode).toBe("timeout");
		expect(message.errorMessage).toBe(timeout.message);
		expect(isRetryableAssistantError(message)).toBe(false);
		// The gateway sentence alone already fails to match the transient error patterns.
		expect(isRetryableAssistantError({ ...message, errorMessage: unavailable })).toBe(false);
	});

	it("H: stops retries for a coded HTTP 504", async () => {
		const message = await receive(Response.json({ error: timeout }, { status: 504 }));
		expect(message.errorCode).toBe("timeout");
		expect(message.errorMessage).toMatch(/^504:/);
		expect(isRetryableAssistantError(message)).toBe(false);
	});

	it("U1: retries an uncoded HTTP 504", async () => {
		const message = await receive(Response.json({ error: { message: "Gateway Timeout" } }, { status: 504 }));
		expect(message.errorCode).toBeUndefined();
		expect(message.errorMessage).toMatch(/^504:/);
		expect(isRetryableAssistantError(message)).toBe(true);
	});

	it("U2: retries an uncoded transient stream error", async () => {
		const message = await receive(streamError({ message: unavailable }));
		expect(message.errorCode).toBeUndefined();
		expect(message.errorMessage).toBe(unavailable);
		expect(isRetryableAssistantError(message)).toBe(true);
	});

	it("P: keeps another provider's timeout retryable", () => {
		const message: AssistantMessage = {
			role: "assistant",
			content: [],
			api: model.api,
			provider: "openai",
			model: model.id,
			usage: { ...model.cost, totalTokens: 0, cost: { ...model.cost, total: 0 } },
			stopReason: "error",
			errorMessage: "504: Gateway Timeout",
			timestamp: 0,
		};
		expect(isRetryableAssistantError(message)).toBe(true);
		expect(isRetryableAssistantError({ ...message, errorCode: "timeout" })).toBe(true);
	});
});

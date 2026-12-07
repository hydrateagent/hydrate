// @vitest-environment node
import { describe, it, expect } from "vitest";
import { streamText } from "ai";
import { MockLanguageModelV4, convertArrayToReadableStream } from "ai/test";

describe("AI SDK smoke", () => {
	it("streams text through the mock model", async () => {
		const model = new MockLanguageModelV4({
			doStream: async () => ({
				stream: convertArrayToReadableStream([
					{ type: "stream-start", warnings: [] },
					{ type: "text-start", id: "t1" },
					{ type: "text-delta", id: "t1", delta: "Hello" },
					{ type: "text-delta", id: "t1", delta: ", " },
					{ type: "text-delta", id: "t1", delta: "world!" },
					{ type: "text-end", id: "t1" },
					{
						type: "finish",
						finishReason: { unified: "stop", raw: "stop" },
						usage: {
							inputTokens: { total: 3, noCache: 3, cacheRead: undefined, cacheWrite: undefined },
							outputTokens: { total: 10, text: 10, reasoning: undefined },
						},
					},
				]),
			}),
		});

		const result = streamText({ model, prompt: "hi" });
		expect(await result.text).toBe("Hello, world!");
		expect((await result.response).messages[0].role).toBe("assistant");
	});
});

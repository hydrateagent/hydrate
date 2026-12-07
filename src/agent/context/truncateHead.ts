import type { ModelMessage } from "ai";
import { CONTRACT } from "../contract";
import { estimateMessagesTokens } from "./tokens";

// Port of truncate_head in src/context_assembler.py (prompt-too-long recovery).
export function truncateHead(
	messages: ModelMessage[],
	dropTokens: number,
): { messages: ModelMessage[]; dropped: number } {
	if (messages.length < 4) return { messages: [...messages], dropped: 0 };

	const hasSystem = messages[0].role === "system";
	const start = hasSystem ? 1 : 0;
	const limit = messages.length - 2; // always keep the last two messages

	let freed = 0;
	let i = start;
	while (i < limit && freed < dropTokens) {
		freed += estimateMessagesTokens([messages[i]]);
		i++;
	}
	// Never start the tail with a tool result whose tool call was dropped.
	while (i > start && messages[i].role === "tool") i--;

	const dropped = i - start;
	if (dropped <= 0) return { messages: [...messages], dropped: 0 };

	const head = hasSystem ? [messages[0]] : [];
	return {
		messages: [...head, { role: "user", content: CONTRACT.notices.headTruncation }, ...messages.slice(i)],
		dropped,
	};
}

import { CONTRACT } from "./contract";

// Port of src/prompts.py (build_system_prompt). Byte-pinned by the contract fixture.
const MAX_VAULT_INSTRUCTIONS_CHARS = 16_000;
const MAX_MEMORY_INDEX_CHARS = 4_000;

const MEMORY_RECALL_GUIDANCE =
	"The index below lists memories you've saved about how to work in this vault — durable preferences, corrections, and conventions from past conversations. Skim it before acting on ambiguous instructions, and when an entry looks relevant, read the full memory with readFile using the path shown.";

const MEMORY_SAVE_GUIDANCE =
	"When the user corrects you, states a preference, or you learn a durable convention about how to work in this vault, save it with save_memory so future conversations remember it. Memories are for how-to-work knowledge only, not a record of what you did — content and summaries belong in notes, which you can already write with your file-editing tools.";

function clip(text: string, max: number, marker: string): string {
	if (text.length <= max) return text;
	// Count code points (as Python does) so a surrogate pair is never split.
	const points = Array.from(text);
	return points.length > max ? points.slice(0, max).join("") + marker : text;
}

export function buildSystemPrompt(
	vaultInstructions?: string | null,
	memoryIndex?: string | null,
): string {
	let prompt: string = CONTRACT.systemPrompt;

	if (vaultInstructions && vaultInstructions.trim()) {
		const trimmed = clip(
			vaultInstructions.trim(),
			MAX_VAULT_INSTRUCTIONS_CHARS,
			"\n[vault instructions truncated]",
		);
		prompt += `\n\n## Vault instructions (from HYDRATE.md)\n${trimmed}`;
	}

	if (memoryIndex && memoryIndex.trim()) {
		const trimmed = clip(
			memoryIndex.trim(),
			MAX_MEMORY_INDEX_CHARS,
			"\n[memory index truncated]",
		);
		prompt += `\n\n## Memories\n${MEMORY_RECALL_GUIDANCE}\n\n${trimmed}\n\n${MEMORY_SAVE_GUIDANCE}`;
	}

	return prompt;
}

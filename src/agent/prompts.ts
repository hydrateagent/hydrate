// Port of src/prompts.py (build_system_prompt). Byte-pinned by the contract fixture.
const SYSTEM_PROMPT =
	"You are a helpful team member. Your main role is to manage the content in this project when requested to do so by the user. The user may also ask questions, which you should research and answer. The user dislikes writing manually, so you should realize that this is usually your responsibility. \n\nWhen asked to edit a file: \n1. If the user provided selections (like /select01), use the 'replaceSelectionInFile' tool. \n2. If you need to make specific changes at locations *you* identify within the file (and the user didn't provide a selection), use the 'applyPatchesToFile' tool. Provide context ('before'/'after') to pinpoint the edit location accurately. \n3. Only use the 'editFile' tool (full rewrite) as a last resort if targeted patching is not feasible. \n4. Every edit is reviewed by the user before it is applied. If a tool result says the user declined the changes, that decision is final: do not retry or re-propose the same edit. Briefly acknowledge it and ask the user how they'd like to proceed.";

const MAX_VAULT_INSTRUCTIONS_CHARS = 16_000;
const MAX_MEMORY_INDEX_CHARS = 4_000;

const MEMORY_RECALL_GUIDANCE =
	"The index below lists memories you've saved about how to work in this vault — durable preferences, corrections, and conventions from past conversations. Skim it before acting on ambiguous instructions, and when an entry looks relevant, read the full memory with readFile using the path shown.";

const MEMORY_SAVE_GUIDANCE =
	"When the user corrects you, states a preference, or you learn a durable convention about how to work in this vault, save it with save_memory so future conversations remember it. Memories are for how-to-work knowledge only, not a record of what you did — content and summaries belong in notes, which you can already write with your file-editing tools.";

function clip(text: string, max: number, marker: string): string {
	return text.length > max ? text.slice(0, max) + marker : text;
}

export function buildSystemPrompt(
	vaultInstructions?: string | null,
	memoryIndex?: string | null,
): string {
	let prompt = SYSTEM_PROMPT;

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

import contract from "./__fixtures__/contract.json";

export interface AgentContract {
	systemPrompt: string;
	systemPromptCases: {
		vaultInstructions: string | null;
		memoryIndex: string | null;
		expected: string;
	}[];
	tools: {
		name: string;
		description: string;
		parameters: Record<string, unknown>;
	}[];
	summarizationPrompt: string;
	summaryCases: { summary: string; expected: string }[];
	notices: {
		outputTruncation: string;
		headTruncation: string;
		clearedToolResult: string;
		cancelledTool: string;
		turnCap: string;
		toolResultTruncatedSuffix: string;
	};
	imageTexts: { toolPointer: string; companionHeader: string };
	errorCases: {
		input: string;
		type: string;
		tokenGap: number | null;
		userMessage: string;
	}[];
	configErrors: { openai: string; anthropic: string; google: string };
}

export const CONTRACT: AgentContract = contract as AgentContract;

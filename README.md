# Hydrate Plugin for Obsidian

**Your AI-powered thinking partner for writing, research, and knowledge discovery in Obsidian.**

![Hydrate Demo](media/view-demo.gif)

![Track Changes](media/track.gif)

---

## Free and open source

Hydrate is free and open source under the [Apache License 2.0](LICENSE). The agent runs inside Obsidian on your desktop. There is no Hydrate server, no account, no subscription and no telemetry.

### Bring your own key

Hydrate uses your own API key for OpenAI, Anthropic or Google. Add the key in the plugin settings and choose a model.

### Use your ChatGPT plan

You can use your ChatGPT plan instead of an OpenAI API key.

- Go to Settings → Hydrate. Under **OpenAI models**, choose "Use your ChatGPT plan".
- Click **Continue with ChatGPT**. Finish the sign-in in your browser.
- OpenAI models then run on your ChatGPT plan. Hydrate shows "Using ChatGPT plan" while this is on.
- Usage counts against your ChatGPT plan or credits. See it at [chatgpt.com/settings/usage](https://chatgpt.com/settings/usage).
- To sign out, go to Settings → Hydrate and click **Sign out**. To use an API key again, choose "OpenAI API key" under **OpenAI models**.
- Hydrate saves the sign-in tokens in the plugin's `data.json`, as it does for API keys. It never logs them. It sends them only to `auth.openai.com` and `api.openai.com`.
- Embeddings still need their own key or server.

### Network use

- Prompts, chat history and any vault content the agent reads are sent directly to the model provider you choose.
- If you sign in with ChatGPT, Hydrate also contacts `auth.openai.com` to sign in, refresh and sign out. Model calls and the model list go to `api.openai.com`.
- Embeddings are sent to the embedding endpoint you configure (a local server such as LM Studio keeps them on your machine).
- Image URLs the agent fetches are downloaded directly from their hosts.
- MCP servers you configure receive the tool calls and data the agent sends to them.
- No other network requests are made.

### Desktop only

Hydrate runs on Obsidian desktop. Mobile is not supported.

---

## ✨ What is Hydrate?

Hydrate transforms your Obsidian vault into an intelligent knowledge companion. Designed for writers, researchers, students, and anyone who thinks deeply, Hydrate helps you:

-   Chat naturally with your notes and get contextual answers
-   Discover hidden connections between ideas
-   Search by meaning, not just keywords
-   Generate new content, outlines, and summaries
-   Expand and refine your thoughts
-   Accelerate research and synthesize information
-   Overcome creative blocks and enhance your writing

---

## 🚀 Installation

1. In Obsidian, go to **Settings → Community plugins → Browse**
2. Search for `Hydrate`
3. Click **Install** and then **Enable**

---

## 🛠 Key Features

-   **Conversational AI:** Chat with your notes, ask questions, and get contextual answers
-   **Smart Connections:** Discover relationships between ideas and notes you might have missed
-   **Semantic Search:** Find information by meaning, not just keywords
-   **Content Generation:** Create outlines, summaries, and new content from your notes
-   **Idea Development:** Brainstorm, expand, and refine your thoughts
-   **Research Assistant:** Synthesize information, generate literature reviews, and identify knowledge gaps
-   **Writing Assistant:** Get suggestions, expand on ideas, and create structured documents
-   **Privacy First:** Your notes go only to the model provider you choose, using your own API key

---

## 🧑‍💻 Quick Start

-   Open the Hydrate panel from the ribbon to chat with your notes
-   Select text and use "Expand with AI" to generate ideas or summaries
-   Use semantic search to find related notes and concepts
-   Explore plugin settings for more options

---

## 🔍 Setting Up Semantic Search with LM Studio

Hydrate supports semantic search using local embeddings via [LM Studio](https://lmstudio.ai/). This lets you search your vault by meaning, not just keywords.

### Setup Steps

1. **Install LM Studio** from [lmstudio.ai](https://lmstudio.ai/)
2. **Download an embedding model** - search for `nomic-embed-text` in LM Studio and download it
3. **Start the local server** in LM Studio (Developer tab → Start Server)
4. **Configure Hydrate:**
   - Open Hydrate settings in Obsidian
   - Enable "Remote Embeddings"
   - Set the embedding URL to: `http://localhost:1234/v1/embeddings`
   - Set the model name to match your downloaded model (e.g., `nomic-embed-text`)
5. **Index your vault** - use the "Reindex Vault" button in settings

Once indexed, Hydrate will suggest relevant notes during chat and you can search by meaning across your entire vault.

---

## 🧩 Troubleshooting

-   If Hydrate does not appear after installation, try restarting Obsidian
-   Ensure you have the latest version of Obsidian
-   For issues, open an issue on [GitHub](https://github.com/hydrateagent/hydrate/issues)

---

## 📝 License

[Apache License 2.0](LICENSE)

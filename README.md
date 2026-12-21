# Hydrate Plugin for Obsidian

**Your AI-powered thinking partner for writing, research, and knowledge discovery in Obsidian.**

![Hydrate Demo](media/view-demo.gif)

![Track Changes](media/track.gif)

---

## Free and open source

Hydrate is free and open source under the [Apache License 2.0](LICENSE). The agent runs inside Obsidian on your desktop. There is no Hydrate server, no account, no subscription and no telemetry.

### Bring your own key

Hydrate uses your own API key for OpenAI, Anthropic or Google. Add the key in the plugin settings and choose a model.

The model picker lists the current models of each provider whose key is set, read from that provider's model list. Hydrate updates these lists when Obsidian starts (when the saved list is more than a day old) and when you change a key. To update them at any time, click **Refresh models** under the model picker in Settings → Hydrate. Without a key, or until a list has been read, the picker shows Hydrate's built-in models for that provider.

To change the model from the Hydrate pane, click the model name above the message box. Type part of a name to filter the list, then press Enter. The choice is the same setting as Settings → Hydrate → Default model.

### Use your ChatGPT plan

You can use your ChatGPT plan instead of an OpenAI API key.

- Go to Settings → Hydrate. Under **OpenAI models**, choose "Use your ChatGPT plan".
- Click **Continue with ChatGPT**. Finish the sign-in in your browser.
- OpenAI models then run on your ChatGPT plan.
- Usage counts against your ChatGPT plan or credits. See it at [chatgpt.com/settings/usage](https://chatgpt.com/settings/usage).
- To sign out, go to Settings → Hydrate and click **Sign out**. To use an API key again, choose "OpenAI API key" under **OpenAI models**.
- Hydrate saves the sign-in tokens in the plugin's `data.json`, as it does for API keys. It never logs them. It sends them only to `auth.openai.com` and `api.openai.com`.
- Embeddings still need their own key or server.

### Custom provider (OpenAI-compatible)

Use any server that speaks the OpenAI chat completions API, such as Ollama, LM Studio or OpenRouter.

- Go to Settings → Hydrate and turn on **Use a custom provider**. Fill in:
  - **Base URL**: the server's address, usually ending in `/v1` (for example `http://localhost:11434/v1`). It must start with `http://` or `https://`.
  - **Model**: the model name the server expects (for example `qwen3:32b`). When Hydrate can read the server's model list, this is a dropdown of the server's models plus **Other…**, which shows a text field for a name that is not listed. Without a list it is a text field.
  - **API key**: leave empty if the server needs no key.
  - **Context window**: the tokens the model accepts at once (at least 4096). While it is at 32768, Hydrate uses the window the server's list reports for the model (for example OpenRouter's `context_length`), if there is one.
  - **Model can see images**: turn on only if the model accepts image input. When it is off, Hydrate refuses image attachments and does not offer the image tools.
- The model then appears last in the model picker, labelled "(Custom)".
- Ollama runs models with a small context window unless you raise it on the server. Set the same number in **Context window**, or long chats will be cut off by the server.
- Small models may call tools poorly. If a model answers in text instead of using a tool, try a larger one.
- Hydrate reads the model list from `<base URL>/models`, in the background when Obsidian starts and the saved list is more than a day old, when you change the base URL or key, and when you click **Refresh models**. Every model the server lists is offered, in the server's order. If the server is not running, one notice says so.
- The key is sent only to the base URL, and only when you set one.

### Images

- The agent can see images in the vault, images at a web address, and images you drag or paste into the chat. SVG is converted to PNG first.
- A large image is drawn smaller before it is sent: at most 2048 px on its longest side, and smaller again (down to 768 px) until it is under 1.5 MB. A PNG stays PNG when it fits; otherwise it is sent as JPEG. The agent is told the image was resized.
- An image file or download over 20 MB is refused.

### Attaching documents

- Drag or paste any other file (PDF, Word, spreadsheet, text) into the chat and it shows as a 📎 pill. Click ✕ to remove it.
- When you send, Hydrate copies the file into the **Attached files folder** (setting; default `hydrate-chats/files`, created if missing). A name already taken gets `-1`, `-2`, … added.
- The file's bytes are not put into the message. The agent gets the vault path and a `file:///` disk path, and reads the file with a tool you have installed. A binary vault file attached as a pill (a PDF, or any file containing a NUL byte) is sent the same way.
- A file over 50 MB is refused.
- To let the agent read PDFs, Office files and more, add Microsoft's MarkItDown as an MCP server: command `uvx`, arguments `markitdown-mcp`. It needs [uv](https://docs.astral.sh/uv/) installed. The agent then converts the attached file with its `convert_to_markdown` tool.

### Tasks

- **New task** (the pen button) starts a task and stops nothing. Several tasks run at once, with no limit.
- With two or more tasks, a task bar above the chat shows the current task's name and its state. Click the name to go to the task and its note. "N need you" or "M tasks" opens the switcher. The list button by the message box opens it too.
- The switcher has a search box. It lists tasks that need you first, then other tasks, then saved chats. **✕** stops and closes a task.
- A task you are not looking at never opens its note. It shows "Needs you", and its edit waits until you go to it. Only one review is open at a time.
- The droplet icon in the ribbon shows how many tasks need you. Click it to go to the first one.

### Network use

- Prompts, chat history and any vault content the agent reads are sent directly to the model provider you choose.
- For each provider whose key is set, Hydrate reads the provider's model list from the same host it uses for chat (`api.openai.com`, `api.anthropic.com` or `generativelanguage.googleapis.com`), with your own key. It does this in the background when Obsidian starts and the saved list is more than a day old, when you change that provider's key, and when you click **Refresh models**. These requests carry only the key, never chat or vault content.
- If you sign in with ChatGPT, Hydrate also contacts `auth.openai.com` to sign in, refresh and sign out. Model calls and the model list go to `api.openai.com`.
- If you set a custom provider, prompts, chat history and vault content the agent reads go to its base URL. Hydrate also reads `<base URL>/models` there, with your key if you set one.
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

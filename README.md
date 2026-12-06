# Athena

An AI workspace you run yourself. Athena works in a folder with you: it reads and edits files, runs commands, searches the web, researches questions with every claim checked against its source, and keeps notes and memory between conversations. Use it from the terminal, or from the web app on any computer or phone.

It runs on the models you choose: local engines (llama.cpp's `llama-server`, Ollama, LM Studio, vLLM, or anything that speaks the OpenAI API) and hosted ones (Anthropic, Gemini, OpenRouter). Nothing is built in: Athena uses the engines you add.

## Requirements

- **Node.js 22.22 or newer** (Athena uses Node's built-in SQLite).
- **At least one model engine**, local or hosted.
- **Linux** for the server. The terminal app runs wherever Node does.

Optional:

| For | You need |
| --- | --- |
| Running and checking web pages Athena builds (`run_page`) | Linux, [bubblewrap](https://github.com/containers/bubblewrap) (`bwrap`), and Chromium's headless shell: `npx playwright-core install chromium-headless-shell` |
| Evals (`npm run evals`) | bubblewrap, and a local model |
| Web search | A SearXNG-compatible search engine (SearXNG, degoog) |
| Private GitHub repositories | The GitHub CLI, logged in (`gh auth login`), or `GH_TOKEN` set |
| Building the connector (`connector/`) | Rust |

## Install

```sh
git clone <this repository> athena
cd athena
npm ci
npm run build -w @athena/web
```

Run it with `node packages/cli/bin/athena.js`, or put `athena` on your PATH: `cd packages/cli && npm link`.

## Set up

Add an engine and a default model in `~/.athena/config.json` (or in the web app: Settings, Models & providers):

```json
{
  "providers": {
    "local": { "type": "openai-compat", "baseUrl": "http://127.0.0.1:8080/v1" },
    "anthropic": { "type": "anthropic", "apiKeyEnv": "ANTHROPIC_API_KEY" }
  },
  "defaultModel": "local:<model name>"
}
```

Provider types: `openai-compat` (llama.cpp, LM Studio, vLLM, OpenRouter and the like), `ollama`, `anthropic`, `gemini`. A model is named `<provider>:<model>`; a name without the provider in front goes to the one engine that has it.

`athena config` reads and changes the same settings from the terminal.

## Use

**In the terminal:**

```sh
cd ~/projects/my-app
athena                      # a conversation in this folder
athena -p "summarize README.md"   # one answer, then exit
athena --help
```

**From the web app** (any browser, phone included):

```sh
athena serve                # starts the server (as a login service by default)
athena account setup        # your login: a password and an authenticator app
```

Then open `http://<this computer>:9500`. `athena status` and `athena stop` do what they say. `athena rc` starts a conversation in the terminal that you can also drive from the web app.

**A folder on another computer:** `connector/` is `athena-connect`, a small program that gives Athena one folder on another machine for as long as its terminal is open. See [connector/README.md](connector/README.md).

## Your data

Everything Athena keeps is in `~/.athena`: settings (`config.json`), conversations, memory, notes and research (`athena.db`), your skills and slash commands, and the server log. Nothing is written into this repository.

## Skills

Skills are folders with a `SKILL.md`: instructions Athena loads when a task matches, with any references, scripts and templates they bring. Athena ships a few (Word, Excel, PowerPoint, PDF, and a prompt builder). Add your own in `~/.athena/skills` or a project's `.athena/skills`, or import them from GitHub in Settings, Extensions.

## Development

```sh
npm test                    # unit and integration tests
npm run typecheck
npm run dev -w @athena/web  # the web app with live reload
npm run evals -- --model small --task <id>   # a task run against a real model, graded by hidden checks
```

| Package | What it is |
| --- | --- |
| `packages/core` | The agent: models, tools, memory, skills, research |
| `packages/server` | The server: conversations, accounts, tasks, the web app's API |
| `packages/cli` | The `athena` command and the terminal app |
| `packages/web` | The web app |
| `packages/evals` | Evaluation tasks and their runner |
| `connector` | `athena-connect`, in Rust |

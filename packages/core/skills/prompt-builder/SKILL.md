---
name: prompt-builder
description: Interview the person about an idea, then write a complete, detailed prompt for an AI model (often a local one) and give it to them as an HTML page. Use when they ask you to write, build, create, expand or improve a prompt, system prompt or instructions for a model, rather than do the task yourself.
small-models: yes
---
# Prompt builder

The person has an idea and wants a prompt that gets it done on a model, often a small local one. You don't do the task. You find out what it really needs, then write the prompt.

## 1. Read what you have

- Take everything from their message and the conversation so far. Don't ask about anything already answered.
- If they name files, folders or pages, read them first. Material they give you is the best source of facts and examples.

## 2. Interview in rounds

Each round, ask **2 to 4 questions**, the most important first. Number them. Give each one a suggested answer, so they can reply "ok" or "1 ok, 2 no, use X":

```
1. Which model will run this? Suggested: Qwen4-35B on Apollo, 64k context.
2. What should it hand back? Suggested: a Markdown report with a table of results.
```

Ask only what would change the prompt. Cover these, in this order, across the rounds:

1. **Goal:** what the model must accomplish, and what "done" looks like, as something you could check.
2. **Target model:** which model and size, its context window, and whether it can use tools (files, web, commands). Ask this in the first round.
3. **Inputs:** what the model will be given each time (text, files, data), and how much.
4. **Output:** the exact form (format, sections, length, file type), and who reads it.
5. **Steps:** how a skilled person would do it, in order. Where it must stop and ask, or refuse.
6. **Rules:** must do, must never do, and what to do when something is missing or unclear.
7. **Examples:** a real example of good output or input, if they have one. Never make one up.
8. **Use:** run once or again and again, by a person or by a tool.

Stop asking when every point above is answered or clearly doesn't apply, or when they say to go ahead. For a gap that isn't worth a round, choose a sensible default and list it as an assumption. Usually 2 to 4 rounds are enough.

## 3. Check the plan

Before writing, sum up in 5 to 8 short lines: the goal, the target model, the inputs, the output, the steps, and your assumptions. Ask: "Anything to change before I write it?" Wait for the answer.

## 4. Write the prompt

Read the layout and the rules for the target's size: `skill(name: "prompt-builder", file: "reference/layout.md")`. Follow them closely.

Write the prompt to `prompts/<short-name>.md` in the workspace, starting with this header:

```
---
title: Weekly sales report from CSV
target: Qwen4-35B (local, 64k context, no tools)
summary: Turns a week's sales CSV into a short report with totals, top products and anomalies.
---
```

Then the prompt itself, exactly as the model should receive it.

## 5. Make the page and show it

Run the script that comes with this skill (its full path is in the file list above):

```
node <this skill's folder>/scripts/make-html.mjs prompts/<short-name>.md
```

It writes `prompts/<short-name>.html` and removes the .md. Open it with `show_file`. If `node` isn't available there, read `assets/page.html` with the skill tool and write the page yourself: copy it exactly, fill in the marked places, and put the prompt unchanged between the `<script type="text/plain" id="prompt">` tags.

Then reply in two or three lines: what the prompt does, and its assumptions. To change it, edit the prompt the same way and make the page again under the same name.

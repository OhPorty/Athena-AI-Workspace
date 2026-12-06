# Prompt layout and rules

## Layout

Use these sections, in this order, each inside a tag. Leave out a section that has nothing in it.

```
<role>
One or two sentences: who the model is and what it is for.
</role>

<context>
What the model needs to know that it can't guess: the project, the audience, facts, definitions.
Mark guesses: "Assumption: ..." on its own line.
</context>

<inputs>
What it receives each time, named, so the steps can refer to it: {{report_csv}}, {{customer_email}}.
Say what each looks like and what to do if it is missing or empty.
</inputs>

<steps>
1. Numbered, in the order to do them. One action per step.
2. Say where to stop and ask, and what to check before going on.
</steps>

<rules>
- Each rule says what is checked, what passes, and what to do when it fails.
</rules>

<output>
The exact form of the answer, shown as a filled-in example or a template, not described in words.
</output>

<examples>
Only real examples from the person or their material, in the exact output form.
</examples>

<check>
3 to 6 yes/no questions the model answers about its own draft before giving it.
</check>

<task>
The request itself, last: "Now do this for {{input}}."
</task>
```

## Rules for every prompt

1. **Concrete, not vague.** Replace "good", "appropriate", "relevant", "as needed", "try to" with a condition you could check: "under 200 words", "every claim has a line number", "if the date is missing, write UNKNOWN".
2. **One way to say each thing.** State a rule once, in one place. Repeating it in other words makes models weigh it oddly.
3. **Show the output.** A filled-in example of the output beats any description of it.
4. **Name the failure cases.** For each input: what if it's missing, empty, too long, or not what was expected.
5. **Facts apart from guesses.** Facts in context; assumptions labeled; placeholders in {{double_braces}}.
6. **No invented examples.** If the person gave none, give an output template instead.
7. **The task last.** Context and rules first, the request at the end, where models attend best.
8. **Plain words.** Short sentences. No "You are a world-class expert". Say what to do, not how amazing to be.
9. **Positive instructions.** "Write in British English" works better than "Don't write in American English". Keep "never" for what really must not happen, and say what to do instead.

## By the target model's size

### Small (up to about 9B parameters)

- Keep the whole prompt under about 600 words. Cut context to what the task needs.
- Steps: at most 7, each a single short action. Split a bigger job into separate prompts and say so in the summary.
- Give the output as a template with blanks to fill, and keep it strict (fixed headings, fixed order).
- One example at most, short.
- No branching logic beyond "if X is missing, do Y".
- Repeat the single most important rule in `<task>`, the only allowed repetition.
- Tools: if it has any, name each tool and exactly when to use it.

### Mid-sized (about 10B to 40B, e.g. Qwen 35B)

- Up to about 1500 words.
- Up to 12 steps; short sub-steps are fine.
- 1 or 2 examples.
- Simple conditions are fine ("if the file is a CSV, ...; if it's JSON, ...").
- For a long job, have it work in stages and check each stage before going on.

### Large (70B and up, and hosted models)

- Length as the job needs. Explain the reasons behind rules: these models generalise from the why.
- Steps can be goals with criteria rather than fixed actions, where judgement is wanted.
- Up to 5 varied examples.

## Context window

Leave room for the inputs and the answer. With an 8k window, the prompt plus its inputs should stay under about 5k tokens (1 token is about 4 characters). If the inputs may be longer, the prompt must say how to handle that: work in chunks, summarise first, or ask for less.

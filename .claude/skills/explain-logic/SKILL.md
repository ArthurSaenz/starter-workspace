---
name: explain-logic
description: This skill should be used when the user wants to understand complex business logic or a lot of code visually, without reading it - an interactive artifact with a clickable life-cycle timeline, runnable cases, states, a decision table or a code map, in plain words and with the real code. Triggers on "explain this logic interactively", "visualize the flow", "make an artifact that shows how X works", "show the life cycle", "map this codebase", "what breaks if I change X", "покажи на пальцях", "поясни інтерактивно", "візуалізуй логіку", "зроби артефакт, як це працює", "карта коду". Not for a text-only explanation or a static diagram.
---

# Explain Logic

Build one interactive artifact that shows how a piece of code works. The reader runs the process instead of reading
about it, and understands it in about three minutes with no context.

## 1. Scope

State in one or two sentences what the page shows, where it starts and where it ends. Then continue. Ask only when the
request fits two different processes. One page = one process, or one map of a system.

## 2. Read the code first

Trace the process from its entry point to its last effect. For each step note: what happens, function, `file:line`, the
data before and after, what can stop it. Find the tests; their cases are the best examples.

The code is the source of truth, not the ticket or the docs. Where they differ, show the code and tell the user.

## 3. Choose the blocks

Take only the blocks that answer the user's question, in this order.

| Block             | Question it answers          | What the reader does                                                                      | Limit             |
| ----------------- | ---------------------------- | ----------------------------------------------------------------------------------------- | ----------------- |
| **In short**      | What is this, and why?       | Reads it, with one everyday comparison                                                    | 3 sentences       |
| **Map**           | What can my change break?    | Clicks a part: what depends on it lights up, directly or through others                   | whole system only |
| **Timeline**      | What happens, in order?      | Clicks the steps, Back / Next; one example travels through all of them                    | 3-7 steps         |
| **Look inside**   | What is it made of?          | Sees a real request, file or row beside what each important field causes                  | 3-6 fields        |
| **Player**        | What if...?                  | Picks a case, presses Run, watches the steps appear one by one, gets a verdict            | 3-6 cases         |
| **States**        | Where can it be?             | Clicks a status: how it gets here, where it can go                                        | over 2 statuses   |
| **Decision**      | Which rule wins?             | Switches the conditions; the first rule that fits lights up, in the order the code checks | 2-6 conditions    |
| **Turn the rule** | Where is the limit?          | Moves a slider over a real threshold, sees the verdict change                             | 0-2               |

- Each timeline step has three layers: **simple** (one or two sentences, no unexplained terms), **example** (the data
  before → after), **code** (3-12 lines copied from the real file, with `file:line`). The code is always visible.
- The first screen is the answer: one sentence and the process drawn as a picture, with the timeline steps as its boxes.
  Draw the mechanism, not names: every arrow has a verb ("writes", "asks again after 10 minutes").
- Selecting a step or running a case lights up its place in the picture and the exact line in the code excerpt.
- Player cases are grouped and coloured by how they end: passed, partly, stopped. At least one stops. The verdict gives
  the reason, the exact status from the code, and the test that covers it, or says that no test was found.
- Before the verdict of a surprising case, the reader may guess it: two or three answers, then Run. One such case at most.
- For a map, collect the links from imports and SQL with a search or a throwaway script, not from memory. Add queues,
  HTTP and events by reading the code. Say on the page that "nothing found" does not prove a change is safe.
- More than 7 steps: show the main path and offer the rest as separate pages.

## 4. Build the artifact

Use the artifact tool of this session: read its guide, then follow its rules for the page and the design. Without such a
tool, write one self-contained HTML file and give its path.

- Keep the content in data arrays drawn by a few small functions, so a step or a case is one more entry.
- Write in the user's language. Keep identifiers, statuses and table names as they are in the code.
- One idea per sentence. One name per thing. If a sentence can go, delete it.
- Name a rule by its consequence, not its form: "What happens to dates missing from the file", not "Full list or delta".
- Colour carries meaning: current, passed, partly, stopped. Never by colour alone.
- Give each step and case a link of its own (`#step-queue`), so a developer can send exactly that place to a colleague.
- Add one "Copy question" button: it copies the current step, its `file:line` and the commit as text to paste into
  Claude Code, so the reader can continue from there.
- Put the commit, the date and the files the page was read from in the footer.
- Never invent a step, number or excerpt. Mark sample data as sample. Never use real customer data or secrets.

## 5. Check and deliver

1. Check every claim against its file: excerpts, line numbers, thresholds, statuses, and each "X calls Y". Correct what
   differs. Cut what no file supports.
2. Open the page in a browser, also at phone width. Click every step, case, status, condition and both sides of every
   threshold. If no browser is available, say that the page was not checked visually.
3. Reply with the link, one sentence on what the page shows, and where the code differs from the docs.

To update an old page, run `git diff --stat <commit in the footer> -- <files in the footer>`, re-read what changed, and
publish to the same artifact.

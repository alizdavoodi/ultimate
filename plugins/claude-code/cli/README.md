# Where this code comes from

A copy of `src/` of [earendil-works/pi-claude-code](https://github.com/earendil-works/pi-claude-code) at
`53f46bb5f05ac97c01f077b5bc7b6bb765ce415f`, MIT (`LICENSE`). It can't be a dependency: a plugin's build refuses its
`import.meta` and the second pi-ai it brings. It keeps its own formatting, so that a diff against the original shows our changes
alone; Biome leaves this folder out, TypeScript checks it.

## Changed because it runs in Pi Roam

- pi-ai comes from Pi Roam, and its Anthropic models from whoever loaded them. No `import.meta`, no parameter properties.
- The command runs in the worker's process group, which Pi Roam ends with the worker, and in an empty folder; the folder with
  its input is one of `../folders.ts`.
- A process that is answering when the plugin is reloaded ends after that answer.
- Models carry no prompt cache lifetime, so that Pi Roam doesn't refresh a cache that lasts an hour anyway.
- `provider.ts` and `index.ts` are left out: the plugin has its own.
- Each reading of the plan's limits is handed on as it comes (`onRateLimit`), without `usageScopes`, ids of the account's own
  limits.

## Changed because it failed in use

Each has a test. All are worth sending to the original.

- No error quotes what the command printed, on either output: it can name the account. Only a real `loggedIn` counts as an
  answer.
- A process that ends before it took its input, or before it is waited for, no longer ends the host or hangs.
- Later tools come with their definition at their place in the history, so a changed tool keeps the prompt cache.
- An answer cut off, also by a command that crashed, is worded so that Pi tries again; one the command itself refused says its
  reason; one paid from usage credits is never tried again, whatever else went wrong with it.
- Stop also works while a big message is still being written to the command.
- A connection that breaks before any answer is tried again.
- An answer that shows nothing (only thinking, blank text or "(no content)") is left out of the history, as the command does
  since 2.1.358 at the latest, and the next turn starts from Pi's history.
- A command whose own history doesn't line up with Pi's no longer ends the conversation. A kept process is replaced once by a
  new one. If that doesn't line up either, the request carries Pi's history alone, and the answer's `claude-code.turn-relay`
  diagnostic says why (`rebuilt`). Images then go as Pi has them.
- A command that already asks while it takes the history is refused; that error says what to do.
- Calls of another provider that share an id between answers get distinct ones.
- A tool named without its prefix is replayed under the name it was offered by; its arguments show while they stream in.
- Never more than four cache marks, also inside tool results.
- A model newer than pi-ai's list has its family's limits, prices and abilities; one that pi-ai dropped has not.
- Reasoning effort is owned by the turn relay rather than `CLAUDE_CODE_EXTRA_BODY` alone: Claude Code injects its own
  `output_config: { effort: "medium" }` on the leading environment system message, which outranks top-level effort. On
  marker-capable routes, top-level effort stays fixed at the model's lowest supported level (preserving the prompt cache
  and warm process across level switches), turn 1 rewrites the leading environment effort before snapshotting, and
  subsequent changes append sparse empty system markers regenerated from each answer's recorded `wireEffort` (so
  existing `medium` histories stay intact and compaction dropping a transition turn keeps surviving answers' effort).
  Pure `tool_result` continuations preserve the active effort until the next user message with new input per Anthropic's
  per-message effort rule, `providerThinkingLevel` reports the measured wire effort, `block_binding` (`drop_block`) +
  `anthropic_input_transformations` diagnostics protect preserved thinking, and `supportsThinkingOff` is persisted from
  discovery so models that forbid `thinking: disabled` no longer offer Off.

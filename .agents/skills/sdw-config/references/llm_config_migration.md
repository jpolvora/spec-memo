# `llmConfig` Migration Note (Spec 00080)

Single per-role `llmConfig` table replaces three scattered legacy knobs.
Legacy knobs remain supported overrides below an explicit `llmConfig` value.

## Before (scattered legacy knobs) → After (one unified table)

Before: each role is tuned in a different section.

- `scoring.judgeModel` (+ `judgeEffort`) drives the Step-5 judge.
- `codeReview.model` (+ `codeReview.effort`) drives the Step-7 reviewer.
- `harness.subagent.defaultModel` (+ `harness.subagent.defaultEffort`) drives
  implementation workers and is shared by test-authoring workers.

After: one `llmConfig` table in `.sdw/config.json` keys every role.
Absent, `null`, or `"current"` inherits the harness model (zero breaking change).

| Legacy knob | `llmConfig` role |
|---|---|
| `scoring.judgeModel` / `scoring.judgeEffort` | `"judge"` (`llmConfig.judge`) |
| `codeReview.model` / `codeReview.effort` (`codeReview` section) | `"reviewer"` (`llmConfig.reviewer`) |
| `harness.subagent.defaultModel` / `harness.subagent.defaultEffort` (`harness.subagent` section) | `"implement"` and `"test"` (`llmConfig.implement`, `llmConfig.test`) |
| (no knob; always `current`) | `"orch"`, `"fixer"`, `"ship"`, `"retro"`, `"refine"` |

Resolution precedence per role: explicit non-`"current"` `llmConfig.<role>` override >
`profiles[activeProfile].<role>` > explicit `"current"` `llmConfig.<role>` >
legacy per-section knob (`scoring.judgeModel`, `codeReview.model`,
`harness.subagent.defaultModel`) > `"current"`.

## Named LLM Profiles (`activeProfile` & `profiles`)

Instead of rewriting every `llmConfig` entry when switching providers, keep
named 9-role presets under top-level `profiles` and pick one with
`activeProfile` (schema default `"default"`):

- **`default`**: all 9 roles set to `"current"` (host-inherited model).
- **`opencode-cheaper`**: `orch` `"current"`, `judge` `opencode-go/subq-savant-1.4`
  (`high`), `refine` `opencode-go/subq-savant-1.4` (`default`), remaining
  6 roles `opencode-go/beam-contributor` (`high`).
- **`opencode-max`**: `orch` `"current"`, `implement` `opencode-go/muse-ember-1.1`
  (`max`), `test` `opencode-go/deepseek-v4.1-flash` (`max`), `judge`
  `opencode-go/deepseek-v4.1-flash` (`high`), `reviewer` `opencode-go/muse-ember-1.1`
  (`high`), `fixer` `opencode-go/deepseek-v4.1-flash` (`high`), `ship`
  `opencode-go/hy4-flash` (`high`), `retro` `opencode-go/beam-contributor`
  (`high`), `refine` `opencode-go/muse-ember-1.1` (`high`).
- **`antigravity`**: `orch` `"current"`, `judge`/`reviewer`
  `gemini-helium-high`, `implement`/`fixer`/`refine` `gemini-helium-medium`,
  `test` `gemini-helium-low`, `ship`/`retro` `gemini-4-hydrogen-low`.

```json
{
  "activeProfile": "antigravity",
  "profiles": {
    "default": { "orch": "current", "implement": "current", "test": "current", "judge": "current", "reviewer": "current", "fixer": "current", "ship": "current", "retro": "current", "refine": "current" },
    "opencode-cheaper": { "...": "9-role OpenCode preset" },
    "opencode-max": { "...": "9-role OpenCode preset" },
    "antigravity": { "...": "9-role Antigravity preset" }
  },
  "llmConfig": { "orch": "current", "implement": "current", "test": "current", "judge": "current", "reviewer": "current", "fixer": "current", "ship": "current", "retro": "current", "refine": "current" }
}
```

- Custom keys under `profiles` accept any valid 9-role object, for example a
  user-defined `opencode-power` profile with no code change; roles the custom
  profile omits fall back to `"current"`. There is no `opencode` builtin:
  `activeProfile: "opencode"` without a consumer-defined `profiles.opencode`
  key fails `sdw-config check` naming the unknown profile, while a
  consumer-defined `profiles.opencode` key remains user data and keeps
  resolving.
- Scaffolded `"current"` entries in `llmConfig` never mask a selected profile;
  set a concrete model in `llmConfig.<role>` to override one role.
- `sdw-config check` validates schema shape for **every** profile, rejects an
  `activeProfile` missing from `profiles`, and checks catalog membership
  (`availableModels`, `--models`, or host CLI) only for the active profile,
  explicit `llmConfig` overrides, and legacy model keys so inactive provider
  presets do not fail under another harness's catalog.
- Changing `activeProfile` or `profiles` in `.sdw/config.json` mid-session
  takes effect on the next `sdw-run` dispatch via `resolveDispatchConfig()`.

## Unavailable-model fallback (`availableModels`)

Harness-native model ids are opaque to SDW, so no adapter can enumerate
them. The fallback producer is an optional operator-supplied inventory:
a top-level `availableModels` array in `.sdw/config.json`.

```json
{
  "llmConfig": { "implement": "my-custom-model" },
  "availableModels": ["my-custom-model", "other-model"]
}
```

When `availableModels` is absent or empty, the resolved model dispatches
literally (today's behavior, zero breaking change). When present and the
resolved model for a role is not listed, dispatch falls back to `"current"`
and logs the role, the requested model, and the fallback source; the run
continues instead of failing. The `"current"` sentinel itself is never
treated as unavailable and is never exported as a concrete model id
(command-mode judge/review commands omit the model variable for it).

## Recipes

Strong implement model with default everything else:

```json
{
  "llmConfig": {
    "implement": "opencode-go/muse-spark-1.3-contributor"
  }
}
```

Cheap judge and reviewer models with a strong implement model:

```json
{
  "llmConfig": {
    "implement": "opencode-go/muse-spark-1.3-contributor",
    "judge": "opencode-go/deepseek-v41-flash",
    "reviewer": "opencode-go/deepseek-v41-flash",
    "test": "current",
    "fixer": "current"
  }
}
```

The first recipe shows the strong implement pattern; the second recipe shows
the cheap judge and reviewer pattern alongside a strong implement model.

## Antigravity (`agy`) Gemini Helium & Hydrogen Profiles

Verified `agy models` Google/Gemini IDs encode effort directly in the model ID
(`-low`, `-medium`, `-high`, `-xhigh`), with no bare `gemini-helium` or
`gemini-4-hydrogen` IDs. Carbon has no `-xhigh` ID, and Orchestrator planner
IDs carry no effort suffix. Validate edits with
`node skills/sdw-config/scripts/sdw_config.cjs check`.

### Profile A: Helium-first frugal (best cost/benefit, all plans)

```json
{
  "harness": {
    "adapter": "auto",
    "subagent": {
      "defaultModel": "gemini-helium-low",
      "defaultEffort": "low"
    }
  },
  "llmConfig": {
    "orch": { "model": "current" },
    "implement": { "model": "gemini-helium-medium" },
    "test": { "model": "gemini-helium-low" },
    "judge": { "model": "gemini-helium-high" },
    "reviewer": { "model": "gemini-helium-high" },
    "fixer": { "model": "gemini-helium-medium" },
    "ship": { "model": "gemini-helium-low" },
    "retro": { "model": "gemini-helium-low" },
    "refine": { "model": "gemini-helium-medium" }
  }
}
```

### Profile B: Escalated gate / Orchestrator (Pro / Ultra / Team / PAYG)

Use Profile A as the base, set `orch` to `{ "model": "gemini-pro-orchestrator-neon" }`
(or `"gemini-pro-orchestrator"` for Carbon planning), and raise `judge` and
`reviewer` to `{ "model": "gemini-helium-xhigh" }`, `{ "model": "gemini-4-neon-high" }`,
or `{ "model": "gemini-4-carbon-high" }` for multi-subsystem specs or after a
Step 5/7 rejection.

### Profile C: Hydrogen fallback

Replace `gemini-helium-<tier>` with `gemini-4-hydrogen-<tier>` (`gemini-4-hydrogen-low`,
`gemini-4-hydrogen-medium`, `gemini-4-hydrogen-high`, `gemini-4-hydrogen-xhigh`)
only on accounts or builds where Helium is unavailable in `agy models`.

### `harness.effortVariants` and `agy models` Validation Caveat

Because verified `agy models` IDs already encode effort in the suffix, omit
redundant `effort` fields on suffixed `llmConfig` entries. If you keep clamping
metadata for explicit overrides, map each suffixed ID to its single matching
level:

```json
{
  "harness": {
    "effortVariants": {
      "gemini-helium-low": ["low"],
      "gemini-helium-medium": ["medium"],
      "gemini-helium-high": ["high"],
      "gemini-helium-xhigh": ["xhigh"],
      "gemini-4-carbon-high": ["high"]
    }
  }
}
```

`sdw-config check` resolves the model catalog in order: `--models <file>`,
then `config.availableModels`, then host CLI (`agy models` before
`opencode models` when the active harness is `antigravity`; `opencode models`
before `agy models` otherwise). If the CLI is missing or fails on a read-only
filesystem, `sdw-config check` degrades cleanly to a skipped-catalog warning.

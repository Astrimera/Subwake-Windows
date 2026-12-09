## Model and reasoning reference

Source: CodeY_Model_Reasoning_Effort_Kimi.xlsx, 2026-11-21 revision. The table gives suggested matchups for the requested task intensity. Compare its IDs with provider_model_id in the current connected routes, then pass the corresponding model_id to spawn_agent or send_to_thread. Weigh the user's preferences and the assignment's complexity. You may choose different models and efforts for different assignments.

A cell marked 排除 means the workbook generally advises against that model at that task intensity. An asterisk marks an optional model that the workbook leaves out of first-round evaluation. Treat both as guidance. Values such as none, enabled, 关, or a token count describe a model/provider setting. Use the values and controls exposed by the current route. If a setting is unavailable, choose a supported setting or model suited to the task. Kimi K2.7 Code is a legacy option for accounts that still expose it.

| Model ID | Light 轻度 | Basic 基础 | Standard 标准 | Deep 深入 | Very high 超高 | Extreme 极致 |
| --- | --- | --- | --- | --- | --- | --- |
| `gpt-6.2-astra` | 排除 | low | medium | high | xhigh | max |
| `gpt-6.2-sol` | low | low | medium | high | xhigh | max |
| `gpt-6-astra` * | 排除 | low | medium | high | xhigh | 排除 |
| `gpt-6.1-terra` | none | low | medium | high | 排除 | 排除 |
| `gpt-6-luna` | none | low | medium | 排除 | 排除 | 排除 |
| `claude-fable-5-2` | 排除 | low | medium | high | xhigh | max |
| `claude-opus-5-5` | low | low | medium | high | xhigh | max |
| `claude-sonnet-5-5` | low | low | medium | high | xhigh | 排除 |
| `claude-haiku-5-5` | low | low | medium | 排除 | 排除 | 排除 |
| `gemini-4-hydrogen` | low | low | medium | high | xhigh | 排除 |
| `gemini-4-neon` | 排除 | low | medium | high | xhigh | xhigh |
| `gemini-4-carbon` * | 排除 | low | medium | high | xhigh | max |
| `gemini-4-argon` | low | low | medium | high | 排除 | 排除 |
| `gemini-3.8-flash` * | low | low | medium | high | 排除 | 排除 |
| `gemini-3.5-flash-lite` | minimal | low | medium | 排除 | 排除 | 排除 |
| `deepseek-flash` | none | low | high | high | high | 排除 |
| `deepseek-v4-pro` | none | low | high | high | high | max |
| `kimi-k3.1-pro` | 排除 | low | high | high | high | max |
| `kimi-k3.1-pro-highspeed` * | 排除 | low | high | high | high | max |
| `kimi-k3` * | 排除 | low | high | high | high | 排除 |
| `kimi-k2.7-code` * | 排除 | enabled | enabled | 排除 | 排除 | 排除 |
| `glm-5.3` | low | low | high | high | high | max |
| `glm-5.3-flash` | low | low | high | high | high | 排除 |
| `glm-5.2` * | none | high | high | high | 排除 | 排除 |
| `qwen4-max` | none | low | high | high | xhigh | xhigh |
| `qwen3.8-flash` | none | low | medium | xhigh | 排除 | 排除 |
| `qwen3.8-omni-flash` * | none | low | medium | xhigh | 排除 | 排除 |
| `qwen3.7-flash` * | 关 | 512 | 2048 | 排除 | 排除 | 排除 |
| `grok-4.7` | low | low | medium | high | xhigh | xhigh |
| `grok-4.3` * | none | low | medium | high | 排除 | 排除 |
| `mistral-large-4-0` | low | low | medium | high | high | 排除 |
| `mistral-small-2603` | none | none | high | 排除 | 排除 | 排除 |
| `MiniMax-M3.1-Flash` | low | low | medium | high | xhigh | 排除 |
| `mimo-v2.6-pro` | none | low | low | low | 排除 | 排除 |
| `mimo-v2.6-pro-ultraspeed` * | none | low | low | low | 排除 | 排除 |
| `mimo-v2.6-flash` | none | low | low | 排除 | 排除 | 排除 |
| `command-a-reasoning-08-2025` * | 关 | 512 | 2048 | 4096 | 排除 | 排除 |
| `step-3.5-flash` | route default | route default | route default | route default | 排除 | 排除 |
| `step-3.7-flash` | route default | route default | route default | route default | 排除 | 排除 |
| `step-5-preview` | low | low | medium | high | high | high |
| `step-5` | low | low | medium | high | xhigh | max |

StepFun routing scores are provisional estimates derived from published benchmark results. Unmeasured dimensions are left blank in the scoring reference. Check the configured route for supported options, especially for the Flash variants. [Step 3.5 Flash](https://static.stepfun.com/blog/step-3.5-flash/), [Step 3.7 Flash](https://www.stepfun.com/step-3.7-flash), [Step 5 Preview](https://www.stepfun.com/step-5-preview), [Step 5](https://www.stepfun.com/step-5).

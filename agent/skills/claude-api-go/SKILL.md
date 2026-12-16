---
name: claude-api-go
description: Claude API / anthropic-sdk-go/v2. 実装は go-expert agent に委譲。
trigger: /claude-api-go
---

# Claude API — Go SDK v2 Patterns

## Setup & API `2026-10-21` Breaking Changes

```go
// go get github.com/anthropics/anthropic-sdk-go/v2 (Go 1.25+, Apache 2.0)
import "github.com/anthropics/anthropic-sdk-go/v2"
client := anthropic.NewClient() // Authorization: Bearer $ANTHROPIC_API_KEY
```

- **v2 SDK**: `anthropic.F(...)` removed — use plain Go values, `anthropic.String`/`Int`/`Bool` for optional scalars, elide constant `Type` fields. `MessageParam` is a union (`OfUser`/`OfAssistant`/`OfSystem`; use `NewUserMessage`/`NewAssistantMessage`/`msg.ToParam()`).
- **Auth & Single Credential**: sends `Authorization: Bearer <key>` (not `X-Api-Key`; update proxies). Never combine `WithAPIKey` + `WithAuthToken` (`NewClient` succeeds, every call fails).
- **Removed (`2026-10-21`)**: sampling params (`temperature`, `top_p`, `top_k`), Text Completions API, partial assistant prefill (HTTP 400).

## Prompt Caching, Adaptive Thinking & Structured Outputs

```go
params := anthropic.MessageNewParams{
    Model: anthropic.ModelClaudeOpus5_5, MaxTokens: 4096,
    CacheControl: anthropic.CacheControlEphemeralParam{TTL: anthropic.CacheControlEphemeralTTLTTL5m}, // auto-cache
    System: []anthropic.TextBlockParam{{
        Text: longPrompt,
        CacheControl: anthropic.CacheControlEphemeralParam{TTL: anthropic.CacheControlEphemeralTTLTTL1h},
    }},
    Thinking: anthropic.ThinkingConfigParamUnion{
        OfAdaptive: &anthropic.ThinkingConfigAdaptiveParam{Display: anthropic.ThinkingConfigAdaptiveDisplaySummarized},
    },
    OutputConfig: anthropic.OutputConfigParam{Effort: anthropic.OutputConfigEffortHigh}, // Low..Max
    Messages: messages,
}
```

- **Caching**: strict prefix `tools` → `system` → `messages`; top-level `CacheControl` auto-advances breakpoint; `MaxTokens: 0` pre-warms cache. Pricing: 5m write **1.25×** (hit refreshes), 1h write **2.0×** (agentic/batch/HITL), read **0.1×** (4.x/5.0) or **0.05×** (Opus 5.5).
- **Min prefix tokens** (below silently skips caching): **512** (5.5, Opus 5), **1,024** (Sonnet 4.6/5, Opus 4.8), **2,048** (Opus 4.7), **4,096** (Opus 4.6, Haiku 4.5).
- **Adaptive Thinking**: avoid `OfEnabled` (`thinking.type=enabled` + `budget_tokens`; warns via `thinking_warn.go`). Simple turns may omit thinking blocks — never index `msg.Content[0]`; switch on `block.AsAny().(type)`.
- **Structured Outputs**: `OutputConfig.Format` (or `BetaJSONOutputFormatParam{Schema: &dst}` with `json`+`jsonschema` tags); check `msg.StopReason` (`refusal`/`max_tokens`) before trusting output.

## Streaming & Strict Tool Loop

```go
stream := client.Messages.NewStreaming(ctx, params)
defer stream.Close()
var message anthropic.Message
for stream.Next() {
    ev := stream.Current()
    if err := message.Accumulate(ev); err != nil { return err }
    if d, ok := ev.AsAny().(anthropic.ContentBlockDeltaEvent); ok {
        switch delta := d.Delta.AsAny().(type) {
        case anthropic.TextDelta: fmt.Print(delta.Text)
        case anthropic.InputJSONDelta: _ = delta.PartialJSON // guard incomplete JSON on max_tokens
        }
    }
}
if err := stream.Err(); err != nil { return fmt.Errorf("stream: %w", err) }
```

- **Strict Tools & Runner**: `[]anthropic.ToolUnionParam{{OfTool: &anthropic.ToolParam{Name: "get_weather", Strict: anthropic.Bool(true), InputSchema: ...}}}` enforces schema compliance; prefer `toolrunner` for multi-turn loops. Manual loops must check `err != nil`, break on `EndTurn`/`Refusal`, append `msg.ToParam()`, and switch `block.AsAny().(type)` for `anthropic.ToolUseBlock`.

## Models & Error Handling

| Tier               | v2 Constants                                           |
| ------------------ | ------------------------------------------------------ |
| Complex / coding   | `ModelClaudeOpus5_5` / `ModelClaudeOpus4_7`            |
| Balanced default   | `ModelClaudeSonnet5_5` / `ModelClaudeSonnet4_6`        |
| Fast / high-volume | `ModelClaudeHaiku5_5` / `ModelClaudeHaiku4_5_20251001` |

```go
if apiErr, ok := errors.AsType[*anthropic.Error](err); ok && (apiErr.StatusCode == 429 || apiErr.StatusCode == 529) {
    // exponential backoff
}
```

## Anti-Patterns

- Pre-v2 `anthropic.F(...)`, `X-Api-Key` proxies, dual credentials, or removed sampling params.
- Indexing `msg.Content[0]`, ignoring `err`/`stream.Err()`/`StopReason`, or skipping `message.Accumulate`.
- Caching under model min thresholds (`512`–`4,096`).

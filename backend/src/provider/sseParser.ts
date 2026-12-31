/**
 * SSE (Server-Sent Events) parser for OpenAI-compatible streaming responses.
 *
 * Reads raw bytes from the upstream provider and emits structured events:
 *   - `delta`  — a text chunk extracted from a `data:` field
 *   - `finish` — the semantic completion reason observed for the generation
 *                (`stop`, `tool_calls`, `length`, `content_filter`, `other`,
 *                `missing`); emitted exactly once per successful stream,
 *                immediately before `done`
 *   - `done`   — the `[DONE]` marker was received; framing termination only,
 *                never a semantic completion on its own
 *   - `error`  — malformed input, a contradictory/malformed `finish_reason`,
 *                or EOF without `[DONE]`
 *
 * The `finish` event is the provider-internal semantic completion signal of
 * contract §6 (`docs/v1.3.0-contract.md`); it is distinct from the wire-level
 * `[DONE]` marker and must not be confused with it.
 *
 * Handles:
 *   - Arbitrary chunk boundaries (an SSE event may span multiple chunks)
 *   - Comment lines (`: ...`) are silently ignored
 *   - Multiple SSE events in a single chunk
 *   - Malformed events (logged, skipped)
 *   - EOF without `[DONE]` → `error` event
 *
 * The parser is intentionally independent of the provider client so it can
 * be unit-tested with synthetic, fragmented, or malformed input.
 */

// ── Event types ──────────────────────────────────────────────────────────────

/** A text delta extracted from a `data:` SSE field. */
export interface SseDelta {
  type: "delta";
  text: string;
}

/**
 * The semantic completion reason for a generation (contract §6).
 *
 * `missing` means the provider sent `[DONE]` without any non-null, non-empty
 * `finish_reason` (the documented compatibility gap; empty strings count as
 * absent); `other` means it sent a string this project does not recognize.
 * Neither is an error: both are unproven completions the caller's policy
 * must handle.
 */
export type ProviderFinishReason =
  | "stop"
  | "tool_calls"
  | "length"
  | "content_filter"
  | "other"
  | "missing";

/**
 * A semantic completion signal, emitted exactly once per successful stream
 * immediately before {@link SseDone} when `[DONE]` arrives.
 *
 * Backward compatibility: this event is purely additive. Consumers that match
 * on known event types and ignore the rest (the route and orchestrator event
 * loops do) are unaffected; `delta`, `tool_calls` and the EOF-without-`[DONE]`
 * error behave exactly as before. The preview policy built on this event is
 * wired in Steps 60–62 — see {@link canCommitRoundPreview}.
 */
export interface SseFinish {
  type: "finish";
  reason: ProviderFinishReason;
}

/** The `[DONE]` marker was received. Stream is complete. */
export interface SseDone {
  type: "done";
}

/**
 * A model tool call accumulated from streamed `delta.tool_calls` fragments.
 *
 * `function.arguments` is the raw concatenated JSON text: the parser never
 * parses it (parsing happens in a later orchestration step). `name` is the
 * concatenated function name; `id` is set once when the provider sends it.
 */
export interface AccumulatedToolCall {
  index: number;
  id?: string;
  type: "function";
  function: { name: string; arguments: string };
}

/**
 * A completed set of model tool calls, emitted when the stream reports
 * `finish_reason: "tool_calls"`. This is distinct from a normal text
 * completion so callers can tell tool requests apart from assistant text.
 */
export interface SseToolCalls {
  type: "tool_calls";
  toolCalls: AccumulatedToolCall[];
}

/** An error encountered during parsing. */
export interface SseError {
  type: "error";
  message: string;
}

/** Union of all events emitted by the parser. */
export type SseEvent = SseDelta | SseFinish | SseDone | SseToolCalls | SseError;

// ── Parsed SSE payload (lenient) ────────────────────────────────────────────

/**
 * Lenient shape of a parsed OpenAI streaming JSON chunk. Only the fields the
 * parser reads are declared; everything else is ignored.
 */
interface ParsedSseData {
  choices?: Array<{
    delta?: {
      content?: unknown;
      tool_calls?: Array<unknown>;
    };
    // finish_reason lives at the choice level in the OpenAI contract (the final
    // delta carries it alongside an empty delta object).
    finish_reason?: unknown;
  }>;
}

// ── Parser configuration ────────────────────────────────────────────────────

export interface SseParserOptions {
  /**
   * Called when the parser encounters a malformed SSE event.
   * Defaults to a no-op. Set to a logger for debugging.
   */
  onWarning?: (message: string) => void;

  /**
   * Optional abort signal to cancel parsing.
   * When aborted, the parser yields an error event and stops.
   */
  signal?: AbortSignal;

  /**
   * Fail closed on unparseable `data:` payloads instead of falling back to
   * raw text (Step 59, contract §6). The orchestrator enables this for
   * tool-attached rounds: a chunk that cannot be classified as content, tool
   * fragments or framing can never be safely committed as text there. The
   * no-tools path keeps the v1.2.0 raw-text compatibility fallback.
   * Defaults to `false`.
   */
  failClosedOnMalformedChunks?: boolean;
}

/**
 * Static error message for a structurally malformed tool call fragment
 * (Step 59, contract §6). It never quotes the provider payload, so no
 * arbitrary provider data or user content can leak through it.
 */
const MALFORMED_TOOL_CALL_FRAGMENT = "Provider sent a malformed tool call fragment.";

// ── Parser class ─────────────────────────────────────────────────────────────

/**
 * Incremental SSE parser that converts a byte stream into structured events.
 *
 * Usage:
 *   const parser = new SseParser();
 *   for await (const event of parser.parse(reader)) {
 *     if (event.type === "delta") console.log(event.text);
 *   }
 */
export class SseParser {
  /** Accumulates bytes across reads until a complete SSE event is available. */
  private buffer = "";

  /**
   * Single streaming {@link TextDecoder} for the whole byte stream. Keeping one
   * instance and decoding each chunk with `{ stream: true }` lets multibyte
   * UTF-8 sequences that straddle read boundaries reassemble correctly;
   * decoding every chunk with a fresh decoder would insert replacement
   * characters at split boundaries and corrupt the accumulated value.
   */
  private readonly decoder = new TextDecoder();

  /**
   * The last non-null, non-empty `finish_reason` observed in this stream, as
   * a raw provider string (contract §6). Empty strings are treated as absent
   * and never recorded. Stays `null` until one arrives; a second, different
   * non-null value is a contradiction and yields a deterministic parser error
   * instead of guessing a completion.
   */
  private lastFinishReason: string | null = null;

  /** Tracks whether [DONE] marker was received (stream completed successfully). */
  private receivedDone = false;

  /**
   * Accumulates tool calls by their `index` as `delta.tool_calls` fragments
   * arrive across chunks. Kept instance-scoped for the lifetime of one stream.
   */
  private readonly toolCalls = new Map<number, AccumulatedToolCall>();

  /**
   * How many classifiable `delta.tool_calls` fragments this stream carried
   * (an object entry with an integer `index`), including fragments that carry
   * no payload or are structurally malformed. The terminal-state check at
   * `[DONE]` uses this count: contract §6 counts any index-keyed entry as a
   * fragment, so stray-fragment detection must not depend on successful
   * accumulation.
   */
  private toolFragmentCount = 0;

  /**
   * Whether a `tool_calls` event was emitted for this stream. A
   * `finish_reason: "tool_calls"` that never produced an emitted call is a
   * contradiction the `[DONE]` check rejects (Step 59).
   */
  private toolCallsEmitted = false;

  private readonly options: Required<SseParserOptions>;

  constructor(options: SseParserOptions = {}) {
    this.options = {
      onWarning: options.onWarning ?? (() => {}),
      signal: options.signal ?? ({} as AbortSignal),
      failClosedOnMalformedChunks: options.failClosedOnMalformedChunks ?? false,
    };
  }

  /**
   * Feed raw bytes into the parser and yield events as they become available.
   *
   * The returned async generator completes when:
   *   - `[DONE]` is received → yields `SseFinish` (the semantic completion
   *     reason) then `SseDone` (framing termination), then closes
   *   - EOF is reached → yields `SseError` (unless `[DONE]` was already seen)
   *   - An unrecoverable parse error occurs (including a malformed or
   *     contradictory `finish_reason`) → yields `SseError`
   *   - Abort signal is triggered → yields `SseError` and stops
   */
  async *parse(
    reader: ReadableStreamDefaultReader<Uint8Array>,
  ): AsyncGenerator<SseEvent, void, undefined> {
    while (true) {
      // Check abort signal before each read
      if (this.options.signal?.aborted) {
        yield {
          type: "error",
          message: "Stream aborted",
        };
        return;
      }

      const { value, done } = await reader.read();

      if (done) {
        // Flush any bytes still buffered in the streaming decoder (a trailing
        // incomplete multibyte sequence at EOF; normally empty for a well-formed
        // stream) before parsing the remaining buffer.
        const trailing = this.decoder.decode();
        if (trailing.length > 0) {
          this.buffer += trailing;
        }

        // Stream ended. If we have buffered data, flush it first.
        if (this.buffer.length > 0) {
          const events = this.flushBuffer();
          for (const event of events) {
            yield event;
            if (event.type === "done" || event.type === "error") {
              return;
            }
          }
        }

        // EOF without [DONE] → error (per project rules)
        if (!this.receivedDone) {
          yield {
            type: "error",
            message: "Stream ended without [DONE]",
          };
        }
        return;
      }

      if (value) {
        // Decode bytes to string and append to buffer. Streaming mode keeps
        // incomplete multibyte sequences buffered internally across reads.
        const text = this.decoder.decode(value, { stream: true });
        this.buffer += text;

        // Parse and yield all complete events from the buffer
        const events = this.flushBuffer();
        for (const event of events) {
          yield event;
          if (event.type === "done" || event.type === "error") {
            return;
          }
        }
      }
    }
  }

  /**
   * Process the buffer and extract all complete SSE events.
   * Any incomplete event at the end is kept in the buffer for the next call.
   */
  private flushBuffer(): SseEvent[] {
    const events: SseEvent[] = [];
    const lines = this.buffer.split("\n");

    // SSE events are separated by double newlines (\n\n)
    // We accumulate lines until we see an empty line, which marks the end of an event
    let currentEventLines: string[] = [];

    for (let i = 0; i < lines.length; i++) {
      // Normalize CRLF incrementally: splitting a CRLF stream on "\n" leaves a
      // trailing "\r" on every line, so a blank line (the event separator)
      // becomes "\r" and never matches `line === ""`, while a `data:` value
      // keeps a trailing "\r" that breaks JSON parsing. Strip it per line so
      // both the separator detection and the data value are correct regardless
      // of whether the provider uses LF or CRLF line endings.
      const line = lines[i].replace(/\r$/, "");

      if (line === "") {
        // Empty line → end of current SSE event
        if (currentEventLines.length > 0) {
          const parsed = this.parseSseEvent(currentEventLines);
          if (parsed) {
            events.push(...parsed);
          }
          currentEventLines = [];
        }
      } else {
        currentEventLines.push(line);
      }
    }

    // If there are remaining lines, they form an incomplete event.
    // Keep them in the buffer for the next read.
    if (currentEventLines.length > 0) {
      this.buffer = currentEventLines.join("\n");
    } else {
      // All events were complete; clear the buffer
      this.buffer = "";
    }

    return events;
  }

  /**
   * Parse a single SSE event from its constituent lines.
   * Returns null if the event is malformed or should be ignored. A `[DONE]`
   * marker parses to the pair `[finish, done]`: the semantic completion
   * reason first, then the framing termination.
   */
  private parseSseEvent(lines: string[]): SseEvent[] | null {
    let data = "";

    for (const line of lines) {
      // Comment line — ignore
      if (line.startsWith(":")) {
        continue;
      }

      // Parse field: value
      const colonIndex = line.indexOf(":");
      if (colonIndex === -1) {
        this.options.onWarning(`Malformed SSE line (no colon): "${line}"`);
        continue;
      }

      const field = line.substring(0, colonIndex).trim();
      const value = line.substring(colonIndex + 1).trimStart();

      switch (field) {
        case "data":
          data += value;
          break;
        case "event":
        case "id":
          // We don't use event IDs or custom event types, but we parse them to be spec-compliant
          break;
        default:
          // Unknown field — ignore per spec
          break;
      }
    }

    // Handle [DONE] marker: framing termination only (contract §6). The
    // semantic completion reason is emitted first, exactly once per
    // successful stream, so `done` can never be mistaken for a completion by
    // itself. Because both events are produced from this one frame, `finish`
    // always precedes `done` by construction — `[DONE]` can never occur
    // before a semantic finish.
    if (data === "[DONE]") {
      this.receivedDone = true;
      // Terminal-state classification (Step 59, contract §6): a round is a
      // clean completion only when its tool fragments and finish reason agree.
      // A `tool_calls` finish that never produced an emitted call, or stray
      // fragments on any other finish (or none at all), are deterministic wire
      // violations — the parser reports a stable error instead of letting the
      // round end as ordinary text. Both messages are static: no provider
      // payload or user content ever reaches them.
      if (this.lastFinishReason === "tool_calls") {
        if (!this.toolCallsEmitted) {
          return [
            {
              type: "error",
              message: "Provider reported a tool_calls finish with no complete tool call.",
            },
          ];
        }
      } else if (this.toolFragmentCount > 0) {
        return [
          {
            type: "error",
            message: "Provider sent tool call fragments without a tool_calls finish reason.",
          },
        ];
      }
      return [
        {
          type: "finish",
          reason: this.lastFinishReason === null
            ? "missing"
            : mapFinishReason(this.lastFinishReason),
        },
        { type: "done" },
      ];
    }

    // If we have data, try to extract text delta or tool calls
    if (data.length > 0) {
      let parsed: ParsedSseData;
      try {
        parsed = JSON.parse(data) as ParsedSseData;
      } catch {
        // Not valid JSON. The no-tools path keeps the v1.2.0 compatibility
        // fallback and treats the raw data as delta text; a tool-attached
        // round fails closed instead (Step 59, contract §6): an unclassifiable
        // chunk can never be safely committed as text there.
        if (this.options.failClosedOnMalformedChunks) {
          return [{ type: "error", message: "Provider sent a malformed streaming chunk." }];
        }
        // Raw text streams cannot carry tool calls or a finish_reason, so no
        // accumulation happens here.
        return [{ type: "delta", text: data }];
      }

      const choices = Array.isArray(parsed.choices) ? parsed.choices : [];

      // Accumulate streamed tool calls by index before deciding the event.
      let toolCallsFinishReason = false;
      for (const choice of choices) {
        // Validate `finish_reason` before anything else in this frame
        // (contract §6): a wrong-typed value or a second, different non-null
        // value in the same completion is a wire violation — signal a
        // deterministic parser error instead of guessing success. Repeating
        // the same value is not contradictory and is allowed. Empty strings
        // are treated as absent and never recorded: some compatible servers
        // (Ollama before ollama#4368, SGLang) send "" on non-final chunks to
        // mean "not finished", and the non-streaming client normalizes the
        // value the same way (`choice.finish_reason || null`).
        const rawFinishReason = choice?.finish_reason;
        if (
          rawFinishReason !== undefined &&
          rawFinishReason !== null &&
          rawFinishReason !== ""
        ) {
          if (typeof rawFinishReason !== "string") {
            return [
              { type: "error", message: "Provider sent a malformed finish_reason type." },
            ];
          }
          if (this.lastFinishReason !== null && this.lastFinishReason !== rawFinishReason) {
            return [
              {
                type: "error",
                message: "Provider sent conflicting finish_reason values in one completion.",
              },
            ];
          }
          this.lastFinishReason = rawFinishReason;
        }

        const delta = choice?.delta;
        const toolCallFragments = Array.isArray(delta?.tool_calls)
          ? delta.tool_calls
          : [];
        for (const fragment of toolCallFragments) {
          // A structurally malformed fragment on a placed index is a wire
          // malformation, not ignorable noise (Step 59): fail closed with a
          // deterministic error instead of committing the chunk.
          const fragmentError = this.accumulateToolCall(fragment);
          if (fragmentError !== null) {
            return [{ type: "error", message: fragmentError }];
          }
        }
        if (choice?.finish_reason === "tool_calls") {
          toolCallsFinishReason = true;
        }
      }

      // Existing normal-text path (choices[0].delta.content). Content is a
      // string in the OpenAI contract; non-string values are ignored. Read it
      // before the tool emission below so a payload carrying both `content`
      // and `tool_calls` keeps its text event order (Step 59).
      const content = choices[0]?.delta?.content;

      // A tool_calls finish reason is a completed tool request, not a normal
      // text completion. Emit it distinctly and reset accumulation so a stray
      // repeated finish reason cannot re-emit an empty result. When the same
      // payload also carries text, the text delta keeps its order ahead of
      // the tool_calls event.
      if (toolCallsFinishReason && this.toolCalls.size > 0) {
        const toolCalls = Array.from(this.toolCalls.values()).sort((a, b) =>
          a.index - b.index,
        );
        this.toolCalls.clear();
        this.toolCallsEmitted = true;
        const events: SseEvent[] = [];
        if (typeof content === "string") {
          events.push({ type: "delta", text: content });
        }
        events.push({ type: "tool_calls", toolCalls });
        return events;
      }

      if (typeof content === "string") {
        return [{ type: "delta", text: content }];
      }

      // If JSON parsing succeeded but neither content nor tool calls were
      // found, ignore the event (e.g., role or finish_reason deltas).
      return null;
    }

    // No data — event without content, ignore
    return null;
  }

  /**
   * Accumulate a single `delta.tool_calls` fragment into the per-index
   * accumulator. `name` and `arguments` are concatenated (they may be split
   * across chunks); `id` is set once when first seen.
   *
   * Two failure classes (Step 59, contract §6):
   *   - Unclassifiable noise — non-object entries, or objects without an
   *     integer `index` — is ignored, as locked by existing compatibility
   *     tests: some providers emit such entries next to valid ones.
   *   - A structural violation on a placed fragment (non-string `id`, a
   *     `type` other than "function", a null or non-object `function`,
   *     non-string `function.name` / `function.arguments`) is a wire
   *     malformation: the method returns a static error message so the caller
   *     can fail closed instead of committing a malformed chunk.
   *
   * Error messages never quote provider payload or user content.
   */
  private accumulateToolCall(fragment: unknown): string | null {
    // A `delta.tool_calls` array may carry invalid entries (null, strings,
    // numbers, arrays, ...). Accessing a property on null throws, and any
    // primitive is an invalid fragment, so ignore everything that is not a
    // non-null object before the structured checks below.
    if (fragment === null || typeof fragment !== "object") {
      return null;
    }

    const entry = fragment as {
      index?: unknown;
      id?: unknown;
      type?: unknown;
      function?: { name?: unknown; arguments?: unknown } | null;
    };

    if (typeof entry.index !== "number" || !Number.isInteger(entry.index)) {
      return null;
    }

    // A placed fragment counts toward the terminal-state check even when it
    // carries no payload or is structurally malformed: contract §6 counts any
    // index-keyed `delta.tool_calls` entry as a fragment.
    this.toolFragmentCount += 1;

    // Structural violations on a placed fragment are deterministic wire
    // malformations, not ignorable noise (Step 59).
    if (entry.id !== undefined && typeof entry.id !== "string") {
      return MALFORMED_TOOL_CALL_FRAGMENT;
    }
    if (entry.type !== undefined && entry.type !== "function") {
      return MALFORMED_TOOL_CALL_FRAGMENT;
    }
    if (entry.function !== undefined) {
      if (entry.function === null || typeof entry.function !== "object") {
        return MALFORMED_TOOL_CALL_FRAGMENT;
      }
      if (entry.function.name !== undefined && typeof entry.function.name !== "string") {
        return MALFORMED_TOOL_CALL_FRAGMENT;
      }
      if (
        entry.function.arguments !== undefined &&
        typeof entry.function.arguments !== "string"
      ) {
        return MALFORMED_TOOL_CALL_FRAGMENT;
      }
    }

    // A fragment without any meaningful field (function/id/type) is ignored
    // rather than creating an empty accumulator that would emit a garbage tool
    // call when the finish reason arrives.
    const hasMeaningfulData =
      entry.function != null || entry.id != null || entry.type != null;
    if (!hasMeaningfulData) {
      return null;
    }

    let call = this.toolCalls.get(entry.index);
    if (!call) {
      call = { index: entry.index, type: "function", function: { name: "", arguments: "" } };
      this.toolCalls.set(entry.index, call);
    }

    if (typeof entry.id === "string" && entry.id.length > 0 && call.id === undefined) {
      call.id = entry.id;
    }

    const fn = entry.function;
    if (!fn) {
      return null;
    }

    if (typeof fn.name === "string" && fn.name.length > 0) {
      call.function.name += fn.name;
    }
    if (typeof fn.arguments === "string") {
      call.function.arguments += fn.arguments;
    }
    return null;
  }
}

// ── Round completion policy (contract §6) ────────────────────────────────────

/** The round facts the commit policy reasons about (contract §6). */
export interface RoundCompletionPolicyInput {
  /** Semantic finish reason observed for the round ("missing" when absent). */
  finishReason: ProviderFinishReason;
  /** Whether the transport `[DONE]` marker was received for the round. */
  doneReceived: boolean;
  /** Whether the round carried any tool-call fragment (id, function name,
   *  function arguments, or an index-keyed `delta.tool_calls` entry). */
  toolFragmentsObserved: boolean;
  /** Whether tools were structurally attached to the round (an orchestrated
   *  tool round), versus a no-tools pass-through or forced final round. */
  toolsAttachedToRound: boolean;
}

/**
 * Whether a round's preview may be committed as a final answer
 * (contract §6). A preview commits only with a clean `stop` completion and
 * `[DONE]`, or under the strictly documented missing-finish compatibility
 * exception — and never with tool fragments in the round.
 *
 * The documented exception additionally requires that the text be ordinary
 * assistant text without harness-owned boundary markers; that is a property
 * of the preview text itself, enforced by the preview pipeline (Steps
 * 60–62), not by this predicate.
 *
 * This is the explicit policy the caller/stream-adapter layers apply; the
 * parser itself only reports facts (the `finish` event and deterministic
 * errors) and never decides to commit anything.
 */
export function canCommitRoundPreview(input: RoundCompletionPolicyInput): boolean {
  // Exception condition 1: transport EOF without [DONE] is never a completion.
  if (!input.doneReceived) {
    return false;
  }
  // Exception condition 2 / contract §6 rows 2–4: any tool fragment forbids
  // committing, whatever the reason says.
  if (input.toolFragmentsObserved) {
    return false;
  }
  // Clean stop completion (contract §6 row 1): commit on both the tool-enabled
  // and the no-tools path.
  if (input.finishReason === "stop") {
    return true;
  }
  // Documented [DONE]-without-finish_reason exception: accepted only for a
  // round where a tool call was structurally impossible (condition 4).
  if (input.finishReason === "missing") {
    return !input.toolsAttachedToRound;
  }
  // tool_calls / length / content_filter / other: unproven or contradictory
  // completions — must not commit.
  return false;
}

// ── Convenience function ────────────────────────────────────────────────────

/**
 * Map a raw provider `finish_reason` string onto the project's semantic
 * vocabulary. Recognized values map one-to-one; any other string becomes
 * "other" (an unproven completion, contract §6) — never an error, never a
 * guess.
 */
function mapFinishReason(raw: string): ProviderFinishReason {
  switch (raw) {
    case "stop":
      return "stop";
    case "tool_calls":
      return "tool_calls";
    case "length":
      return "length";
    case "content_filter":
      return "content_filter";
    default:
      return "other";
  }
}

/**
 * Parse an entire stream at once, returning all events in order.
 * Useful for testing and non-streaming contexts.
 */
export async function parseSseStream(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  options: SseParserOptions = {},
): Promise<SseEvent[]> {
  const parser = new SseParser(options);
  const events: SseEvent[] = [];
  for await (const event of parser.parse(reader)) {
    events.push(event);
    if (event.type === "error") {
      break;
    }
  }
  return events;
}

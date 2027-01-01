import { describe, it, expect } from "vitest";
import type { SseEvent } from "../sseParser.js";
import { SseParser } from "../sseParser.js";

// ── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Build one SSE event frame for a chat completion delta. `finishReason`
 * defaults to null (an ongoing chunk) and is used to signal the end of a
 * tool-call sequence with the string "tool_calls".
 */
function toolFrame(delta: unknown, finishReason: string | null = null): string {
  return `data: ${JSON.stringify({
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  })}\n\n`;
}

function createReader(text: string): ReadableStreamDefaultReader<Uint8Array> {
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });
  return stream.getReader();
}

/**
 * A reader that stays open until `end()` is called, so the byte-split test can
 * feed chunks incrementally.
 */
function createControllableReader() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream({
    start(c) {
      controller = c;
    },
  });
  return {
    reader: stream.getReader(),
    push(text: string): void {
      controller.enqueue(new TextEncoder().encode(text));
    },
    pushBytes(bytes: Uint8Array): void {
      controller.enqueue(bytes);
    },
    end(): void {
      controller.close();
    },
  };
}

/** Collect events from a parser until a terminal (done/error) event is emitted. */
async function collectWith(
  parser: SseParser,
  reader: ReadableStreamDefaultReader<Uint8Array>,
): Promise<SseEvent[]> {
  const events: SseEvent[] = [];
  for await (const event of parser.parse(reader)) {
    events.push(event);
    if (event.type === "done" || event.type === "error") {
      break;
    }
  }
  return events;
}

/** Collect events with a default (lenient, no-tools) parser. */
async function collect(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<SseEvent[]> {
  return collectWith(new SseParser(), reader);
}

// ── Tool call accumulation ───────────────────────────────────────────────────

describe("SseParser tool calls", () => {
  it("accumulates a complete tool call from a single frame", async () => {
    const reader = createReader(
      toolFrame({
        tool_calls: [
          {
            index: 0,
            id: "call_123",
            type: "function",
            function: { name: "web_search", arguments: '{"query":"hello"}' },
          },
        ],
      }, "tool_calls") + toolFrame({}) + "data: [DONE]\n\n",
    );

    const events = await collect(reader);
    const toolEvent = events.find((e) => e.type === "tool_calls");
    expect(toolEvent).toBeDefined();
    if (toolEvent?.type !== "tool_calls") {
      throw new Error("expected tool_calls event");
    }
    expect(toolEvent.toolCalls).toEqual([
      {
        index: 0,
        id: "call_123",
        type: "function",
        function: { name: "web_search", arguments: '{"query":"hello"}' },
      },
    ]);
    // finish_reason tool_calls still ends the stream with a normal done.
    expect(events[events.length - 1]).toEqual({ type: "done" });
  });

  it("does not JSON.parse arguments: the raw JSON text is preserved", async () => {
    // The argument JSON is streamed in fragments across separate tool_call
    // deltas. The parser must concatenate the raw text verbatim (no parsing).
    const argFragment1 = '{"qu';
    const argFragment2 = 'ery":"x" }';
    const reader = createReader(
      toolFrame({
        tool_calls: [
          {
            index: 0,
            id: "call_1",
            type: "function",
            function: { name: "web_search", arguments: argFragment1 },
          },
        ],
      }) +
        toolFrame({ tool_calls: [{ index: 0, function: { arguments: argFragment2 } }] }) +
        toolFrame({ tool_calls: [{ index: 0, function: { arguments: "" } }] }) +
        toolFrame({ finish_reason: "tool_calls" }, "tool_calls") +
        "data: [DONE]\n\n",
    );

    const events = await collect(reader);
    const toolEvent = events.find((e) => e.type === "tool_calls");
    expect(toolEvent?.type === "tool_calls").toBe(true);
    if (toolEvent?.type !== "tool_calls") {
      throw new Error("expected tool_calls event");
    }
    // Arguments arrive as several fragments and are concatenated verbatim.
    expect(toolEvent.toolCalls[0].function.arguments).toBe(argFragment1 + argFragment2);
  });

  it("accumulates a split function name across frames", async () => {
    const reader = createReader(
      toolFrame({ tool_calls: [{ index: 0, id: "c1", function: { name: "web", arguments: "" } }] }) +
        toolFrame({ tool_calls: [{ index: 0, function: { name: "_search", arguments: "" } }] }) +
        toolFrame({ finish_reason: "tool_calls" }, "tool_calls") +
        "data: [DONE]\n\n",
    );

    const events = await collect(reader);
    const toolEvent = events.find((e) => e.type === "tool_calls");
    expect(toolEvent?.type === "tool_calls").toBe(true);
    if (toolEvent?.type !== "tool_calls") {
      throw new Error("expected tool_calls event");
    }
    expect(toolEvent.toolCalls[0].function.name).toBe("web_search");
  });

  it("keeps multibyte UTF-8 intact when a read splits a character mid-sequence", async () => {
    // A function name and arguments containing multibyte characters (\u00f1 = 2
    // bytes, \U0001F600 = 4 bytes). A fresh decoder per read would insert
    // replacement characters at every split boundary; a single streaming
    // decoder reassembles them. The 1-byte pushes guarantee every multibyte
    // sequence straddles at least one read boundary.
    const frame = toolFrame(
      {
        tool_calls: [
          {
            index: 0,
            id: "call_\u00f1",
            type: "function",
            function: { name: "re_\U0001F600_cher", arguments: '{"q":"caf\u00e9"}' },
          },
        ],
      },
      "tool_calls",
    );
    const bytes = new TextEncoder().encode(frame);

    const control = createControllableReader();
    const parser = new SseParser();
    const iter = parser.parse(control.reader);
    const events: SseEvent[] = [];

    for (let i = 0; i < bytes.length; i += 1) {
      control.pushBytes(bytes.slice(i, i + 1));
    }
    control.pushBytes(new TextEncoder().encode("data: [DONE]\n\n"));
    control.end();

    for await (const event of iter) {
      events.push(event);
      if (event.type === "done" || event.type === "error") break;
    }

    const toolEvent = events.find((e) => e.type === "tool_calls");
    expect(toolEvent?.type === "tool_calls").toBe(true);
    if (toolEvent?.type !== "tool_calls") {
      throw new Error("expected tool_calls event");
    }
    // Reassembled verbatim: no replacement characters, valid argument JSON.
    expect(toolEvent.toolCalls[0].function.name).toBe("re_\U0001F600_cher");
    expect(toolEvent.toolCalls[0].function.arguments).toBe('{"q":"caf\u00e9"}');
  });

  it("accumulates multiple tool calls by index", async () => {
    const reader = createReader(
      toolFrame({
        tool_calls: [
          { index: 0, id: "a", function: { name: "web_search", arguments: '{"q":"1"}' } },
          { index: 1, id: "b", function: { name: "calc", arguments: '{"q":"2"}' } },
        ],
      }) +
        toolFrame({ finish_reason: "tool_calls" }, "tool_calls") +
        "data: [DONE]\n\n",
    );

    const events = await collect(reader);
    const toolEvent = events.find((e) => e.type === "tool_calls");
    expect(toolEvent?.type === "tool_calls").toBe(true);
    if (toolEvent?.type !== "tool_calls") {
      throw new Error("expected tool_calls event");
    }
    expect(toolEvent.toolCalls.map((t) => t.index)).toEqual([0, 1]);
    expect(toolEvent.toolCalls[1].function.name).toBe("calc");
  });

  it("emits the tool_calls result only when finish_reason tool_calls arrives", async () => {
    // The tool call delta arrives in an earlier frame; the finish reason in a
    // later one. No tool_calls event should be produced until the finish reason.
    const reader = createReader(
      toolFrame({ tool_calls: [{ index: 0, id: "c", function: { name: "web_search", arguments: "" } }] }) +
        toolFrame({ finish_reason: "tool_calls" }, "tool_calls") +
        "data: [DONE]\n\n",
    );

    const events = await collect(reader);
    expect(events.filter((e) => e.type === "tool_calls")).toHaveLength(1);
    expect(events[events.length - 1]).toEqual({ type: "done" });
  });

  it("ignores malformed tool_calls fragments and reports the empty tool_calls finish as an error", async () => {
    const reader = createReader(
      toolFrame({
        tool_calls: [
          { function: { name: "web_search", arguments: "" } }, // no index
          { index: "not-a-number" }, // index not a number
        ],
      }) +
        toolFrame({ finish_reason: "tool_calls" }, "tool_calls") +
        "data: [DONE]\n\n",
    );

    const events = await collect(reader);
    // The unclassifiable fragments are still ignored (no accumulation, no
    // crash), but the round no longer ends as a success: a tool_calls finish
    // that produced no complete tool call is a contract §6 contradiction and
    // surfaces as a deterministic error (Step 59).
    expect(events.find((e) => e.type === "tool_calls")).toBeUndefined();
    expect(events).toEqual([
      { type: "error", message: "Provider reported a tool_calls finish with no complete tool call." },
    ]);
  });

  it("ignores null and primitive tool_calls fragments without throwing", async () => {
    // A provider may emit invalid entries (null, string, number, array) alongside
    // a valid object. The parser must skip every non-object fragment instead of
    // throwing on `null.index`, and still accumulate the one valid call.
    const reader = createReader(
      toolFrame({
        tool_calls: [
          null,
          "x",
          5,
          ["a"],
          { index: 0, function: { name: "web_search", arguments: "" } },
        ],
      }) +
        toolFrame({ finish_reason: "tool_calls" }, "tool_calls") +
        "data: [DONE]\n\n",
    );

    const events = await collect(reader);
    const toolEvent = events.find((e) => e.type === "tool_calls");
    expect(toolEvent?.type === "tool_calls").toBe(true);
    if (toolEvent?.type !== "tool_calls") {
      throw new Error("expected tool_calls event");
    }
    expect(toolEvent.toolCalls).toEqual([
      { index: 0, type: "function", function: { name: "web_search", arguments: "" } },
    ]);
    expect(events[events.length - 1]).toEqual({ type: "done" });
  });

  it("reports an error when finish_reason tool_calls arrives with nothing accumulated", async () => {
    const reader = createReader(
      toolFrame({ finish_reason: "tool_calls" }, "tool_calls") + "data: [DONE]\n\n",
    );
    const events = await collect(reader);
    // No fragments and no emitted call: contract §6 row 3 forbids treating
    // this contradictory finish as an ordinary completion (Step 59).
    expect(events.find((e) => e.type === "tool_calls")).toBeUndefined();
    expect(events).toEqual([
      { type: "error", message: "Provider reported a tool_calls finish with no complete tool call." },
    ]);
  });

  it("regression: a normal text stream still yields only deltas and done", async () => {
    const reader = createReader(
      toolFrame({ content: "Hel" }) +
        toolFrame({ content: "lo" }) +
        toolFrame({ finish_reason: "stop" }, "stop") +
        "data: [DONE]\n\n",
    );

    const events = await collect(reader);
    const deltas = events.filter((e) => e.type === "delta");
    expect(deltas.map((e) => (e.type === "delta" ? e.text : ""))).toEqual(["Hel", "lo"]);
    expect(events[events.length - 1]).toEqual({ type: "done" });
    expect(events.find((e) => e.type === "tool_calls")).toBeUndefined();
  });

  it("regression: aborting yields an error event and stops", async () => {
    const control = createControllableReader();
    const controller = new AbortController();
    const parser = new SseParser({ signal: controller.signal });
    const iter = parser.parse(control.reader);

    controller.abort();

    const events: SseEvent[] = [];
    for await (const event of iter) {
      events.push(event);
      if (event.type === "error") break;
    }
    expect(events[0]).toEqual({ type: "error", message: "Stream aborted" });
  });
});

// ── Chunk integrity with tools (Step 59, contract §6) ───────────────────────

describe("SseParser tool chunk integrity (Step 59)", () => {
  it("recognizes content and tool_calls fragments in the same payload", async () => {
    // One chunk carries both `delta.content` and `delta.tool_calls` with the
    // tool finish. The text keeps its event order ahead of the tool_calls
    // event instead of being dropped by the emission path.
    const reader = createReader(
      toolFrame({
        content: "Working on it.",
        tool_calls: [
          { index: 0, id: "c1", type: "function", function: { name: "calculator", arguments: '{"expression":"2+2"}' } },
        ],
      }, "tool_calls") +
        "data: [DONE]\n\n",
    );

    const events = await collect(reader);
    expect(events).toEqual([
      { type: "delta", text: "Working on it." },
      {
        type: "tool_calls",
        toolCalls: [
          { index: 0, id: "c1", type: "function", function: { name: "calculator", arguments: '{"expression":"2+2"}' } },
        ],
      },
      { type: "finish", reason: "tool_calls" },
      { type: "done" },
    ]);
  });

  it("accumulates fragments that arrive before the text", async () => {
    // Fragments precede the content frame; the tool call still assembles
    // correctly and the text delta keeps its natural position.
    const reader = createReader(
      toolFrame({ tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "calculator", arguments: '{"expression"' } }] }) +
        toolFrame({ content: "Let me calculate that." }) +
        toolFrame({ tool_calls: [{ index: 0, function: { arguments: ':"2+2"}' } }] }) +
        toolFrame({ finish_reason: "tool_calls" }, "tool_calls") +
        "data: [DONE]\n\n",
    );

    const events = await collect(reader);
    expect(events.map((e) => e.type)).toEqual(["delta", "tool_calls", "finish", "done"]);
    expect(events[0]).toEqual({ type: "delta", text: "Let me calculate that." });
    if (events[1]?.type !== "tool_calls") {
      throw new Error("expected tool_calls event");
    }
    expect(events[1].toolCalls[0].function).toEqual({ name: "calculator", arguments: '{"expression":"2+2"}' });
  });

  it("errors on a structurally malformed tool call fragment", async () => {
    // Placed fragments (object + integer index) with structural violations are
    // wire malformations, not ignorable noise (Step 59). The error message is
    // static and never quotes the malformed payload.
    const malformedFragments: unknown[] = [
      { index: 0, function: null },
      { index: 0, function: "calculator" },
      { index: 0, function: { name: 42 } },
      { index: 0, function: { arguments: 42 } },
      { index: 0, id: 42 },
      { index: 0, type: "bar" },
    ];

    for (const fragment of malformedFragments) {
      const reader = createReader(
        toolFrame({ tool_calls: [fragment] }) + "data: [DONE]\n\n",
      );
      const events = await collect(reader);
      expect(events, JSON.stringify(fragment)).toEqual([
        { type: "error", message: "Provider sent a malformed tool call fragment." },
      ]);
    }
  });

  it("errors when stray fragments end a round without a tool_calls finish reason", async () => {
    // A fragment with no finish reason at all: contract §6 row 2 — the round
    // must not end as an ordinary completion. The incomplete call is never
    // emitted, so it can never reach execution.
    const reader = createReader(
      toolFrame({ tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "calculator", arguments: "{}" } }] }) +
        "data: [DONE]\n\n",
    );

    const events = await collect(reader);
    expect(events).toEqual([
      { type: "error", message: "Provider sent tool call fragments without a tool_calls finish reason." },
    ]);
  });

  it("fails closed on malformed JSON when tools are advertised, and keeps the raw-text fallback otherwise", async () => {
    // Contract §6: an unclassifiable chunk can never be safely committed as
    // text on a tool-attached round. The no-tools path keeps the v1.2.0
    // compatibility fallback (raw data as delta text).
    const corrupted = 'data: {"choices": [oops\n\n' + "data: [DONE]\n\n";

    const strictEvents = await collectWith(
      new SseParser({ failClosedOnMalformedChunks: true }),
      createReader(corrupted),
    );
    expect(strictEvents).toEqual([
      { type: "error", message: "Provider sent a malformed streaming chunk." },
    ]);

    const lenientEvents = await collect(createReader(corrupted));
    expect(lenientEvents).toEqual([
      { type: "delta", text: '{"choices": [oops' },
      { type: "finish", reason: "missing" },
      { type: "done" },
    ]);
  });

  it("keeps a mixed content/tool round identical across byte splits and CRLF endings", async () => {
    // Multibyte characters in both the fragment payload and the text, sliced
    // at 5-byte boundaries, and the same bytes with CRLF line endings, must
    // parse to exactly the events of the single-shot LF parse.
    const text =
      toolFrame({ tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "calc_\u2713", arguments: '{"q":"caf\u00e9"}' } }] }) +
      toolFrame({ content: "Working \u2713" }) +
      toolFrame({ finish_reason: "tool_calls" }, "tool_calls") +
      "data: [DONE]\n\n";

    const single = await collect(createReader(text));
    expect(single.map((e) => e.type)).toEqual(["delta", "tool_calls", "finish", "done"]);

    const bytes = new TextEncoder().encode(text);
    const control = createControllableReader();
    const iter = new SseParser().parse(control.reader);
    const slicedEvents: SseEvent[] = [];
    for (let i = 0; i < bytes.length; i += 5) {
      control.pushBytes(bytes.slice(i, i + 5));
    }
    control.end();
    for await (const event of iter) {
      slicedEvents.push(event);
      if (event.type === "done" || event.type === "error") break;
    }

    const crlfEvents = await collect(createReader(text.replaceAll("\n\n", "\r\n\r\n")));

    expect(slicedEvents).toEqual(single);
    expect(crlfEvents).toEqual(single);
  });
});

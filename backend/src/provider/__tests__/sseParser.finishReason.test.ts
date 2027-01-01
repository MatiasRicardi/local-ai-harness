/**
 * Semantic finish-reason events and the round commit policy (Phase 4, Step 58).
 *
 * Locks the behavior `docs/v1.3.0-contract.md` §6 requires of the provider
 * layer: a typed `finish` event carrying the semantic completion reason,
 * emitted exactly once per successful stream immediately before `done`;
 * deterministic parser errors for contradictory or malformed `finish_reason`
 * values; never a semantic completion inferred from a bare transport EOF; and
 * the pure commit predicate callers apply to previews.
 *
 * Everything here is driven by the hermetic fake-provider fixtures — no
 * network, no clock, deterministic bytes.
 */

import { describe, it, expect } from "vitest";
import {
  canCommitRoundPreview,
  parseSseStream,
  type ProviderFinishReason,
  type RoundCompletionPolicyInput,
} from "../sseParser.js";
import {
  answerRound,
  collectEvents,
  contentFrame,
  contentFrameOmittingFinishReason,
  doneFrame,
  finishFrame,
  framesToText,
  malformedFinishReasonFrame,
  parseRound,
  readerFromChunks,
  readerFromText,
  splitBytes,
  toolCallFrame,
  toolRequestRound,
} from "./fixtures/fakeProviderStream.js";

const CONFLICT_ERROR = "Provider sent conflicting finish_reason values in one completion.";
const MALFORMED_ERROR = "Provider sent a malformed finish_reason type.";

// ── Reason mapping (contract §6) ─────────────────────────────────────────────

describe("finish event — reason mapping", () => {
  const cases: Array<[string | null, ProviderFinishReason]> = [
    ["stop", "stop"],
    ["tool_calls", "tool_calls"],
    ["length", "length"],
    ["content_filter", "content_filter"],
    ["some_server_specific_stop", "other"],
    ["", "missing"],
    [null, "missing"],
  ];

  for (const [wireReason, expected] of cases) {
    it(`maps finish_reason ${JSON.stringify(wireReason)} to "${expected}"`, async () => {
      const text = "An answer.";
      // A `tool_calls` finish with no accumulated fragments is a contract §6
      // contradiction (Step 59), so the mapping stream for that reason carries
      // a complete tool call alongside the text.
      const frames =
        wireReason === null
          ? [contentFrame(text), doneFrame()]
          : wireReason === "tool_calls"
            ? [
                toolCallFrame({ index: 0, id: "c1", type: "function", function: { name: "calculator", arguments: "{}" } }),
                contentFrame(text, wireReason),
                doneFrame(),
              ]
            : [contentFrame(text, wireReason), doneFrame()];
      const events = await collectEvents(readerFromText(framesToText(frames)));

      const finishEvents = events.filter((event) => event.type === "finish");
      expect(finishEvents).toHaveLength(1);
      expect(finishEvents[0]).toEqual({ type: "finish", reason: expected });
      // The semantic event precedes the framing event, exactly once each.
      expect(events[events.length - 1]).toEqual({ type: "done" });
    });
  }

  it("types an omitted finish_reason property the same as an explicit null", async () => {
    // The property-absent wire shape comes from the fixtures module; both
    // shapes must produce the identical typed "missing" gap.
    const withNull = await parseSseStream(
      readerFromText(framesToText([contentFrame("Sunny tomorrow."), doneFrame()])),
    );
    const withOmitted = await parseSseStream(
      readerFromText(framesToText([contentFrameOmittingFinishReason("Sunny tomorrow."), doneFrame()])),
    );

    expect(withOmitted).toEqual(withNull);
    expect(withOmitted[1]).toEqual({ type: "finish", reason: "missing" });
  });

  it("treats an empty-string finish_reason as absent (Ollama/SGLang compat)", async () => {
    // "" on non-final chunks means "not finished yet": it must not be
    // recorded as a reason, and a real reason arriving on a later chunk
    // must not be flagged as a contradiction (regression: such streams
    // completed normally before this parser change).
    const frames = [
      contentFrame("Partial. ", ""),
      contentFrame("answer.", "stop"),
      doneFrame(),
    ];
    const events = await collectEvents(readerFromText(framesToText(frames)));

    expect(events.map((event) => event.type)).toEqual(["delta", "delta", "finish", "done"]);
    expect(events[2]).toEqual({ type: "finish", reason: "stop" });

    // A stream that only ever sends "" reports the documented missing gap.
    const onlyEmpty = await collectEvents(
      readerFromText(framesToText([contentFrame("Answer.", ""), doneFrame()])),
    );
    expect(onlyEmpty[1]).toEqual({ type: "finish", reason: "missing" });
  });
});

// ── Position, multiplicity and determinism ───────────────────────────────────

describe("finish event — position and multiplicity", () => {
  it("emits finish after the last text delta and before done, exactly once", async () => {
    const round = answerRound("Two plus two is four.");
    const { single, sliced } = await parseRound(round);

    for (const events of [single, sliced]) {
      const types = events.map((event) => event.type);
      expect(types).toEqual(["delta", "finish", "done"]);
      expect(events.filter((event) => event.type === "finish")).toHaveLength(1);
    }
  });

  it("emits finish after every delta of a multi-chunk round", async () => {
    const frames = [
      contentFrame("First half. "),
      contentFrame("Second half."),
      finishFrame("stop"),
      doneFrame(),
    ];
    const events = await collectEvents(readerFromText(framesToText(frames)));

    const types = events.map((event) => event.type);
    expect(types).toEqual(["delta", "delta", "finish", "done"]);
    // Terminal after text: the last delta precedes the semantic finish, which
    // sits immediately before the framing done.
    const lastDelta = types.lastIndexOf("delta");
    const finishIndex = types.indexOf("finish");
    expect(finishIndex).toBeGreaterThan(lastDelta);
    expect(finishIndex).toBe(types.length - 2);
  });

  it("keeps provider done and semantic completion as distinct events", async () => {
    const round = answerRound();
    const events = await collectEvents(readerFromText(framesToText(round.frames)));

    const finishIndex = events.findIndex((event) => event.type === "finish");
    const doneIndex = events.findIndex((event) => event.type === "done");
    expect(finishIndex).toBeGreaterThanOrEqual(0);
    // Distinct events at distinct positions: done carries no completion data.
    expect(doneIndex).toBe(finishIndex + 1);
    expect(events[doneIndex]).toEqual({ type: "done" });
  });

  it("parses the same round identically at arbitrary chunk boundaries", async () => {
    const { single, sliced } = await parseRound(answerRound("Done."));
    expect(sliced).toEqual(single);

    // A conflicting round must also be deterministic at any boundary: the same
    // error event, produced the same way, every time.
    const conflictText = framesToText([contentFrame("x", "stop"), finishFrame("length"), doneFrame()]);
    const first = await collectEvents(readerFromText(conflictText));
    const second = await collectEvents(readerFromChunks(splitBytes(conflictText, 3)));
    expect(second).toEqual(first);
  });
});

// ── Contradictory and malformed finish_reason: deterministic errors ─────────

describe("finish_reason violations — deterministic parser error", () => {
  it("rejects a conflicting double finish_reason and emits no finish or done", async () => {
    const frames = [contentFrame("Partial.", "stop"), finishFrame("length"), doneFrame()];
    const events = await collectEvents(readerFromText(framesToText(frames)));

    expect(events[events.length - 1]).toEqual({ type: "error", message: CONFLICT_ERROR });
    expect(events.some((event) => event.type === "finish")).toBe(false);
    expect(events.some((event) => event.type === "done")).toBe(false);
    // The deltas before the violation still parse.
    expect(events[0]).toEqual({ type: "delta", text: "Partial." });
  });

  it("is deterministic: the same conflicting stream yields the same events twice", async () => {
    const frames = [finishFrame("stop"), finishFrame("content_filter"), doneFrame()];
    const first = await collectEvents(readerFromText(framesToText(frames)));
    const second = await collectEvents(readerFromText(framesToText(frames)));

    expect(first).toEqual(second);
    expect(first[first.length - 1]).toEqual({ type: "error", message: CONFLICT_ERROR });
  });

  it("accepts a repeated identical finish_reason without contradiction", async () => {
    const frames = [contentFrame("Answer.", "stop"), finishFrame("stop"), doneFrame()];
    const events = await collectEvents(readerFromText(framesToText(frames)));

    expect(events.map((event) => event.type)).toEqual(["delta", "finish", "done"]);
    expect(events[1]).toEqual({ type: "finish", reason: "stop" });
  });

  it("rejects a malformed (non-string, non-null) finish_reason type", async () => {
    const malformedValues: unknown[] = [42, true, {}, []];
    for (const value of malformedValues) {
      const events = await collectEvents(
        readerFromText(framesToText([malformedFinishReasonFrame(value), doneFrame()])),
      );

      expect(events).toHaveLength(1);
      expect(events[0]).toEqual({ type: "error", message: MALFORMED_ERROR });
    }
  });

  it("rejects a malformed finish_reason even after a valid reason was recorded", async () => {
    const frames = [finishFrame("stop"), malformedFinishReasonFrame(7), doneFrame()];
    const events = await collectEvents(readerFromText(framesToText(frames)));

    expect(events[events.length - 1]).toEqual({ type: "error", message: MALFORMED_ERROR });
    expect(events.some((event) => event.type === "finish")).toBe(false);
    expect(events.some((event) => event.type === "done")).toBe(false);
  });

  it("never infers a semantic finish from a bare EOF, even after a reason was seen", async () => {
    // A `stop` reason arrives, then the transport dies without [DONE]: the
    // round failed, it did not complete. No finish event may be emitted.
    const frames = [contentFrame("Half an answer", "stop")];
    const events = await collectEvents(readerFromText(framesToText(frames)));

    expect(events.map((event) => event.type)).toEqual(["delta", "error"]);
    expect(events[1]).toEqual({
      type: "error",
      message: "Stream ended without [DONE]",
    });
  });
});

// ── Round commit policy (contract §6) ────────────────────────────────────────

describe("canCommitRoundPreview — explicit commit policy", () => {
  const base: RoundCompletionPolicyInput = {
    finishReason: "stop",
    doneReceived: true,
    toolFragmentsObserved: false,
    toolsAttachedToRound: false,
  };

  const cases: Array<[string, Partial<RoundCompletionPolicyInput>, boolean]> = [
    ["clean stop on the no-tools path commits", {}, true],
    ["clean stop commits on a tool-enabled round too (contract §6 row 1)", { toolsAttachedToRound: true }, true],
    ["transport EOF without [DONE] never commits", { doneReceived: false }, false],
    ["stop with tool fragments never commits (contract §6 row 2)", { toolFragmentsObserved: true }, false],
    ["missing reason with [DONE] and no tools is the documented exception", { finishReason: "missing" }, true],
    ["missing reason with tools attached is not the exception", { finishReason: "missing", toolsAttachedToRound: true }, false],
    ["missing reason with tool fragments never commits", { finishReason: "missing", toolFragmentsObserved: true }, false],
    ["tool_calls never commits (contract §6 row 3)", { finishReason: "tool_calls" }, false],
    ["length never commits (contract §6 row 5)", { finishReason: "length" }, false],
    ["content_filter never commits (contract §6 row 6)", { finishReason: "content_filter" }, false],
    ["an unknown reason is unproven and never commits (contract §6 row 7)", { finishReason: "other" }, false],
  ];

  for (const [name, override, expected] of cases) {
    it(name, () => {
      expect(canCommitRoundPreview({ ...base, ...override })).toBe(expected);
    });
  }

  it("is a pure predicate: identical input always yields the same decision", () => {
    const input: RoundCompletionPolicyInput = {
      finishReason: "missing",
      doneReceived: true,
      toolFragmentsObserved: false,
      toolsAttachedToRound: false,
    };

    expect(canCommitRoundPreview(input)).toBe(canCommitRoundPreview(input));
    // The input object is not mutated by the decision.
    expect(input).toEqual({
      finishReason: "missing",
      doneReceived: true,
      toolFragmentsObserved: false,
      toolsAttachedToRound: false,
    });
  });
});

// ── Tool rounds keep their shape with the new event ─────────────────────────

describe("finish event on tool rounds", () => {
  it("follows the tool_calls event with finish 'tool_calls' and done", async () => {
    const round = toolRequestRound({ filler: "Working on it." });
    const events = await collectEvents(readerFromText(framesToText(round.frames)));

    expect(events.map((event) => event.type)).toEqual(["delta", "tool_calls", "finish", "done"]);
    expect(events[2]).toEqual({ type: "finish", reason: "tool_calls" });
  });
});
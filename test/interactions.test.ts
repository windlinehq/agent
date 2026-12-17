import { expect, test } from "bun:test";
import type { AgentInteractionEvent, EventEnd, InteractionRequest, RespondToInteractionInput } from "@windline/sdk";
import { controlledInference, createSession, model, otherProof, ownerProof, send, surface, withAgent } from "./fixture";

test("edits and admits a prompt, checks response bindings, and returns the response privately", async () => {
  const displayed = Promise.withResolvers<AgentInteractionEvent>();
  const events: EventEnd[] = [];
  const controlled = controlledInference();
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    const { session: otherSession } = await createSession(scope);
    const turn = await send(scope, session.id, [{ type: "text", text: "turn input" }]);
    const call = await controlled.waitForCall(0);
    const request: InteractionRequest = {
      sessionId: session.id,
      runId: turn.runId,
      operationRef: { kind: "turn", id: turn.runId },
      kind: "approval",
      prompt: "Original prompt",
      timeoutMs: 2000,
    };
    const pending = scope.requestInteraction(surface, request);
    const event = await displayed.promise;
    const recovered = await scope.getSessionState(surface, session.id, ownerProof);
    expect(recovered.interactions).toEqual([event]);
    expect(events.map(({ envelope }) => envelope.event)).toEqual(["PreAgentInteraction", "AgentInteraction"]);
    expect(events[0].result).toEqual({ interactionId: event.interactionId, admitted: true });
    expect(event).toMatchObject({
      sessionId: session.id,
      runId: turn.runId,
      operationRef: request.operationRef,
      prompt: "Edited prompt",
      options: [{ id: "confirm", label: "Confirm" }],
      timeoutMs: 1000,
    });
    expect(Number.isFinite(Date.parse(event.expiresAt))).toBe(true);

    const response: RespondToInteractionInput = {
      sessionId: session.id,
      runId: turn.runId,
      operationRef: request.operationRef,
      approved: true,
      text: "private answer",
      ...ownerProof,
    };
    for (const mismatch of [
      { sessionId: otherSession.id },
      { runId: "another-run" },
      { operationRef: { kind: "custom", id: turn.runId } },
      { operationRef: { kind: "turn", id: "another-operation" } },
    ] satisfies Partial<RespondToInteractionInput>[]) {
      expect(await scope.respondToInteraction(surface, event.interactionId, { ...response, ...mismatch }))
        .toEqual({ accepted: false, reason: "mismatch" });
    }
    expect(await scope.respondToInteraction(surface, event.interactionId, { ...response, ...otherProof }))
      .toEqual({ accepted: false, reason: "unauthorized" });
    expect(await scope.respondToInteraction(surface, "another-interaction", response))
      .toEqual({ accepted: false, reason: "not_found" });
    expect(await scope.respondToInteraction(surface, event.interactionId, response)).toEqual({ accepted: true });
    expect(await pending).toMatchObject({
      interactionId: event.interactionId, status: "responded", approved: true,
      text: response.text, responderUserId: session.ownerUserId, caller: surface.caller,
    });
    expect(await scope.respondToInteraction(surface, event.interactionId, response))
      .toEqual({ accepted: false, reason: "duplicate" });
    expect(JSON.stringify(events)).not.toContain("private answer");
    expect(JSON.stringify(events)).not.toContain(ownerProof.delegation);
    call.finish({ reason: "stop", text: "answer" });
    await turn.done;
  }, { [model.provider]: controlled.provider }, {
    beforeEvent({ event, data }, options) {
      if (event === "PreAgentInteraction") {
        expect(options?.editableFields).toEqual(["/prompt", "/options", "/timeoutMs", "/metadata"]);
        Object.assign(data as object, { prompt: "Edited prompt", timeoutMs: 1000, options: [{ id: "confirm", label: "Confirm" }] });
      }
    },
    afterEvent(end) {
      const { event, data } = end.envelope;
      if (event === "PreAgentInteraction" || event === "AgentInteraction") events.push(end);
      if (event === "AgentInteraction") displayed.resolve(data as AgentInteractionEvent);
    },
  });
});

test("a rejected pre-check cancels an interaction before it is displayed", async () => {
  const events: string[] = [];
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    expect(await scope.requestInteraction(surface, { sessionId: session.id, kind: "approval", prompt: "Confirm?" }))
      .toMatchObject({ status: "cancelled", approved: false });
    expect(events).toEqual(["PreAgentInteraction"]);
  }, {}, {
    beforeEvent({ event }) {
      if (event === "PreAgentInteraction" || event === "AgentInteraction") events.push(event);
      if (event === "PreAgentInteraction") return false;
    },
  });
});

test("a timed-out approval fails closed and refuses a late answer", async () => {
  const displayed = Promise.withResolvers<AgentInteractionEvent>();
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    const pending = scope.requestInteraction(surface, { sessionId: session.id, kind: "approval", prompt: "Confirm?", timeoutMs: 15 });
    const event = await displayed.promise;
    expect(await pending).toEqual({ interactionId: event.interactionId, status: "timed_out", approved: false });
    expect(await scope.respondToInteraction(surface, event.interactionId, { sessionId: session.id, approved: true, ...ownerProof }))
      .toEqual({ accepted: false, reason: "expired" });
  }, {}, {
    afterEvent({ envelope }) {
      if (envelope.event === "AgentInteraction") displayed.resolve(envelope.data as AgentInteractionEvent);
    },
  });
});

for (const operation of ["cancelRun", "interruptSession", "deleteSession", "unload"] as const) {
  test(`${operation} settles an admitted approval immediately`, async () => {
    const displayed = Promise.withResolvers<AgentInteractionEvent>();
    const controlled = controlledInference();
    await withAgent(async ({ agent, scope, reopen }) => {
      const { session } = await createSession(scope);
      const turn = await send(scope, session.id, [{ type: "text", text: "turn input" }]);
      await controlled.waitForCall(0);
      const pending = scope.requestInteraction(surface, {
        sessionId: session.id, runId: turn.runId, kind: "approval", prompt: "Confirm?",
      });
      const event = await displayed.promise;
      if (operation === "cancelRun") await scope.cancelRun(surface, session.id, turn.runId, ownerProof);
      if (operation === "interruptSession") await scope.interruptSession(surface, session.id, ownerProof);
      if (operation === "deleteSession") await scope.deleteSession(surface, session.id, ownerProof);
      if (operation === "unload") await agent.close();

      expect(await pending).toEqual({ interactionId: event.interactionId, status: "cancelled", approved: false });
      expect((await turn.done).outcome).toBe("cancelled");
      const responder = operation === "unload" ? await reopen() : scope;
      expect(await responder.respondToInteraction(surface, event.interactionId, {
        sessionId: session.id, runId: turn.runId, approved: true, ...ownerProof,
      })).toMatchObject({ accepted: false });
    }, { [model.provider]: controlled.provider }, {
      afterEvent({ envelope }) {
        if (envelope.event === "AgentInteraction") displayed.resolve(envelope.data as AgentInteractionEvent);
      },
    });
  });
}

test("an advisory display hook cannot veto an admitted interaction", async () => {
  const displayed = Promise.withResolvers<AgentInteractionEvent>();
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    const pending = scope.requestInteraction(surface, { sessionId: session.id, kind: "approval", prompt: "Confirm?" });
    const event = await displayed.promise;
    await Bun.sleep(0);
    expect(await scope.respondToInteraction(surface, event.interactionId, { sessionId: session.id, approved: true, ...ownerProof }))
      .toEqual({ accepted: true });
    expect(await pending).toMatchObject({ status: "responded", approved: true });
  }, {}, {
    beforeEvent({ event }) {
      if (event === "AgentInteraction") return false;
    },
    afterEvent({ envelope }) {
      if (envelope.event === "AgentInteraction") displayed.resolve(envelope.data as AgentInteractionEvent);
    },
  });
});

test("interrupt delivery cancels an approval for the interrupted turn", async () => {
  const displayed = Promise.withResolvers<AgentInteractionEvent>();
  const controlled = controlledInference();
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    const turn = await send(scope, session.id, [{ type: "text", text: "turn input" }]);
    await controlled.waitForCall(0);
    const pending = scope.requestInteraction(surface, {
      sessionId: session.id, runId: turn.runId, kind: "approval", prompt: "Confirm?",
    });
    const event = await displayed.promise;
    const interrupt = await send(scope, session.id, [{ type: "text", text: "interrupt the turn" }], { delivery: "interrupt" });
    expect((await turn.done).outcome).toBe("cancelled");
    expect(await scope.respondToInteraction(surface, event.interactionId, {
      sessionId: session.id, runId: turn.runId, approved: true, ...ownerProof,
    })).toMatchObject({ accepted: false });
    expect(await pending).toEqual({ interactionId: event.interactionId, status: "cancelled", approved: false });
    const call = await controlled.waitForCall(1);
    call.finish({ reason: "stop", text: "answer" });
    await interrupt.done;
  }, { [model.provider]: controlled.provider }, {
    afterEvent({ envelope }) {
      if (envelope.event === "AgentInteraction") displayed.resolve(envelope.data as AgentInteractionEvent);
    },
  });
});

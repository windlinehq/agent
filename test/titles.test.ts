import { expect, test } from "bun:test";
import { controlledInference, createSession, inference, model, ownerProof, send, surface, withAgent } from "./fixture";

const utilityModel = { provider: "title-provider", model: "small", effort: "low", fast: true };
const config = { utilityModel, utilityModelEnabled: true };
const chat = inference(async () => ({ reason: "stop", text: "Answer" }));
const prompt = [{ type: "text" as const, text: "Plan a\n  train trip" }];

test("replaces the web preview once using only transformed first-message text", async () => {
  const titles = controlledInference();
  const generated = Promise.withResolvers<unknown>();
  await withAgent(async ({ scope, reopen }) => {
    const { project } = await createSession(scope);
    const session = await scope.createSession({ caller: "plugin:windline-ui" }, {
      projectId: project.id, model, title: "Plan a train trip", ...ownerProof,
    });
    const first = await send(scope, session.id, [...prompt, { type: "file", data: "YQ==", mimeType: "text/plain" }]);
    const { request, options, finish } = await titles.waitForCall(0);
    expect(request).toMatchObject({
      model: "small", fast: true, effort: "low", allowNativeTools: false,
      messages: [{ id: first.messageId, role: "user", parts: [{ type: "text", text: "Plan a\n  rail trip" }] }],
    });
    expect(request.handoff).toBeUndefined();
    expect(options.tools).toBeUndefined();
    expect(request.runId).not.toBe(first.runId);
    expect((await first.done).outcome).toBe("completed");
    finish({ reason: "stop", text: '  "Rail itinerary"\n' });
    expect(await generated.promise).toEqual({ sessionId: session.id, ownerUserId: session.ownerUserId });
    await (await send(scope, session.id, prompt)).done;
    expect(titles.calls).toHaveLength(1);
    const restarted = await reopen();
    expect(await restarted.getSession(surface, session.id, ownerProof)).toMatchObject({ title: "Rail itinerary", model });
    expect(await restarted.getSessionMessages(surface, session.id, ownerProof)).toHaveLength(4);
  }, { [model.provider]: chat, [utilityModel.provider]: titles.provider }, {
    config,
    afterEvent({ envelope }) {
      if (envelope.event === "SessionTitleGenerated") generated.resolve(envelope.data);
    },
    contextProvider: {
      async buildSystemPrompt() { return { rendered: "Main system prompt", estimatedTokens: 3, sections: [], loadedFiles: [] }; },
      async listTransformRules() { return { version: 1, rules: [{ id: "filter", pattern: "train", replace: "rail" }] }; },
      async decorateMessage() { return ["Private context"]; },
      async estimateTokens() { return 5; },
      async computeBudget() { return { shouldCompact: false, reservedOutputTokens: 100, targetHistoryTokens: 1000 }; },
    },
  });
});

test("preserves custom titles and renames made during generation", async () => {
  const titles = controlledInference();
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    await (await send(scope, session.id, prompt)).done;
    const title = await titles.waitForCall(0);
    await scope.updateSession(surface, session.id, { title: "Mine" }, ownerProof);
    title.finish({ reason: "stop", text: "Generated" });
    const other = await createSession(scope);
    await scope.updateSession(surface, other.session.id, { title: "Manual" }, ownerProof);
    await (await send(scope, other.session.id, prompt)).done;
    expect(titles.calls).toHaveLength(1);
    expect((await scope.getSession(surface, session.id, ownerProof))?.title).toBe("Mine");
  }, { [model.provider]: chat, [utilityModel.provider]: titles.provider }, { config });
});

test("requires both the toggle and a configured model", async () => {
  for (const partial of [{ utilityModel }, { utilityModelEnabled: true }]) {
    const titles = controlledInference();
    let turns = 0;
    await withAgent(async ({ scope }) => {
      const { session } = await createSession(scope);
      await (await send(scope, session.id, prompt)).done;
      expect(titles.calls).toHaveLength(0);
      expect(turns).toBe(1);
      expect((await scope.getSession(surface, session.id, ownerProof))?.title).toBeUndefined();
    }, {
      [model.provider]: inference(async () => { turns++; return { reason: "stop", text: "Answer" }; }),
      [utilityModel.provider]: titles.provider,
    }, { config: partial });
  }
});

test("a failed title request leaves the chat usable and does not retry on follow-ups", async () => {
  let attempts = 0;
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    for (let i = 0; i < 2; i++) expect((await (await send(scope, session.id, prompt)).done).outcome).toBe("completed");
    expect(attempts).toBe(1);
    expect((await scope.getSession(surface, session.id, ownerProof))?.title).toBeUndefined();
  }, {
    [model.provider]: chat,
    [utilityModel.provider]: inference(async () => { attempts++; throw new Error("Unavailable"); }),
  }, { config });
});

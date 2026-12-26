import { expect, test } from "bun:test";
import { WindlineAgent } from "../src/agent";
import plugin from "../src/index";
import { createSession, inference, model, otherProof, ownerProof, send, surface, withAgent } from "./fixture";

function transformRules(version: number, replace: string) {
  return { version, rules: [{ id: "mask-input", pattern: "originaltext", replace }] };
}

const contextMethods = {
  async buildSystemPrompt() { return { rendered: "Fixture prompt", estimatedTokens: 2, sections: [], loadedFiles: [] }; },
  async decorateMessage() { return []; },
  async estimateTokens() { return 2; },
  async computeBudget() { return { shouldCompact: false, reservedOutputTokens: 100, targetHistoryTokens: 1000 }; },
};

test("idle CLI startup and transform events leave the runtime search index intact", async () => {
  let lookups = 0;
  let bound = true;
  const warnings: string[] = [];
  await withAgent(async ({ scope, context }) => {
    expect(lookups).toBe(1);
    const { session } = await createSession(scope);
    const turn = await send(scope, session.id, [{ type: "text", text: "originaltext" }]);
    expect((await turn.done).outcome).toBe("completed");
    const lookupsBeforeCli = lookups;
    bound = false;

    await plugin.init({ ...context, cliInvocation: true });
    try {
      await plugin.hooks["context@1:TransformRulesChanged"].end({
        envelope: {
          scope: "context@1", event: "TransformRulesChanged", emitter: "test-context",
          data: { version: 2, reason: "removed", ruleCount: 0, caller: "plugin:test-context" },
        },
        cancelled: false,
        cancels: [],
      });
    } finally {
      await plugin.unload();
    }

    expect(lookups).toBe(lookupsBeforeCli);
    expect(warnings).toEqual([]);
    expect(await scope.searchMessages(surface, { text: "filteredtext", ...ownerProof })).toMatchObject([
      { messageId: turn.messageId, snippet: "filteredtext" },
    ]);
    expect(await scope.searchMessages(surface, { text: "originaltext", ...ownerProof })).toEqual([]);
  }, { [model.provider]: inference(async () => ({ reason: "stop", text: "answer" })) }, {
    log: (message) => warnings.push(message),
    contextProvider: {
      ...contextMethods,
      async listTransformRules() {
        lookups++;
        if (!bound) throw new Error("Context is unbound.");
        return transformRules(1, "filteredtext");
      },
    },
  });
});

test("CLI search applies current transforms once after checking session access", async () => {
  let lookups = 0;
  let snapshot = transformRules(1, "oldtext");
  await withAgent(async ({ scope, context }) => {
    const { session } = await createSession(scope);
    const turn = await send(scope, session.id, [{ type: "text", text: "originaltext" }]);
    await turn.done;
    const lookupsBeforeCli = lookups;
    snapshot = transformRules(2, "newtext");

    const cli = await WindlineAgent.open({ ...context, cliInvocation: true });
    try {
      const search = cli.scope().searchMessages;
      expect(await search(surface, { sessionId: session.id, text: "newtext", ...otherProof })).toEqual([]);
      expect(lookups).toBe(lookupsBeforeCli);

      const [sessionMatches, allMatches] = await Promise.all([
        search(surface, { sessionId: session.id, text: "newtext", ...ownerProof }),
        search(surface, { text: "newtext", ...ownerProof }),
      ]);
      expect(lookups).toBe(lookupsBeforeCli + 1);
      expect(sessionMatches).toMatchObject([{ messageId: turn.messageId, snippet: "newtext" }]);
      expect(allMatches).toEqual(sessionMatches);
      expect(await search(surface, { text: "oldtext", ...ownerProof })).toEqual([]);

      snapshot = transformRules(3, "updatedtext");
      await cli.handleTransformRulesChanged();
      expect(await search(surface, { text: "updatedtext", ...ownerProof })).toMatchObject([
        { messageId: turn.messageId, snippet: "updatedtext" },
      ]);
    } finally {
      await cli.close();
    }
  }, { [model.provider]: inference(async () => ({ reason: "stop", text: "answer" })) }, {
    contextProvider: {
      ...contextMethods,
      async listTransformRules() { lookups++; return snapshot; },
    },
  });
});

test("a first CLI chat projects the input for inference and search", async () => {
  const provider = inference(async (_call, request) => {
    expect(request.handoff?.entries.at(-1)?.parts).toEqual([{ type: "text", text: "filteredtext" }]);
    return { reason: "stop", text: "answer" };
  });
  await withAgent(async ({ scope, context }) => {
    const { session } = await createSession(scope);
    const cli = await WindlineAgent.open({ ...context, cliInvocation: true });
    try {
      const turn = await send(cli.scope(), session.id, [{ type: "text", text: "originaltext" }]);
      expect((await turn.done).outcome).toBe("completed");
      expect(await scope.searchMessages(surface, { text: "filteredtext", ...ownerProof })).toMatchObject([
        { messageId: turn.messageId, snippet: "filteredtext" },
      ]);
    } finally {
      await cli.close();
    }
  }, { [model.provider]: provider }, {
    contextProvider: {
      ...contextMethods,
      async listTransformRules() { return transformRules(1, "filteredtext"); },
    },
  });
});

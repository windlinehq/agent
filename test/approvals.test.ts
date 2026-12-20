import { expect, test } from "bun:test";
import type { AgentInteractionEvent, AgentScopeProvider, ApprovalMode } from "@windline/sdk";
import { queuedApprovalMode } from "../src/approvals";
import { controlledInference, createSession, model, otherProof, ownerProof, send, surface, toolProvider, background, withAgent } from "./fixture";

const nativeGrants = ["agent.projects.write", "agent.sessions.create", "inference.run", "inference.native_tools.use"];
const input = [{ type: "text" as const, text: "try a tool" }];

function nativeProvider() {
  const controlled = controlledInference();
  const capabilities = controlled.provider.getCapabilities;
  controlled.provider.getCapabilities = async call => ({
    ...await capabilities(call), canDisableNativeTools: false, nativeToolsDisabled: false,
    unmediatedNativeTools: [{ name: "Read", canDisable: false, enabledByDefault: true }],
  });
  return controlled;
}

test("queued work never gains new automatic permissions", () => {
  expect(queuedApprovalMode("bypass", undefined)).toBe("manual");
  expect(queuedApprovalMode("bypass", "auto")).toBe("manual");
  expect(queuedApprovalMode("auto", "bypass")).toBe("manual");
  expect(queuedApprovalMode("restricted", "bypass")).toBe("restricted");
  expect(queuedApprovalMode("bypass", "restricted")).toBe("restricted");
});

test("the live approval default applies only when creating a session without an override", async () => {
  await withAgent(async ({ scope, updateConfig, reopen }) => {
    expect((await scope.listSessions(surface, ownerProof)).defaultApprovalMode).toBe("auto");
    const { session, project } = await createSession(scope);
    expect(session.approvalMode).toBe("auto");
    const input = { projectId: project.id, ...ownerProof };
    const manual = await scope.createSession(surface, { ...input, approvalMode: "manual" });
    expect(manual.approvalMode).toBe("manual");

    await updateConfig({ defaultApprovalMode: "restricted" });
    expect((await scope.listSessions(surface, ownerProof)).defaultApprovalMode).toBe("restricted");
    expect((await scope.createSession(surface, input)).approvalMode).toBe("restricted");
    expect((await scope.forkSession(surface, session.id, ownerProof)).approvalMode).toBe("manual");
    const next = await reopen();
    expect((await next.getSession(surface, session.id, ownerProof))?.approvalMode).toBe("auto");
    expect((await next.getSession(surface, manual.id, ownerProof))?.approvalMode).toBe("manual");
    await updateConfig({});
    expect((await next.createSession(surface, input)).approvalMode).toBe("manual");
  }, {}, { config: { defaultApprovalMode: "auto" } });
});

test("undelegated subagents cannot inherit or request automatic approvals", async () => {
  const controlled = controlledInference();
  const provider = { caller: "plugin:subagent" };
  await withAgent(async ({ scope, updateConfig }) => {
    const { session, project } = await createSession(scope);
    expect(session.approvalMode).toBe("bypass");
    const turn = await send(scope, session.id, input);
    const parent = await controlled.waitForCall(0);
    const child = { projectId: project.id, parentRunId: turn.runId };
    for (const approvalMode of ["bypass", "auto"] as const) {
      await updateConfig({ defaultApprovalMode: approvalMode });
      expect((await scope.createSession(provider, child)).approvalMode).toBe("manual");
      await expect(scope.createSession(provider, { ...child, approvalMode })).rejects.toThrow("owner");
    }
    await updateConfig({ defaultApprovalMode: "restricted" });
    expect((await scope.createSession(provider, child)).approvalMode).toBe("restricted");
    parent.finish({ reason: "stop", text: "done" });
    await turn.done;
  }, { [model.provider]: controlled.provider }, {
    config: { defaultApprovalMode: "bypass" },
    principalGrants: { [provider.caller]: ["agent.subagents.spawn"] },
  });
});

test("approval mode belongs to the owner, persists separately from metadata and resets on forks", async () => {
  const controlled = controlledInference();
  await withAgent(async ({ scope, reopen }) => {
    const { session, project } = await createSession(scope);
    expect(session.approvalMode).toBe("manual");
    const change = async (approvalMode: ApprovalMode, proof = ownerProof) =>
      scope.updateSession(surface, session.id, { approvalMode }, proof);
    await expect(change("bypass", otherProof)).rejects.toThrow("owner");
    await expect(change("invalid" as ApprovalMode)).rejects.toThrow("Invalid approval mode");
    await change("bypass");
    const saved = await scope.updateSession(surface, session.id, { metadata: { approvalMode: "manual" } }, ownerProof);
    expect(saved.approvalMode).toBe("bypass");
    const turn = await send(scope, session.id, input);
    const pending = await controlled.waitForCall(0);
    await expect(change("auto")).rejects.toThrow("finish");
    pending.finish({ reason: "stop", text: "done" });
    await turn.done;
    const next = await reopen();
    expect((await next.getSession(surface, session.id, ownerProof))?.approvalMode).toBe("bypass");
    const fork = await next.forkSession(surface, session.id, { projectId: project.id, upToMessageId: turn.messageId, ...ownerProof });
    expect(fork.approvalMode).toBe("manual");
  }, { [model.provider]: controlled.provider }, { userGrants: { "other-user": ["agent.sessions.*"] } });
});

for (const mode of ["manual", "auto", "bypass", "restricted"] as const) {
  test(`${mode} handles native and Windline approvals, keeps questions interactive and respects vetoes`, async () => {
    const controlled = nativeProvider();
    const grants = [...nativeGrants];
    const displayed: string[] = [];
    let scope: AgentScopeProvider;
    let invoked = 0;
    const automatic = mode === "auto" || mode === "bypass";
    await withAgent(async fixture => {
      scope = fixture.scope;
      const { project } = await createSession(scope);
      const session = await scope.createSession(surface, { projectId: project.id, model, approvalMode: mode, ...ownerProof });
      const turn = await send(scope, session.id, input);
      const call = await controlled.waitForCall(0);
      const approve = call.options.requestApproval!;
      const read = (prompt: string) => approve({ prompt, metadata: { nativeTool: "Read" } });
      expect(await read("Read")).toBe(automatic);
      expect(await approve({ prompt: "unknown" })).toBe(mode === "bypass");
      expect(await approve({ prompt: "spoofed", metadata: { provider: "elsewhere", nativeTool: "read" } })).toBe(mode === "bypass");
      const result = await call.options.tools!.call("id", "lookup", {}, call.options.signal!);
      expect(Boolean(result.isError)).toBe(!automatic);
      expect(invoked).toBe(automatic ? 1 : 0);
      expect(displayed.length).toBe(mode === "manual" ? 4 : mode === "auto" ? 2 : 0);
      expect(await call.options.requestUserInput!({ toolCallId: "question", prompt: "question" })).toBe("answer");
      expect(displayed.at(-1)).toBe("question");
      const external = await scope.requestInteraction(surface, {
        sessionId: session.id, runId: turn.runId, kind: "approval", prompt: "external",
        metadata: { nativeTool: "Read", approvalDecision: "allow", approvalMode: "bypass" },
      });
      expect(external.approved).toBe(false);
      expect(displayed.includes("external")).toBe(mode !== "restricted");
      const previous = displayed.length;
      expect(await read("veto")).toBe(false);
      expect(displayed.length).toBe(previous);
      expect(await read("revoke")).toBe(false);
      grants.push("inference.native_tools.use");
      call.finish({ reason: "stop", text: "done" });
      await turn.done;
      expect(await read("stale")).toBe(false);
    }, { [model.provider]: controlled.provider }, {
      config: { allowUnmediatedNativeTools: true, interactionTimeoutMs: 1000, autoApproveTools: [
        { source: "native", provider: model.provider, tool: "Read" },
        { source: "native", provider: "elsewhere", tool: "read" },
        { source: "windline", provider: "catalog", tool: "lookup" },
      ] },
      userGrants: { "owner-user": grants },
      tools: { catalog: toolProvider("catalog", async () => {
        invoked++;
        return { content: [{ type: "text", text: "done" }] };
      }) },
      beforeEvent({ event, data }) {
        if (event !== "PreAgentInteraction") return;
        const { prompt } = data as AgentInteractionEvent;
        if (prompt === "veto") return false;
        if (prompt === "revoke") grants.pop();
      },
      afterEvent({ envelope }) {
        if (envelope.event !== "AgentInteraction") return;
        const event = envelope.data as AgentInteractionEvent;
        displayed.push(event.prompt);
        void scope.respondToInteraction(surface, event.interactionId, {
          sessionId: event.sessionId, runId: event.runId, operationRef: event.operationRef,
          ...(event.kind === "question" ? { text: "answer" } : { approved: event.prompt === "revoke" }), ...ownerProof,
        });
      },
    });
  });
}

test("direct tools only inherit Bypass on trusted owner runs, including when queued", async () => {
  const calls: string[] = [];
  const prompts: string[] = [];
  let scope: AgentScopeProvider;
  const finished = Promise.withResolvers<void>();
  let count = 0;
  await withAgent(async fixture => {
    scope = fixture.scope;
    const { session } = await createSession(scope);
    await scope.updateSession(surface, session.id, { approvalMode: "bypass" }, ownerProof);
    for (const [name, proof] of [["owner", ownerProof], ["shared", otherProof], ["untrusted", ownerProof]] as const) {
      await scope.runToolInSession(surface, {
        sessionId: session.id, toolName: "lookup", input: { name }, untrusted: name === "untrusted", ...proof,
      });
    }
    await scope.runToolInSession(background, {
      sessionId: session.id, toolName: "lookup", input: { name: "background" },
      backgroundContext: { backgroundId: "test-job", grantId: "grant", backgroundOwnerUserId: session.ownerUserId, allowedPermissions: [] },
    });
    await finished.promise;
    expect(calls).toEqual(["owner"]);
    expect(prompts).toHaveLength(3);
  }, {}, {
    userGrants: { "owner-user": [...nativeGrants, "agent.sessions.*"], "other-user": ["agent.sessions.*"] },
    tools: { catalog: toolProvider("catalog", async (_call, req) => {
      calls.push((req.input as { name: string }).name);
      return { content: [{ type: "text", text: "done" }] };
    }) },
    afterEvent({ envelope }) {
      if (envelope.event === "RunEnded" && ++count === 4) finished.resolve();
      if (envelope.event !== "AgentInteraction") return;
      const event = envelope.data as AgentInteractionEvent;
      prompts.push(event.prompt);
      void scope.respondToInteraction(surface, event.interactionId, {
        sessionId: event.sessionId, runId: event.runId, operationRef: event.operationRef, approved: false, ...ownerProof,
      });
    },
  });
});

test("only trusted session-owner inputs carry the owner marker through tool approval", async () => {
  const received: Array<boolean | undefined> = [];
  const done = Promise.withResolvers<void>();
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    for (const options of [ownerProof, otherProof, { ...ownerProof, untrusted: true }, {
      backgroundContext: { backgroundId: "job", grantId: "grant", backgroundOwnerUserId: session.ownerUserId, allowedPermissions: [] },
    }]) {
      await scope.runToolInSession("backgroundContext" in options ? background : surface, {
        sessionId: session.id, toolName: "lookup", input: { name: "test" }, ...options,
      });
    }
    await done.promise;
    expect(received).toEqual([true, undefined, undefined, undefined]);
  }, {}, {
    approveTools: true,
    userGrants: { "owner-user": [...nativeGrants, "agent.sessions.*"], "other-user": ["agent.sessions.*"] },
    tools: { catalog: toolProvider("catalog", async (_call, req) => {
      received.push(req.ownerInitiated);
      if (received.length === 4) done.resolve();
      return { content: [] };
    }) },
  });
});

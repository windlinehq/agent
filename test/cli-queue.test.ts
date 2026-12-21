import { expect, test } from "bun:test";
import { WindlineAgent } from "../src/agent";
import { controlledInference, createSession, model, ownerProof, send, surface, withAgent } from "./fixture";

test("opening and closing a CLI instance leaves the runtime's queued turns intact", async () => {
  const controlled = controlledInference();
  await withAgent(async ({ scope, context }) => {
    const { session } = await createSession(scope);
    const submit = () => send(scope, session.id, [{ type: "text", text: "hello" }], { delivery: "queue" });
    const first = await submit();
    const active = await controlled.waitForCall(0);
    const second = await submit();
    try {
      const cli = await WindlineAgent.open({ ...context, cliInvocation: true });
      try {
        expect((await cli.scope().getRun(surface, second.runId, ownerProof))?.status).toBe("queued");
      } finally {
        await cli.close();
      }
      expect((await scope.getRun(surface, second.runId, ownerProof))?.status).toBe("queued");
    } finally {
      active.finish({ reason: "stop", text: "one" });
    }
    await first.done;
    (await controlled.waitForCall(1)).finish({ reason: "stop", text: "two" });
    expect((await second.done).outcome).toBe("completed");
  }, { [model.provider]: controlled.provider });
});

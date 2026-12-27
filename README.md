# @windline/agent

`windline-agent` provides Windline's `agent@1` scope. Its projects, sessions, messages, and runs are stored in plugin data, so sessions are available to later Core CLI processes. Model inference is delegated to installed `inference@1` providers.

## Setup

The Agent CLI is dispatched through Core's plugin command. For local development with a sibling Core checkout, build Core's SDK, install Agent dependencies and copy the plugin into a Windline home:

```sh
(cd ../core && bun install && bun run build:sdk)
bun install

export WINDLINE_HOME="$(mktemp -d)"
mkdir -p "$WINDLINE_HOME/plugins/windline-agent"
cp -R windline.json src "$WINDLINE_HOME/plugins/windline-agent/"
ln -s "$(pwd)/node_modules" "$WINDLINE_HOME/plugins/windline-agent/node_modules"
```

Agent uses the published `@windline/sdk` package for both runtime values and types. The SDK build above is for the sibling Core checkout, which the local CLI integration tests use.

For a local production install, run `windline plugin install --local . --copy` from this checkout. To install dependencies directly without running lifecycle scripts, use `bun install --production --ignore-scripts`.

Install at least one `inference@1` provider in the same home. Replace `YOUR_PROVIDER` below with its plugin name. The Agent CLI runs as Core’s `root` user, which already has all permissions. Delegated calls also check the account attached to `plugin:windline-agent`. Manifest declarations do not grant access.

In a new home, create a dedicated Agent account once. Skip this step if the principal is already attached.

```sh
export WINDLINE_HOME="${WINDLINE_HOME:?Set WINDLINE_HOME to the intended home}" &&
  bun ../core/bin/windline.ts user create windline-agent-service &&
  bun ../core/bin/windline.ts principal attach plugin:windline-agent windline-agent-service
```

Confirm the binding with `bun ../core/bin/windline.ts principal resolve plugin:windline-agent`. If it points to the intended service account, grant the permissions for this example.

```sh
export WINDLINE_HOME="${WINDLINE_HOME:?Set WINDLINE_HOME to the intended home}" &&
  service="$(bun ../core/bin/windline.ts principal resolve plugin:windline-agent)" &&
  bun ../core/bin/windline.ts permission grant "$service" \
    agent.projects.read agent.projects.write agent.sessions.create 'agent.sessions.*' \
    inference.models.read inference.run inference.providers.YOUR_PROVIDER.run &&
  bun ../core/bin/windline.ts permission check "$service" inference.providers.YOUR_PROVIDER.run
```

For native tools, review the provider settings and grant `inference.native_tools.use` separately with `bun ../core/bin/windline.ts permission grant "$service" inference.native_tools.use`.

Agent sessions created from this CLI belong to `root`. The Agent CLI always acts as root. Arguments and environment variables cannot override the caller.

### Configure Agent defaults

Run `windline plugin agent setup` in a terminal, or choose `setup` from the
Agent menu. Pick a default model from the installed catalog, enter an inference
provider's plugin name and model ID manually, or keep the saved model. The default
model applies when a session or project has no model override. Setup fills in
queued messages and manual tool approvals when those defaults are unset.

If Agent has an attached service account, it needs
`config.plugins.windline-agent.read` and `config.plugins.windline-agent.write`
to save. Catalog choices also depend on that account's existing model access.
Review the summary and explicitly confirm to save. Press Ctrl-C to cancel.
The wizard requires a terminal and takes no options. Run
`windline plugin reload agent` after saving, or start the runtime if it is stopped.

## Transfer session ownership

Use an existing non-root user ID to transfer an idle session.

```sh
windline plugin agent session transfer SESSION_ID USER_ID [--json]
```

The Agent service needs `agent.sessions.SESSION_ID.transfer`, included in the `agent.sessions.*` grant above. Wait for pending work to finish and detach any parent or child sessions first.

The new owner gets the full history and attachments. Session and message IDs, historical authorship and explicit permission grants stay the same. Transfer resets automatic approvals to manual, keeps restricted sessions restricted and detaches pending background tool notifications. For a channel, also link the sender principal to the new owner.

## Tool discovery

A `tools@1` provider can set `deferred: true` on a tool to keep its schema out of the initial model request. Other tools stay available as usual. When at least one deferred tool is visible, Agent adds two tools to the inference bridge for the turn.

1. `tool_search({"query":"calendar event","limit":3})` returns JSON with `tools` and `truncated`. Each match includes its exact `provider/tool` name, description and input schema. An in-memory SQLite FTS5 index ranks keywords with BM25 across tool names, tags, provider names, descriptions and input fields. Exact qualified names come first.
2. `tool_call({"name":"calendar/create_event","arguments":{"title":"Planning"}})` invokes the selected tool in the same turn. A model that knows the exact name and arguments can call it directly. The provider controls the argument schema.

Agent filters the catalog by `exposedTools` and the effective user's permissions before advertising sources or returning results. Search runs locally without approval. The transcript records the query, optional limit, matching tool names and whether results were truncated. Descriptions and input schemas stay out of stored history. Calls go through normal validation, hooks, approvals and transcript storage under the actual provider and tool name. Approval rules should name that operation. A provider tool that shares a helper name gets a provider prefix while the helpers are active.

The first four values below are the defaults. Both pattern lists default to empty. The example defers a provider's whole catalog except for one frequently used tool.

```toml
[windline-agent.discovery]
enabled = true
defaultLimit = 8
maxLimit = 20
maxResultTokens = 4096
alwaysExpose = ["calendar/today"]
alwaysDefer = ["calendar/*"]
```

Patterns match a bare name, an exact `provider/tool` pair or `provider/*`. `alwaysExpose` takes precedence over `alwaysDefer`, which takes precedence over the provider hint. Neither list grants access. With `enabled = false`, Agent includes every eligible tool up front. The direct `runToolInSession` API is unchanged.

Search accepts up to 512 characters. Agent estimates the result budget at four UTF-8 bytes per token and skips schemas that would exceed it. A result with `truncated: true` means the count or size limit omitted matches. Narrow the query or raise the budget if needed.

## Forwarding messages from a chat

When a plugin creates a session for a new conversation, pass the requesting user's delegation to `createSession`. That user owns the session. Binding an existing session keeps its owner. Agent checks the sender's write access and uses the session owner's permissions for delegated turns.

Pass the channel name in `sendMessage.headers.channel` to select matching `context@1` decorators. Decorators receive the full headers in `meta`. Headers describe the message and grant no permissions.

To retry delivery, supply the same nonblank `idempotencyKey` on every attempt. Choose a unique key per external message within the calling principal and session. The first accepted submission wins, even if a later attempt changes the content or delivery mode. Agent keeps the receipt until the session is deleted.

Retries return the original IDs and original `queued` value with `deduplicated: true`. Only the original call receives `onDelta`. Use `agent@1:RunEnded` for completion notifications and `getRun` to check a run that may already have finished.

## Steering a running turn

The session owner can add text to a running turn when its provider supports steering. Use the run ID shown to the user when they chose to steer.

```ts
const agent = context.scope("agent@1");
const state = await agent.call("getSessionState", sessionId, { delegation });
if (state.canSteer && state.activeRunId) {
  await agent.call("steerRun", sessionId, state.activeRunId, { delegation, text });
}
```

Agent records the user message with `steer: true` on the same run once the provider accepts it. Only one steer can be pending at a time. Queued messages keep their place. If the turn ends or delivery cannot be confirmed, keep the draft and check the conversation before retrying. Agent never automatically queues a failed steer.

## Titled interruptions

Use `agent@1.sendInterruption` to deliver an update that starts a new turn. A busy session stops its current turn first. An idle session wakes up. To stop work without sending an update, use `interruptSession`.

```ts
const { runId } = await context.scope("agent@1").call("sendInterruption", {
  sessionId,
  title: "Review complete",
  content: "Two tests failed in the parser suite.",
  delegation,
});
```

Both strings must contain text. Supply a delegation with session write access or a provisioned `backgroundContext`. Agent applies the same authorization as `sendMessage`, marks the input internal and untrusted, and passes the title and body to inference as one text part. The result and optional streaming callback match `sendMessage`.

In `getSessionMessages`, display `message.interruption.title` as the collapsed label and `message.interruption.content` as the expanded plain text. Skip rendering the model-facing `parts` for that message. Registered jobs and subagents also provide a level and source IDs. Ordinary user messages with `delivery: "interrupt"` remain user prompts.

## Channel principals in SDK 0.5.0

Core can attach a verified sender to a Windline user independently of the channel plugin's service account.
For example, attach `plugin:windline-photon:pho_usr_ID` to the human account.
Use one stable suffix without colons. Attach `plugin:windline-photon` to a separate service account.
Only attach senders for plugins you trust to verify that identity.

Call `context.scope("agent@1").as(senderId)` and pass `principalUserId` with the expected account ID
on each call. Agent checks the exact nested caller and its parent service binding. Detached, reassigned,
root and mixed credential requests fail. No login or token mint grant is needed.
This path supports session creation, session and run reads, message and file reads, sending a message,
and answering interactions on the same caller's trusted owner turn. Administrative operations still require delegation.

Grant the service `agent.sessions.SESSION_ID.read` and `agent.sessions.SESSION_ID.write` for an existing session.
Shared writers need those grants as well. To create a new session, both accounts need `agent.sessions.create`.
The service can use that grant to continue sessions created through that sender for that owner.
Execution still checks inference and tool permissions against the session owner and calling principals.
Only an explicit `untrusted: false` from the attached owner can use Auto or Bypass. All other principal messages
are untrusted. Newly created channel sessions cannot request Auto or Bypass.

## Background callers in SDK 0.4.0

An authorized plugin can supply a `backgroundContext` with a job ID (`backgroundId`),
`grantId`, `backgroundOwnerUserId`, `allowedPermissions` and optional `deniedPermissions`.
The caller needs `agent.background.execute` and write access to the target session.
Grant `agent.background.own` to a user to allow jobs in sessions they own without
granting access to anyone else's sessions. This applies to every session they own.
For finer control, grant individual session write nodes instead. If the job and
session owners differ, both need explicit write access. Agent intersects their
permissions with the job limits.
Only grant this permission to plugins you trust to authenticate job owners and
maintain their own grants. Jobs can queue or interrupt an active session. The
creating plugin can read and cancel its own background runs by ID.

Agent marks tool requests with `ownerInitiated: true` for trusted input from
the session owner. A tool should also check that Core stamped the Agent provider
as its caller before relying on this marker.

## Background tool completion

A provider such as `windline-shell` can return a successful result with an extra `backgroundJobId` string when a tool yields. Use a unique ID of 1 to 128 letters, digits, underscores or hyphens. Agent records the ID and the provider alongside the original result. This is an optional convention between plugins using SDK 0.2.1.

For shell jobs, the same provider emits `tools@1:ToolJobFinished` with `{jobId, status, exitCode}` when the job ends. Valid statuses are `exited`, `timed_out`, `killed` and `lost`. The exit code can be null. Keep output and command text out of the event.

For a child session, the spawning provider returns the child's run ID as `backgroundJobId` for each prompt or follow-up. Agent checks the provider, parent session and sending parent run, then delivers the child's final text or failure details directly to the parent. Cancelled runs clear the registration silently. User messages sent directly in the child session stay separate.

The spawning provider can also call `listSubagents`, `readSubagent` and `stopSubagent` on `agent@1` with the current `parentSessionId` and `parentRunId`. These Windline Agent extensions require `agent.subagents.spawn` and an active parent run. They expose only the provider's direct children with the same owner and project. Background grants must permit reading the child for inspection and writing it for cancellation. Transcript pages use the configured context transforms and exclude reverted messages, reasoning and image bytes.

`stopSubagent` takes the child's `sessionId` alongside the parent IDs. It interrupts active work, clears the queue and detaches pending background notifications. Cancellation cascades to running or queued subagents within the same provider, owner, project and background permissions. The child session remains available for inspection and follow-ups. The result includes the session ID and the cancellation details from `interruptSession`.

If a tool explicitly stops a job, the provider can return `stoppedBackgroundJobId` in the successful tool result and skip the completion event. Agent clears the matching registration for that provider and session without interrupting the turn.

Agent consumes the registration once and sends an internal completion message to the original session with interrupt delivery. An idle session starts a turn. A busy one stops its current turn first. Agent ignores unmatched jobs and results that were reverted, archived or deleted.

The completion message stays untrusted and retains any background restrictions. If a job interrupts the owner's active Bypass turn, its replacement run keeps Bypass. This also covers other jobs from the same turn that finish while a replacement is queued or running. A job that wakes an idle session, arrives after a restart or interrupts an unrelated turn uses Manual unless the session is Restricted.

## Tool approvals

New sessions start in Manual by default. Change **Default approval mode** under **Settings → Windline Agent → Tools and approvals**, or set `defaultApprovalMode` in `$WINDLINE_HOME/config.toml`. For example, this command sets Auto for new sessions across all users.

```sh
windline config set windline-agent defaultApprovalMode '"auto"'
```

The change takes effect without a restart. Existing sessions keep their saved mode, and forks always start in Manual.

Choose a mode in the composer, pass `--approval-mode` to `session create`, or supply `approvalMode` to `createSession` to override the default for one session. Clients can read `defaultApprovalMode` from `listSessions` before creating a session. Only the owner can change a saved mode, and only while the session is idle. For example, run `windline plugin agent session approvals SESSION_ID auto`.

| Mode | How Agent handles tool approvals |
| --- | --- |
| `manual` | Ask for each request. A refusal or timeout denies the call. |
| `auto` | Approve exact matches in the operator's `autoApproveTools` list and ask about everything else. The list starts empty. |
| `bypass` | Accept every permitted tool request, including requests for more sandbox permissions. Use only for trusted work. |
| `restricted` | Deny every approval request without prompting. |

Agent applies these decisions to exposed `tools@1` calls, including `runToolInSession`, and approval requests sent by inference harnesses. Questions still need a human answer. Auto and Bypass apply only to trusted runs initiated by the session owner. Other writers, background jobs, untrusted inputs and undelegated child runs use Manual unless the session is Restricted. Agent checks required permissions before approval and again before dispatch. A `PreAgentInteraction` hook can veto an automatic approval.

**A harness can perform some native actions without asking.** Restricted cannot block those actions. Bypass can approve a command that writes files even when the initial sandbox is read-only. To exclude supported built-ins, use each harness's `disabledTools`. Use Agent's `exposedTools` to select Windline tools.

Configure Auto under `[windline-agent]`. Matches are case-sensitive and apply to **all arguments** for the named tool. Native rules use the provider's `metadata.nativeTool` value. For example, Codex's `command` would match every command it submits for approval, including escalations. Missing tool names always prompt in Auto.

```toml
[windline-agent]
defaultApprovalMode = "auto"
autoApproveTools = [
  { source = "windline", provider = "catalog", tool = "lookup" },
  { source = "native", provider = "windline-claudecode", tool = "Read" },
]
```

For example, merge the relevant sections into `$WINDLINE_HOME/config.toml`. Native tools require `inference.native_tools.use` for the effective user and Agent service user. The example enables native tools, including operations that some harnesses can run without asking.

```toml
[windline-agent]
allowUnmediatedNativeTools = true

[windline-claudecode]
disabledTools = ["Bash", "ToolSearch"]
allowBackgroundTasks = false
showDiscoveredSkills = false

[windline-opencode]
allowNativeTools = true
disabledTools = ["shell", "write", "edit", "patch", "subagent"]

[windline-devin]
allowNativeTools = true
disabledTools = ["exec"]

[windline-codex]
allowNativeTools = true
disabledTools = ["shell", "subagents", "web_search", "clock/sleep"]
```

Claude Code and OpenCode ask before each enabled built-in call. OpenCode discovers built-ins from its SDK. Claude Code shows discovered skills only when requested with `showDiscoveredSkills = true` and the `Skill` tool is enabled. Devin and Codex forward native permission requests, so operations their own policies allow silently can still run without a prompt. Codex supports `shell`, `subagents`, `web_search`, `view_image`, `update_plan`, `request_user_input` and `clock/sleep`. Native Codex runs enable all supported groups unless excluded. Codex questions use `AgentInteraction` with kind `question`. A disabled name applies to that harness's built-in tool only.

Surfaces receive `agent@1:AgentInteraction` after `PreAgentInteraction` admits the prompt. Reply with `respondToInteraction` using the interaction ID, session ID, run ID, operation reference, delegation proof and an explicit `approved` boolean. The session owner or a user with session write access can respond. The default timeout is five minutes, configurable with `interactionTimeoutMs`.

A successful `tools@1` provider can return `attachments: [{ name, mimeType, data }]` alongside its model-facing `content`. Use a filename without directories and standard base64 data. Agent accepts up to 10 files totaling 50 MiB per call. Providers set their own per-file limits. Windline Files defaults to 20 MiB per attachment (`maxAttachmentBytes`). This works for model calls and `runToolInSession`. Failed, cancelled or invalid results publish no files.

Agent stores the files as an assistant message in the same run as the tool result. The bytes stay out of run records, model responses and future inference handoffs. Later turns see the name and size. With Windline Files installed, expose `windline-files/attach` to send snapshots of workspace files. The usual tool permissions and approvals apply. Anyone who can read the session can read the copies.

Clients can read an attachment with `getMessageFile(sessionId, messageId, blobId, opts)`. Agent checks read access to the session and confirms the exact message contains that file, including messages copied into a fork. `updateSession` accepts `projectId` to move an idle session; the caller needs session write access and `agent.projects.write` for the destination. Moves preserve parent session and fork links and fail while the session has active or queued work or compaction.

A project supplies a default host working directory. Each plugin decides how to use it. Remove the obsolete `allowedWorkspaceRoots` setting when upgrading. Agent accepts an absolute folder and resolves symlinks. It rejects changes to the folder while any project session is busy and refuses to delete projects containing sessions, including archived sessions.

Project icons are shared through `agent@1`. Pass `icon: { mimeType, data, monochrome? }` to `createProject` or `updateProject`. Use standard base64 for SVG, PNG or WebP data up to 64 KiB decoded. Set `monochrome` for artwork that should follow the text color. Omit `icon` on updates to keep it or pass `null` to remove it. Project read and write permissions apply.

Moving an idle session keeps its transcript, attachments and parent links. Project search follows the session. Changing the project or its directory cancels pending automatic job wakeups. Shell jobs remain available to poll in the same session and continue in their original directories.

Use `updateSession` with `parentSessionId` to nest an idle session, or pass `null` to detach it. The caller needs write access to the session and the new parent. The parent must be in the same project. Agent rejects cycles and changes during an active originating parent run. Reparenting clears the previous parent run association and preserves fork history.

`getSessionState` includes the latest turn in `lastRun` and any interactions still awaiting a response in `interactions`. Pending interactions can be recovered after a client reconnects while the Agent process is running. They are in memory, so an Agent restart cancels them rather than restoring them.

## Configuration

Agent uses Core's `config.toml` as its configuration store. Clients that show Agent's editable configuration need `config.plugins.windline-agent.read`; clients that save it also need `config.plugins.windline-agent.write`. Only fields marked editable in the plugin schema are returned to clients. Model and tool choices come from live `describe` results and are filtered by the user's and Agent's permissions. A save commits a complete top-level field. Fields marked live apply after the commit; active turns keep the config snapshot from when they started.

The editable fields cover the default model and approval mode, utility and summarizer models, title generation, model catalog, hidden models and tools, queue delivery, interaction timeout, compaction threshold and tool discovery. Session and project model selections continue to take precedence over the Agent default. The defaults in the schema are display hints. Agent supplies its own fallback values when a field is absent.

To name new chats automatically, configure a utility model and enable title generation:

```toml
[windline-agent]
utilityModelEnabled = true
utilityModel = { provider = "YOUR_PROVIDER", model = "YOUR_MODEL" }
```

Agent sends up to 4,096 characters of the first user message after context transforms to the selected provider in a separate background request. It excludes attachments, message decorations and conversation history. The provider must support running without tools. Agent replaces only an empty title or the web client’s initial message preview. A manual rename takes precedence. If the request fails or exceeds 30 seconds, the existing title stays in place.

Add custom model IDs under `modelCatalog.custom`; use `hiddenModels` to hide choices while retaining model information for existing sessions. `hiddenTools` excludes selected tools from discovery and direct calls. Both lists can be edited in clients and have dynamic choices. The operator's `exposedTools`, `autoApproveTools` and `allowUnmediatedNativeTools` remain file-only because they restrict or grant operations. Config editing does not grant inference, tool or approval permissions.

```toml
[windline-agent]
defaultModel = { provider = "YOUR_PROVIDER", model = "YOUR_MODEL" }
queueMode = "queue"
interactionTimeoutMs = 300000
compactionThreshold = 0.8
hiddenModels = ["YOUR_PROVIDER/OLD_MODEL"]
hiddenTools = ["windline-files/attach"]

[windline-agent.discovery]
enabled = true
defaultLimit = 8
maxLimit = 20
maxResultTokens = 4096
alwaysExpose = []
alwaysDefer = []

[windline-agent.modelCatalog]
custom = [
  { provider = "YOUR_PROVIDER", id = "custom-model", label = "Custom model", supportsTools = true },
]
```

The interaction timeout defaults to five minutes. The compaction threshold is Agent's fallback when no Context provider supplies a budget. Providers that manage their own compaction, including Codex and Devin, choose when to compact independently. A manual compaction request can select its own summarizer model.

## Project config contexts

SDK 0.3.3 adds optional `agent@1` methods to read and patch one plugin's
project overrides. Agent stores them in a persistent config context for each
project and applies that layer after the caller's layers when a queued
turn or direct tool run starts, and for manual compaction. Explicit session
and project model selections still take precedence over `defaultModel`.
Changing a layer affects future executions. A queued request retains its
caller's execution even when another request started the worker.

The result includes the project-wide context revision, only that plugin's
overrides, and whether the delegated caller can edit them. A `null` revision
means no project layer has been saved. Pass the revision to a patch; stale
revisions fail, including concurrent first edits.

Read, set or remove an override using the project ID and full plugin name.

```sh
windline plugin agent project config PROJECT_ID windline-files
windline plugin agent project config PROJECT_ID windline-files '{"defaultReadLines":500}'
windline plugin agent project config PROJECT_ID windline-files '{"defaultReadLines":null}'
```

Output contains only the project's overrides for that plugin. A patch replaces
each named field as a whole. Only editable, live fields marked `contextual`
are accepted. Agent opts in the default model, utility model, title generation,
summarizer model and compaction threshold. Approval policy stays installation-wide.
Overrides are shared by sessions in that project, including sessions created
by other users. Two projects can share a working directory without sharing overrides.

The CLI user and Agent service need `agent.projects.read` and the target's
`config.plugins.<encoded-plugin>.read`. Edits also require `agent.projects.write`
and `config.plugins.<encoded-plugin>.override`. For cross-plugin overrides, bind
the Agent principal to a service user with the override permission. No tool,
inference or installation write access is granted by an override. A missing
target or invalid layer prevents dispatch. To recover after removing a plugin,
clear all of its project overrides in one patch using null values.

## Commands

```text
windline plugin agent
windline plugin agent setup
windline plugin agent project create [--name NAME] [--workspace DIR] [--provider ID --model ID] [--json]
windline plugin agent project list [--json]
windline plugin agent project config PROJECT_ID PLUGIN [JSON_PATCH] [--json]
windline plugin agent session create [--project ID] [--title TITLE] [--provider ID --model ID] [--approval-mode MODE] [--json]
windline plugin agent session approvals SESSION_ID MODE [--json]
windline plugin agent session list [--project ID] [--json]
windline plugin agent session send <SESSION_ID> <MESSAGE> [--json]
windline plugin agent session resume <SESSION_ID> [--json]
```

Bare `windline plugin agent` and `--help` print the command guide. Use both `--provider ID` and `--model ID`, or write `--model provider/model`. Project creation defaults to the current directory as its workspace and uses its folder name as the project name. Session creation uses the project for the current directory and creates one if no project matches. A project or session can select its model during creation. Without a configured or selected model, sending a message fails with the Agent's `model_not_configured` error instead of choosing a provider model arbitrarily.

`session send` waits for the run to finish and prints the completed assistant text. `session resume` reads follow-up messages one per line and exits cleanly on EOF. In an interactive terminal, enter Ctrl-D when you are done. Piped input is also supported:

```sh
windline plugin agent session resume SESSION_ID <<'EOF'
Follow up on the last answer.
Ask one more question.
EOF
```

If the model requests an interaction during an interactive terminal session, the CLI asks in the terminal. Approvals default to no, and an EOF or unknown option declines the interaction. During piped `session resume`, the CLI declines interactions without consuming any input lines, so every line remains a follow-up message; it reports the decline on stderr. Prompts also go to stderr, keeping `--json` output on stdout machine-readable. Ctrl-C cancels an active turn. Use `--json` on list and create commands for JSON output; `send --json` emits one result object, and `resume --json` emits one JSON object per completed turn. Errors go to stderr. Exit codes are 0 for success, 2 for usage errors, and 1 for operational errors or cancellation.

## Development

From this repository:

```sh
bun run typecheck
bun test
```

The CLI integration test installs a fake inference provider into isolated temporary homes, grants specific permissions through Core, and invokes the real Core CLI in separate processes. It makes no external model calls and does not read the user's `config.toml`.

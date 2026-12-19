# Runtime and harness gate

## Selected harness

Use Pi Durable with Sarvam's managed `glm5.3-flash` model. The pinned versions are
RivetKit **3.1.1**, and `@earendil-works/pi-durable`,
`@earendil-works/pi-ai`, `@earendil-works/pi-schema` and
`@earendil-works/chord` **1.7.0**. Node **24.22.3** was used in the gate.

Pi Durable uses an adapter around the actor's raw SQLite connection, not a
runner-local transcript file. Each bot has one conversation schema with a
stable namespace; an existing bot keeps its configured engine. Production
remote Actor database recovery still needs the AWS deployment acceptance
check. The verified interface exposes only bot-scoped schedule tools to the
model; browser and account fixture operations are explicit owner-authorized
API operations. No shell, arbitrary browser navigation, or external mutation
tool is registered.

The actor submits a stable request ID derived from the Loomy run ID. When a
runner wakes with a live run in progress it requeues that run instead of
creating another one. Run events persist in the Actor and SSE replay uses
the last event ID. Pi's partial outputs can roll back or differ when the
provider retries after a crash. If a retry no longer agrees with a prefix
already presented, the app terminates that run as **interrupted** instead of
silently duplicating or replacing prior events. Mutating schedule tools do
not replay an ambiguous tool call. The native cron registry is reconciled
against persisted desired schedule state on wake.

Existing Sarvam conversations switch to Flash on the next fresh turn.
The previous model remains registered for recovery of in-flight requests.

## Chat image flow

```mermaid
sequenceDiagram
    actor U as User
    participant B as Browser
    participant A as Loomy API
    participant S as Private S3
    participant P as Rivet + Pi
    participant F as GLM 5.3 Flash

    U->>B: Attach, paste or drop images
    B->>B: Preview using temporary blob URLs
    Note over U,B: Images stay local until Send
    U->>B: Send
    B->>A: Upload images and optional text
    A->>A: Verify owner and bot, validate and resize images
    A->>S: Store private JPEGs without metadata
    A->>P: Queue run with text and image IDs
    A-->>B: Return run ID
    B->>A: Subscribe to run events
    P->>S: Fetch images by ID
    S-->>P: Return JPEGs
    P->>P: Save text and inline images in the transcript
    P->>F: Send conversation with inline images
    F-->>P: Stream reply
    P->>P: Save reply events
    P-->>A: Return events as the API polls
    A-->>B: Stream reply to chat

    Note over U,P: Reopen chat later without calling Flash
    U->>B: Open conversation
    B->>A: Request chat history
    A->>P: Read runs and saved reply events
    P-->>A: Return messages and image IDs
    A-->>B: Return history
    B->>A: Request images by ID
    A->>S: Fetch images for this owner and bot
    S-->>A: Return JPEGs
    A-->>B: Display images alongside saved replies
```

The browser holds each selected `File` in the tab and releases its preview
URL when the attachment is removed. Reloading clears unsent attachments.

Chat accepts up to ten still JPEG, PNG or WebP images per message, each up to
5 MB and 50 megapixels. The API strips metadata and fits images to JPEGs
up to 1800 pixels on the longest edge. It saves them under the private
artifact prefix in S3 when `LOOMY_ARTIFACTS_BUCKET` is set, or under
`LOOMY_PROVIDER_DATA_DIR` locally. Pi also persists the inline images in its
conversation history for follow-up requests.

## Repeatable checks

From the repository root:

```sh
pnpm --filter @loomy/api typecheck
pnpm --filter @loomy/api test
pnpm --filter @loomy/api test:integration
# Wait for the real native due occurrence; no model credentials needed.
LOOMY_TEST_NATIVE_CRON=1 pnpm --filter @loomy/api test:integration
# Multi-minute fixture turn, with no application activity after acknowledgment.
LOOMY_TEST_LONG_RUN=1 pnpm --filter @loomy/api test:integration
# Explicit opt-in to paid live model requests, with a key in the environment.
NODE_USE_ENV_PROXY=1 LOOMY_SMOKE_SARVAM=1 pnpm --filter @loomy/api test:integration
NODE_USE_ENV_PROXY=1 pnpm --filter @loomy/api smoke:harness
```

The proxy variable is needed in the managed cloud runner, where direct DNS
lookup failed with `EAI_AGAIN` but the configured proxy could reach Sarvam.
No key values are logged or written into model metadata. The recovery smoke
uses a private temporary Actor store and kills only its own isolated test
process group at the benign lookup-tool boundary. Its restart reuses the
same store and submission ID; the temporary store is removed on exit.

### Observations (development environment)

- Fixture API: an unauthenticated bot request returned 401; another user's
  stream returned 404; replay after event 2 returned exactly events 3–5 of a
  completed run, and the original events were ordered.
- Native cron: an every-minute Asia/Kolkata schedule fired with no web
  client at 20:03:00 UTC on December 1, 2026. Restarting the local native
  API/engine against the same store preserved the completed runs and
  schedule; the next occurrence was observed at 20:04:04 UTC. The actual
  Actor sleep transition was not instrumented, so this is not a measured
  cold-wake latency.
- Automated runtime test with `LOOMY_TEST_NATIVE_CRON=1`: after registering
  an every-minute schedule, waited 11 seconds with no application action
  until after its due time; exactly one result was present and
  `lastRunId` matched. Unit coverage rejects duplicate occurrence IDs and
  invalid timezones and exercises wall-clock DST boundaries.
- Direct Pi smoke: first attempted call without proxy env failed DNS.
  With proxy env, completed the benign lookup with 13 conversation watch
  updates and the expected result. A separate SQLite-only crash/reopen
  retained submission ID 8 and replayed the explicitly safe lookup.
- Actor-backed Pi smoke: native SQLite hosted the harness. A process-group
  SIGKILL at the committed lookup start stopped the runner; reopening the
  same Actor store admitted the same submission ID 8, replayed the lookup
  exactly once in the resumed process, observed 8 watch updates including 2
  streamed model partials, and produced the expected result. Local Engine
  restart needed test-only cleanup of a zombie PID marker (after verifying
  it was dead); the initial recovery result passed but its cleanup timeout
  caused a nonzero harness script exit. After hardening cleanup and counting
  provider SSE events rather than requiring a minimum number of throttled
  UI partials, the full repeat exited **0**: submission ID 8, one safe lookup
  replay, seven watch updates, one Pi partial update, twelve actual provider
  stream events, exact expected result. Short responses can settle between
  partial-update intervals, so chunk count is not a stability guarantee.
- Live product smoke: the normal run endpoint streamed a Sarvam tool turn
  that created exactly one native schedule for 09:00 Asia/Kolkata. A
  second turn on the same bot recalled the timezone from its Pi
  conversation. This test deleted its temporary schedule.
- Typecheck passed. Runtime unit suite: 6 tests passed. Native integration
  suite with cron and live model checks enabled: 5 tests passed. Other
  workstreams have separate verification suites.

## Still to prove

Actual production runner-loss recovery against deployed remote Actor
storage, native browser profile/replay in AWS, real connected-account
tool approvals, live OAuth, DNS/TLS and host restoration remain deployment
gates. The fixture browser and account modes do not silently substitute for
configured live providers. The local model smoke does not imply a working
AgentCore or Composio integration.

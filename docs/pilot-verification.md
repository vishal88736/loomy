# Pilot verification and release gates

This record distinguishes the verified local implementation from the remaining
live-provider and public-deployment work in [PLAN.md](../PLAN.md).

| Plan item | Observed result |
|---|---|
| 1.1 Shared contracts and local web build | Pinned Node/pnpm workspace, typed contracts, credential-free Next production build, native API and CI workflow. |
| 1.2 Harness and scheduler | Pi Durable 1.7.0 and RivetKit 3.1.1 selected; live Sarvam tool turn, Actor-backed recovery after SIGKILL, per-bot conversational context and native unattended recurrence verified. See [runtime evidence](runtime-gate.md). |
| 1.3 Local Chromium | Actual fixture-site sign-in, exclusive profile access, takeover/hand-back, saved profile, screenshot and replay verified. |
| 1.4 AgentCore gate | **Not run.** AWS staging role, private recording storage and a native adapter are required. |
| 2.1 Web and durable runs | Bot creation/settings with Companion’s animated avatar presets and persisted color/shape/material selection, persisted transcript, streamed events, reconnect, cancellation and ownership checks implemented. A 124-second fixture turn completed with no client or SSE subscriber after the initial acknowledgment, then replayed ordered events on reconnect. Terminal entry point retired after browser tests passed. |
| 2.2 Scheduled runs | Native cron, timezone validation, natural-language schedule requests, friendly recurrence summaries and enable toggle implemented; unattended delivery and duplicate occurrence prevention verified. Actor cold-sleep latency has not been measured. |
| 2.3 Connections and approvals | Private fixture account state and approval-gated, deduplicated draft operations tested; connected-account panel and approval UI tested. Native Composio account connection and bot tool integration remain open. |
| 2.4 Browser product | Local browser controls, full-screen viewer launched below schedules, bottom takeover/hand-back controls, saved profile, owner-only artifacts and stale-session handling tested. Live AgentCore takeover and recording playback remain open. |
| 2.5 Deployable stack | Compose/Caddy, pinned images, environment validation, CI and private AWS CloudFormation templates prepared. Local stack checks and IaC lint are credential-free; production storage recovery is not verified. |
| 3.1–3.3 Public release | **Not run.** No AWS resources, DNS changes or production OAuth configuration created. |

## Workspace checks

The integrated local suite passed:

- Frozen pnpm install, web lint, all workspace typechecks and production Next build.
- 39 credential-free unit/provider tests: 17 prototype regression tests,
  5 web transport/auth tests, 3 real Chromium/connected-provider tests,
  10 API state/auth/model-projection/language tests, and 4 environment tests.
- Native integration tests passed for an actual unattended cron occurrence,
  event replay, user isolation, and a separate opt-in 124-second unattended
  run (observed after 128 seconds without application activity). The live
  model check is explicitly opt-in.
- 4 Playwright tests against the production web build and native fixture API,
  including streaming disconnect/reconnect, schedule toggle, approval denial,
  browser takeover and artifacts, account switching and sign-out, plus avatar creation/edit, persistence across reload, pointer-driven frame changes for all three materials, and a separate randomized-gaze activity indicator under the latest turn.
- Native avatar API integration verifies preset validation, cross-user denial,
  and preservation of instructions on avatar-only updates. Legacy avatars default to flat; materials use open-bot-avatar 0.5.2 with the library’s WebGL2 canvas renderer (flat fallback where unavailable).
- 3 deployment secret-preparation tests, CloudFormation lint in ap-south-1,
  Compose configuration validation, and Caddy route validation.
- A clean Pi-integrated container build and full Caddy/Compose smoke passed
  with exit 0: authenticated streaming, final-cursor replay, native runner
  restart, actual Chromium takeover/login/screenshot and cross-owner denial.
  The managed Cloud environment needed ephemeral build-time proxy CA mounts;
  those were not committed or included in the built images.

The separate live model acceptance passed with all five native integration
cases enabled. A follow-up live Sarvam test verified that plain English alone
creates the requested recurring schedule, without mentioning tools or cron. The repeatable Actor recovery smoke passed with exit 0 and
preserved the submission ID; details are in the runtime gate record.

## Inputs for the next release gate

- A pre-created Supabase development test user, including the password for
  automated real sign-in, and a reachable Supabase endpoint.
- An approved staging AWS role and network access to the necessary AWS APIs;
  provision the browser and recording resources using the reviewed template.
- A dedicated Composio connected-app test account.
- After local and native gates pass, production OAuth settings, AWS storage
  restore acceptance, and DNS/TLS access for the public deployment.

The [deployment runbook](../deploy/README.md) gives provisioning, validation and
cleanup steps. Fixture identity and provider modes must not be used on a public
origin.

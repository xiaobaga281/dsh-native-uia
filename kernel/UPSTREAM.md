# Embedded kernel provenance

`kernel/cua`, `kernel/cua-windows`, and `kernel/computer-use` are vendored from the
DeepSeek Harness `0.3.0-rc.3` packages under their original MIT licenses. The embedded
`zod` copy is also MIT licensed. `kernel/computer-use/lib/index.js` matches the upstream
`@deepseek-ai/dsh-computer-use` file for this release.

Only the runtime entry points actually loaded by 御屏 are kept. Removed vendored files:
the unused `cua` secondary `api.js` / `protocol.js` / `native-schema.js` / `client.js`
entries and their `typert` remotes, both kernel `locale/` directories (the bundled JS has
its own approval strings), and Zod's unused `mini` build plus secondary `v4` / `classic`
entry aliases. `cua/lib/bridge.js` is retained because `cua_run_code` loads it dynamically
by URL. None of the removed modules is imported by a retained file; the remaining mentions
of their names are inside comments and error strings only.

Five files intentionally differ from the installed upstream release so that 御屏 can add
behavior without replacing the host Computer Use tool. Every other vendored file — including
all native binaries under `kernel/cua-windows/native/` — is byte-identical to
`0.3.0-rc.3`, which is what keeps the CUA wire protocol and the helper untouched.

- `kernel/cua/lib/index.js`
  - Rewrites imports to the embedded `cua`, `cua-windows`, and `zod` files.
  - Calls the optional backend `beforeDispatch` / `afterDispatch` hooks around native
    dispatch; 御屏 uses them for risk confirmation and sparse-UIA OCR enrichment.
  - Passes the resolved application identity to `beforeDispatch`, and re-enters the guard
    when `getApp` has to launch a not-yet-running application internally.
  - Lets `cuaAccess.authorizeWindowRead` verify that an extra OCR/Set-of-Mark observation
    belongs to an Agent's selected `appHandle`, a window observed for that application, and
    currently valid consent. Authorized observations and screenshots record window ids through
    `observedWindowIds`, which reads both observation shapes: `getState` returns an object while
    `listWindows` returns a bare array, and collecting only the object fields left every window
    listed by `listWindows` unreadable by the extra observers.
  - Exposes `cuaEmergency.abortAll`, which cancels in-flight native CUA operations and
    releases held synthetic inputs. The old `beforeDispatch` latch alone could only stop the
    next request.
  - Wires the fallback screenshot image target helper when a model route reports invalid
    image dimensions/byte budget.
  - Adds localized approval wording and forwards custom answer text for application and
    system-input approval cards. These changes are also in the embedded kernel even though
    they are not part of the original `0.3.0-rc.3` npm artifact.

- `kernel/cua/lib/bridge.js`
  - Rewrites the single `zod` import to the embedded copy. This is the whole difference; the
    `cua_run_code` sandbox surface it exports is unchanged.

- `kernel/cua/lib/native-client.js`
  - Rewrites the `zod` import, and adds `connectionFailureDetailed`, which appends the
    underlying failure text to the message body. A tool failure crosses the host boundary with
    only its message and code, so a diagnostic parked on `cause` never reaches the reader and
    the agent sees an opaque "Writing a helper request failed" instead of the real Win32
    condition. Transport behavior is unchanged.

- `kernel/cua-windows/lib/index.js`
  - Uses the embedded CUA/native-build/zod modules and updates the Windows native source
    lookup path to `packages/computer-use/cua-windows`.
  - Adds an ASCII-safe helper mirror for localized installation directories, helper stderr
    diagnostics, and the `beforeDispatch` / `afterDispatch` provider hooks.
  - Reads the helper's captured stderr without consuming it, appends it to a connection failure
    once, and names the concrete Win32 cause (`ERROR_PRIVILEGE_NOT_HELD`) when the helper dies
    creating or joining its lifetime Job. Same rationale as `native-client.js`: the host
    flattens `cause`, so the text has to be in the message. Diagnostics only — no dispatch
    change.

- `kernel/cua/assets/computer-use.md`
  - Upstream ships this file as the manual for its own `cua` tool, because that tool is the
    whole of the official product. 御屏 ships the same file to its users, so it is rewritten as
    the manual for 御屏: every upstream rule in Parts 1–3 is kept, and Part 4 documents the eight
    gain-layer tools, the observation-only / stop-control / pointer-mode session controls, and
    the risk-confirmation guard.
  - Two upstream sentences were narrowed rather than deleted, because read literally they
    forbade capabilities 御屏 provides: `cua_run_code` is not a scripted bypass (it drives the
    same governed `cua` interface), and `computer_screen` is the one permitted whole-desktop
    route (window-scoped capture stays the default).
  - The `DESCRIPTION` constant in `kernel/cua/lib/index.js` is widened to match, since it is what
    tells an Agent to load the skill before touching either tool family.

Before adopting a newer DSH release, re-export these packages from that release, reapply
the local changes above, update `engines.dsh` and the peer-dependency versions in
`package.json`, and run the verification suite. Do not widen `engines.dsh` without testing
the vendored imports and hooks against that release.

## Host compatibility (0.3.0-rc.2 / 0.3.0-rc.3)

The embedded kernel is 0.3.0-rc.3; `package.json` declares both 0.3.0-rc.2 and 0.3.0-rc.3 as
supported hosts. The rc.3 change that reaches an older host is the optional
`userQuestions.ask({ timeoutMs })` deadline (used by first-use and approval cards). The rc.2
host ignores that field. 御屏 keeps this adaptation outside `kernel/`, in
`src/host-compat.js`: on a detected rc.2 / non-native host it wraps the live
`userQuestions.ask` with a timer, aborts the combined signal when the deadline expires and
rejects with the host's own `UserQuestionError('ASK_TIMED_OUT')`. rc.3 hosts are never
patched. Host files and the installed DSH application are not modified.

The rc.3 JavaScript uses the same host services and events as rc.2
(`ctx.get`: userQuestions, profileContext, storageDomain, cuaInputPreference, subagents,
agents, configEditor, cuaPreviewPreference, cuaAnimationPreference, ptcRuntime, attachments,
llm; `ctx.inject`: tools, agents, systemPrompt, skills); only the optional `timeoutMs`
capability required this gain-layer shim. Native helper binaries (exe/DLLs) are upgraded to
rc.3 and run without a host-side dependency on rc.2.

rc.3 also flipped two kernel defaults: `Config.enabled` and `offerSkill`. Neither is overridden in
`kernel/`. `Config.enabled` is inert for 御屏 because only `installCua` is imported and the
embedded `cua` plugin entry is never mounted. `offerSkill` now defaults to `true`, which registers
the `computer-use` skill; 御屏 keeps that default because the skill states the handover, privacy,
untrusted-screen-text and irreversible-deletion rules that the `computer-use:dsh-cua` prompt
section does not, and `src/index.js` only forwards an explicit `offerSkill` config value.

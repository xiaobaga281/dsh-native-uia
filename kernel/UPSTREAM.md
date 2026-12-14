# Embedded kernel provenance

`kernel/cua`, `kernel/cua-windows`, and `kernel/computer-use` are vendored from the
DeepSeek Harness `0.3.0-rc.2` packages under their original MIT licenses. The embedded
`zod` copy is also MIT licensed. `kernel/computer-use/lib/index.js` matches the upstream
`@deepseek-ai/dsh-computer-use` file for this release.

Only the runtime entry points actually loaded by 御屏 are kept. Removed vendored files:
the unused `cua` secondary `api.js` / `protocol.js` entries, both kernel `locale/`
directories (the bundled JS has its own approval strings), and Zod's unused `mini`
build plus secondary `v4` / `classic` entry aliases. `cua/lib/bridge.js` is retained
because `cua_run_code` loads it dynamically by URL.

The other two files intentionally differ from the installed upstream release so that
御屏 can add behavior without replacing the host Computer Use tool:

- `kernel/cua/lib/index.js`
  - Rewrites imports to the embedded `cua`, `cua-windows`, and `zod` files.
  - Calls the optional backend `beforeDispatch` / `afterDispatch` hooks around native
    dispatch; 御屏 uses them for risk confirmation and sparse-UIA OCR enrichment.
  - Passes the resolved application identity to `beforeDispatch`, and re-enters the guard
    when `getApp` has to launch a not-yet-running application internally.
  - Lets `cuaAccess.authorizeWindowRead` verify that an extra OCR/Set-of-Mark observation
    belongs to an Agent's selected `appHandle`, a window observed for that application, and
    currently valid consent. Authorized observations and screenshots record window ids.
  - Exposes `cuaEmergency.abortAll`, which cancels in-flight native CUA operations and
    releases held synthetic inputs. The old `beforeDispatch` latch alone could only stop the
    next request.
  - Wires the fallback screenshot image target helper when a model route reports invalid
    image dimensions/byte budget.
  - Adds localized approval wording and forwards custom answer text for application and
    system-input approval cards. These changes are also in the embedded kernel even though
    they are not part of the original `0.3.0-rc.2` npm artifact.

- `kernel/cua-windows/lib/index.js`
  - Uses the embedded CUA/native-build/zod modules and updates the Windows native source
    lookup path to `packages/computer-use/cua-windows`.
  - Adds an ASCII-safe helper mirror for localized installation directories, helper stderr
    diagnostics, and the `beforeDispatch` / `afterDispatch` provider hooks.

Before adopting a newer DSH release, re-export these packages from that release, reapply
the local changes above, update `engines.dsh` and the peer-dependency versions in
`package.json`, and run the verification suite. Do not widen `engines.dsh` without testing
the vendored imports and hooks against that release.

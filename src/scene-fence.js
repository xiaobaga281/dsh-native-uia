const READS = new Set([
  'getCapabilities', 'listApps', 'findApps', 'getApp', 'listWindows',
  'getState', 'listActions', 'getActionSchema', 'screenshot', 'permissionStatus', 'applicationIcons', 'getHeldInputs',
]);
const releaseInput = (method) => method === 'releaseHeldInputs';

const caption = '当前操控窗口正有另一项操作在执行，本操作未派发；请等待前序操作结束后重试。';
const appCaption = '同一应用的键盘/焦点输入正在另一窗口执行，本操作未派发；请在当前步骤内重新读取并串行发送，或对不共享焦点的不同窗口使用元素点击（click(id)）与 computer_mouse 并行。';
const changed = '操控已被中止或会话已停用。本批次已停止，未派发该操作。';

/** Use the authenticated native application identity plus the physical HWND, never a session handle. */
const appKey = (identity) => (typeof identity === 'string' && /^[a-f0-9]{64}$/.test(identity) ? identity : null);

function physicalWindowKey(windowId) {
  const value = typeof windowId === 'number' && Number.isSafeInteger(windowId) ? String(windowId) : windowId;
  return typeof value === 'string' && /^[1-9][0-9]{0,9}$/.test(value) && Number(value) <= 0xffffffff ? value : null;
}

const BACKGROUND_WRITES = new Set([
  'click', 'drag', 'mouseMove', 'pressKey', 'typeText', 'toggleMouse',
  'sendKeyEvent', 'setValue', 'selectText', 'invoke', 'performAction',
]);
// The Windows alpha.1 official scroll uses SendInput even without useSystemInput.
// The gain pointer's window-message wheel reserves its own window lane in beginGainSceneWrite.
if (process.platform !== 'win32') BACKGROUND_WRITES.add('scroll');
const APP_SURFACE_WRITES = new Set(['pressKey', 'typeText', 'sendKeyEvent', 'setValue', 'selectText']);
// Focus-sensitive writes reserve the application even when addressed by HWND.
const clock_ = () => ({ serial: 0, writing: 0, shared: 0, uncertain: 0 });
const opaqueIdentity = (value) => typeof value === 'symbol' || (value !== null && typeof value === 'object');
// Reloading a module creates new functions, but the host deliberately keeps one ledger object
// so uncertainty cannot be cleared by reinstalling the plugin. Version the implementation so a
// clear legacy ledger can adopt corrected lane semantics without carrying old closures forward.
export const SCENE_LEDGER_REVISION = 3;

/**
 * Shared concurrent write-lane ledger for one plugin host instance.
 * Production uses concurrent lane coordination only (no strict/relaxed scene-fence mode);
 * uncertain native endings remain observable via recoveryStatus / needsRecovery.
 */
export function createSceneMutationLedger({ maxWindows = 256, maxApps = 128 } = {}) {
  const global = clock_();
  const all = clock_();
  const windows = new Map();
  const apps = new Map();
  let recoverable = 0;
  let stopEpoch = Object.freeze({ reason: 'initial' });
  const quarantined = new Set();

  const releaseQuarantine = (entry) => {
    if (!entry || entry.cleared) return false;
    entry.cleared = true;
    quarantined.delete(entry);
    if (entry.bound) {
      recoverable--;
      entry.bound = null;
    }
    all.uncertain--;
    all.serial++;
    for (const lane of entry.affected) {
      lane.uncertain--;
      lane.serial++;
    }
    return true;
  };

  function slot(slots, id, maximum) {
    if (id === null) return null;
    let value = slots.get(id);
    if (value === undefined) {
      if (slots.size >= maximum) {
        const unused = [...slots].find(([, current]) => !current.writing && !current.shared && !current.uncertain);
        if (!unused) return null;
        slots.delete(unused[0]);
      }
      value = clock_();
      slots.set(id, value);
    }
    return { slots, id, value };
  }

  function scoped(windowId, applicationId, appSurface = false) {
    const a = slot(apps, appKey(applicationId), maxApps);
    if (!a) return null;
    if (appSurface && (windowId === undefined || windowId === null || windowId === '')) return [a];
    const w = slot(windows, physicalWindowKey(windowId), maxWindows);
    // A pointer holds the HWND exclusively but shares the app with sibling pointers.
    // A focus writer holds both exclusively, regardless of who arrived first.
    a.shared = !appSurface;
    return w ? [a, w] : null;
  }

  function snapshot(lanes) {
    return lanes.map(({ slots, id, value }) => ({ slots, id, value, serial: value.serial }));
  }

  function same(lanes) {
    return lanes.every(({ slots, id, value, serial }) => slots.get(id) === value && value.serial === serial);
  }

  function unchanged(stamp) {
    if (!stamp) return false;
    return global.serial === stamp.global && same(stamp.lanes);
  }

  function stillObserved(stamp) {
    if (!stamp) return false;
    return unchanged(stamp) && global.writing === 0 && !global.uncertain
      && stamp.lanes.every(({ value }) => value.writing === 0 && !value.uncertain);
  }

  function reserve(lanes, needsProof = false) {
    const isGlobal = lanes === null;
    const strict = needsProof && needsProof !== 'writing';
    if (needsProof && (isGlobal ? all.writing || (strict && all.uncertain)
      : global.writing || (strict && global.uncertain) || lanes.some(({ value, shared }) =>
        value.writing || (!shared && value.shared) || (strict && value.uncertain)))) return null;
    all.serial++;
    all.writing++;
    if (isGlobal) {
      global.serial++;
      global.writing++;
    } else {
      for (const { value, shared } of lanes) {
        if (shared) { value.shared++; continue; }
        value.serial++;
        value.writing++;
      }
    }
    const serial = all.serial;
    const globalSerial = global.serial;
    const held = isGlobal ? [] : snapshot(lanes);
    const affected = isGlobal ? [global] : lanes.filter(lane => !lane.shared).map(({ value }) => value);
    let disposition = 'in-flight';
    let bound;
    let quarantineEntry = null;
    return {
      stillCurrent: () => disposition === 'in-flight'
        && (isGlobal ? serial === all.serial : globalSerial === global.serial && same(held)),
      bindRecovery({ provider, generation, operation } = {}) {
        if (bound || disposition !== 'in-flight' || ![provider, generation, operation].every(opaqueIdentity)) return null;
        const receipt = Object.freeze(Object.create(null));
        bound = { provider, generation, operation, receipt };
        return receipt;
      },
      confirmNoMoreDispatch(receipt, proof) {
        if (disposition !== 'quarantined' || !bound || !quarantineEntry || quarantineEntry.cleared || receipt !== bound.receipt
          || proof?.noMoreDispatch !== true || proof.provider !== bound.provider
          || proof.generation !== bound.generation || proof.operation !== bound.operation) return false;
        disposition = 'stopped';
        bound = undefined;
        const released = releaseQuarantine(quarantineEntry);
        quarantineEntry = null;
        return released;
      },
      finish({ uncertain = false } = {}) {
        if (disposition !== 'in-flight') return false;
        disposition = uncertain ? 'quarantined' : 'settled';
        all.writing--;
        if (!isGlobal) for (const lane of lanes) if (lane.shared) lane.value.shared--;
        if (uncertain) {
          all.uncertain++;
          if (bound) recoverable++;
          quarantineEntry = { affected, bound: bound ?? null, cleared: false };
          quarantined.add(quarantineEntry);
        } else {
          bound = undefined;
        }
        for (const lane of affected) {
          lane.writing--;
          if (uncertain) lane.uncertain++;
        }
        return true;
      },
    };
  }

  return {
    revision: SCENE_LEDGER_REVISION,
    getMode: () => 'off',
    setMode: () => false,
    isBusy: () => all.writing > 0,
    stopPrograms(reason = 'emergency_stop') { stopEpoch = Object.freeze({ reason }); },
    programEpoch() { return stopEpoch; },
    stamp(windowId, applicationId) {
      const lanes = scoped(windowId, applicationId);
      if (!lanes) return null;
      const value = { global: global.serial, lanes: snapshot(lanes) };
      return stillObserved(value) ? value : null;
    },
    stillObserved,
    unchanged,
    needsRecovery(windowId, applicationId) {
      return global.uncertain > 0 || (windows.get(physicalWindowKey(windowId))?.uncertain ?? 0) > 0
        || (apps.get(appKey(applicationId))?.uncertain ?? 0) > 0;
    },
    recoveryStatus() {
      const pendingCount = all.uncertain;
      if (pendingCount === 0) return { state: 'clear', pendingCount: 0, recoverableCount: 0 };
      return {
        state: pendingCount > recoverable ? 'restart-required' : 'awaiting-native-confirmation',
        pendingCount,
        recoverableCount: recoverable,
      };
    },
    begin(windowId, applicationId, { global: forceGlobal = false, appSurface = false, needsProof = false } = {}) {
      return reserve(forceGlobal ? null : scoped(windowId, applicationId, appSurface), needsProof);
    },
    /** For authorized gain writes: per-HWND lane by default, global lane for global requests. */
    beginExternal(windowId, { applicationId, global: forceGlobal = false } = {}) {
      const held = reserve(forceGlobal || physicalWindowKey(windowId) === null ? null : scoped(windowId, applicationId), 'writing');
      return held?.finish;
    },
  };
}

/**
 * Concurrent write-lane coordinator for the embedded CUA kernel:
 * independent HWNDs in separate apps execute concurrently, while same-HWND,
 * same-app, foreground, keyboard/paste, and unidentified writes serialize cleanly.
 */
export function createSceneFence({
  error = (code, message) => Object.assign(new Error(message), { code }),
  ledger = createSceneMutationLedger(),
} = {}) {
  const fail = (code = 'SCENE_REOBSERVE', appLane = false) => {
    throw error(code, code === 'SCENE_CHANGED' ? changed : appLane ? appCaption : caption);
  };
  return {
    stopPrograms(reason) { ledger.stopPrograms(reason); },
    startWrite(_exec, method, params, application, systemInput) {
      if (READS.has(method) || releaseInput(method)) return undefined;
      const appSurface = APP_SURFACE_WRITES.has(method);
      const globalHazard = !appKey(application)
        || (!appSurface && !physicalWindowKey(params?.windowId))
        || systemInput === true
        || params?.useSystemInput === true
        || !BACKGROUND_WRITES.has(method)
        || ['pressKey', 'sendKeyEvent', 'paste'].includes(method);
      const held = ledger.begin(params?.windowId, application, {
        global: globalHazard,
        appSurface,
        needsProof: 'writing',
      });
      if (!held) fail('SCENE_REOBSERVE', appSurface && !globalHazard);
      const offEpoch = ledger.programEpoch();
      return {
        guarded: true,
        assertCurrent() {
          if (ledger.programEpoch() !== offEpoch) fail('SCENE_CHANGED');
        },
        bindRecovery: held.bindRecovery,
        confirmNoMoreDispatch: held.confirmNoMoreDispatch,
        finish(result = {}) { return held.finish(result); },
      };
    },
    finishProgram() {},
  };
}

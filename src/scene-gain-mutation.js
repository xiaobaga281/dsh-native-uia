/**
 * Reserve existing gain-layer writes in the same scene ledger used by the embedded CUA.
 * This only invalidates observations; a receipt never grants permission or starts input.
 */
export function beginGainSceneWrite(ctx, windowId, { applicationId, global = false } = {}, boundBegin) {
  const fail = () => Object.assign(new Error('场景失效保护尚未就绪，未派发操作；请重新观察。'), { code: 'SCENE_REOBSERVE' });
  let begin;
  // The normal plugin binds the exact outer ledger; a standalone gain tool can lack one.
  try { begin = boundBegin ?? ctx.get?.('yupingSceneMutation'); }
  catch { throw fail(); }
  // An independent gain layer (without the embedded ledger) has no scene proof to invalidate.
  if (begin === undefined) return null;
  if (typeof begin !== 'function') throw fail();

  const reserve = (id, options) => {
    try {
      const finish = begin(id, options);
      return typeof finish === 'function' ? finish : null;
    } catch { return null; }
  };
  if (!global) {
    const finish = reserve(windowId, { applicationId, global: false });
    if (finish) return finish;
  }
  const finish = reserve(undefined, { global: true });
  if (!finish) throw fail();
  return finish;
}

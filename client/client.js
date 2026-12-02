window.__ModuleLoader__.load({
  id: 'dsh-native-uia',
  factory: (require) => {
    const module = { exports: {} };
    const exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });
    /* Only platform seed words may be required here. `require("zod")` is present in
       generated host artifacts but NOT in the plugin client module table, and a
       missing module at import time aborts the whole web boot. */
    const react = require('react');

    const PKG = 'dsh-native-uia';
    /** The page header carries this title; the settings region names itself from the same word. */
    const PANEL_TITLE = '御屏';
    const SERVICE = 'http://127.0.0.1:3099';
    /** Writes must carry this; the server refuses anything else. It is a CSRF marker, not a secret. */
    const API_HEADER = 'x-dsh-cua';
    const POLL_MS = 1500;

    const css = '.dsh-uia-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}'
      + '.dsh-uia-label{color:var(--dsw-alias-label-tertiary);font-size:12px}'
      + '.dsh-uia-note{color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:16px}'
      + '.dsh-uia-group{display:flex;flex-direction:column;gap:8px}'
      // Section rules turn the page into three readable bands instead of one undifferentiated
      // stack: appearance first, then the one behavioural switch, then facts that cannot be edited.
      + '.dsh-uia-section{display:flex;align-items:center;gap:8px;margin-top:2px;color:var(--dsw-alias-label-tertiary);font-size:11px;font-weight:600;letter-spacing:.08em;line-height:16px}'
      + '.dsh-uia-section::after{content:"";flex:1;height:1px;background:var(--dsw-alias-border-l2);opacity:.6}'
      // Transitions on the control itself: a border and a colour change with no transition read as
      // a jump, and a jump on every click is what "not smooth" meant. 120 ms is under the threshold
      // where a control feels laggy but long enough to be perceived as movement.
      + '.dsh-uia-btn{font:inherit;font-size:12px;line-height:18px;padding:2px 10px;border-radius:6px;border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;transition:border-color 120ms ease,color 120ms ease,background-color 120ms ease}'
      + '.dsh-uia-btn:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}'
      + '.dsh-uia-btn[data-on=true]{border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-brand-primary)}'
      // The pressed state is shown the moment the click lands, before the server answers: without
      // it the control is inert for a whole poll interval and reads as "the click did nothing".
      + '.dsh-uia-btn[data-pending=true]{border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-brand-primary);opacity:.65;cursor:progress}'
      + '.dsh-uia-btn:disabled{opacity:.5;cursor:default}'
      + '.dsh-uia-sw{width:22px;height:22px;padding:0;border-radius:50%;border:1px solid var(--dsw-alias-border-l2);cursor:pointer;box-shadow:inset 0 0 0 1px #ffffff2e;transition:box-shadow 120ms ease,opacity 120ms ease}'
      + '.dsh-uia-sw[data-on=true]{box-shadow:inset 0 0 0 1px #ffffff2e,0 0 0 2px var(--dsw-alias-bg-layer-1),0 0 0 3px var(--dsw-alias-label-primary)}'
      + '.dsh-uia-sw[data-pending=true]{opacity:.65;cursor:progress}'
      + '.dsh-uia-warn{color:var(--dsw-alias-state-warn-primary);font-size:12px}'
      + '.dsh-uia-cfg{display:flex;flex-direction:column;gap:10px;font-size:13px;line-height:20px;color:var(--dsw-alias-label-primary)}'
      + '.dsh-uia-kv{display:grid;grid-template-columns:auto 1fr;gap:2px 14px;font-size:12px;line-height:18px}'
      + '.dsh-uia-k{color:var(--dsw-alias-label-tertiary)}'
      + '.dsh-uia-v{color:var(--dsw-alias-label-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}'
      + '.dsh-uia-atmo{height:3px;border-radius:2px;margin-top:2px;opacity:.85;transition:background 160ms ease}';
    const tagId = 'dsh-native-uia-ui/detail.css';
    if (typeof document !== 'undefined' && document.querySelector(`style[data-plugin-css=${JSON.stringify(tagId)}]`) === null) {
      const tag = document.createElement('style');
      tag.dataset.plugin = 'dsh-native-uia-ui';
      tag.dataset.pluginCss = tagId;
      tag.textContent = css;
      document.head.appendChild(tag);
    }

    const h = react.createElement;

    const MODES = [
      { id: 'background', label: '后台', hint: '不动鼠标、不抢焦点' },
      { id: 'auto', label: '自动', hint: '按目标控件择路' },
      { id: 'foreground', label: '前台', hint: '移动真实鼠标' },
    ];

    /**
     * Poll the loopback service while the panel is on screen. The service answers a 400-byte
     * summary; there is no stream because the panel does not need one, and an EventSource would
     * keep a socket open for a page nobody is looking at once they leave it.
     *
     * `apply` writes one field into the local summary immediately. The panel needs it because the
     * poll is 1.5 s: a click that only took effect on the next poll left the control unchanged for
     * a whole interval, which reads as a dead button. The write is optimistic -- the caller rolls it
     * back if the action fails, and the next poll replaces the whole object anyway.
     */
    function useSummary(enabled) {
      const [summary, setSummary] = react.useState(null);
      const [error, setError] = react.useState('');
      const pullRef = react.useRef(null);
      react.useEffect(() => {
        if (enabled !== true) return undefined;
        let alive = true;
        let timer = null;
        const pull = async () => {
          try {
            const res = await fetch(`${SERVICE}/api/summary`, { cache: 'no-store' });
            if (res.ok !== true) throw new Error(`HTTP ${res.status}`);
            const data = await res.json();
            if (alive) {
              setSummary(data);
              setError('');
            }
          } catch {
            if (alive) setError('本机状态接口未响应：插件未激活，或 127.0.0.1:3099 被占用');
          }
        };
        pullRef.current = pull;
        const tick = () => {
          if (alive === false) return;
          void pull();
          timer = setTimeout(tick, document.visibilityState === 'hidden' ? POLL_MS * 4 : POLL_MS);
        };
        tick();
        const onVisible = () => { if (document.visibilityState === 'visible') void pull(); };
        document.addEventListener('visibilitychange', onVisible);
        return () => {
          alive = false;
          pullRef.current = null;
          if (timer !== null) clearTimeout(timer);
          document.removeEventListener('visibilitychange', onVisible);
        };
      }, [enabled]);
      const apply = (patch) => {
        setSummary((prev) => (prev === null ? prev : { ...prev, ...patch }));
      };
      /** Ask for a fresh summary now instead of waiting for the next tick. */
      const refresh = () => {
        const pull = pullRef.current;
        if (pull !== null) void pull();
      };
      return { summary, error, apply, refresh };
    }

    async function send(body) {
      const res = await fetch(`${SERVICE}/api/action`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', [API_HEADER]: '1' },
        body: JSON.stringify(body),
      });
      return res.json();
    }

    /** Milliseconds as the person reads them: 20 s, 5 分钟. */
    function humanMs(ms) {
      if (typeof ms !== 'number' || Number.isFinite(ms) !== true) return '—';
      if (ms < 60000) return `${Math.round(ms / 1000)} 秒`;
      return `${Math.round(ms / 60000)} 分钟`;
    }

    /**
     * The bundle's config block. Rendered by the plugin page itself (keyed by package name), so it
     * is the one place on the page that writes: element-action delivery, the ambient palette,
     * capsule shape, mist and capture exclusion are the settings that can change at runtime, and all
     * five persist to settings.json. Everything else here is a fact read back from the process --
     * printing it as a disabled control would suggest it can be edited from here.
     */
    function ConfigPanel() {
      const { summary, error, apply, refresh } = useSummary(true);
      const mode = summary?.pointerMode ?? 'background';
      const cfg = summary?.config ?? null;
      const themeId = summary?.theme ?? cfg?.defaultTheme ?? 'brand';
      const themes = cfg?.themes ?? [];
      const styles = cfg?.styles ?? [];
      const styleId = summary?.style ?? cfg?.defaultStyle ?? 'orb';
      const activeTheme = themes.find((t) => t.id === themeId) ?? null;
      // No stop control here: stopping belongs to Esc, which is watched by the always-idle overlay
      // on a 40 ms poll with an edge latch, so it lands even while a long OCR or batch is running.
      // A button that can only work between commands is the weaker of the two.
      /**
       * One write path for all five settings.
       *
       * Fire-and-forget would move the control only on the next poll -- up to 1.5 s later, with no
       * feedback in between: the click lands, nothing changes, then the highlight jumps. The field
       * is therefore written locally first (the control moves on the click), the in-flight control
       * shows a pending state, and a failure puts the previous value back with the reason attached.
       * `busy` is the field being written, so two rows cannot both look pending from one click.
       */
      const [pending, setPending] = react.useState(null);
      const [failed, setFailed] = react.useState('');
      const commit = async (field, value, body) => {
        const before = summary?.[field];
        if (value === before) return;
        setFailed('');
        setPending(field);
        apply({ [field]: value });
        try {
          const outcome = await send(body);
          if (outcome?.ok === false) throw new Error(outcome.error ?? '操作被拒绝');
          // Pull once now: the optimistic value is already right, and this makes the rest of the
          // summary (config facts, killed/running) agree without waiting for the next tick.
          refresh();
        } catch (cause) {
          apply({ [field]: before });
          setFailed(String(cause?.message ?? cause));
        } finally {
          setPending(null);
        }
      };
      const onMode = (next) => void commit('pointerMode', next, { kind: 'mode', mode: next });
      const onTheme = (next) => void commit('theme', next, { kind: 'theme', theme: next });
      const onStyle = (next) => void commit('style', next, { kind: 'style', style: next });
      // The smoke is decoration, so it gets a plain on/off rather than joining the shape row: it is
      // an independent axis (any shape can have it), and mixing it into the shape buttons would read
      // as a fifth shape.
      const mistOn = summary?.mist !== false;
      const onMist = (next) => void commit('mist', next, { kind: 'mist', mist: next });
      // Capture exclusion is a privacy guard, not a look: keep it on its own row in 行为. The
      // optimistic field is published by Store.summary(), so the button moves on the click and
      // rolls back through the same commit path as the other settings.
      const captureOn = summary?.captureExclude !== false;
      const onCapture = (next) => void commit('captureExclude', next, { kind: 'capture', captureExclude: next });
      return h('section', { className: 'dsh-uia-cfg', 'aria-label': `${PANEL_TITLE}设置` },
        h('div', { className: 'dsh-uia-group' },
          h('div', { className: 'dsh-uia-section', role: 'heading', 'aria-level': 3 }, '外观'),
          themes.length === 0 ? null : h('div', { className: 'dsh-uia-row' },
            h('span', { className: 'dsh-uia-label' }, '氛围光'),
            themes.map((t) => h('button', {
              key: t.id,
              type: 'button',
              className: 'dsh-uia-sw',
              'data-on': themeId === t.id ? 'true' : undefined,
              'data-pending': pending === 'theme' && themeId === t.id ? 'true' : undefined,
              'aria-label': `氛围光：${t.name}`,
              'aria-pressed': themeId === t.id ? 'true' : 'false',
              title: t.name,
              style: { background: `linear-gradient(135deg, ${t.ringFrom}, ${t.ringTo})` },
              onClick: () => onTheme(t.id),
            }))),
          activeTheme === null ? null : h('div', {
            className: 'dsh-uia-atmo',
            title: activeTheme.name,
            style: { background: `linear-gradient(90deg, transparent, ${activeTheme.ringFrom}, ${activeTheme.ringTo}, transparent)` },
          }),
          styles.length === 0 ? null : h('div', { className: 'dsh-uia-row' },
            h('span', { className: 'dsh-uia-label' }, '胶囊'),
            styles.map((s) => h('button', {
              key: s.id,
              type: 'button',
              className: 'dsh-uia-btn',
              'data-on': styleId === s.id ? 'true' : undefined,
              'data-pending': pending === 'style' && styleId === s.id ? 'true' : undefined,
              'aria-pressed': styleId === s.id ? 'true' : 'false',
              title: s.hint,
              onClick: () => onStyle(s.id),
            }, s.name))),
          h('div', { className: 'dsh-uia-row' },
            h('span', { className: 'dsh-uia-label' }, '薄云'),
            h('button', {
              type: 'button',
              className: 'dsh-uia-btn',
              'data-on': mistOn ? 'true' : undefined,
              'data-pending': pending === 'mist' ? 'true' : undefined,
              'aria-pressed': mistOn ? 'true' : 'false',
              title: mistOn ? '底缘薄云正在显示，点击关闭' : '底缘薄云已关闭，点击开启',
              onClick: () => onMist(!mistOn),
            }, mistOn ? '开' : '关'))),
        h('div', { className: 'dsh-uia-group' },
          h('div', { className: 'dsh-uia-section', role: 'heading', 'aria-level': 3 }, '行为'),
          h('div', { className: 'dsh-uia-row' },
            h('span', {
              className: 'dsh-uia-label',
              title: '只影响 computer_act 与批次的元素动作；computer_click / computer_type 的 ref 路径仍按各自默认',
            }, '元素动作投递'),
            h('span', { className: 'dsh-uia-note' }, '仅元素动作与批次'),
            MODES.map((m) => h('button', {
              key: m.id,
              type: 'button',
              className: 'dsh-uia-btn',
              'data-on': mode === m.id ? 'true' : undefined,
              'data-pending': pending === 'pointerMode' && mode === m.id ? 'true' : undefined,
              'aria-pressed': mode === m.id ? 'true' : 'false',
              title: m.hint,
              onClick: () => onMode(m.id),
            }, m.label))),
          h('div', { className: 'dsh-uia-row' },
            h('span', {
              className: 'dsh-uia-label',
              title: '开：胶囊和屏边氛围光仍显示在物理屏幕上，但截屏/录屏拍不到；关：录屏可见，computer_capture 会在截图瞬间临时隐藏它',
            }, '截屏排除'),
            h('span', { className: 'dsh-uia-note' }, captureOn ? '录屏不可见' : '录屏可见'),
            h('button', {
              type: 'button',
              className: 'dsh-uia-btn',
              'data-on': captureOn ? 'true' : undefined,
              'data-pending': pending === 'captureExclude' ? 'true' : undefined,
              'aria-pressed': captureOn ? 'true' : 'false',
              title: captureOn ? '截屏排除已开启，点击关闭' : '截屏排除已关闭，点击开启',
              onClick: () => onCapture(!captureOn),
            }, captureOn ? '开' : '关'))),
        cfg === null ? null : h('div', { className: 'dsh-uia-group' },
          h('div', { className: 'dsh-uia-section', role: 'heading', 'aria-level': 3 }, '启动参数（只读）'),
          h('div', { className: 'dsh-uia-kv' },
            h('span', { className: 'dsh-uia-k' }, '监听'), h('span', { className: 'dsh-uia-v' }, `${cfg.host}:${cfg.port}`),
            h('span', { className: 'dsh-uia-k' }, '只读'), h('span', { className: 'dsh-uia-v' }, cfg.readOnly ? '开' : '关'),
            h('span', { className: 'dsh-uia-k' }, '租约'), h('span', { className: 'dsh-uia-v' }, humanMs(cfg.leaseMs)),
            h('span', { className: 'dsh-uia-k' }, '空转'), h('span', { className: 'dsh-uia-v' }, humanMs(cfg.idleMs)))),
        error === '' ? null : h('div', { className: 'dsh-uia-warn' }, error),
        // A refused write has to say so: the control already snapped back, and without a reason the
        // person would read that snap-back as another glitch.
        failed === '' ? null : h('div', { className: 'dsh-uia-warn' }, `未生效：${failed}`));
    }

    const inject = ['slots'];

    function apply(ctx) {
      ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
        name: 'plugins.bundle.config',
        key: PKG,
        order: 40,
      }, ConfigPanel));
    }

    exports.apply = apply;
    exports.inject = inject;
    return module.exports;
  },
});

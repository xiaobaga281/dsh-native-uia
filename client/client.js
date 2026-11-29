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
    const SERVICE = 'http://127.0.0.1:3099';
    /** Writes must carry this; the server refuses anything else. It is a CSRF marker, not a secret. */
    const API_HEADER = 'x-dsh-cua';
    const POLL_MS = 1500;

    const css = '.dsh-uia-panel{display:flex;flex-direction:column;gap:8px;padding:12px 14px;border:1px solid var(--dsw-alias-border-l2);border-radius:10px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font-size:13px;line-height:20px}'
      + '.dsh-uia-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap}'
      + '.dsh-uia-name{font-weight:600}'
      + '.dsh-uia-chip{padding:0 8px;border-radius:9px;font-size:12px;line-height:18px;border:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary)}'
      + '.dsh-uia-chip[data-tone=live]{color:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary)}'
      + '.dsh-uia-chip[data-tone=stopped]{color:var(--dsw-alias-state-error-primary);border-color:var(--dsw-alias-state-error-primary)}'
      + '.dsh-uia-meta{color:var(--dsw-alias-label-tertiary);font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}'
      + '.dsh-uia-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}'
      + '.dsh-uia-label{color:var(--dsw-alias-label-tertiary);font-size:12px}'
      + '.dsh-uia-btn{font:inherit;font-size:12px;line-height:18px;padding:2px 10px;border-radius:6px;border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer}'
      + '.dsh-uia-btn:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}'
      + '.dsh-uia-btn[data-on=true]{border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-brand-primary)}'
      + '.dsh-uia-stop{margin-left:auto;border-color:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-state-error-primary)}'
      + '.dsh-uia-stop:disabled{opacity:.45;cursor:default}'
      + '.dsh-uia-log{margin:0;padding:6px 8px;list-style:none;border-radius:6px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px;max-height:66px;overflow:hidden}'
      + '.dsh-uia-log li{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}'
      + '.dsh-uia-warn{color:var(--dsw-alias-state-warn-primary);font-size:12px}'
      + '.dsh-uia-cfg{display:flex;flex-direction:column;gap:8px;font-size:13px;line-height:20px;color:var(--dsw-alias-label-primary)}'
      + '.dsh-uia-kv{display:grid;grid-template-columns:auto 1fr;gap:2px 14px;font-size:12px;line-height:18px}'
      + '.dsh-uia-k{color:var(--dsw-alias-label-tertiary)}'
      + '.dsh-uia-v{color:var(--dsw-alias-label-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}'
      + '.dsh-uia-hint{color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px}'
      + '.dsh-uia-sw{width:22px;height:22px;padding:0;border-radius:50%;border:1px solid var(--dsw-alias-border-l2);cursor:pointer;box-shadow:inset 0 0 0 1px #ffffff2e}'
      + '.dsh-uia-sw[data-on=true]{box-shadow:inset 0 0 0 1px #ffffff2e,0 0 0 2px var(--dsw-alias-bg-layer-1),0 0 0 3px var(--dsw-alias-label-primary)}'
      + '.dsh-uia-atmo{height:3px;border-radius:2px;margin-top:2px;opacity:.85}';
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

    /** Our own bundle page only: every plugin's detail page renders this slot. */
    function isOwnPage(subject) {
      if (subject === null || typeof subject !== 'object') return false;
      if (subject.kind !== 'bundle' && subject.kind !== 'row') return false;
      return subject.pkg?.name === PKG;
    }

    /**
     * Poll the loopback service while the panel is on screen. The service answers a 400-byte
     * summary; there is no stream because the panel does not need one, and an EventSource would
     * keep a socket open for a page nobody is looking at once they leave it.
     */
    function useSummary(enabled) {
      const [summary, setSummary] = react.useState(null);
      const [error, setError] = react.useState('');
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
          if (timer !== null) clearTimeout(timer);
          document.removeEventListener('visibilitychange', onVisible);
        };
      }, [enabled]);
      return { summary, error };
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

    function modeLabel(id) {
      const hit = MODES.find((m) => m.id === id);
      return hit === undefined ? '后台' : hit.label;
    }

    function DetailPanel({ subject }) {
      const mine = isOwnPage(subject);
      const { summary, error } = useSummary(mine);
      if (!mine) return null;

      const running = summary?.running === true;
      const killed = summary?.killed === true;
      const tone = killed ? 'stopped' : running ? 'live' : 'idle';
      const stateText = killed ? '已停止' : running ? (summary?.busy === true ? '正在执行' : '运行中') : '空闲';
      const target = summary?.target ?? null;
      const steps = summary?.steps ?? 0;
      const last = summary?.lastStep ?? null;
      const log = Array.isArray(summary?.log) ? summary.log : [];

      return h('section', { className: 'dsh-uia-panel' },
        h('div', { className: 'dsh-uia-head' },
          h('span', { className: 'dsh-uia-name' }, '御屏'),
          h('span', { className: 'dsh-uia-chip', 'data-tone': tone }, stateText),
          h('span', { className: 'dsh-uia-meta' },
            target === null
              ? (summary === null ? '读取中…' : `尚未指定窗口 · 已执行 ${steps} 步`)
              : `${target.appName || '窗口'} · ${target.title || ''} · 已执行 ${steps} 步`)),
        last === null ? null : h('div', { className: 'dsh-uia-meta' }, `最近一步：${last.label || '—'}${last.status ? `（${last.status}）` : ''}`),
        h('div', { className: 'dsh-uia-row' },
          h('span', { className: 'dsh-uia-label' }, `投递方式：${modeLabel(summary?.pointerMode)}`),
          h('button', {
            type: 'button',
            className: 'dsh-uia-btn dsh-uia-stop',
            disabled: running !== true && killed !== true,
            onClick: () => { void send({ kind: 'kill' }); },
          }, '停止本轮')),
        error === '' ? null : h('div', { className: 'dsh-uia-warn' }, error),
        log.length === 0 ? null : h('ul', { className: 'dsh-uia-log' },
          log.map((line, index) => h('li', { key: `${line.at}-${index}`, title: line.text }, `${line.at} ${line.text}`))));
    }

    /**
     * The bundle's config block. Rendered by the plugin page itself (keyed by package name), so it
     * is the one place on the page that writes: pointerMode and the ambient palette are the two
     * settings that can change at runtime, and both are persisted to settings.json. Everything else
     * here is a fact read back from the process — printing it as a disabled control would suggest it
     * can be edited from here.
     */
    function ConfigPanel() {
      const { summary, error } = useSummary(true);
      const mode = summary?.pointerMode ?? 'background';
      const cfg = summary?.config ?? null;
      const themeId = summary?.theme ?? cfg?.defaultTheme ?? 'brand';
      const themes = cfg?.themes ?? [];
      const activeTheme = themes.find((t) => t.id === themeId) ?? null;
      const onMode = (next) => {
        if (next === mode) return;
        void send({ kind: 'mode', mode: next });
      };
      const onTheme = (next) => {
        if (next === themeId) return;
        void send({ kind: 'theme', theme: next });
      };
      return h('section', { className: 'dsh-uia-cfg' },
        themes.length === 0 ? null : h('div', { className: 'dsh-uia-row' },
          h('span', { className: 'dsh-uia-label' }, '氛围光'),
          themes.map((t) => h('button', {
            key: t.id,
            type: 'button',
            className: 'dsh-uia-sw',
            'data-on': themeId === t.id ? 'true' : undefined,
            title: `${t.name} · 氛围光 ${t.ringFrom} → ${t.ringTo}`,
            style: { background: `linear-gradient(135deg, ${t.ringFrom}, ${t.ringTo})` },
            onClick: () => onTheme(t.id),
          }))),
        activeTheme === null ? null : h('div', {
          className: 'dsh-uia-atmo',
          title: `${activeTheme.name} 的氛围光`,
          style: { background: `linear-gradient(90deg, transparent, ${activeTheme.ringFrom}, ${activeTheme.ringTo}, transparent)` },
        }),
        h('p', { className: 'dsh-uia-hint' }, '这里只换氛围光，胶囊壳色先保持不变。立即生效，并写进 settings.json。'),
        h('div', { className: 'dsh-uia-row' },
          h('span', { className: 'dsh-uia-label' }, '投递方式'),
          MODES.map((m) => h('button', {
            key: m.id,
            type: 'button',
            className: 'dsh-uia-btn',
            'data-on': mode === m.id ? 'true' : undefined,
            title: m.hint,
            onClick: () => onMode(m.id),
          }, m.label))),
        h('p', { className: 'dsh-uia-hint' }, '这一项改完立即生效，并写进 settings.json，重启后仍是它。'),
        cfg === null ? null : h('div', { className: 'dsh-uia-kv' },
          h('span', { className: 'dsh-uia-k' }, '监听'), h('span', { className: 'dsh-uia-v' }, `${cfg.host}:${cfg.port}（只绑本机，同时是单实例锁）`),
          h('span', { className: 'dsh-uia-k' }, '只读观察'), h('span', { className: 'dsh-uia-v' }, cfg.readOnly ? '开（DSH_NATIVE_UIA_READ_ONLY=1）' : '关'),
          h('span', { className: 'dsh-uia-k' }, '租约'), h('span', { className: 'dsh-uia-v' }, `${humanMs(cfg.leaseMs)}（DSH_NATIVE_UIA_LEASE_MS）`),
          h('span', { className: 'dsh-uia-k' }, '空转自熄'), h('span', { className: 'dsh-uia-v' }, `${humanMs(cfg.idleMs)}（DSH_NATIVE_UIA_IDLE_MS）`)),
        h('p', { className: 'dsh-uia-hint' }, '监听地址、只读模式与两个时长来自启动配置，改它们要改环境变量并重启宿主。'),
        error === '' ? null : h('div', { className: 'dsh-uia-warn' }, error));
    }

    const inject = ['slots'];

    function apply(ctx) {
      ctx.slots.inject('plugins.detail.section', () => ctx.slots.register({
        name: 'plugins.detail.section',
        id: 'native-uia-status',
        order: 40,
      }, DetailPanel));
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

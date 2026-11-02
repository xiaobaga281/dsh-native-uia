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
    const jsx = require('react/jsx-runtime');

    const css = '.dsh-uia-container{background:transparent;width:100%;height:100%;display:flex;flex-direction:column;overflow:hidden}'
      + '.dsh-uia-iframe{background:transparent;border:none;width:100%;height:100%;display:block}'
      + '.dsh-uia-down{padding:16px;font:13px/1.6 system-ui,sans-serif;color:#9a9aa2}'
      + '.dsh-uia-down b{color:#9a9aa2;font-weight:600}';
    const tagId = 'dsh-native-uia-ui/control.css';
    if (typeof document !== 'undefined' && document.querySelector(`style[data-plugin-css=${JSON.stringify(tagId)}]`) === null) {
      const tag = document.createElement('style');
      tag.dataset.plugin = 'dsh-native-uia-ui';
      tag.dataset.pluginCss = tagId;
      tag.textContent = css;
      document.head.appendChild(tag);
    }

    const CONTROL_URL = 'http://127.0.0.1:3099/';
    const RETRY_MS = 3000;

    function ComputerControlView() {
      const [attempt, setAttempt] = (0, react.useState)(0);
      const [failed, setFailed] = (0, react.useState)(false);
      (0, react.useEffect)(() => {
        setAttempt((a) => a + 1);
      }, []);
      (0, react.useEffect)(() => {
        if (failed === false) return undefined;
        const timer = setTimeout(() => {
          setFailed(false);
          setAttempt((a) => a + 1);
        }, RETRY_MS);
        return () => clearTimeout(timer);
      }, [failed]);
      if (failed) {
        return jsx.jsx('div', {
          className: 'dsh-uia-container',
          children: jsx.jsx('div', {
            className: 'dsh-uia-down',
            children: jsx.jsx('b', { children: '桌面操控服务未响应' }),
          }),
        });
      }
      return jsx.jsx('div', {
        className: 'dsh-uia-container',
        children: jsx.jsx('iframe', {
          key: attempt,
          src: `${CONTROL_URL}?attempt=${attempt}`,
          className: 'dsh-uia-iframe',
          title: '御屏',
          sandbox: 'allow-scripts allow-same-origin allow-forms',
          onError: () => setFailed(true),
        }),
      });
    }

    const inject = ['slots'];

    function apply(ctx) {
      ctx.slots.inject('conversation.view', () => ctx.slots.register({
        name: 'conversation.view',
        id: 'native-uia-control',
        order: 60,
        label: '御屏',
        registrant: 'dsh-native-uia',
      }, ComputerControlView));
    }

    exports.apply = apply;
    exports.inject = inject;
    return module.exports;
  },
});

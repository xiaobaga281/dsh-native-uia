// registerExtension installs a static definition for the whole program stack
// and rebuilds it on every change. Agent/turn-bound reads need a live inclusion.
// Only our actual scoped text-read definitions are eligible, never same-named
// replacements. Image-first (computer_annotate), desktop-wide (computer_screen),
// stateful popup or input tools stay outside the program view.
const reads = new WeakSet();
const names = ['computer_find', 'computer_wait', 'computer_parse'];

export function markProgramRead(tool) {
  if (names.includes(tool.name)) reads.add(tool);
}

export function includeProgramReads(registry, tools) {
  if (typeof registry.include !== 'function' || typeof tools?.get !== 'function') return;
  function get(name, agent) {
    if (!agent || !names.includes(name) || tools.get('cua_run_code', agent) !== registry.entry) return;
    const tool = tools.get(name, agent);
    if (reads.has(tool)) return tool;
  }
  // PTC pins the visible definitions per ToolStep and rechecks identity on dispatch.
  // Reuse the wrapper intact, including authorization, finalization and cancellation.
  return registry.include({
    get,
    getAll: agent => names.map(name => get(name, agent)).filter(Boolean),
  });
}

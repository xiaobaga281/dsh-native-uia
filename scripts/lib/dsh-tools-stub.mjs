// ESM resolve/load hook used by scripts/load-tools.mjs. The host package
// `@deepseek-ai/dsh-tools` is provided by DSH itself and is not installed here, so the load test
// substitutes a one-line defineTool: the point is to prove the tool modules RESOLVE and every
// handler builds against its bindings, not to re-test the host SDK.
const STUB = 'data:text/javascript,' + encodeURIComponent(
  'export const defineTool = (definition) => ({ ...definition, __stub: true });\n',
);

export async function resolve(specifier, context, next) {
  if (specifier === '@deepseek-ai/dsh-tools') {
    return { url: STUB, shortCircuit: true };
  }
  return next(specifier, context);
}

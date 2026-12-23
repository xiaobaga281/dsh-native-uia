/**
 * Project a Zod JSON Schema into the JSON Schema subset that PTC's SDK type
 * renderer accepts. The renderer returns the whole type as `unknown` when it
 * meets a single unsupported keyword. Zod emits draft metadata, `$defs`/`$ref`,
 * nullable type arrays, `anyOf`, and validation constraints; these are useful
 * to native validators but not expressible in the small TypeScript projection.
 *
 * This is a display-only projection. `parseRequest()` still validates every
 * argument with the original Zod schema before any native operation runs.
 */
const ANNOTATIONS = ['description', 'title'];

function annotation(node) {
	return Object.fromEntries(ANNOTATIONS.filter((key) => typeof node[key] === 'string').map((key) => [key, node[key]]));
}

function visit(node) {
	if (node === null || typeof node !== 'object' || Array.isArray(node)) return {};
	// Zod reuses one JSON value definition through $defs/$ref. PTC cannot render a
	// recursive type, so leave this unconstrained: jsonSchemaToTs renders a node
	// without type/oneOf as the existing `JsonValue` alias.
	if (node.$ref !== undefined) return {};
	const base = annotation(node);
	if (Array.isArray(node.anyOf)) return {...base, oneOf: node.anyOf.map(visit)};
	if (Array.isArray(node.type)) return {...base, oneOf: node.type.map((type) => ({type}))};
	if (Array.isArray(node.oneOf)) return {...base, oneOf: node.oneOf.map(visit)};
	const out = {...base};
	for (const key of ['type', 'enum', 'const']) if (node[key] !== undefined) out[key] = node[key];
	if (node.properties !== undefined) {
		out.properties = Object.fromEntries(Object.entries(node.properties).map(([key, value]) => [key, visit(value)]));
	}
	if (node.items !== undefined) out.items = visit(node.items);
	if (node.additionalProperties !== undefined) {
		out.additionalProperties = typeof node.additionalProperties === 'object'
			? visit(node.additionalProperties) : node.additionalProperties;
	}
	if (Array.isArray(node.required)) out.required = [...node.required];
	return out;
}

/** Return the schema shape PTC's `jsonSchemaToTs` can render without falling back to `unknown`. */
export function toPtcParameterSchema(schema) {
	return visit(schema);
}

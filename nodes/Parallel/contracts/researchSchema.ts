import type { IDataObject } from 'n8n-workflow';
import { jsonParse } from 'n8n-workflow';

export const researchValueKey = 'value';
const schemaMaps = new Set([
	'$defs',
	'definitions',
	'properties',
	'patternProperties',
	'dependentSchemas',
	'dependencies',
]);
const schemaLists = new Set(['allOf', 'anyOf', 'oneOf', 'prefixItems', 'items']);
const schemaChildren = new Set([
	'items',
	'additionalItems',
	'additionalProperties',
	'unevaluatedItems',
	'unevaluatedProperties',
	'propertyNames',
	'contains',
	'contentSchema',
	'not',
	'if',
	'then',
	'else',
]);

export function isSchemaObject(value: unknown): value is IDataObject {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasOwn(object: IDataObject, key: string): boolean {
	return Object.prototype.hasOwnProperty.call(object, key);
}

export function acceptsResearchRoot(schema: IDataObject): boolean {
	return schema.type === 'object' && hasOwn(schema, 'properties') && !hasOwn(schema, 'anyOf');
}

function childPointer(parent: string, key: string): string {
	const token = key.replace(/~/g, '~0').replace(/\//g, '~1');
	return `${parent}/${token}`;
}

function visitSchemas<Scope>(
	node: IDataObject,
	pointer: string,
	parent: Scope,
	visit: (node: IDataObject, pointer: string, parent: Scope) => Scope,
): void {
	const scope = visit(node, pointer, parent);
	for (const [keyword, value] of Object.entries(node)) {
		const path = childPointer(pointer, keyword);
		if (
			(schemaMaps.has(keyword) && isSchemaObject(value)) ||
			(schemaLists.has(keyword) && Array.isArray(value))
		) {
			for (const [key, spec] of Object.entries(value)) {
				if (isSchemaObject(spec)) visitSchemas(spec, childPointer(path, key), scope, visit);
			}
		} else if (schemaChildren.has(keyword) && isSchemaObject(value)) {
			visitSchemas(value, path, scope, visit);
		}
	}
}

const modernDrafts = new Set([
	'https://json-schema.org/draft/2019-09/schema',
	'https://json-schema.org/draft/2020-12/schema',
]);
const referenceScopeKeywords = new Set(['$schema', '$id', '$dynamicRef', '$recursiveRef']);

function localReferencePointer(ref: string): string | undefined {
	if (!ref.startsWith('#/')) return undefined;
	try {
		return decodeURIComponent(ref.slice(1));
	} catch {
		// A malformed reference has to remain visible to the API.
		return undefined;
	}
}

function inlineTrueDefinitions(root: IDataObject, dialect: unknown): boolean {
	if (
		dialect !== undefined &&
		(typeof dialect !== 'string' || !modernDrafts.has(dialect.replace(/#$/, '')))
	) {
		return false;
	}
	type Definition = { container: string; entries: IDataObject; name: string; pointer: string };
	const definitions = new Map<string, Definition>();
	for (const container of ['$defs', 'definitions']) {
		const entries = root[container];
		if (!isSchemaObject(entries)) continue;
		for (const [name, value] of Object.entries(entries)) {
			if (value !== true) continue;
			const pointer = childPointer(childPointer('', container), name);
			definitions.set(pointer, { container, entries, name, pointer });
		}
	}
	if (!definitions.size) return false;

	const schemas = new Set<IDataObject>();
	function collectSchema(node: IDataObject): void {
		schemas.add(node);
	}
	visitSchemas(root, '', undefined, collectSchema);
	const uses = new Map<IDataObject, Definition>();
	for (const node of schemas) {
		const ref = node.$ref;
		if (!hasOwn(node, 'type') || typeof ref !== 'string') continue;
		const pointer = localReferencePointer(ref);
		const definition = pointer === undefined ? undefined : definitions.get(pointer);
		if (definition) uses.set(node, definition);
	}
	if (!uses.size) return false;
	const removableDefinitions = new Set(uses.values());

	// A true definition adds no constraint alongside an evaluated type. Only
	// schema positions can reference it, including targets under extension keys.
	for (const node of schemas) {
		for (const keyword of referenceScopeKeywords) {
			if (typeof node[keyword] === 'string') return false;
		}
		if (typeof node.$ref !== 'string' || uses.has(node)) continue;
		const pointer = localReferencePointer(node.$ref);
		if (pointer === undefined) return false;
		for (const { pointer: target } of removableDefinitions) {
			if (
				pointer === target ||
				target.startsWith(`${pointer}/`) ||
				pointer.startsWith(`${target}/`)
			) {
				return false;
			}
		}
		const target = findPointerTarget(root, pointer);
		if (target && !schemas.has(target.node)) {
			visitSchemas(target.node, pointer, undefined, collectSchema);
		}
	}

	for (const node of uses.keys()) delete node.$ref;
	for (const { container, entries, name } of removableDefinitions) {
		delete entries[name];
		if (Object.keys(entries).length === 0) delete root[container];
	}
	return true;
}

function resolveUri(id: string, base: string): URL | undefined {
	try {
		return new URL(id, base);
	} catch {
		return undefined;
	}
}

interface LocatedSchema {
	node: IDataObject;
	resource: string;
}

function findPointerTarget(
	root: IDataObject,
	pointer: string,
	resource = '',
	schemas?: ReadonlyMap<string, LocatedSchema>,
): LocatedSchema | undefined {
	let value: unknown = root;
	let path = '';
	for (const token of pointer.slice(1).split('/')) {
		const key = token.replace(/~1/g, '/').replace(/~0/g, '~');
		if (Array.isArray(value) && /^(0|[1-9]\d*)$/.test(key)) value = value[Number(key)];
		else if (isSchemaObject(value) && hasOwn(value, key)) value = value[key];
		else return undefined;
		resource = schemas?.get(path)?.resource ?? resource;
		path += `/${token}`;
	}
	return isSchemaObject(value) ? { node: value, resource } : undefined;
}

function relocateReferences(
	root: IDataObject,
	idKey: string,
	keepRootDefinitions: boolean,
): IDataObject {
	// Use an in-memory base for relative identifiers. No references are fetched.
	const base = 'https://schema.invalid/';
	const resources = new Map<string, string>();
	const anchors = new Map<string, string>();
	const schemas = new Map<string, LocatedSchema>();
	const nodes: LocatedSchema[] = [];
	function register(node: IDataObject, pointer: string, parent: string): string {
		const existing = schemas.get(pointer);
		if (existing) return existing.resource;
		const id = node[idKey];
		const uri = typeof id === 'string' ? resolveUri(id, parent) : undefined;
		const resource = uri ? uri.href.split('#')[0] : parent;
		if (uri?.hash) anchors.set(uri.href, pointer);
		else if (uri) resources.set(resource, pointer);
		for (const anchor of [node.$anchor, node.$dynamicAnchor]) {
			if (typeof anchor === 'string') anchors.set(`${resource}#${anchor}`, pointer);
		}
		const located = { node, resource };
		schemas.set(pointer, located);
		nodes.push(located);
		return resource;
	}
	visitSchemas(root, '', base, register);

	const refNames = new Map<string, string>();
	const definitions: IDataObject = {};
	const reserved = keepRootDefinitions && isSchemaObject(root.$defs) ? root.$defs : {};
	const keepRootPointers = keepRootDefinitions && nodes.every(({ node }) => !hasOwn(node, idKey));
	let nextDefinition = 0;
	for (const { node, resource } of nodes) {
		const ref = node.$ref;
		if (typeof ref !== 'string') continue;
		const uri = resolveUri(ref, resource);
		if (!uri) continue;
		const document = uri.href.split('#')[0];
		const pointer =
			resources.get(document) ?? (document === base && ref.startsWith('#') ? '' : undefined);
		let fragment: string;
		try {
			fragment = decodeURIComponent(uri.hash.slice(1));
		} catch {
			continue;
		}
		const target =
			!fragment || fragment.startsWith('/')
				? pointer === undefined
					? undefined
					: `${pointer}${fragment}`
				: anchors.get(`${document}#${fragment}`);
		if (target === undefined) continue;
		let located = schemas.get(target);
		if (!located) {
			// A JSON Pointer may name a schema stored under an extension keyword.
			located = findPointerTarget(root, target, document, schemas);
			if (!located) continue;
			visitSchemas(located.node, target, located.resource, register);
		}
		// Strict preflight cannot decode escaped pointers when a $ref has siblings.
		const plainRootPointer = ref === `#${fragment}` && /^\/\$defs\/[^/~]*$/.test(fragment);
		if (keepRootPointers && resource === base && plainRootPointer) continue;
		let name = refNames.get(target);
		if (!name) {
			do {
				name = `saved${nextDefinition++}`;
			} while (hasOwn(reserved, name));
			refNames.set(target, name);
			definitions[name] = located.node;
		}
		node.$ref = `#/$defs/${name}`;
	}
	if (refNames.size) {
		// Every relocated reference starts at the new root, outside the old URI scopes.
		for (const { node } of nodes) delete node[idKey];
	}
	return definitions;
}

export function prepareResearchSchema(schema: IDataObject, wrap: boolean): IDataObject {
	const { $schema, ...root } = structuredClone(schema);
	const idKey = typeof $schema === 'string' && $schema.includes('/draft-04/') ? 'id' : '$id';
	const reduced = inlineTrueDefinitions(root, $schema);
	// Research hoists only root $defs when it combines the answer and citation schemas.
	// Keep pointer targets there so they survive that second wrapping step.
	const definitions = relocateReferences(root, idKey, !wrap);
	const hasRelocatedReferences = Object.keys(definitions).length > 0;
	if (!wrap) {
		if (!hasRelocatedReferences && !reduced) return schema;
		if ($schema !== undefined) root.$schema = $schema;
		if (!hasRelocatedReferences) return root;
		// A definition may point to the original root. Keep the new definitions off
		// that object so the serialized schema has references instead of a cycle.
		return {
			...root,
			$defs: { ...(isSchemaObject(root.$defs) ? root.$defs : {}), ...definitions },
		};
	}

	const envelope: IDataObject = {
		type: 'object',
		properties: { [researchValueKey]: hasRelocatedReferences || reduced ? root : schema },
		required: [researchValueKey],
		additionalProperties: false,
	};
	if ($schema !== undefined) envelope.$schema = $schema;
	if (hasRelocatedReferences) envelope.$defs = definitions;
	return envelope;
}

export function unwrapResearchAnswer(content: string, reference: string): string {
	const errorMessage = `Parallel Research returned an invalid structured answer${reference}.`;
	const envelope = jsonParse<unknown>(content, { errorMessage });
	if (
		!isSchemaObject(envelope) ||
		!hasOwn(envelope, researchValueKey) ||
		Object.keys(envelope).length !== 1
	) {
		throw new Error(errorMessage);
	}
	// The one known property name contains no colon. Keep the original value tokens,
	// including numbers that would lose precision if we parsed and reserialized them.
	const answer = content.slice(content.indexOf(':') + 1, content.lastIndexOf('}')).trim();
	jsonParse(answer, { errorMessage });
	return answer;
}

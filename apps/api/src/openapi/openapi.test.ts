import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants.js';
import { CONTROLLERS } from '../app.js';
import { buildOpenApiDocument, ROUTES } from './document.js';

const UNPREFIXED = new Set(['GET /health', 'GET /openapi.json']);

/** Routes the app really serves, read from the Nest decorators. */
function servedRoutes(): string[] {
  const out: string[] = [];
  for (const controller of CONTROLLERS) {
    const base = String(Reflect.getMetadata(PATH_METADATA, controller) ?? '');
    const proto = controller.prototype as unknown as Record<string, unknown>;
    for (const key of Object.getOwnPropertyNames(proto)) {
      const handler = proto[key];
      if (key === 'constructor' || typeof handler !== 'function') continue;
      const method = Reflect.getMetadata(METHOD_METADATA, handler) as RequestMethod | undefined;
      if (method === undefined) continue;
      const sub = String(Reflect.getMetadata(PATH_METADATA, handler) ?? '/');
      const path = `/${[base, sub].map((p) => p.replace(/^\/|\/$/g, '')).filter(Boolean).join('/')}`;
      const verb = RequestMethod[method];
      // SCIM describes itself through its own discovery routes (ADR 0068), so it is not in the OpenAPI document.
      if (path.startsWith('/scim/')) continue;
      out.push(UNPREFIXED.has(`${verb} ${path}`) ? `${verb} ${path}` : `${verb} /v1${path}`);
    }
  }
  return out.sort();
}

describe('OpenAPI document', () => {
  const doc = buildOpenApiDocument('0.0.0-test') as {
    openapi: string;
    paths: Record<string, Record<string, { operationId: string; security?: unknown[]; responses: Record<string, unknown> }>>;
    components: { schemas: Record<string, unknown> };
  };

  it('documents exactly the routes the app serves', () => {
    const documented = ROUTES.map((r) => `${r.method.toUpperCase()} ${r.path}`).sort();
    assert.deepEqual(documented, servedRoutes());
  });

  it('is OpenAPI 3.1 with every $ref pointing at a component', () => {
    assert.equal(doc.openapi, '3.1.0');
    const text = JSON.stringify(doc);
    const refs = [...text.matchAll(/"\$ref":"([^"]+)"/g)].map((m) => m[1] ?? '');
    assert.ok(refs.length > 10);
    for (const ref of refs) {
      assert.match(ref, /^#\/components\/schemas\//, ref);
      assert.ok(ref.slice('#/components/schemas/'.length) in doc.components.schemas, `${ref} exists`);
    }
    assert.ok(!text.includes('"$schema"') && !text.includes('"$defs"'));
  });

  it('gives each operation a unique id and marks public routes', () => {
    const ops = Object.values(doc.paths).flatMap((p) => Object.values(p));
    const ids = ops.map((o) => o.operationId);
    assert.equal(new Set(ids).size, ids.length);
    assert.deepEqual(doc.paths['/health']?.['get']?.security, []);
    assert.equal(doc.paths['/v1/projects']?.['get']?.security, undefined, 'uses the global bearer requirement');
    assert.ok(doc.paths['/v1/projects/{projectId}/runs']?.['post']?.responses['401']);
  });

  it('publishes request bodies with their validation rules', () => {
    const run = doc.components.schemas['StartRunRequest'] as { properties: Record<string, unknown>; additionalProperties: boolean };
    assert.ok('paths' in run.properties && 'wait' in run.properties);
    assert.equal(run.additionalProperties, false);
  });
});

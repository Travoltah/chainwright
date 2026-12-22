#!/usr/bin/env node
/**
 * Copies the flow-format reference (docs/reference/flow-format.md) into the MCP server as
 * apps/mcp/src/flow-format.generated.ts, so the `chainwright://reference/flow-format` resource works without the
 * repository (ADR 0046). The MCP tests fail when the copy is out of date; run this from the repository root:
 *
 *   npm run sync:mcp-reference
 */
import { readFileSync, writeFileSync } from 'node:fs';

const SOURCE = 'docs/reference/flow-format.md';
const TARGET = 'apps/mcp/src/flow-format.generated.ts';

const text = readFileSync(SOURCE, 'utf8').replace(/\r\n/g, '\n');
const out = [
  `// Generated from ${SOURCE} by scripts/sync-mcp-reference.mjs. Do not edit; run npm run sync:mcp-reference.`,
  `export const FLOW_FORMAT_SOURCE = ${JSON.stringify(SOURCE)};`,
  `export const FLOW_FORMAT = ${JSON.stringify(text)};`,
  '',
].join('\n');
writeFileSync(TARGET, out);
console.log(`Wrote ${TARGET} from ${SOURCE} (${text.length} characters).`);

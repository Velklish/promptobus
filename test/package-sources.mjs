import { parseSync, Visitor } from 'oxc-parser';
import { readdirSync } from 'node:fs';
import path from 'node:path';

export function tsFiles(root) {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory() && entry.name.endsWith('.ts'))
    .map((entry) => path.join(entry.parentPath, entry.name));
}

function parse(text, file) {
  const { program, errors } = parseSync(file, text);
  if (errors.length) throw new Error(`${file}: ${errors.map((error) => error.message).join('; ')}`);
  return program;
}

export function hookImports(text) {
  return parse(text, 'install.js')
    .body.filter((node) => node.type === 'ImportDeclaration' && node.source.value === '../dist/hooks.js')
    .flatMap((node) => node.specifiers.map((item) => item.imported?.name));
}

export function installDeclaration(source, harness) {
  const driver = parse(source, `driver-${harness}.js`)
    .body.flatMap((node) => node.declaration?.declarations ?? [])
    .find((item) => item.id.name === `${harness}Driver`);
  const field = (object, key) => object?.properties?.find((item) => item.key?.name === key)?.value;
  const hooks = field(driver?.init, 'installHooks');
  if (!hooks) throw new Error(`${harness}: missing installHooks declaration`);
  return {
    text: source.slice(hooks.start, hooks.end),
    busEvent: field(hooks, 'busEvent')?.name,
    guardEvents: field(hooks, 'guardEvents')?.elements?.map((node) => node.name),
  };
}

export function specifiersOf(text, file = 'fixture.ts') {
  const program = parse(text, file);
  const found = [];
  function record(node) {
    if (typeof node?.value === 'string') found.push(node.value);
    else if (node?.type === 'TemplateLiteral' && !node.expressions.length) found.push(node.quasis[0].value.cooked);
  }
  const from = (node) => record(node.source);
  new Visitor({
    ImportDeclaration: from,
    ExportNamedDeclaration: from,
    ExportAllDeclaration: from,
    ImportExpression: from,
    TSImportType: from,
    TSExternalModuleReference: (node) => record(node.expression),
    CallExpression({ callee, arguments: args }) {
      if (callee.name === 'require' || callee.property?.name === 'require') record(args[0]);
    },
  }).visit(program);
  return found;
}

/**
 * Static half of the log check (#184, R13), used by a test in each app.
 *
 * An ESLint rule that reads every `logger.*` / `console.*` call and reports an
 * argument that can carry a transaction description, a merchant, a raw import
 * row, a description-based holding key or a third-party error message.
 *
 * Allowed: ids, counts (`x.length`), codes, `describeError(err)` and
 * `safeSymbol(symbol)` from @bliss/shared/log-safety.
 *
 * It judges names, not data flow: do not rename a value to get past it.
 */

const fs = require('fs');
const path = require('path');

const LOG_OBJECTS = new Set(['logger', 'console', 'log']);
const LOG_METHODS = new Set(['error', 'warn', 'info', 'http', 'verbose', 'debug', 'silly', 'log', 'trace', 'dir']);
const SAFE_CALLS = new Set(['describeError', 'safeSymbol', 'Boolean']);

const TEXT_NAME = /^(?:\w*descriptions?|merchant(?:Name|Label)?s?|rawName|matchName|normalizedName|reasoning|classificationReasoning|processingError|rawData|rawJson|updateDiff)$/i;
const SYMBOL_NAME = /^(?:symbols?|\w+Symbols?)$/;
const ERROR_NAME = /^(?:e|ex|err|error|\w+(?:Err|Error))$/;
const ERROR_TEXT_NAME = /^(?:message|errBody|errText|errorText|errorMessage|detail)$/;

// Whole request bodies, job payloads and event data.
const BAG_NAME = /^(?:\w*payload|jobData|body|data|returnvalue)$/i;

function classifyName(name) {
  if (TEXT_NAME.test(name)) return 'text';
  if (SYMBOL_NAME.test(name)) return 'symbol';
  if (ERROR_NAME.test(name)) return 'error';
  if (ERROR_TEXT_NAME.test(name)) return 'errorText';
  if (BAG_NAME.test(name)) return 'bag';
  return null;
}

const HINT = {
  text: 'log an id or a count instead',
  symbol: 'wrap it in safeSymbol()',
  error: 'wrap it in describeError()',
  bag: 'log the ids you need, not the whole payload',
  errorText: 'use describeError(err), or a code',
};

const propName = (node) => (!node.computed && node.property.type === 'Identifier' ? node.property.name : null);

/** Calls `report(node, kind)` for every unsafe leaf of a log argument. */
function inspect(node, report) {
  if (!node) return;
  switch (node.type) {
    case 'Literal':
    case 'TemplateElement':
      return;
    case 'Identifier': {
      const kind = classifyName(node.name);
      if (kind) report(node, kind);
      return;
    }
    case 'ChainExpression':
      inspect(node.expression, report);
      return;
    case 'MemberExpression': {
      const name = propName(node);
      if (name === 'length' || name === 'size') return;
      if (name === 'stack') { report(node, 'errorText'); return; }
      const kind = name && classifyName(name);
      if (kind) { report(node, kind); return; }
      // `err.code`, `err.status` are fine; `rawData.foo`, `symbol[0]` are not.
      const root = node.object.type === 'Identifier' ? node.object.name : propName(node.object.type === 'MemberExpression' ? node.object : { computed: true });
      const rootKind = root && classifyName(root);
      if (rootKind === 'text' || rootKind === 'symbol') { report(node, rootKind); return; }
      if (node.computed) inspect(node.property, report);
      return;
    }
    case 'CallExpression': {
      const callee = node.callee;
      if (callee.type === 'Identifier' && SAFE_CALLS.has(callee.name)) return;
      if (node.arguments.some((a) => a.type === 'Identifier' && SAFE_CALLS.has(a.name))) return; // xs.map(safeSymbol)
      if (callee.type === 'MemberExpression') {
        if (callee.object.name === 'Object' && propName(callee) === 'keys') return; // field names, not values
        inspect(callee.object, report);
      }
      node.arguments.forEach((arg) => inspect(arg, report));
      return;
    }
    case 'UnaryExpression':
      if (node.operator === '!' || node.operator === 'typeof') return;
      inspect(node.argument, report);
      return;
    case 'BinaryExpression':
      if (node.operator !== '+') return; // comparisons yield booleans, arithmetic numbers
      inspect(node.left, report);
      inspect(node.right, report);
      return;
    case 'LogicalExpression':
      inspect(node.left, report);
      inspect(node.right, report);
      return;
    case 'ConditionalExpression':
      inspect(node.consequent, report);
      inspect(node.alternate, report);
      return;
    case 'TemplateLiteral':
      node.expressions.forEach((e) => inspect(e, report));
      return;
    case 'ObjectExpression':
      node.properties.forEach((p) => inspect(p.type === 'Property' ? p.value : p.argument, report));
      return;
    case 'ArrayExpression':
      node.elements.forEach((e) => inspect(e, report));
      return;
    case 'SpreadElement':
      // `{ ...result }` prints whatever the object holds.
      if (/^(?:result|row|job|item)$/.test(node.argument.name || '')) { report(node.argument, 'bag'); return; }
      inspect(node.argument, report);
      return;
    case 'AwaitExpression':
      inspect(node.argument, report);
      return;
    case 'ArrowFunctionExpression':
      inspect(node.body, report);
      return;
    case 'NewExpression':
      node.arguments.forEach((arg) => inspect(arg, report));
      return;
    default:
  }
}

// Local functions that forward their arguments to the logger.
const LOG_WRAPPERS = new Set(['warnThrottled']);

const isLogCall = (node) => LOG_WRAPPERS.has(node.callee.name) || (node.callee.type === 'MemberExpression'
  && node.callee.object.type === 'Identifier'
  && LOG_OBJECTS.has(node.callee.object.name)
  && LOG_METHODS.has(propName(node.callee)));

const rule = {
  meta: { type: 'problem', schema: [] },
  create: (context) => ({
    CallExpression(node) {
      if (!isLogCall(node)) return;
      node.arguments.forEach((arg) => inspect(arg, (leaf, kind) => {
        context.report({ node: leaf, message: `${context.sourceCode.getText(leaf)} in a log call: ${HINT[kind]}` });
      }));
    },
  }),
};

/** Lint source text. `Linter` comes from the calling app's own eslint. */
function checkSource(Linter, code, { sourceType = 'module' } = {}) {
  const linter = new Linter();
  return linter.verify(code, [{
    files: ['**/*'],
    languageOptions: { ecmaVersion: 'latest', sourceType, parserOptions: { ecmaFeatures: { jsx: true } } },
    linterOptions: { reportUnusedDisableDirectives: 'off', noInlineConfig: true },
    plugins: { logs: { rules: { safe: rule } } },
    rules: { 'logs/safe': 'error' },
  }], { filename: 'source.js' }).filter((m) => m.ruleId === 'logs/safe' || m.fatal).map((m) => `${m.line}: ${m.message}`);
}

function listSources(entry) {
  if (fs.statSync(entry).isFile()) return [entry];
  return fs.readdirSync(entry, { withFileTypes: true }).flatMap((d) => {
    if (d.name === '__tests__' || d.name === 'node_modules') return [];
    const full = path.join(entry, d.name);
    if (d.isDirectory()) return listSources(full);
    return /\.(?:js|mjs|cjs)$/.test(d.name) ? [full] : [];
  });
}

/** @returns {{ files: number, problems: string[] }} */
function checkPaths(Linter, root, entries, options) {
  const files = entries.flatMap((entry) => listSources(path.join(root, entry)));
  const problems = files.flatMap((file) => checkSource(Linter, fs.readFileSync(file, 'utf8'), options)
    .map((p) => `${path.relative(root, file)}:${p}`));
  return { files: files.length, problems };
}

module.exports = { checkSource, checkPaths, inspect, isLogCall };

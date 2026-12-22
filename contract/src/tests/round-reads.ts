// Adapted from the roster-wide regression in #365. Inspect the generated
// contract, including shared helpers and paths the replay fixtures don't take.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import { Contract } from '../wallet/contract.js';
import { makeWitnesses } from '../wallet/witnesses.js';

// Use the compiler's JS syntax tree for query boundaries (nested expressions
// can also contain arrays). Refuse dynamic programs and unknown root accesses.
function queries(root: ts.Node) {
  const programs: string[][] = [];
  function visit(node: ts.Node) {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
        && node.expression.name.text === 'queryLedgerState') {
      const ops = node.arguments[2];
      assert.ok(ops && ts.isArrayLiteralExpression(ops), 'expected a literal ledger program');
      programs.push(ops.elements.map(op => op.getText().replace(/\s+/g, '')));
    }
    ts.forEachChild(node, visit);
  }
  visit(root);
  return programs;
}

// In Compact 0.37 the first two index keys are the row and column.
// Read them from the generated getters so a layout change can't hide a read.
function cell(idx: string) {
  const path = /path:\[([^\]]+)\]/.exec(idx)?.[1];
  assert.ok(idx.startsWith('{idx:') && path, idx);
  const keys = [...path.matchAll(/\.toValue\((\d+)n\)/g)].map(m => m[1]);
  assert.equal(keys.length, 2, path);
  return keys.join(',');
}

test('account circuits only increment round and never pin it in a read', t => {
  const js = readFileSync(new URL('../../contracts/managed/account/contract/index.js', import.meta.url), 'utf8');
  const source = ts.createSourceFile('index.js', js, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const contract = source.statements.find(n => ts.isClassDeclaration(n) && n.name?.text === 'Contract');
  const reader = source.statements.find(n => ts.isFunctionDeclaration(n) && n.name?.text === 'ledger');
  assert.ok(contract && reader);
  const programs = queries(contract);
  assert.equal(programs.length + queries(reader).length, queries(source).length, 'unexpected query outside Contract or ledger');
  const names = Object.keys(new Contract(makeWitnesses()).impureCircuits);
  assert.ok(names.length > 0);
  const body = contract.getText();
  for (const name of names) assert.ok(body.includes(name + ': async ('), name);

  function getterCell(name: string) {
    const getters: ts.Node[] = [];
    function visit(node: ts.Node) {
      if (ts.isGetAccessor(node) && node.name.getText() === name) getters.push(node);
      ts.forEachChild(node, visit);
    }
    visit(reader);
    assert.equal(getters.length, 1, name);
    const reads = queries(getters[0]);
    assert.equal(reads.length, 1, name);
    assert.equal(reads[0][0], '{dup:{n:0}}');
    return cell(reads[0][1]);
  }
  const round = getterCell('round'), inbox = getterCell('inbox_count');
  const reads: string[] = [];
  let increments = 0;
  for (const ops of programs) {
    const [first, second, third] = ops;
    const pins = ops.some(op => op.startsWith('{popeq:'));
    if (first === '{dup:{n:0}}') {
      assert.ok(pins && second.includes('pushPath:false'), 'unknown ledger read');
      reads.push(cell(second));
    } else if (first.startsWith('{idx:') && first.includes('pushPath:true')) {
      assert.ok(!pins, 'a ledger write also pins a value');
      if (second.startsWith('{addi:') && cell(first) === round) {
        assert.ok(ops.length === 3 && third.startsWith('{ins:'), 'unexpected round increment');
        increments++;
      }
    } else {
      // Context and effects live below the account on the query stack.
      const context = (first === '{dup:{n:2}}' && second.startsWith('{idx:'))
        || (first.startsWith('{push:') && second === '{dup:{n:3}}' && third.startsWith('{idx:'));
      assert.ok(context || (first.startsWith('{swap:') && !pins), 'unrecognised query ' + first);
    }
  }
  t.diagnostic(names.length + ' circuits, ' + programs.length + ' queries, ' + reads.length + ' ledger reads');
  assert.equal(reads.filter(key => key === round).length, 0, 'pinned round reads');
  assert.ok(increments > 0, 'no round increment found');
  assert.ok(reads.includes(inbox), 'positive control failed to detect inbox_count reads');
});

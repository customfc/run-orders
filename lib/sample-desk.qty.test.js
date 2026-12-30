const test = require('node:test');
const assert = require('node:assert');
const { askText } = require('./sample-desk');
const leg = (...lines) => ({ mode: 'label', dock: 'Graybar Rd', lines: lines.map(([qty, name]) => ({ qty, name })) });

test('one of each colour keeps the one-piece wording', () => {
  assert.match(askText('1', leg([1, 'Oak'], [1, 'Ash'])), /One piece per colour, cut down/);
});
test('3 of one colour asks for 3 pieces and never says one piece', () => {
  const t = askText('1538', leg([3, 'Cozy White']));
  assert.match(t, /3 x Cozy White/);
  assert.match(t, /That's 3 pieces of the same colour, each cut down/);
  assert.doesNotMatch(t, /one piece per colour/i);
});
test('mixed quantities point at the list', () => {
  const t = askText('2', leg([2, 'Oak'], [1, 'Ash']));
  assert.match(t, /number of pieces shown for each colour, each cut down/);
  assert.doesNotMatch(t, /one piece per colour/i);
});

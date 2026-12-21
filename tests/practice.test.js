import test from 'node:test';
import assert from 'node:assert/strict';
import { freshQuestions, tooSimilar } from '../src/utils/practice.js';

const teacher = [{ text: 'Which HTML tag is used to create a hyperlink?', options: ['<a>', '<p>', '<div>', '<img>'], correctIndex: 0 }];

test('a reworded copy of a teacher question is dropped', () => {
  const gen = [{ text: 'To create a hyperlink in HTML, which tag do you use?', options: ['<a>', '<span>', '<ul>', '<br>'], correctIndex: 0 }];
  assert.equal(freshQuestions(gen, teacher).length, 0);
});

test('a question about another part of the lesson is kept', () => {
  const gen = [{ text: 'What does the alt attribute of an image give to screen readers?', options: ['A text description', 'The file size', 'A border', 'The link'], correctIndex: 0 }];
  assert.equal(freshQuestions(gen, teacher).length, 1);
});

test('two generated questions that match each other keep only one', () => {
  const q = { text: 'What does CSS stand for in web design?', options: ['Cascading Style Sheets', 'Computer Style Sheets', 'Creative Style System', 'Colour Sheet Syntax'], correctIndex: 0 };
  assert.equal(freshQuestions([q, { ...q }], []).length, 1);
});

test('unrelated text is not similar', () => {
  assert.equal(tooSimilar('How do loops repeat code', 'Which tag makes a table row'), false);
});

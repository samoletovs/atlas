const { readFileSync } = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const { test } = require('node:test');
const ts = require('typescript');

const sourcePath = path.resolve(__dirname, '../../src/lib/spacedReview.ts');
const compiled = ts.transpileModule(readFileSync(sourcePath, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const prefix = 'atlas-spaced-review-pending:["reader","repo"]:';
const review = { step: 1, updatedAt: '2026-01-02T00:00:00.000Z', dueAt: '2026-01-05T00:00:00.000Z' };
const advanced = { step: 2, updatedAt: '2026-01-03T00:00:00.000Z', dueAt: '2026-01-10T00:00:00.000Z' };

function setup(updateLessonState) {
  const entries = new Map();
  const localStorage = {
    get length() { return entries.size; },
    key(index) { return [...entries.keys()][index] ?? null; },
    getItem(key) { return entries.get(key) ?? null; },
    setItem(key, value) { entries.set(key, value); },
    removeItem(key) { entries.delete(key); },
  };
  const exports = {};
  vm.runInNewContext(compiled, {
    exports, localStorage,
    require(name) {
      if (name === './api') return { updateLessonState };
      throw new Error(name);
    },
  }, { filename: sourcePath });
  const put = (key, value) => localStorage.setItem(prefix + key, JSON.stringify({ lessonId: 'lesson', review: value }));
  return { entries, put, sync: () => exports.syncReviews('reader', 'repo') };
}

test('preserves same-card updates added or changed while a request is in flight', async () => {
  let release;
  const waiting = new Promise(resolve => { release = resolve; });
  const store = setup(async () => { await waiting; return { id: 'lesson', review }; });
  store.put('original', review);
  const syncing = store.sync();
  store.put('original', advanced);
  store.put('new', advanced);
  release();
  await syncing;
  assert.equal(JSON.parse(store.entries.get(prefix + 'original')).review.step, 2);
  assert.equal(JSON.parse(store.entries.get(prefix + 'new')).review.step, 2);
});

test('retains a review when the response is older despite a higher server cadence', async () => {
  const older = { ...advanced, updatedAt: '2026-01-01T00:00:00.000Z' };
  const store = setup(async () => ({ id: 'lesson', review: older }));
  store.put('original', review);
  await assert.rejects(store.sync());
  assert.ok(store.entries.has(prefix + 'original'));
});

test('removes only acknowledged or fully superseded reviews', async () => {
  for (const response of [review, advanced, { ...advanced, updatedAt: review.updatedAt }]) {
    const store = setup(async () => ({ id: 'lesson', review: response }));
    store.put('original', review);
    await store.sync();
    assert.equal(store.entries.size, 0);
  }
});

test('retains reviews without a matching server acknowledgement', async () => {
  for (const response of [null, { ...review, dueAt: '2026-01-06T00:00:00.000Z' }, { ...review, step: 0 },
    { ...advanced, dueAt: advanced.updatedAt }]) {
    const store = setup(async () => ({ id: 'lesson', review: response }));
    store.put('original', review);
    await assert.rejects(store.sync());
    assert.ok(store.entries.has(prefix + 'original'));
  }
});

test('retains the whole snapshot when a later update fails', async () => {
  for (const fail of [async () => { throw new Error('offline'); }, async () => ({ id: 'lesson', review: null })]) {
    let calls = 0;
    const store = setup(async () => ++calls === 1 ? { id: 'lesson', review } : fail());
    store.put('first', review);
    store.put('second', advanced);
    await assert.rejects(store.sync());
    assert.equal(store.entries.size, 2);
  }
});

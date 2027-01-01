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
    exports, localStorage, crypto: { randomUUID: () => 'new' },
    require(name) {
      if (name === './api') return { updateLessonState };
      throw new Error(name);
    },
  }, { filename: sourcePath });
  const put = (key, value) => localStorage.setItem(prefix + key, JSON.stringify({ lessonId: 'lesson', review: value }));
  return {
    entries, put, sync: () => exports.syncReviews('reader', 'repo'),
    due: lesson => exports.listDueReviewCards('reader', 'repo', [lesson]),
    mark: lesson => exports.markReviewDone('reader', 'repo', lesson),
  };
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
  await assert.rejects(syncing, /not confirmed/);
  assert.equal(JSON.parse(store.entries.get(prefix + 'original')).review.step, 2);
  assert.equal(JSON.parse(store.entries.get(prefix + 'new')).review.step, 2);
});

test('retains a review when the response is older despite a higher server cadence', async () => {
  const older = { ...advanced, updatedAt: '2026-01-01T00:00:00.000Z' };
  const store = setup(async () => ({ id: 'lesson', review: older }));
  store.put('original', review);
  await assert.rejects(store.sync(), error => {
    assert.equal(error.lessons[0].review.step, 2);
    return true;
  });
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

test('prefers the higher cadence for equal timestamps in either pending order', () => {
  const lower = { step: 1, updatedAt: '2000-01-01T00:00:00.000Z', dueAt: '2000-01-02T00:00:00.000Z' };
  const higher = { ...lower, step: 2 };
  for (const pair of [[lower, higher], [higher, lower]]) {
    const store = setup(async () => { throw new Error('unexpected request'); });
    store.put('first', pair[0]);
    store.put('second', pair[1]);
    const lesson = { id: 'lesson', created_at: '2026-01-01T00:00:00.000Z' };
    assert.equal(store.due(lesson)[0].step, 2);
    store.mark(lesson);
    assert.equal(JSON.parse(store.entries.get(prefix + 'new')).review.step, 3);
  }
});

test('prefers the account cadence over a newer lower-step pending update', () => {
  const store = setup(async () => { throw new Error('unexpected request'); });
  store.put('stale', { ...review, updatedAt: '2026-01-03T00:00:00.000Z' });
  const lesson = { id: 'lesson', created_at: '2026-01-01T00:00:00.000Z', review: advanced };
  assert.equal(store.due(lesson)[0].step, 2);
  store.mark(lesson);
  assert.equal(JSON.parse(store.entries.get(prefix + 'new')).review.step, 3);
});

test('reconciles an in-flight same-card review with the higher account cadence', async () => {
  let release;
  const waiting = new Promise(resolve => { release = resolve; });
  const server = { step: 3, updatedAt: '2026-01-03T00:00:00.000Z', dueAt: '2026-01-17T00:00:00.000Z' };
  const sent = [];
  const store = setup(async (_id, _action, _repo, payload) => {
    sent.push(payload.review);
    if (sent.length === 1) {
      await waiting;
      return { id: 'lesson', review: server };
    }
    return { id: 'lesson', review: payload.review };
  });
  store.put('original', review);
  const syncing = store.sync();
  store.put('new', { ...advanced, updatedAt: '2026-01-04T00:00:00.000Z', dueAt: '2026-01-11T00:00:00.000Z' });
  release();
  const result = await syncing;
  assert.equal(sent.length, 2);
  assert.equal(sent[1].step, 3);
  assert.equal(sent[1].dueAt, '2026-01-18T00:00:00.000Z');
  assert.equal(result.lessons.at(-1).review.step, 3);
  assert.equal(store.entries.size, 0);
});

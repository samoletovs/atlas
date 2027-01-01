const { readFileSync } = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const { test } = require('node:test');
const ts = require('typescript');

function setup() {
  let row;
  let version = 0;
  let conflict = false;
  const progress = {
    item: () => ({
      read: async () => ({ resource: row && { ...row, _etag: String(version) } }),
      replace: async (next, options) => {
        if (conflict) {
          conflict = false;
          row = { ...row, saved: true };
          version++;
        }
        if (options.accessCondition.condition !== String(version)) {
          throw Object.assign(new Error('conflict'), { code: 412 });
        }
        row = { ...next };
        version++;
      },
    }),
    items: { create: async (next) => { row = { ...next }; version++; } },
  };
  const exports = {};
  const source = readFileSync(path.resolve(__dirname, '../src/functions/updateLessonState.ts'), 'utf8');
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  vm.runInNewContext(compiled, {
    exports, Date, Error,
    require(name) {
      if (name === '@azure/functions') return { app: { http() {} } };
      if (name === '../shared/auth.js') return {
        resolveRequest: async () => ({ userId: 'reader', repoId: 'repo' }),
        isHttpResponse: () => false,
      };
      if (name === '../shared/cosmos.js') return {
        lessonsV2Container: () => ({ item: () => ({ read: async () => ({ resource: { id: 'lesson', status: 'published' } }) }) }),
        lessonProgressContainer: () => progress,
        FEEDBACK_COMMENT_MAX: 1000,
      };
      throw new Error(name);
    },
  });
  return {
    request: body => exports.updateLessonState({ params: { id: 'lesson' }, json: async () => body }, { log() {} }),
    row: () => row,
    conflict: () => { conflict = true; },
  };
}

test('stores review state, ignores older retries and preserves concurrent progress', async () => {
  const api = setup();
  const review = { step: 1, updatedAt: '2026-01-01T00:00:00.000Z', dueAt: '2026-01-04T00:00:00.000Z' };
  const first = await api.request({ action: 'set_review', review });
  assert.equal(first.status, 200);
  assert.equal(first.jsonBody.review.dueAt, review.dueAt);
  assert.equal(api.row().userId, 'reader');
  api.conflict();
  const newer = { ...review, step: 2, updatedAt: '2026-01-02T00:00:00.000Z', dueAt: '2026-01-09T00:00:00.000Z' };
  await api.request({ action: 'set_review', review: newer });
  assert.equal(api.row().saved, true);
  await api.request({ action: 'set_review', review });
  assert.equal(api.row().review.step, 2);
  const stale = { ...review, updatedAt: '2026-01-03T00:00:00.000Z', dueAt: '2026-01-06T00:00:00.000Z' };
  await api.request({ action: 'set_review', review: stale });
  assert.equal(api.row().review.step, 2);
  assert.equal(api.row().review.updatedAt, stale.updatedAt);
  assert.equal(api.row().review.dueAt, '2026-01-10T00:00:00.000Z');
  await api.request({ action: 'set_review', review: { ...stale, step: 2, updatedAt: '2026-01-04T00:00:00.000Z', dueAt: '2026-01-05T00:00:00.000Z' } });
  assert.equal(api.row().review.dueAt, '2026-01-11T00:00:00.000Z');
});

test('rejects invalid review state without writing progress', async () => {
  const api = setup();
  for (const review of [null, { step: 9, updatedAt: 'x', dueAt: 'x' }, { step: 1, updatedAt: '2026-01-02', dueAt: '2026-01-01' }]) {
    assert.equal((await api.request({ action: 'set_review', review })).status, 400);
    assert.equal(api.row(), undefined);
  }
});

test('preserves higher steps from older and equal-time reviews idempotently', async () => {
  for (const updatedAt of ['2026-01-03T00:00:00.000Z', '2026-01-04T00:00:00.000Z']) {
    const api = setup();
    const current = { step: 1, updatedAt: '2026-01-04T00:00:00.000Z', dueAt: '2026-01-07T00:00:00.000Z' };
    const incoming = { step: 3, updatedAt, dueAt: '2026-01-18T00:00:00.000Z' };
    await api.request({ action: 'set_review', review: current });
    await api.request({ action: 'set_review', review: incoming });
    assert.equal(api.row().review.step, 3);
    assert.equal(api.row().review.updatedAt, current.updatedAt);
    assert.equal(api.row().review.dueAt, '2026-01-18T00:00:00.000Z');
    await api.request({ action: 'set_review', review: incoming });
    assert.equal(api.row().review.dueAt, '2026-01-18T00:00:00.000Z');
  }
});

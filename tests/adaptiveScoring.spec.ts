/**
 * Unit tests for the adaptive-learning-path scoring logic used by
 * api/src/functions/getRecommendations.ts.
 *
 * Pure logic — no browser, Cosmos DB or deployment needed.
 */
import { test, expect } from '@playwright/test';
import {
  buildTopicProfile,
  buildTopicBacklog,
  scoreLesson,
  ScorableLesson,
  ScorableProgress,
} from '../api/src/shared/adaptiveScoring';

test('backlog treats saved unread as available and queued suggestions as queued, deterministically', () => {
  const lessons = [
    { id: 'a', topic: 'intro', depth: 'intro' as const, status: 'published',
      suggested_next: [
        { topic: 'missing', title: 'Missing foundation', rationale: 'Suggested next.' },
        { topic: 'queued', title: 'Queued foundation', rationale: 'Suggested next.' },
      ] },
    { id: 'b', topic: 'available', depth: 'intermediate' as const, status: 'published', suggested_next: [] },
    { id: 'c', topic: 'queued', depth: 'intro' as const, status: 'queued', suggested_next: [] },
  ];
  const progress = new Map([
    ['a', { status: 'read' as const }],
    ['b', { status: 'unread' as const, saved: true }],
  ]);
  const backlog = buildTopicBacklog(lessons, progress);
  expect(backlog.map(({ topic, status }) => [topic, status])).toEqual([
    ['missing', 'missing'], ['available', 'available'], ['queued', 'queued'], ['intro', 'covered'],
  ]);
  expect(buildTopicBacklog([...lessons].reverse(), progress)).toEqual(backlog);
});

test('queued lessons take precedence over published and read lessons for the same topic', () => {
  const lessons = [
    { id: 'source', topic: 'source', depth: 'intro' as const, status: 'published',
      suggested_next: [
        { topic: 'unread-topic', title: 'Unread topic', rationale: 'Suggested.' },
        { topic: 'read-topic', title: 'Read topic', rationale: 'Suggested.' },
      ] },
    { id: 'unread', topic: 'unread-topic', depth: 'intro' as const, status: 'published' },
    { id: 'unread-queued', topic: 'unread-topic', depth: 'intermediate' as const, status: 'queued' },
    { id: 'read', topic: 'read-topic', depth: 'intro' as const, status: 'published' },
    { id: 'read-queued', topic: 'read-topic', depth: 'intermediate' as const, status: 'queued' },
    { id: 'only-queued', topic: 'only-queued', depth: 'intro' as const, status: 'queued' },
  ];
  const progress = new Map([['read', { status: 'read' as const }]]);
  const backlog = buildTopicBacklog(lessons, progress);
  for (const topic of ['unread-topic', 'read-topic', 'only-queued']) {
    expect(backlog.find((entry) => entry.topic === topic)).toMatchObject({ status: 'queued', priority: 1 });
  }
  expect(buildTopicBacklog([...lessons].reverse(), progress)).toEqual(backlog);
});

interface FakeLesson extends ScorableLesson {
  id: string;
}

function lesson(over: Partial<FakeLesson> & { id: string; topic: string }): FakeLesson {
  return {
    depth: 'intro',
    ...over,
  };
}

function progress(over: Partial<ScorableProgress> = {}): ScorableProgress {
  return { status: 'read', ...over };
}

test.describe('buildTopicProfile', () => {
  test('tracks the highest depth read per topic', () => {
    const readLessons = [
      lesson({ id: 'a', topic: 'react', depth: 'intro' }),
      lesson({ id: 'b', topic: 'react', depth: 'intermediate' }),
    ];
    const progressByLesson = new Map([
      ['a', progress()],
      ['b', progress()],
    ]);

    const profile = buildTopicProfile(readLessons, progressByLesson, (l) => l.id);

    expect(profile.get('react')).toEqual({ highestDepthRead: 'intermediate', hasSaved: false });
  });

  test('ignores lessons without a "read" progress record', () => {
    const readLessons = [lesson({ id: 'a', topic: 'react', depth: 'intro' })];
    const progressByLesson = new Map([['a', progress({ status: 'unread' })]]);

    const profile = buildTopicProfile(readLessons, progressByLesson, (l) => l.id);

    expect(profile.has('react')).toBe(false);
  });

  test('marks a topic as saved when any read lesson on it is saved', () => {
    const readLessons = [lesson({ id: 'a', topic: 'react', depth: 'intro' })];
    const progressByLesson = new Map([['a', progress({ saved: true })]]);

    const profile = buildTopicProfile(readLessons, progressByLesson, (l) => l.id);

    expect(profile.get('react')?.hasSaved).toBe(true);
  });

  test('captures unread saved interest without granting reading coverage', () => {
    const saved = lesson({ id: 'saved', topic: 'react', depth: 'deep' });
    const profile = buildTopicProfile(
      [saved],
      new Map([[saved.id, progress({ status: 'unread', saved: true })]]),
      (l) => l.id,
    );

    expect(profile.get('react')).toEqual({ highestDepthRead: null, hasSaved: true });
    expect(scoreLesson(lesson({ id: 'intro', topic: 'react', depth: 'intro' }), profile)).toEqual({
      score: 7, reason: 'Saved interest: new topic — great starting point',
    });
    expect(scoreLesson(saved, profile).score).toBe(3);
  });

  test('unread saved depth does not overwrite confirmed reading coverage', () => {
    const profile = buildTopicProfile(
      [
        lesson({ id: 'read', topic: 'react', depth: 'intro' }),
        lesson({ id: 'saved', topic: 'react', depth: 'deep' }),
      ],
      new Map([
        ['read', progress()],
        ['saved', progress({ status: 'unread', saved: true })],
      ]),
      (l) => l.id,
    );
    expect(profile.get('react')).toEqual({ highestDepthRead: 'intro', hasSaved: true });
    expect(scoreLesson(lesson({ id: 'next', topic: 'react', depth: 'intermediate' }), profile).score).toBe(7);
  });
});

test.describe('scoreLesson', () => {
  test('prefers intro lessons for brand-new topics', () => {
    const profile = new Map();
    expect(scoreLesson(lesson({ id: 'x', topic: 'go', depth: 'intro' }), profile).score).toBe(5);
    expect(
      scoreLesson(lesson({ id: 'x', topic: 'go', depth: 'intermediate' }), profile).score,
    ).toBe(2);
    expect(scoreLesson(lesson({ id: 'x', topic: 'go', depth: 'deep' }), profile).score).toBe(1);
  });

  test('recommends intermediate next once intro is read', () => {
    const profile = new Map([['go', { highestDepthRead: 'intro' as const, hasSaved: false }]]);

    expect(
      scoreLesson(lesson({ id: 'x', topic: 'go', depth: 'intermediate' }), profile).score,
    ).toBe(5);
    expect(scoreLesson(lesson({ id: 'x', topic: 'go', depth: 'deep' }), profile).score).toBe(3);
    expect(scoreLesson(lesson({ id: 'x', topic: 'go', depth: 'intro' }), profile).score).toBe(1);
  });

  test('recommends deep dives once intermediate is read', () => {
    const profile = new Map([
      ['go', { highestDepthRead: 'intermediate' as const, hasSaved: false }],
    ]);

    expect(scoreLesson(lesson({ id: 'x', topic: 'go', depth: 'deep' }), profile).score).toBe(5);
    expect(
      scoreLesson(lesson({ id: 'x', topic: 'go', depth: 'intermediate' }), profile).score,
    ).toBe(1);
    expect(scoreLesson(lesson({ id: 'x', topic: 'go', depth: 'intro' }), profile).score).toBe(0);
  });

  test('deprioritizes a topic once fully mastered at depth', () => {
    const profile = new Map([['go', { highestDepthRead: 'deep' as const, hasSaved: false }]]);

    expect(scoreLesson(lesson({ id: 'x', topic: 'go', depth: 'deep' }), profile).score).toBe(1);
  });

  test('applies a +2 bonus and rewrites the reason when the topic is saved', () => {
    const profile = new Map([['go', { highestDepthRead: null, hasSaved: true }]]);

    const result = scoreLesson(lesson({ id: 'x', topic: 'go', depth: 'intro' }), profile);

    expect(result.score).toBe(7);
    expect(result.reason).toMatch(/^Saved interest:/);
  });
});

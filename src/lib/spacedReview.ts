import { updateLessonState, type Lesson, type ReviewState } from './api';

const REVIEW_INTERVALS_HOURS = [24, 72, 168, 336] as const;
const ONE_HOUR_MS = 60 * 60 * 1000;

interface ReviewCard {
  lesson: Lesson;
  step: number;
  dueAt: string;
}

function storageKey(userId: string, repoId: string): string {
  return `atlas-spaced-review-pending:${JSON.stringify([userId, repoId])}:`;
}

function parseIso(value: string | null | undefined): number | null {
  if (!value) return null;
  const t = Date.parse(value);
  return Number.isNaN(t) ? null : t;
}

function clampStep(step: number): number {
  return Math.max(0, Math.min(step, REVIEW_INTERVALS_HOURS.length - 1));
}

interface PendingReview {
  key: string;
  raw: string;
  lessonId: string;
  review: ReviewState;
}

export class ReviewSyncError extends Error {
  constructor(readonly lessons: Lesson[], message: string) {
    super(message);
  }
}

function readPending(userId: string, repoId: string): PendingReview[] {
  const prefix = storageKey(userId, repoId);
  const pending: PendingReview[] = [];
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (!key?.startsWith(prefix)) continue;
    const raw = localStorage.getItem(key);
    if (!raw) continue;
    try {
      const value = JSON.parse(raw) as { lessonId?: unknown; review?: ReviewState };
      if (typeof value.lessonId === 'string' && value.review
        && Number.isInteger(value.review.step) && value.review.step >= 0 && value.review.step <= 3
        && parseIso(value.review.dueAt) !== null && parseIso(value.review.updatedAt) !== null) {
        pending.push({ key, raw, lessonId: value.lessonId, review: value.review });
      }
    } catch {
      continue;
    }
  }
  return pending;
}

function initialDueAt(lesson: Lesson): number | null {
  const readAt = parseIso(lesson.read_at ?? null);
  const createdAt = parseIso(lesson.created_at);
  const base = readAt ?? createdAt;
  if (base === null) return null;
  return base + REVIEW_INTERVALS_HOURS[0] * ONE_HOUR_MS;
}

function latest(a: ReviewState | null | undefined, b: ReviewState | null | undefined): ReviewState | undefined {
  if (!a) return b ?? undefined;
  if (!b) return a;
  return a.step > b.step || (a.step === b.step
    && (parseIso(a.updatedAt) ?? 0) > (parseIso(b.updatedAt) ?? 0)) ? a : b;
}

export function listDueReviewCards(userId: string, repoId: string, readLessons: Lesson[]): ReviewCard[] {
  const now = Date.now();
  const pending = readPending(userId, repoId);
  const due: ReviewCard[] = [];

  for (const lesson of readLessons) {
    const saved = pending.filter((entry) => entry.lessonId === lesson.id)
      .reduce<ReviewState | undefined>((state, entry) => latest(state, entry.review), lesson.review ?? undefined);
    const savedDueTs = parseIso(saved?.dueAt ?? null);
    const fallbackDueTs = initialDueAt(lesson);
    const dueTs = savedDueTs ?? fallbackDueTs;
    if (dueTs === null || dueTs > now) continue;

    due.push({
      lesson,
      step: clampStep(saved?.step ?? 0),
      dueAt: new Date(dueTs).toISOString(),
    });
  }

  due.sort((a, b) => Date.parse(a.dueAt) - Date.parse(b.dueAt));
  return due;
}

export function markReviewDone(userId: string, repoId: string, lesson: Lesson): void {
  const current = readPending(userId, repoId).filter((entry) => entry.lessonId === lesson.id)
    .reduce<ReviewState | undefined>((state, entry) => latest(state, entry.review), lesson.review ?? undefined);
  const currentStep = clampStep(current?.step ?? 0);
  const nextStep = clampStep(currentStep + 1);
  const now = Math.max(Date.now(), (parseIso(current?.updatedAt) ?? 0) + 1);
  const nextDue = now + REVIEW_INTERVALS_HOURS[nextStep] * ONE_HOUR_MS;
  const review = {
    step: nextStep,
    dueAt: new Date(nextDue).toISOString(),
    updatedAt: new Date(now).toISOString(),
  };
  localStorage.setItem(`${storageKey(userId, repoId)}${crypto.randomUUID()}`, JSON.stringify({ lessonId: lesson.id, review }));
}

export async function syncReviews(userId: string, repoId: string): Promise<{ lessons: Lesson[]; superseded: boolean }> {
  const pending = readPending(userId, repoId);
  const seen = new Set(pending.map(({ key, raw }) => JSON.stringify([key, raw])));
  const account = new Map<string, ReviewState>();
  const updated: Lesson[] = [];
  const confirmed: PendingReview[] = [];
  let superseded = false;
  let unconfirmed = false;
  for (const entry of pending) {
    const { lessonId, review } = entry;
    const savedReview = account.get(lessonId);
    let submitted = review;
    if (savedReview && Date.parse(review.updatedAt) > Date.parse(savedReview.updatedAt)) {
      const step = Math.max(review.step, savedReview.step);
      submitted = {
        step,
        updatedAt: review.updatedAt,
        dueAt: new Date(Math.max(Date.parse(review.dueAt), Date.parse(savedReview.dueAt),
          Date.parse(review.updatedAt) + REVIEW_INTERVALS_HOURS[step] * ONE_HOUR_MS)).toISOString(),
      };
    }
    let lesson: Lesson;
    try {
      lesson = await updateLessonState(lessonId, 'set_review', repoId, { review: submitted });
    } catch {
      throw new ReviewSyncError(updated, 'Review update failed');
    }
    const saved = lesson.review;
    const savedAt = parseIso(saved?.updatedAt);
    const savedDue = parseIso(saved?.dueAt);
    const submittedAt = parseIso(submitted.updatedAt);
    const valid = lesson.id === lessonId && saved && Number.isInteger(saved.step)
      && saved.step >= 0 && saved.step <= 3 && savedAt !== null && savedDue !== null && savedDue > savedAt;
    if (valid) updated.push(lesson);
    const acknowledged = valid && saved
      && saved.step >= submitted.step && saved.step <= 3 && savedAt !== null && submittedAt !== null
      && savedDue !== null && savedDue >= Date.parse(submitted.dueAt) && savedDue > savedAt && savedAt >= submittedAt
      && (savedAt > submittedAt || saved.step > submitted.step || saved.dueAt === submitted.dueAt);
    if (!acknowledged) {
      unconfirmed = true;
      continue;
    }
    account.set(lessonId, saved);
    if (savedAt > submittedAt || saved.step > review.step) superseded = true;
    confirmed.push(entry);
    for (const next of readPending(userId, repoId)) {
      const identity = JSON.stringify([next.key, next.raw]);
      if (next.lessonId === lessonId && !seen.has(identity)) {
        seen.add(identity);
        pending.push(next);
      }
    }
  }
  if (unconfirmed) throw new ReviewSyncError(updated, 'Review update was not confirmed');
  for (const { key, raw } of confirmed) {
    if (localStorage.getItem(key) === raw) localStorage.removeItem(key);
  }
  return { lessons: updated, superseded };
}

export function reviewStepLabel(step: number): string {
  const idx = clampStep(step);
  const hours = REVIEW_INTERVALS_HOURS[idx];
  if (hours % 24 === 0) return `${hours / 24}d cadence`;
  return `${hours}h cadence`;
}

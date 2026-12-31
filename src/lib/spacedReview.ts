import { updateLessonState, type Lesson, type ReviewState } from './api';

const REVIEW_INTERVALS_HOURS = [24, 72, 168, 336] as const;
const ONE_HOUR_MS = 60 * 60 * 1000;

interface ReviewCard {
  lesson: Lesson;
  step: number;
  dueAt: string;
}

function storageKey(userId: string, repoId: string): string {
  return `atlas-spaced-review-pending:${JSON.stringify([userId, repoId])}`;
}

function parseIso(value: string | null | undefined): number | null {
  if (!value) return null;
  const t = Date.parse(value);
  return Number.isNaN(t) ? null : t;
}

function clampStep(step: number): number {
  return Math.max(0, Math.min(step, REVIEW_INTERVALS_HOURS.length - 1));
}

function readState(userId: string, repoId: string): Record<string, ReviewState> {
  const raw = localStorage.getItem(storageKey(userId, repoId));
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as Record<string, ReviewState>;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeState(userId: string, repoId: string, state: Record<string, ReviewState>): void {
  localStorage.setItem(storageKey(userId, repoId), JSON.stringify(state));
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
  return (parseIso(a.updatedAt) ?? 0) > (parseIso(b.updatedAt) ?? 0) ? a : b;
}

export function listDueReviewCards(userId: string, repoId: string, readLessons: Lesson[]): ReviewCard[] {
  const now = Date.now();
  const state = readState(userId, repoId);
  const due: ReviewCard[] = [];

  for (const lesson of readLessons) {
    const saved = latest(state[lesson.id], lesson.review);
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
  const state = readState(userId, repoId);
  const current = latest(state[lesson.id], lesson.review);
  const currentStep = clampStep(current?.step ?? 0);
  const nextStep = clampStep(currentStep + 1);
  const now = Date.now();
  const nextDue = now + REVIEW_INTERVALS_HOURS[nextStep] * ONE_HOUR_MS;
  state[lesson.id] = {
    step: nextStep,
    dueAt: new Date(nextDue).toISOString(),
    updatedAt: new Date(now).toISOString(),
  };
  writeState(userId, repoId, state);
}

export async function syncReviews(userId: string, repoId: string): Promise<Lesson[]> {
  const pending = readState(userId, repoId);
  const updated: Lesson[] = [];
  for (const [id, review] of Object.entries(pending)) {
    const lesson = await updateLessonState(id, 'set_review', repoId, { review });
    updated.push(lesson);
  }
  for (const [id, review] of Object.entries(pending)) {
    const current = readState(userId, repoId);
    if (JSON.stringify(current[id]) === JSON.stringify(review)) {
      delete current[id];
      writeState(userId, repoId, current);
    }
  }
  return updated;
}

export function reviewStepLabel(step: number): string {
  const idx = clampStep(step);
  const hours = REVIEW_INTERVALS_HOURS[idx];
  if (hours % 24 === 0) return `${hours / 24}d cadence`;
  return `${hours}h cadence`;
}

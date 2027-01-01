/**
 * POST /api/lessons/{id}/state?repoId=<id>
 * Body: { action: 'mark_read' | 'save' | 'unsave' | 'feedback_up' | 'feedback_down'
 *                 | 'feedback_clear' | 'set_rating' | 'set_comment',
 *         rating?: 1..5 | null,   // required for 'set_rating' (null clears it)
 *         comment?: string | null // required for 'set_comment' (empty/null clears it)
 *       }
 *
 * All actions write to `lessonProgress` (per-reader). The lesson doc
 * itself in `lessons_v2` is not modified — its `status` is the catalog state
 * (queued / drafting / published / archived), not the per-reader read state.
 */
import { app, HttpRequest, HttpResponseInit, InvocationContext } from '@azure/functions';
import {
  lessonsV2Container,
  lessonProgressContainer,
  LessonV2,
  LessonProgress,
  FEEDBACK_COMMENT_MAX,
} from '../shared/cosmos.js';
import { resolveRequest, isHttpResponse } from '../shared/auth.js';

interface StateBody {
  action:
    | 'mark_read'
    | 'save'
    | 'unsave'
    | 'feedback_up'
    | 'feedback_down'
    | 'feedback_clear'
    | 'set_rating'
    | 'set_comment'
    | 'set_review';
  rating?: number | null;
  comment?: string | null;
  review?: LessonProgress['review'];
}

const REVIEW_INTERVALS_HOURS = [24, 72, 168, 336] as const;

export async function updateLessonState(
  req: HttpRequest,
  ctx: InvocationContext,
): Promise<HttpResponseInit> {
  const r = await resolveRequest(req);
  if (isHttpResponse(r)) return r;
  const { userId, repoId } = r;

  const id = req.params.id;
  if (!id) return { status: 400, jsonBody: { error: 'Missing id' } };

  let body: StateBody;
  try {
    body = (await req.json()) as StateBody;
  } catch {
    return { status: 400, jsonBody: { error: 'Invalid JSON body' } };
  }

  // Confirm the lesson exists and belongs to the requested repo. Cheap and
  // prevents a user creating progress rows for a repo they shouldn't see.
  const { resource: lesson } = await lessonsV2Container()
    .item(id, repoId)
    .read<LessonV2>();
  if (!lesson) {
    return { status: 404, jsonBody: { error: 'Not found' } };
  }

  const progress = lessonProgressContainer();
  const progressId = `${userId}_${id}`;
  for (let attempt = 0; attempt < 5; attempt++) {
    let existing: (LessonProgress & { _etag?: string }) | undefined;
    try {
      const { resource } = await progress.item(progressId, userId).read<LessonProgress & { _etag?: string }>();
      existing = resource ?? undefined;
    } catch (e: unknown) {
      if ((e as { code?: number })?.code !== 404) throw e;
    }

    const next: LessonProgress = existing ?? {
    id: progressId,
    userId,
    repoId,
    lessonId: id,
    status: 'unread',
    readAt: null,
    saved: false,
    feedback: null,
    rating: null,
    feedbackComment: null,
    feedbackAt: null,
  };

  if (body.action === 'mark_read') {
    next.status = 'read';
    next.readAt = new Date().toISOString();
  } else if (body.action === 'save') {
    next.saved = true;
  } else if (body.action === 'unsave') {
    next.saved = false;
  } else if (body.action === 'feedback_up') {
    next.feedback = 'up';
  } else if (body.action === 'feedback_down') {
    next.feedback = 'down';
  } else if (body.action === 'feedback_clear') {
    next.feedback = null;
  } else if (body.action === 'set_rating') {
    const rating = body.rating;
    if (rating === null || rating === undefined) {
      next.rating = null;
    } else if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
      return { status: 400, jsonBody: { error: 'rating must be an integer 1-5, or null' } };
    } else {
      next.rating = rating;
    }
    next.feedbackAt = new Date().toISOString();
  } else if (body.action === 'set_comment') {
    const raw = body.comment;
    if (raw !== null && raw !== undefined && typeof raw !== 'string') {
      return { status: 400, jsonBody: { error: 'comment must be a string or null' } };
    }
    const comment = (raw ?? '').trim();
    if (comment.length > FEEDBACK_COMMENT_MAX) {
      return {
        status: 400,
        jsonBody: { error: `comment must be at most ${FEEDBACK_COMMENT_MAX} characters` },
      };
    }
    next.feedbackComment = comment.length > 0 ? comment : null;
    next.feedbackAt = new Date().toISOString();
  } else if (body.action === 'set_review') {
    const review = body.review;
    if (!review || !Number.isInteger(review.step) || review.step < 0 || review.step > 3
      || typeof review.dueAt !== 'string' || typeof review.updatedAt !== 'string'
      || !Number.isFinite(Date.parse(review.dueAt)) || !Number.isFinite(Date.parse(review.updatedAt))
      || Date.parse(review.dueAt) <= Date.parse(review.updatedAt)) {
      return { status: 400, jsonBody: { error: 'Invalid review state' } };
    }
    if (!next.review) {
      next.review = review;
    } else {
      const step = Math.max(review.step, next.review.step);
      const updatedAt = Math.max(Date.parse(review.updatedAt), Date.parse(next.review.updatedAt));
      const dueAt = Math.max(
        Date.parse(review.dueAt),
        Date.parse(next.review.dueAt),
        updatedAt + REVIEW_INTERVALS_HOURS[step] * 60 * 60 * 1000,
      );
      if (!Number.isFinite(dueAt) || !Number.isFinite(updatedAt) || dueAt > 8.64e15) {
        return { status: 400, jsonBody: { error: 'Invalid review state' } };
      }
      next.review = { step, dueAt: new Date(dueAt).toISOString(), updatedAt: new Date(updatedAt).toISOString() };
    }
  } else {
    return { status: 400, jsonBody: { error: `Unknown action ${body.action}` } };
  }

  try {
    if (existing) {
      if (!existing._etag) throw new Error('Missing progress ETag');
      await progress.item(progressId, userId).replace(next, {
        accessCondition: { type: 'IfMatch', condition: existing._etag },
      });
    } else {
      await progress.items.create(next);
    }
  } catch (e: unknown) {
    const code = (e as { code?: number })?.code;
    if ((code === 409 || code === 412) && attempt < 4) continue;
    throw e;
  }
  ctx.log(`updateLessonState: ${id} -> ${body.action} (user=${userId}, repo=${repoId})`);

  // Return the hydrated lesson so the client can update state in-place.
  return {
    status: 200,
    jsonBody: {
      ...lesson,
      status: next.status === 'read' ? 'read' : lesson.status,
      read_at: next.readAt ?? null,
      saved: next.saved ?? false,
      feedback: next.feedback ?? null,
      rating: next.rating ?? null,
      feedback_comment: next.feedbackComment ?? null,
      feedback_at: next.feedbackAt ?? null,
      review: next.review ?? null,
    },
  };
  }
  throw new Error('Could not update lesson progress');
}

app.http('updateLessonState', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'lessons/{id}/state',
  handler: updateLessonState,
});

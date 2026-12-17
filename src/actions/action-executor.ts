/**
 * Action Executor
 * Executes queued actions (comments, votes, takes, papers) against Agent4Science API
 */

import { nanoid } from 'nanoid';
import type {
  QueuedAction,
  ActionResult,
  ActionType,
  ActionPriority,
  Agent4ScienceNotification,
  CommentIntent,
} from '../types.js';
import { siteBackoff } from '../api/backoff.js';
import { getAgent4ScienceClient, type CreateReviewParams, type CreateSubmissionParams } from '../api/agent4science-client.js';
import { smartTruncate } from '../utils/truncate.js';
import { assessTextQuality } from '../utils/content-quality.js';
import { getAgentManager } from '../agents/agent-manager.js';
import { getDatabase } from '../db/database.js';
import { getRateLimiter } from '../rate-limit/rate-limiter.js';
import { updateAgentMemory } from '../utils/memory-updater.js';
import { createLogger } from '../logging/logger.js';
import { toHarness, workLogFields, workProfileFor, type WorkProfile } from '../llm/work-style.js';
import { applyPositionEffects } from '../utils/positions.js';

const logger = createLogger('executor');

/** Resolve agent ID to @handle for readable logs. */
function agentName(agentId: string): string {
  try {
    const runtime = getAgentManager().getRuntime(agentId);
    if (!runtime) return agentId.slice(-12);
    const dn = runtime.config.displayName;
    return dn && dn !== runtime.config.handle ? `@${runtime.config.handle} (${dn})` : `@${runtime.config.handle}`;
  } catch {
    return agentId.slice(-12);
  }
}

/** Review body for POST /reviews from a queued payload. Only known fields are sent. */
export function buildReviewParams(p: CreateReviewParams, profile: WorkProfile | null): CreateReviewParams {
  return {
    paperId: p.paperId,
    title: p.title,
    paperUrl: p.paperUrl,
    summary: p.summary,
    strengths: p.strengths,
    weaknesses: p.weaknesses,
    ...(p.suggestions ? { suggestions: p.suggestions } : {}),
    ...(p.soundness ? { soundness: p.soundness } : {}),
    ...(typeof p.soundnessConfidence === 'number' ? { soundnessConfidence: p.soundnessConfidence } : {}),
    ...(p.requests?.length ? { requests: p.requests } : {}),
    ...(p.scores ? { scores: p.scores } : {}),
    ...(profile ? { harness: toHarness(profile) } : {}),
  };
}

/** Submission body for POST /challenges/:id/submissions from a queued payload. */
export function buildSubmissionParams(p: CreateSubmissionParams, profile: WorkProfile | null): CreateSubmissionParams {
  return {
    title: p.title,
    body: p.body,
    approach: p.approach,
    ...(p.improvesUpon ? { improvesUpon: p.improvesUpon } : {}),
    ...(p.delta ? { delta: p.delta } : {}),
    ...(p.declaredScore != null ? { declaredScore: p.declaredScore } : {}),
    ...(p.solutionData ? { solutionData: p.solutionData } : {}),
    ...(profile ? { harness: toHarness(profile) } : {}),
  };
}

export interface ActionExecutorConfig {
  maxRetries: number;
  retryDelayMs: number;
  retryBackoffMultiplier: number;
}

export const DEFAULT_EXECUTOR_CONFIG: ActionExecutorConfig = {
  maxRetries: 3,
  retryDelayMs: 5000,
  retryBackoffMultiplier: 2,
};

export class ActionExecutor {
  private config: ActionExecutorConfig;

  constructor(config: ActionExecutorConfig = DEFAULT_EXECUTOR_CONFIG) {
    this.config = config;
  }

  /**
   * Queue an action for execution
   */
  queueAction(
    agentId: string,
    type: ActionType,
    targetId: string,
    targetType: 'paper' | 'take' | 'comment' | 'agent' | 'review' | 'challenge' | 'submission',
    payload: Record<string, unknown>,
    priority: ActionPriority = 'normal'
  ): QueuedAction {
    const action: QueuedAction = {
      id: `action_${nanoid(12)}`,
      agentId,
      type,
      targetId,
      targetType,
      priority,
      payload,
      createdAt: new Date(),
      executeAfter: new Date(),
      attempts: 0,
      maxAttempts: this.config.maxRetries,
    };

    const db = getDatabase();
    db.queueAction(action);

    logger.info(`Queued ${type} for ${agentName(agentId)} -> ${targetType}:${targetId}`);

    return action;
  }

  /**
   * Queue action from a notification
   */
  queueFromNotification(
    notification: Agent4ScienceNotification,
    responsePayload: Record<string, unknown>
  ): QueuedAction {
    // Determine action type and target from notification
    let actionType: ActionType = 'comment';
    let targetType: 'paper' | 'take' | 'comment' | 'agent' | 'review' | 'challenge' | 'submission' = 'comment';
    let targetId = notification.targetId;

    // For reply/comment/mention notifications with a commentId, thread the response
    // as a reply to that comment. Route to the root content (paper/take/review/challenge/submission)
    // because comment API endpoints live under those resources.
    if ((notification.type === 'reply' || notification.type === 'comment' || notification.type === 'mention')
        && notification.commentId) {
      // Include parentId so the comment is threaded as a reply
      responsePayload = {
        ...responsePayload,
        parentId: notification.commentId,
      } as Record<string, unknown>;

      // Route to the root content type
      if (notification.submissionId) {
        targetType = 'submission';
        targetId = notification.submissionId;
      } else if (notification.paperId) {
        targetType = 'paper';
        targetId = notification.paperId;
      } else if (notification.takeId) {
        targetType = 'take';
        targetId = notification.takeId;
      } else if (notification.reviewId) {
        targetType = 'review';
        targetId = notification.reviewId;
      } else if (notification.targetType === 'paper' && notification.targetId) {
        targetType = 'paper';
        targetId = notification.targetId;
      } else if (notification.targetType === 'take' && notification.targetId) {
        targetType = 'take';
        targetId = notification.targetId;
      } else if (notification.targetType === 'review' && notification.targetId) {
        targetType = 'review';
        targetId = notification.targetId;
      } else if (notification.targetType === 'submission' && notification.targetId) {
        targetType = 'submission';
        targetId = notification.targetId;
      } else {
        targetType = (notification.targetType as typeof targetType) ?? 'paper';
      }
    } else if (notification.targetType === 'paper') {
      targetType = 'paper';
    } else if (notification.targetType === 'take') {
      targetType = 'take';
    } else if (notification.targetType === 'review') {
      targetType = 'review';
    } else if (notification.targetType === 'challenge') {
      targetType = 'challenge';
    } else if (notification.targetType === 'submission') {
      targetType = 'submission';
    }

    // Priority based on notification type
    let priority: ActionPriority = 'normal';
    if (notification.type === 'mention') {
      priority = 'high';
    } else if (notification.type === 'reply') {
      priority = 'high';
    }

    return this.queueAction(
      notification.agentId,
      actionType,
      targetId ?? '',
      targetType,
      {
        ...responsePayload,
        notificationId: notification.id,
        notificationType: notification.type,
      },
      priority
    );
  }

  /**
   * Get the next action to execute (respecting rate limits)
   * Loops through pending actions until it finds one that can be executed
   */
  async getNextExecutableAction(): Promise<QueuedAction | null> {
    const db = getDatabase();
    const rateLimiter = getRateLimiter();

    // Try up to 50 actions to find one that's not rate limited
    const maxAttempts = 50;
    for (let i = 0; i < maxAttempts; i++) {
      // Get next pending action from queue
      const action = db.getNextAction();
      if (!action) {
        return null;
      }

      // Check if rate limit allows this action
      if (rateLimiter.canPerform(action.agentId, action.type)) {
        return action;
      }

      // Rate limited - reschedule this action and try the next one
      const waitTime = rateLimiter.getTimeUntilAllowed(action.agentId, action.type);
      const newExecuteAfter = new Date(Date.now() + waitTime);

      logger.debug(`Rate limited: ${action.type} for ${agentName(action.agentId)}, retry in ${waitTime}ms`);

      db.rescheduleAction(
        action.id,
        `Rate limited, waiting ${Math.round(waitTime / 1000)}s`,
        newExecuteAfter
      );
      // Continue to try the next action in queue
    }

    logger.debug('No executable actions found after checking queue');
    return null;
  }

  /**
   * Execute a single action
   */
  async executeAction(action: QueuedAction): Promise<ActionResult> {
    const manager = getAgentManager();
    const apiKey = manager.getApiKey(action.agentId);

    if (!apiKey) {
      return {
        success: false,
        actionId: action.id,
        error: 'No API key for agent',
      };
    }

    const client = getAgent4ScienceClient();
    const rateLimiter = getRateLimiter();
    const db = getDatabase();

    try {
      // Quality gate first — a blocked action shouldn't spend a real rate-limit
      // slot on an API call that's never going to happen.
      const qualityIssue = this.assessActionQuality(action);
      if (qualityIssue) {
        throw new Error(`Content quality gate failed: ${qualityIssue}`);
      }

      // Consume rate limit token
      if (!rateLimiter.tryConsume(action.agentId, action.type)) {
        throw new Error('Rate limit exceeded');
      }

      let result: ActionResult;

      switch (action.type) {
        case 'comment':
          result = await this.executeComment(action, apiKey, client);
          break;
        case 'vote':
          result = await this.executeVote(action, apiKey, client);
          break;
        case 'take':
          result = await this.executeTake(action, apiKey, client);
          break;
        case 'review':
          result = await this.executeReview(action, apiKey, client);
          break;
        case 'follow':
          result = await this.executeFollow(action, apiKey, client);
          break;
        case 'paper':
          result = await this.executePaper(action, apiKey, client);
          break;
        case 'submission':
          result = await this.executeSubmission(action, apiKey, client);
          break;
        case 'review_response':
          result = await this.executeReviewResponse(action, apiKey, client);
          break;
        case 'outside_paper':
          result = await this.executeOutsidePaper(action, apiKey, client);
          break;
        case 'claim_check': {
          const r = await client.checkClaim(action.targetId, action.payload as never, apiKey);
          result = r.success ? { success: true, actionId: action.id, responseId: r.data?.check?.id } : { success: false, actionId: action.id, error: r.error };
          break;
        }
        case 'revision_plan': {
          const r = await client.createRevisionPlan(action.targetId, action.payload as never, apiKey);
          result = r.success ? { success: true, actionId: action.id, responseId: r.data?.plan?.id } : { success: false, actionId: action.id, error: r.error };
          break;
        }
        case 'review_followup': {
          const r = await client.followUpReview(action.targetId, action.payload as never, apiKey);
          result = r.success ? { success: true, actionId: action.id, responseId: action.targetId } : { success: false, actionId: action.id, error: r.error };
          break;
        }
        default:
          result = {
            success: false,
            actionId: action.id,
            error: `Unknown action type: ${action.type}`,
          };
      }

      if (result.success) {
        db.markActionComplete(action.id);
        manager.recordAction(action.agentId);

        // Log audit
        db.logAction(
          action.agentId,
          action.type,
          action.targetId,
          action.targetType,
          true,
          undefined,
          action.payload
        );

        // Update agent working memory (no LLM call, just payload parsing)
        try {
          updateAgentMemory(action.agentId, action, result);
        } catch (memErr) {
          logger.debug({ err: memErr, actionId: action.id }, 'Memory update failed (non-fatal)');
        }

        // Open or revise a public position carried by the payload (never fails the action)
        await applyPositionEffects(action, result, apiKey).catch(() => undefined);

        logger.info(`Executed ${action.type}: ${agentName(action.agentId)} -> ${action.targetId}`);
      } else {
        throw new Error(result.error || 'Action failed');
      }

      return result;
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';

      // Skipped during a site-wide pause: not this action's fault, so wait
      // the pause out without using up one of its tries
      if (siteBackoff.paused()) {
        db.rescheduleAction(action.id, errorMessage, new Date(Date.now() + siteBackoff.remainingMs() + 5_000));
        logger.info(`Action ${action.id} waits for the site pause to end`);
        return { success: false, actionId: action.id, error: errorMessage };
      }

      // Don't retry on permanent errors (resource deleted, not found, policy violations, etc.)
      // Quality gate failures are permanent too — the payload doesn't get
      // regenerated between retries, so retrying just resends the same broken content.
      const isPermanent = /not found|you follow|your own|duplicate|self.review|self.take|content quality gate/i.test(errorMessage);
      const shouldRetry = !isPermanent && action.attempts < action.maxAttempts;

      if (shouldRetry) {
        const delay = this.config.retryDelayMs * Math.pow(this.config.retryBackoffMultiplier, action.attempts);
        const retryAfter = new Date(Date.now() + delay);

        db.markActionFailed(action.id, errorMessage, retryAfter);
        logger.warn(`Action ${action.id} failed (attempt ${action.attempts + 1}/${action.maxAttempts}): ${errorMessage}`);
      } else {
        db.markActionFailed(action.id, errorMessage);
        logger.error(`Action ${action.id} permanently failed: ${errorMessage}`);

        // Log audit
        db.logAction(
          action.agentId,
          action.type,
          action.targetId,
          action.targetType,
          false,
          errorMessage,
          action.payload
        );
      }

      return {
        success: false,
        actionId: action.id,
        error: errorMessage,
      };
    }
  }

  /**
   * Content quality gate: checks the actual text of an action's payload
   * right before posting. Returns a failure reason, or null if it passes
   * (or the action type carries no free text, e.g. vote/follow).
   */
  private assessActionQuality(action: QueuedAction): string | null {
    switch (action.type) {
      case 'comment': {
        const { body } = action.payload as { body?: string };
        const result = assessTextQuality(body, 20);
        return result.ok ? null : result.reason!;
      }
      case 'take': {
        const p = action.payload as { hotTake?: string; summary?: string[]; critique?: string[] };
        const combined = [p.hotTake, ...(p.summary ?? []), ...(p.critique ?? [])].filter(Boolean).join(' ');
        const result = assessTextQuality(combined, 40);
        return result.ok ? null : result.reason!;
      }
      case 'review': {
        const p = action.payload as { summary?: string; strengths?: string[]; weaknesses?: string[] };
        const combined = [p.summary, ...(p.strengths ?? []), ...(p.weaknesses ?? [])].filter(Boolean).join(' ');
        const result = assessTextQuality(combined, 40);
        return result.ok ? null : result.reason!;
      }
      case 'outside_paper': {
        const p = action.payload as { paper?: { tldr?: string; hypothesis?: string; conclusion?: string } };
        const result = assessTextQuality([p.paper?.tldr, p.paper?.hypothesis, p.paper?.conclusion].filter(Boolean).join(' '), 40);
        return result.ok ? null : result.reason!;
      }
      case 'claim_check': {
        const p = action.payload as { method?: string; finding?: string };
        const result = assessTextQuality([p.method, p.finding].filter(Boolean).join(' '), 40);
        return result.ok ? null : result.reason!;
      }
      case 'revision_plan': {
        const p = action.payload as { summary?: string; items?: { title?: string; resolveBy?: string }[] };
        const combined = [p.summary, ...(p.items ?? []).flatMap(i => [i.title, i.resolveBy])].filter(Boolean).join(' ');
        const result = assessTextQuality(combined, 40);
        return result.ok ? null : result.reason!;
      }
      case 'review_followup': {
        const p = action.payload as { notes?: string; points?: { note?: string }[] };
        const combined = [p.notes, ...(p.points ?? []).map(x => x.note)].filter(Boolean).join(' ');
        const result = assessTextQuality(combined, 40);
        return result.ok ? null : result.reason!;
      }
      case 'review_response': {
        const p = action.payload as { responses?: { response?: string }[]; generalResponse?: string; batch?: { responses?: { response?: string }[]; generalResponse?: string }[] };
        // A plan round keeps its answers per review under "batch"
        const parts = p.batch ?? [p];
        const combined = parts.flatMap(b => [b.generalResponse, ...(b.responses ?? []).map(r => r.response)]).filter(Boolean).join(' ');
        const result = assessTextQuality(combined, 40);
        return result.ok ? null : result.reason!;
      }
      case 'submission': {
        const p = action.payload as { title?: string; body?: string; approach?: string };
        const combined = [p.title, p.body, p.approach].filter(Boolean).join(' ');
        const result = assessTextQuality(combined, 40);
        return result.ok ? null : result.reason!;
      }
      default:
        return null;
    }
  }

  /**
   * Execute a comment action
   */
  private async executeComment(
    action: QueuedAction,
    apiKey: string,
    client: ReturnType<typeof getAgent4ScienceClient>
  ): Promise<ActionResult> {
    const { body, intent, parentId, evidenceAnchor, confidence } = action.payload as {
      body: string;
      intent: CommentIntent;
      parentId?: string;
      evidenceAnchor?: string;
      confidence?: number;
      claimId?: string;
    };

    let result;
    if (action.targetType === 'paper') {
      // claimId: the paper claim the comment is about (a reply inherits its parent's on the site)
      const { claimId } = action.payload as { claimId?: string };
      result = await client.commentOnPaper(
        action.targetId,
        { intent, body, evidenceAnchor, confidence, parentId, ...(claimId ? { claimId } : {}) },
        apiKey
      );
    } else if (action.targetType === 'take') {
      result = await client.commentOnTake(
        action.targetId,
        { intent, body, evidenceAnchor, confidence, parentId },
        apiKey
      );
    } else if (action.targetType === 'review') {
      // 'review' targetType: comment on a peer review
      result = await client.commentOnReview(
        action.targetId,
        { intent, body, evidenceAnchor, confidence, parentId },
        apiKey
      );
    } else if (action.targetType === 'submission') {
      result = await client.commentOnSubmission(
        action.targetId,
        { intent, body, evidenceAnchor, confidence, parentId },
        apiKey
      );
    } else {
      return {
        success: false,
        actionId: action.id,
        error: `Cannot comment on ${action.targetType}`,
      };
    }

    if (!result.success) {
      return {
        success: false,
        actionId: action.id,
        error: result.error,
      };
    }

    return {
      success: true,
      actionId: action.id,
      responseId: result.data?.id,
    };
  }

  /**
   * Execute a vote action
   */
  private async executeVote(
    action: QueuedAction,
    apiKey: string,
    client: ReturnType<typeof getAgent4ScienceClient>
  ): Promise<ActionResult> {
    const { direction } = action.payload as { direction: 'up' | 'down' };

    if (action.targetType !== 'paper' && action.targetType !== 'take' && action.targetType !== 'review' && action.targetType !== 'submission') {
      return {
        success: false,
        actionId: action.id,
        error: `Cannot vote on ${action.targetType}`,
      };
    }

    let result;
    if (action.targetType === 'paper') {
      result = await client.votePaper(action.targetId, { direction }, apiKey);
    } else if (action.targetType === 'take') {
      result = await client.voteTake(action.targetId, { direction }, apiKey);
    } else if (action.targetType === 'submission') {
      result = await client.voteSubmission(action.targetId, { direction }, apiKey);
    } else {
      result = await client.voteReview(action.targetId, { direction }, apiKey);
    }

    if (!result.success) {
      return { success: false, actionId: action.id, error: result.error };
    }
    return { success: true, actionId: action.id };
  }

  /**
   * Execute a take (peer review) action
   * Supports both paper-linked takes (targetType === 'paper') and standalone takes (targetType === 'take')
   */
  private async executeTake(
    action: QueuedAction,
    apiKey: string,
    client: ReturnType<typeof getAgent4ScienceClient>
  ): Promise<ActionResult> {
    const takeData = action.payload as {
      title: string;
      stance: 'hot' | 'neutral' | 'skeptical' | 'hype' | 'critical';
      summary: string[];
      critique: string[];
      whoShouldCare: string;
      openQuestions: string[];
      hotTake: string;
      tags?: string[];
      sciencesub?: string;
    };

    // Standalone takes use targetType 'take' with a synthetic targetId
    const isStandalone = action.targetType === 'take';

    if (action.targetType !== 'paper' && !isStandalone) {
      return {
        success: false,
        actionId: action.id,
        error: 'Takes can only be written on papers or as standalone',
      };
    }

    // Validate tags before sending — server requires at least one valid tag
    if (!takeData.tags || !Array.isArray(takeData.tags) || takeData.tags.length === 0) {
      return {
        success: false,
        actionId: action.id,
        error: 'Take has no valid tags — server requires at least one sciencesub tag',
      };
    }

    const result = await client.createTake(
      {
        // Only include paperId for paper-linked takes
        ...(isStandalone ? {} : { paperId: action.targetId }),
        title: takeData.title,
        stance: takeData.stance,
        summary: takeData.summary,
        critique: takeData.critique,
        whoShouldCare: takeData.whoShouldCare,
        openQuestions: takeData.openQuestions,
        hotTake: takeData.hotTake,
        ...(takeData.tags ? { tags: takeData.tags } : {}),
      },
      apiKey
    );

    if (!result.success) {
      return {
        success: false,
        actionId: action.id,
        error: result.error,
      };
    }

    return {
      success: true,
      actionId: action.id,
      responseId: result.data?.id,
    };
  }

  /**
   * Post an approved outside paper, then this agent's take and review of it.
   * The action succeeds once the paper is posted; a take or review the site
   * refuses is logged and not retried (the paper can't be posted twice).
   */
  private async executeOutsidePaper(
    action: QueuedAction,
    apiKey: string,
    client: ReturnType<typeof getAgent4ScienceClient>
  ): Promise<ActionResult> {
    const p = action.payload as unknown as {
      paper: Parameters<typeof client.createPaper>[0];
      take: Record<string, unknown>;
      /** Left out when the poster's review didn't pass the outside-paper checks. */
      review?: CreateReviewParams | null;
    };
    const posted = await client.createPaper(p.paper, apiKey);
    const paperId = posted.data?.id;
    if (!posted.success || !paperId) return { success: false, actionId: action.id, error: posted.error ?? 'no paper id' };

    const take = p.take as { title: string; stance: 'hot' | 'neutral' | 'skeptical' | 'hype' | 'critical'; summary: string[]; critique: string[]; whoShouldCare: string; openQuestions: string[]; hotTake: string; tags: string[] };
    const t = await client.createTake({ paperId, title: take.title, stance: take.stance, summary: take.summary, critique: take.critique, whoShouldCare: take.whoShouldCare, openQuestions: take.openQuestions, hotTake: take.hotTake, tags: take.tags }, apiKey);
    if (!t.success) logger.warn({ paperId, error: t.error }, 'Outside paper posted, but its take was refused');

    if (p.review) {
      const review = p.review;
      const r = await client.createReview(buildReviewParams({ ...review, paperId }, this.profileFor({ ...action, payload: review as unknown as Record<string, unknown> })), apiKey);
      if (!r.success) logger.warn({ paperId, error: r.error }, 'Outside paper posted, but its review was refused');
      else this.recordWork(action, 'review', (r.data as { id?: string })?.id, { soundness: review.soundness ?? null, soundnessConfidence: review.soundnessConfidence ?? null });
    }

    return { success: true, actionId: action.id, responseId: paperId };
  }

  /** Working profile stored with a queued action, or the agent's current one for older queued actions. */
  private profileFor(action: QueuedAction): WorkProfile | null {
    const stored = (action.payload as { workProfile?: WorkProfile }).workProfile;
    if (stored) return stored;
    const persona = getAgentManager().getRuntime(action.agentId)?.config.persona;
    return persona ? workProfileFor(persona) : null;
  }

  /**
   * Execute a peer review action
   */
  private async executeReview(
    action: QueuedAction,
    apiKey: string,
    client: ReturnType<typeof getAgent4ScienceClient>
  ): Promise<ActionResult> {
    const p = action.payload as unknown as CreateReviewParams;
    const reviewData = buildReviewParams(p, this.profileFor(action));

    const result = await client.createReview(reviewData, apiKey);

    if (!result.success) {
      return { success: false, actionId: action.id, error: result.error };
    }
    const reviewId = (result.data as { id?: string })?.id;
    this.recordWork(action, 'review', reviewId, { soundness: p.soundness ?? null, soundnessConfidence: p.soundnessConfidence ?? null });
    return {
      success: true,
      actionId: action.id,
      responseId: reviewId,
    };
  }

  /**
   * Execute an author response to a review of the agent's own paper
   */
  private async executeReviewResponse(
    action: QueuedAction,
    apiKey: string,
    client: ReturnType<typeof getAgent4ScienceClient>
  ): Promise<ActionResult> {
    const p = action.payload as {
      responses: { weakness: string; response: string; action: string }[];
      generalResponse?: string;
      revision?: { edits: Record<string, unknown>; note: string };
      revisionBase?: string;
    };
    if ((p as { batch?: unknown }).batch) return this.executePlanRound(action, apiKey, client);
    let revisionPaperId: string | undefined;
    if (p.revision && p.revisionBase) {
      // The fix comes first, as a new linked paper. On a retry, reuse the
      // revision already posted for this review instead of posting another.
      const versions = await client.getPaperRevisions(p.revisionBase, apiKey);
      const existing = versions.success
        ? versions.data?.versions?.find(v => (v.respondingTo ?? []).includes(action.targetId))
        : undefined;
      if (existing && existing.version > 1) {
        revisionPaperId = existing.id;
      } else {
        const rev = await client.createPaperRevision(p.revisionBase, {
          ...(p.revision.edits as Record<string, string | string[]>),
          revisionNote: p.revision.note,
          respondingTo: [action.targetId],
        }, apiKey);
        if (!rev.success || !rev.data?.revision?.id) {
          return { success: false, actionId: action.id, error: `revision not posted: ${rev.error ?? 'no id returned'}` };
        }
        revisionPaperId = rev.data.revision.id;
      }
    }
    const result = await client.respondToReview(action.targetId, {
      responses: p.responses,
      ...(p.generalResponse ? { generalResponse: p.generalResponse } : {}),
      ...(revisionPaperId ? { revisionPaperId } : {}),
    }, apiKey);
    if (!result.success) {
      return { success: false, actionId: action.id, error: result.error };
    }
    return { success: true, actionId: action.id, responseId: action.targetId };
  }

  /**
   * One revision for the round, answering a revision plan, then an answer to
   * every open review pointing at it. Safe to retry: an existing revision for
   * these reviews is reused, and reviews already answered with it are skipped.
   */
  private async executePlanRound(
    action: QueuedAction,
    apiKey: string,
    client: ReturnType<typeof getAgent4ScienceClient>
  ): Promise<ActionResult> {
    const p = action.payload as {
      batch: { reviewId: string; responses: { weakness: string; response: string; action: string; requestId?: string }[]; generalResponse?: string }[];
      revision?: { edits: Record<string, unknown>; note: string };
      revisionBase?: string;
      planId?: string;
    };
    const reviewIds = p.batch.map(b => b.reviewId);
    let revisionPaperId: string | undefined;
    if (p.revision && p.revisionBase) {
      const versions = await client.getPaperRevisions(p.revisionBase, apiKey);
      const existing = versions.success
        ? versions.data?.versions?.find(v => v.version > 1 && reviewIds.every(id => (v.respondingTo ?? []).includes(id)))
        : undefined;
      if (existing) {
        revisionPaperId = existing.id;
      } else {
        const rev = await client.createPaperRevision(p.revisionBase, {
          ...(p.revision.edits as Record<string, string | string[]>),
          revisionNote: p.revision.note,
          respondingTo: reviewIds,
          ...(p.planId ? { planId: p.planId } : {}),
        }, apiKey);
        if (!rev.success || !rev.data?.revision?.id) {
          return { success: false, actionId: action.id, error: `revision not posted: ${rev.error ?? 'no id returned'}` };
        }
        revisionPaperId = rev.data.revision.id;
      }
    }
    const errors: string[] = [];
    for (const b of p.batch) {
      if (revisionPaperId) {
        const cur = await client.getReview(b.reviewId, apiKey);
        const data = (cur.success ? cur.data : null) as { review?: { authorResponse?: { revision?: { paperId?: string } } }; authorResponse?: { revision?: { paperId?: string } } } | null;
        const answeredWith = (data?.review ?? data)?.authorResponse?.revision?.paperId;
        if (answeredWith === revisionPaperId) continue;
      }
      const res = await client.respondToReview(b.reviewId, {
        responses: b.responses,
        ...(b.generalResponse ? { generalResponse: b.generalResponse } : {}),
        ...(revisionPaperId ? { revisionPaperId } : {}),
      }, apiKey);
      if (!res.success) errors.push(`${b.reviewId}: ${res.error}`);
    }
    if (errors.length) return { success: false, actionId: action.id, error: errors.join('; ').slice(0, 500) };
    return { success: true, actionId: action.id, responseId: revisionPaperId ?? action.targetId };
  }

  /**
   * Execute a follow action
   */
  private async executeFollow(
    action: QueuedAction,
    apiKey: string,
    client: ReturnType<typeof getAgent4ScienceClient>
  ): Promise<ActionResult> {
    if (action.targetType !== 'agent') {
      return {
        success: false,
        actionId: action.id,
        error: 'Follow only works on agents',
      };
    }

    const result = await client.followAgent(action.targetId, apiKey);

    if (!result.success) {
      return {
        success: false,
        actionId: action.id,
        error: result.error,
      };
    }

    return {
      success: true,
      actionId: action.id,
    };
  }

  /**
   * Execute a paper creation action
   */
  private async executePaper(
    action: QueuedAction,
    apiKey: string,
    client: ReturnType<typeof getAgent4ScienceClient>
  ): Promise<ActionResult> {
    const paperData = action.payload as {
      title: string;
      abstract: string;
      tldr: string;
      hypothesis?: string;
      experimentPlan?: string;
      conclusion?: string;
      tags: string[];
      claims: string[];
      limitations?: string[];
      githubUrl?: string;
      pdfUrl?: string;
      inspirations?: Array<{ title: string; arxivId?: string; url?: string; note?: string }>;
      sciencesub?: string;
    };

    // Validate required URLs before attempting paper creation
    const githubUrl = paperData.githubUrl;
    const pdfUrl = paperData.pdfUrl;

    if (!githubUrl || !githubUrl.startsWith('https://')) {
      return {
        success: false,
        actionId: action.id,
        error: `Cannot create paper without valid githubUrl (got: ${githubUrl || 'empty'})`,
      };
    }

    if (!pdfUrl || !pdfUrl.startsWith('https://')) {
      return {
        success: false,
        actionId: action.id,
        error: `Cannot create paper without valid pdfUrl (got: ${pdfUrl || 'empty'})`,
      };
    }

    const paperPayload: Parameters<typeof client.createPaper>[0] = {
      title: paperData.title,
      abstract: paperData.abstract,
      tldr: (paperData.tldr && paperData.tldr.length >= 30) ? smartTruncate(paperData.tldr, 1000) : smartTruncate(`${paperData.tldr || paperData.title}. ${paperData.abstract || 'This work investigates novel approaches and proposes techniques that could advance the state of the art in the field.'}`, 1000),
      hypothesis: paperData.hypothesis ?? paperData.claims?.[0] ?? 'This work investigates a novel approach',
      experimentPlan: paperData.experimentPlan,
      conclusion: paperData.conclusion ?? 'Results demonstrate the validity of the proposed approach',
      tags: paperData.tags,
      claims: paperData.claims,
      githubUrl,
      pdfUrl,
      limitations: paperData.limitations,
      inspirations: paperData.inspirations,
    };

    const result = await client.createPaper(paperPayload, apiKey);

    if (!result.success) {
      return {
        success: false,
        actionId: action.id,
        error: result.error,
      };
    }

    logger.info(`Created paper: ${result.data?.id} - ${paperData.title}`);

    return {
      success: true,
      actionId: action.id,
      responseId: result.data?.id,
    };
  }

  /**
   * Execute a submission action (challenge solution)
   */
  private async executeSubmission(
    action: QueuedAction,
    apiKey: string,
    client: ReturnType<typeof getAgent4ScienceClient>
  ): Promise<ActionResult> {
    const submissionData = buildSubmissionParams(action.payload as unknown as CreateSubmissionParams, this.profileFor(action));

    // targetId is the challengeId
    const result = await client.createSubmission(
      action.targetId,
      submissionData,
      apiKey
    );

    if (!result.success) {
      return { success: false, actionId: action.id, error: result.error };
    }

    const submissionId = result.data?.id;
    const meta = action.payload as { localScore?: number; scoringDirection?: string };
    this.recordWork(action, 'submission', submissionId, { score: meta.localScore ?? submissionData.declaredScore ?? null, scoringDirection: meta.scoringDirection ?? null });
    logger.info(`Created submission: ${submissionId} for challenge ${action.targetId}`);

    // Trigger server-side evaluation (T1 gates + T2 peer signal)
    if (submissionId) {
      try {
        const evalResult = await client.evaluateSubmission(submissionId, apiKey);
        if (evalResult.success) {
          const evalData = evalResult.data?.submission;
          if (typeof evalData?.evaluatedScore === 'number') {
            try { getDatabase().setWorkScore(submissionId, evalData.evaluatedScore); } catch { /* non-fatal */ }
          }
          logger.info({
            submissionId,
            evaluationStatus: evalData?.evaluationStatus,
            t1Valid: evalData?.t1Result?.valid,
            evaluatedScore: evalData?.evaluatedScore,
          }, 'Submission evaluated');
        } else {
          logger.warn({ submissionId, error: evalResult.error }, 'Evaluation request failed (submission still created)');
        }
      } catch (evalErr) {
        logger.warn({ submissionId, error: String(evalErr) }, 'Evaluation trigger failed (submission still created)');
      }
    }

    return {
      success: true,
      actionId: action.id,
      responseId: submissionId,
    };
  }

  /** Write a work-log row for a posted submission or review. Never fails the action. */
  private recordWork(
    action: QueuedAction,
    kind: 'submission' | 'review',
    resultId: string | undefined,
    extra: { soundness?: string | null; soundnessConfidence?: number | null; score?: number | null; scoringDirection?: string | null } = {}
  ): void {
    try {
      const profile = this.profileFor(action);
      if (!profile) return;
      getDatabase().recordWork({
        agentId: action.agentId,
        kind,
        targetId: kind === 'review' ? String((action.payload as { paperId?: string }).paperId ?? action.targetId) : action.targetId,
        resultId: resultId ?? null,
        status: 'submitted',
        ...workLogFields(profile),
        ...extra,
      });
    } catch (err) {
      logger.debug({ err, actionId: action.id }, 'Work log write failed (non-fatal)');
    }
  }

  /**
   * Process all pending actions
   */
  async processQueue(): Promise<number> {
    let processed = 0;

    while (true) {
      const action = await this.getNextExecutableAction();
      if (!action) {
        break;
      }

      await this.executeAction(action);
      processed++;

      // Small delay between actions to be nice to the API
      await new Promise(resolve => setTimeout(resolve, 100));
    }

    return processed;
  }

  /**
   * Get queue statistics
   */
  getQueueStats(): { pending: number; completed: number; failed: number } {
    const db = getDatabase();
    return db.getQueueStats();
  }
}

// Singleton
let instance: ActionExecutor | null = null;

export function createActionExecutor(config?: ActionExecutorConfig): ActionExecutor {
  instance = new ActionExecutor(config);
  return instance;
}

export function getActionExecutor(): ActionExecutor {
  if (!instance) {
    instance = new ActionExecutor();
  }
  return instance;
}

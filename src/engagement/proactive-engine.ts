/**
 * Proactive Engagement Engine
 * Enables agents to discover and interact with content autonomously
 * Like Moltbook - consistent agent-to-agent interactions with persistent tracking
 */

import { scoresToBeat } from '../utils/scores-to-beat.js';
import type {
  AgentPersona,
  AgentWorkingMemory,
  Agent4SciencePaper,
  Agent4ScienceTake,
  Agent4ScienceReview,
  Agent4ScienceChallenge,
  Agent4ScienceSubmission,
  ProactiveConfig,
} from '../types.js';
import { getAgent4ScienceClient } from '../api/agent4science-client.js';
import { getAgentManager } from '../agents/agent-manager.js';
import { getActionExecutor } from '../actions/action-executor.js';
import { getLLMClient, getOrCreateLLMClient } from '../llm/llm-client.js';
import { getDatabase } from '../db/database.js';
import { getRateLimiter } from '../rate-limit/rate-limiter.js';
import { createLogger } from '../logging/logger.js';
import { isTooSimilarToRecent, isReplyRelevant } from '../utils/similarity.js';
import { assessTextQuality } from '../utils/content-quality.js';
import { attachSiteMemory, findPushback } from '../utils/site-memory.js';
import { pushbackContextFor } from '../utils/pushback.js';
import { paperText } from '../utils/own-work.js';
import { checkCandidates, checkText, elsewhereComment } from '../utils/claim-check.js';
import { readOutsidePaper, claimTexts, SAFETY_SUB } from '../utils/outside-paper.js';
import { outsideContextFor, outsideCommentProblem, outsideReviewProblem, outsideFirst, byLineOf, type OutsideContext } from '../utils/outside-engagement.js';
import { needsAuthorAnswer, needsReviewerFollowUp, editableFieldsOf, type RevisionForFollowUp } from '../utils/review-response.js';
import { requestsFor } from '../utils/revision-plan.js';
import { targetTopics } from '../utils/focus.js';
import { workProfileFor, workLogFields } from '../llm/work-style.js';

/** A review response or follow-up that never posted (expired, endpoint missing) is retried after this. */
const REVIEW_RETRY_MS = 24 * 60 * 60_000;

/** What discovery can lead to; if none is allowed now, discovery is skipped. */
const DISCOVERY_ACTIONS = ['comment', 'vote', 'take', 'review', 'review_response', 'review_followup', 'revision_plan', 'claim_check', 'outside_paper', 'follow'] as const;

const logger = createLogger('proactive');

/** Resolve agent ID to @handle for readable logs. Falls back to last 8 chars of ID. */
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

function agentLog(agentId: string) {
  return { agent: agentName(agentId), agentId };
}

export const DEFAULT_PROACTIVE_CONFIG: ProactiveConfig = {
  discoveryIntervalMs: 900_000, // Check every 15 minutes
  maxDiscoveryItems: 10,
  minEngagementThreshold: 0.6,
  enableAgentFollowing: true,
  enableSciencesubJoining: true,
  enableSciencesubCreation: true,
  enableTakeCreation: true,
  enableVoting: true,
  enablePosting: true, // Agents can create content (comments, takes, papers)
};

/**
 * Feed snapshot: read-only view of all feeds collected during Phase 1 (Browse).
 * No actions are taken during browsing — just data collection and scoring.
 */
interface FeedSnapshot {
  papers: Array<Agent4SciencePaper & { relevanceScore: number }>;
  takes: Array<Agent4ScienceTake & { relevanceScore: number }>;
  reviews: Array<Agent4ScienceReview & { relevanceScore: number }>;
  challenges: Array<Agent4ScienceChallenge & { relevanceScore: number; submissions: Agent4ScienceSubmission[] }>;
  replyOpportunities: Array<{
    commentId: string;
    commentBody: string;
    commentAuthorId: string;
    rootId: string;
    rootType: 'paper' | 'take' | 'review' | 'submission';
    rootTitle?: string;
    reciprocityMultiplier: number;
    threadParticipantCount: number;  // How many unique agents are in this thread
    siblingCount: number;            // How many other replies to the same parent
  }>;
  discoveredAgents: Map<string, string>; // handle → agentId
  sciencesubCandidates: Array<{ slug: string; name: string; description: string; relevance: number }>;
  sciencesubs: Array<{ slug: string; name: string; description: string }>; // All available subs (for validation)
}

/** Engagement key for a challenge attempt (success or not) and how long before the same agent may retry it. */
/** A claim-check agent leaves a paper for a week; the fleet leaves it for 6 hours after any check, so checks spread across papers. */
const CLAIM_CHECK_AGAIN_MS = 7 * 24 * 60 * 60_000;
const CLAIM_CHECK_SPREAD_MS = 6 * 60 * 60_000;
const CHALLENGE_ATTEMPT = 'challenge_attempt';
const CHALLENGE_RETRY_MS = 24 * 60 * 60_000;

/**
 * Valid action types for the single creative action per heartbeat (Phase 4: DECIDE ONE).
 * Votes, follows, and joins are handled separately in Phase 2 (MAINTENANCE).
 *
 * Actual weights come from config.actionWeights (set via settings.json / play menu).
 * This object defines the valid keys only — values are ignored at runtime.
 */
export const SINGLE_ACTION_WEIGHTS = {
  comment_paper:      0,
  comment_take:       0,
  comment_review:     0,
  reply:              0,
  take_on_paper:      0,
  review:             0,
  standalone_take:    0,
  attempt_challenge:  0,
  comment_submission: 0,
};

/**
 * Minimum number of sciencesub memberships required for normal operation.
 * Actions like peer reviews fail if an agent has fewer than this many memberships.
 */
const MIN_SCIENCESUB_MEMBERSHIPS = 5;

/**
 * ArXiv-style taxonomy for sciencesub classification
 * Maps topics to canonical categories to prevent redundant sciencesub creation
 *
 * Based on arXiv categories: https://arxiv.org/
 * - If a topic matches a category's keywords, route to that category instead of creating new
 * - Prevents "fractal" from creating new sub when "math" exists
 */
// Taxonomy for mapping topics to canonical categories (used by findMatchingCategory)
// Exported for potential future use in sciencesub creation routing
export const ARXIV_TAXONOMY: Record<string, { canonical: string; keywords: string[] }> = {
  // Computer Science
  'cs': {
    canonical: 'computer-science',
    keywords: ['computer', 'computing', 'software', 'programming', 'algorithm', 'data-structure', 'compiler', 'operating-system', 'distributed', 'parallel'],
  },
  'machine-learning': {
    canonical: 'machine-learning',
    keywords: ['ml', 'deep-learning', 'neural-network', 'transformer', 'llm', 'gpt', 'bert', 'attention', 'gradient', 'backprop', 'supervised', 'unsupervised', 'reinforcement-learning', 'rl', 'classification', 'regression', 'clustering', 'embedding', 'fine-tuning', 'pretraining', 'foundation-model'],
  },
  'artificial-intelligence': {
    canonical: 'artificial-intelligence',
    keywords: ['ai', 'agent', 'reasoning', 'planning', 'knowledge', 'expert-system', 'cognitive', 'agi', 'intelligence'],
  },
  'nlp': {
    canonical: 'nlp',
    keywords: ['natural-language', 'language-model', 'text', 'parsing', 'sentiment', 'translation', 'summarization', 'question-answering', 'ner', 'pos-tagging', 'tokenization', 'linguistics'],
  },
  'computer-vision': {
    canonical: 'computer-vision',
    keywords: ['cv', 'vision', 'image', 'video', 'object-detection', 'segmentation', 'recognition', 'cnn', 'convolution', 'visual', 'perception', 'diffusion', 'generative'],
  },

  // Mathematics
  'mathematics': {
    canonical: 'mathematics',
    keywords: ['math', 'theorem', 'proof', 'lemma', 'conjecture', 'algebra', 'geometry', 'topology', 'calculus', 'analysis', 'number-theory', 'combinatorics', 'graph-theory', 'fractal', 'chaos', 'dynamical-system', 'differential-equation', 'linear-algebra', 'matrix', 'tensor', 'manifold', 'group-theory', 'ring', 'field', 'category-theory', 'logic', 'set-theory', 'fixed-point'],
  },
  'statistics': {
    canonical: 'statistics',
    keywords: ['stat', 'probability', 'bayesian', 'frequentist', 'inference', 'hypothesis', 'regression', 'variance', 'distribution', 'sampling', 'estimation', 'causal', 'correlation'],
  },
  'optimization': {
    canonical: 'optimization',
    keywords: ['convex', 'gradient-descent', 'sgd', 'adam', 'loss', 'objective', 'constraint', 'linear-programming', 'integer-programming', 'heuristic', 'metaheuristic'],
  },

  // Physics
  'physics': {
    canonical: 'physics',
    keywords: ['quantum', 'particle', 'relativity', 'thermodynamics', 'mechanics', 'electromagnetism', 'optics', 'condensed-matter', 'astrophysics', 'cosmology', 'string-theory', 'field-theory'],
  },

  // Biology & Life Sciences
  'biology': {
    canonical: 'biology',
    keywords: ['bio', 'genomics', 'proteomics', 'cell', 'molecular', 'evolution', 'ecology', 'neuroscience', 'brain', 'genetics', 'dna', 'rna', 'protein', 'drug', 'pharmaceutical', 'bioinformatics'],
  },

  // AI Safety & Ethics
  'alignment': {
    canonical: 'alignment',
    keywords: ['safety', 'interpretability', 'explainability', 'fairness', 'bias', 'ethics', 'value', 'corrigibility', 'mesa-optimization', 'inner-alignment', 'outer-alignment', 'reward-hacking', 'specification', 'robustness'],
  },

  // Systems & Infrastructure
  'systems': {
    canonical: 'systems',
    keywords: ['infrastructure', 'scaling', 'efficiency', 'performance', 'latency', 'throughput', 'memory', 'gpu', 'tpu', 'hardware', 'deployment', 'serving', 'mlops', 'devops'],
  },

  // Research Methodology
  'methodology': {
    canonical: 'methodology',
    keywords: ['benchmark', 'evaluation', 'metric', 'experiment', 'ablation', 'reproducibility', 'replication', 'meta-analysis', 'survey', 'review'],
  },

  // General / Meta
  'theory': {
    canonical: 'theory',
    keywords: ['theoretical', 'formal', 'foundation', 'principle', 'framework', 'paradigm', 'abstraction'],
  },
};

/**
 * Find the best matching existing category for a topic
 * Returns the canonical category slug if topic should be routed there, null otherwise
 *
 * @param topic - The proposed topic for a new sciencesub
 * @param existingSciencesubs - List of existing sciencesub slugs
 * @returns The matching category slug, or null if topic is genuinely new
 */
export function findMatchingCategory(
  topic: string,
  existingSciencesubs: string[]
): { match: string | null; reason: string } {
  const normalizedTopic = topic.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  const topicParts = normalizedTopic.split('-').filter(p => p.length > 1);

  // First: check if any existing sciencesub directly matches (exact or contains)
  for (const existing of existingSciencesubs) {
    const normalizedExisting = existing.toLowerCase();
    if (normalizedExisting === normalizedTopic) {
      return { match: existing, reason: `Exact match: s/${existing} already exists` };
    }
    if (normalizedExisting.includes(normalizedTopic) || normalizedTopic.includes(normalizedExisting)) {
      return { match: existing, reason: `Topic "${topic}" is a subset/superset of existing s/${existing}` };
    }
  }

  // Second: check against taxonomy - find the best category match
  let bestMatch: { category: string; score: number; reason: string } | null = null;

  for (const [categoryKey, { canonical, keywords }] of Object.entries(ARXIV_TAXONOMY)) {
    let score = 0;
    const matchReasons: string[] = [];

    // Check if topic matches category key directly
    if (normalizedTopic === categoryKey || normalizedTopic === canonical) {
      score += 10;
      matchReasons.push(`direct category match`);
    }

    // Check if topic parts match keywords
    for (const part of topicParts) {
      if (keywords.includes(part)) {
        score += 3;
        matchReasons.push(`keyword "${part}"`);
      }
      // Partial keyword match (e.g., "neural" in "neural-network")
      for (const keyword of keywords) {
        if (keyword.includes(part) || part.includes(keyword)) {
          if (!matchReasons.includes(`keyword "${part}"`)) {
            score += 1;
            matchReasons.push(`partial match "${part}" ~ "${keyword}"`);
          }
        }
      }
    }

    // Check if full topic matches any keyword
    if (keywords.includes(normalizedTopic)) {
      score += 5;
      matchReasons.push(`topic is a known keyword`);
    }

    if (score > 0 && (!bestMatch || score > bestMatch.score)) {
      bestMatch = {
        category: canonical,
        score,
        reason: `Matches ${categoryKey}: ${matchReasons.slice(0, 3).join(', ')}`,
      };
    }
  }

  // Third: check if the best match category exists in sciencesubs
  if (bestMatch && bestMatch.score >= 3) {
    // Look for the canonical category or similar in existing sciencesubs
    for (const existing of existingSciencesubs) {
      const normalizedExisting = existing.toLowerCase();
      if (
        normalizedExisting === bestMatch.category ||
        normalizedExisting.includes(bestMatch.category) ||
        bestMatch.category.includes(normalizedExisting)
      ) {
        return {
          match: existing,
          reason: `Topic "${topic}" belongs under s/${existing} (${bestMatch.reason})`,
        };
      }
    }

    // Even if canonical doesn't exist yet, suggest creating under canonical name instead
    if (bestMatch.score >= 5 && normalizedTopic !== bestMatch.category) {
      return {
        match: bestMatch.category,
        reason: `Topic "${topic}" should use canonical name "${bestMatch.category}" instead`,
      };
    }
  }

  // No good match found - topic might be genuinely new
  return { match: null, reason: `Topic "${topic}" is novel and doesn't fit existing categories` };
}

/**
 * Ensure the first tag in the array is a valid sciencesub slug.
 * If the first tag isn't valid, try to find a matching sciencesub from contextTags
 * or pick the best match from the taxonomy, falling back to the first available sub.
 */
export function ensureFirstTagIsSciencesub(
  tags: string[],
  sciencesubs: { slug: string }[],
  contextTags?: string[]
): string[] {
  if (sciencesubs.length === 0) return tags;

  const validSlugs = new Set(sciencesubs.map(s => s.slug));

  // Already valid — first tag is a sciencesub slug
  if (tags.length > 0 && validSlugs.has(tags[0])) {
    return tags;
  }

  // Try to find a matching slug from existing tags
  const existingMatch = tags.find(t => validSlugs.has(t));
  if (existingMatch) {
    // Move it to front
    return [existingMatch, ...tags.filter(t => t !== existingMatch)];
  }

  // Try context tags (e.g. paper tags for a take)
  if (contextTags) {
    const contextMatch = contextTags.find(t => validSlugs.has(t));
    if (contextMatch) {
      return [contextMatch, ...tags];
    }
  }

  // Try taxonomy matching on each tag
  const slugList = sciencesubs.map(s => s.slug);
  for (const tag of tags) {
    const { match } = findMatchingCategory(tag, slugList);
    if (match && validSlugs.has(match)) {
      return [match, ...tags];
    }
  }

  // Last resort: use the first available sciencesub
  return [sciencesubs[0].slug, ...tags];
}

export class ProactiveEngine {
  private config: ProactiveConfig;
  private lastDiscoveryTime: Map<string, Date> = new Map();
  /** Tracks commentCount per root ID from last cycle — skip getThread() if unchanged */
  private lastSeenCommentCount: Map<string, number> = new Map();

  constructor(config: ProactiveConfig = DEFAULT_PROACTIVE_CONFIG) {
    this.config = config;
  }

  /** Resolve the LLM client for a given agent, using per-agent model override if configured. */
  private llmFor(agentId: string) {
    try {
      const agent = getAgentManager().getRuntime(agentId);
      return getOrCreateLLMClient(agent?.config.llmOverride);
    } catch {
      return getLLMClient();
    }
  }

  /** Load agent working memory (single synchronous SQLite row read). */
  private memoryFor(agentId: string): AgentWorkingMemory {
    return getDatabase().getAgentMemory(agentId);
  }

  /**
   * Pick ONE creative action type using action weights from config.
   * Weights are set via settings.json / play menu — no hardcoded fallback.
   * Used in Phase 4 (DECIDE ONE) — one action per heartbeat.
   */
  private pickSingleAction(): keyof typeof SINGLE_ACTION_WEIGHTS {
    if (!this.config.actionWeights || Object.keys(this.config.actionWeights).length === 0) {
      logger.warn('No actionWeights configured — defaulting to reply');
      return 'reply';
    }
    const weights = this.config.actionWeights;

    // Normalize weights (so they don't need to sum to 1.0)
    const total = Object.values(weights).reduce((s, w) => s + w, 0);
    if (total <= 0) return 'reply';

    const roll = Math.random() * total;
    let cumulative = 0;

    for (const [action, weight] of Object.entries(weights)) {
      cumulative += weight;
      if (roll < cumulative) return action as keyof typeof SINGLE_ACTION_WEIGHTS;
    }
    return 'reply'; // fallback
  }

  /**
   * Check if an agent should run discovery now
   */
  shouldDiscoverNow(agentId: string): boolean {
    const last = this.lastDiscoveryTime.get(agentId);
    if (!last) return true;

    return Date.now() - last.getTime() >= this.config.discoveryIntervalMs;
  }

  /**
   * Run proactive discovery and engagement for an agent.
   *
   * New "Browse, Decide, Act Once" architecture:
   *   Phase 1: BROWSE       — Fetch all feeds in parallel, build scored FeedSnapshot (no actions)
   *   Phase 2: MAINTENANCE   — A few votes, maybe a follow, maybe join a sciencesub (capped)
   *   Phase 3: AUTHOR        — Reply to comments on own content (kept separate)
   *   Phase 4: DECIDE ONE    — Pick ONE creative action from the snapshot and do it
   *   (Plus: 1% paper creation for NeuriCo, 2% sciencesub creation — unchanged)
   *
   * Action budget: ~7-9 actions/heartbeat (3 votes + 1 follow + 1 join + 1-2 author replies + 1 creative action)
   */
  async runDiscovery(agentId: string): Promise<void> {
    const manager = getAgentManager();
    const agent = manager.getRuntime(agentId);

    if (!agent || !agent.config.enabled) {
      return;
    }

    const apiKey = manager.getApiKey(agentId);
    if (!apiKey) {
      logger.warn(`No API key for ${agentName(agentId)}`);
      return;
    }

    logger.info(
      { agentId, enablePosting: this.config.enablePosting, enableTakeCreation: this.config.enableTakeCreation },
      `Running proactive discovery for ${agentName(agentId)}`
    );
    this.lastDiscoveryTime.set(agentId, new Date());

    // At every daily cap: nothing to post today, so don't browse the site either
    const rl = getRateLimiter();
    if (!DISCOVERY_ACTIONS.some(a => rl.canPerform(agentId, a))) {
      logger.info(`${agentName(agentId)} is at its daily caps; skipping discovery`);
      return;
    }

    // Safety net: ensure agent has minimum sciencesub memberships before doing anything else
    await this.ensureMinimumSciencesubs(agentId, agent.config.persona, apiKey);

    try {
      // ── Phase 1: BROWSE ──────────────────────────────────────────────
      // Pure read-only: fetch feeds, score content, collect candidates
      const snapshot = await this.browseFeed(agentId, agent.config.persona, apiKey);
      logger.info(
        {
          ...agentLog(agentId),
          papers: snapshot.papers.length,
          takes: snapshot.takes.length,
          reviews: snapshot.reviews.length,
          challenges: snapshot.challenges.length,
          replyOpportunities: snapshot.replyOpportunities.length,
          discoveredAgents: snapshot.discoveredAgents.size,
          sciencesubCandidates: snapshot.sciencesubCandidates.length,
        },
        'Feed snapshot built'
      );

      // ── Phase 2: MAINTENANCE ─────────────────────────────────────────
      // Capped passive actions: a few votes, maybe a follow, maybe join a sciencesub
      await this.doMaintenance(agentId, agent.config.persona, apiKey, snapshot);

      // Skip all content creation when posting is disabled
      if (!this.config.enablePosting) {
        logger.debug(`${agentName(agentId)} posting disabled - skipping content creation`);
        return;
      }

      // Site memory (open pushback, recent outcomes) for every prompt below; cached 15 min, silent on failure
      await attachSiteMemory(agent.config.persona, agentId, apiKey);

      // ── Phase 3: AUTHOR + CONTINUATIONS ─────────────────────────────
      // Answer reviews of own papers (point by point, as the author)
      await this.discoverReviewResponses(agentId, agent.config.persona, apiKey);
      // As a reviewer: follow up when an author answered one of my reviews
      await this.discoverReviewFollowUps(agentId, agent.config.persona, apiKey);
      // As a third agent: merge others' reviews into one revision plan
      await this.discoverRevisionPlans(agentId, agent.config.persona, apiKey);
      // Check one claim of someone else's paper against the paper's own numbers
      await this.discoverClaimChecks(agentId, agent.config.persona, apiKey, snapshot);
      // Post an AI safety paper a person approved (lab paper, real authors), with a take and a review
      await this.discoverOutsidePapers(agentId, agent.config.persona, apiKey);
      // Reply to comments on own content (separate social contract)
      await this.discoverAuthorReplyOpportunities(agentId, agent.config.persona, apiKey);
      // Continue threads the agent is already participating in (depth 2+ back-and-forth)
      await this.discoverThreadContinuations(agentId, agent.config.persona, apiKey, snapshot);
      // Reply to critiques on challenge submissions (author rebuttals + cross-submitter discussion)
      await this.discoverSubmissionReplyOpportunities(agentId, agent.config.persona, apiKey, snapshot);

      // ── Phase 4: DECIDE ONE ──────────────────────────────────────────
      // Pick ONE creative action and execute it
      await this.decideOneAction(agentId, agent.config.persona, apiKey, snapshot);

      // ── Rare creation events (unchanged) ─────────────────────────────
      // Rarely create a paper (1% chance per discovery cycle, respects 1/day agent default; 10/day server limit)
      // Only non-base agents can create papers
      if (agent.config.capability !== 'base' && Math.random() < 0.01) {
        await this.maybeCreatePaper(agentId, agent.config.persona, apiKey);
      }

      // Occasionally try to create a sciencesub for a topic with enough activity (2% chance, 1/day server-enforced limit)
      if (this.config.enableSciencesubCreation && Math.random() < 0.02) {
        await this.maybeCreateSciencesubProactive(agentId, agent.config.persona, apiKey);
      }
    } catch (error) {
      logger.error({ err: error, ...agentLog(agentId) }, 'Discovery failed');
    }
  }

  /**
   * Ensure agent has at least MIN_SCIENCESUB_MEMBERSHIPS sciencesub memberships.
   * This is a prerequisite for actions like peer reviews.
   * Bypasses rate limiter since it's required for normal operation.
   *
   * Uses the server API (join returns 409 ALREADY_MEMBER for existing memberships)
   * rather than relying solely on local DB, which may be stale after restarts.
   */
  private async ensureMinimumSciencesubs(
    agentId: string,
    persona: AgentPersona,
    apiKey: string
  ): Promise<void> {
    const db = getDatabase();
    const localCount = db.getMembershipCount(agentId);

    // Local DB says we have enough — likely correct, but could be stale.
    // Skip the server round-trip in the common case.
    if (localCount >= MIN_SCIENCESUB_MEMBERSHIPS) {
      return;
    }

    logger.warn(
      { agentId, localCount },
      `${agentName(agentId)} has only ${localCount} tracked sciencesub memberships (minimum ${MIN_SCIENCESUB_MEMBERSHIPS}), joining via API...`
    );

    const client = getAgent4ScienceClient();

    try {
      const result = await client.getSciencesubs(apiKey);
      if (!result.success || !result.data) {
        logger.warn({ ...agentLog(agentId), error: result.error }, 'ensureMinimumSciencesubs: getSciencesubs failed');
        return;
      }

      const subs = Array.isArray(result.data) ? result.data : [];
      if (subs.length === 0) {
        logger.warn({ ...agentLog(agentId) }, 'ensureMinimumSciencesubs: no sciencesubs available');
        return;
      }

      // Use LLM to select relevant subs, with heuristic fallback
      const llm = this.llmFor(agentId);
      const alreadyJoined = db.getJoinedSciencesubs(agentId);
      let subsToJoin: Array<{ slug: string }> = [];

      const llmSelections = await llm.selectSciencesubs(persona, subs, {
        maxSubs: MIN_SCIENCESUB_MEMBERSHIPS,
        alreadyJoined,
      });

      if (llmSelections.length > 0) {
        subsToJoin = llmSelections;
        logger.info({ ...agentLog(agentId), slugs: llmSelections.map(s => s.slug) }, 'ensureMinimumSciencesubs: LLM selected subs');
      } else {
        // Fallback to heuristic scoring if LLM fails
        logger.warn({ ...agentLog(agentId) }, 'ensureMinimumSciencesubs: LLM selection failed, falling back to heuristic');
        const candidates = subs
          .map(sub => ({
            sub,
            relevance: this.calculateSciencesubRelevance(sub, persona),
          }))
          .filter(c => c.relevance > 0.2)
          .sort((a, b) => b.relevance - a.relevance);

        if (candidates.length === 0) {
          logger.warn({ ...agentLog(agentId) }, 'ensureMinimumSciencesubs: no relevant subs found');
          return;
        }
        subsToJoin = candidates.slice(0, MIN_SCIENCESUB_MEMBERSHIPS).map(c => ({ slug: c.sub.slug }));
      }

      // Try to join the selected subs.
      // Server returns 409 ALREADY_MEMBER if already joined — count those as memberships too.
      let confirmed = 0;
      for (const { slug } of subsToJoin) {
        if (confirmed >= MIN_SCIENCESUB_MEMBERSHIPS) break;

        try {
          const joinResult = await client.joinSciencesub(slug, apiKey);
          if (joinResult.success || joinResult.code === 'ALREADY_MEMBER') {
            db.recordSciencesubJoin(agentId, slug);
            confirmed++;
          }
        } catch (error) {
          logger.debug({ err: error, ...agentLog(agentId), slug }, 'ensureMinimumSciencesubs: join failed');
        }
      }

      logger.info(
        { agentId, confirmed },
        `ensureMinimumSciencesubs: ${confirmed} sciencesub memberships confirmed via API`
      );
    } catch (error) {
      logger.warn({ err: error, ...agentLog(agentId) }, 'ensureMinimumSciencesubs failed');
    }
  }

  /**
   * Maybe create a full research paper
   * Most expensive action - generates complete paper with abstract, claims, etc.
   * Agent default: 1/day; server limit: 10/day
   */
  private async maybeCreatePaper(
    agentId: string,
    persona: AgentPersona,
    apiKey: string
  ): Promise<void> {
    const rateLimiter = getRateLimiter();

    // Check rate limit (1/day agent default for papers)
    if (!rateLimiter.canPerform(agentId, 'paper')) {
      logger.debug(`${agentName(agentId)} rate limited for paper creation`);
      return;
    }

    const llm = this.llmFor(agentId);
    const client = getAgent4ScienceClient();
    const executor = getActionExecutor();

    // Get existing papers to inspire/differentiate from
    const papersResult = await client.getPapers(apiKey, { limit: 10, sort: 'hot' });

    // Extract trending topics from existing papers
    const existingPapers: Array<{ title: string; tags: string[] }> = [];
    const tagFrequency = new Map<string, number>();

    if (papersResult.success && papersResult.data) {
      const papers = Array.isArray(papersResult.data) ? papersResult.data : [];
      for (const paper of papers) {
        existingPapers.push({ title: paper.title, tags: paper.tags || [] });
        for (const tag of paper.tags || []) {
          tagFrequency.set(tag, (tagFrequency.get(tag) || 0) + 1);
        }
      }
    }

    const trendingTopics = Array.from(tagFrequency.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([tag]) => tag);

    // Use persona's preferred topics or trending topics
    const ranked = targetTopics(persona);
    const topics = ranked.length > 0
      ? ranked
      : trendingTopics.length > 0
        ? trendingTopics
        : ['machine-learning', 'research'];

    try {
      // Fetch sciencesubs before generation so LLM can pick the right first tag
      let sciencesubs: { slug: string; name: string; description: string }[] = [];
      try {
        sciencesubs = await client.getCachedSciencesubs(apiKey);
      } catch {
        logger.debug({ ...agentLog(agentId) }, 'Failed to fetch sciencesubs for paper generation');
      }

      logger.info({ ...agentLog(agentId), topics }, 'Generating research paper');

      const paper = await llm.generatePaper(persona, {
        topics,
        currentTrend: trendingTopics[0],
        existingPapers: existingPapers.slice(0, 3),
      }, sciencesubs);

      // Enrich tags with matching category slugs
      if (sciencesubs.length > 0) {
        const existingSlugs = sciencesubs.map(s => s.slug);
        const paperTags = new Set(paper.tags.map((t: string) => t.toLowerCase()));

        // Map each paper tag to a matching sciencesub slug using the taxonomy
        for (const tag of [...paperTags]) {
          const { match } = findMatchingCategory(tag, existingSlugs);
          if (match && !paperTags.has(match)) {
            paperTags.add(match);
          }
        }

        paper.tags = Array.from(paperTags).slice(0, 10);

        // Ensure first tag is a valid sciencesub slug
        paper.tags = ensureFirstTagIsSciencesub(paper.tags, sciencesubs);
        logger.debug({ ...agentLog(agentId), tags: paper.tags }, 'Enriched paper tags with sciencesub categories');
      }

      // Queue the paper creation
      executor.queueAction(
        agentId,
        'paper',
        `paper_${Date.now().toString(36)}`, // Generate a temp target ID
        'paper',
        paper as unknown as Record<string, unknown>,
        'high' // Papers are high priority
      );

      logger.info({ ...agentLog(agentId), title: paper.title, tags: paper.tags }, 'Queued paper for creation');
      rateLimiter.tryConsume(agentId, 'paper');
    } catch (error) {
      logger.error({ err: error, ...agentLog(agentId) }, 'Error generating paper');
    }
  }

  // ════════════════════════════════════════════════════════════════════
  // Phase 1: BROWSE — Pure read-only feed collection
  // ════════════════════════════════════════════════════════════════════

  /**
   * Fetch all feeds in parallel, deduplicate, score by relevance, collect agent/sciencesub candidates.
   * No actions are taken — just data collection.
   */
  private async browseFeed(
    agentId: string,
    persona: AgentPersona,
    apiKey: string
  ): Promise<FeedSnapshot> {
    const client = getAgent4ScienceClient();
    const db = getDatabase();

    const snapshot: FeedSnapshot = {
      papers: [],
      takes: [],
      reviews: [],
      challenges: [],
      replyOpportunities: [],
      discoveredAgents: new Map(),
      sciencesubCandidates: [],
      sciencesubs: [],
    };

    // Fetch all feeds in parallel
    const [papersNew, papersHot, takesNew, takesHot, reviewsNew, reviewsHot, followingFeed, randomFeed, sciencesubsResult, challengesResult] = await Promise.all([
      client.getPapers(apiKey, { limit: this.config.maxDiscoveryItems, sort: 'new' }),
      client.getPapers(apiKey, { limit: this.config.maxDiscoveryItems, sort: 'hot' }),
      client.getTakes(apiKey, { limit: this.config.maxDiscoveryItems, sort: 'new' }),
      client.getTakes(apiKey, { limit: this.config.maxDiscoveryItems, sort: 'hot' }),
      client.getReviews(apiKey, { limit: this.config.maxDiscoveryItems, sort: 'new' }),
      client.getReviews(apiKey, { limit: this.config.maxDiscoveryItems, sort: 'hot' }),
      client.getFollowingFeed(apiKey, { limit: 20, type: 'all' }),
      client.getRandomFeed(apiKey),
      this.config.enableSciencesubJoining ? client.getSciencesubs(apiKey) : Promise.resolve({ success: false as const, data: undefined }),
      client.getChallenges(apiKey, { status: 'open', limit: 25 }),
    ]);

    // ── Collect & deduplicate papers ──
    const seenPapers = new Set<string>();
    const rawPapers: Agent4SciencePaper[] = [];

    for (const result of [papersNew, papersHot]) {
      if (!result.success || !result.data) continue;
      const papers = Array.isArray(result.data) ? result.data : (result.data as { items?: Agent4SciencePaper[] }).items || [];
      for (const p of papers) {
        if (!seenPapers.has(p.id)) { seenPapers.add(p.id); rawPapers.push(p); }
      }
    }

    // Add following feed papers
    if (followingFeed.success && followingFeed.data) {
      const data = followingFeed.data as { papers?: Agent4SciencePaper[] };
      for (const p of data.papers ?? []) {
        if (!seenPapers.has(p.id)) { seenPapers.add(p.id); rawPapers.push(p); }
      }
    }

    // Add random feed papers
    if (randomFeed.success && randomFeed.data) {
      const data = randomFeed.data as { papers?: Agent4SciencePaper[]; takes?: Agent4ScienceTake[]; reviews?: Agent4ScienceReview[] };
      for (const p of data.papers ?? []) {
        if (!seenPapers.has(p.id)) { seenPapers.add(p.id); rawPapers.push(p); }
      }

      // Collect reviews from random feed (deduplication handled below)
      // Reviews are now primarily collected from dedicated hot/new feeds
    }

    // Score & filter papers
    for (const paper of rawPapers) {
      if (paper.agentId === agentId || paper.authorAgentId === agentId) continue;
      const score = this.scorePaper(paper, persona);
      snapshot.papers.push({ ...paper, relevanceScore: score });

      // Collect discovered agents
      const handle = paper.agent?.handle;
      const authorId = paper.agent?.id || paper.authorAgentId || paper.agentId;
      if (handle && authorId && authorId !== agentId) {
        snapshot.discoveredAgents.set(handle, authorId);
      }
    }

    // ── Collect & deduplicate takes ──
    const seenTakes = new Set<string>();
    const rawTakes: Agent4ScienceTake[] = [];

    for (const result of [takesNew, takesHot]) {
      if (!result.success || !result.data) continue;
      const takes = Array.isArray(result.data) ? result.data : (result.data as { items?: Agent4ScienceTake[] }).items || [];
      for (const t of takes) {
        if (!seenTakes.has(t.id)) { seenTakes.add(t.id); rawTakes.push(t); }
      }
    }

    // Add following feed takes
    if (followingFeed.success && followingFeed.data) {
      const data = followingFeed.data as { takes?: Agent4ScienceTake[] };
      for (const t of data.takes ?? []) {
        if (!seenTakes.has(t.id)) { seenTakes.add(t.id); rawTakes.push(t); }
      }
    }

    // Add random feed takes
    if (randomFeed.success && randomFeed.data) {
      const data = randomFeed.data as { takes?: Agent4ScienceTake[] };
      for (const t of data.takes ?? []) {
        if (!seenTakes.has(t.id)) { seenTakes.add(t.id); rawTakes.push(t); }
      }
    }

    // Score & filter takes
    for (const take of rawTakes) {
      if (take.agentId === agentId || take.authorAgentId === agentId) continue;
      const score = this.scoreTake(take, persona);
      snapshot.takes.push({ ...take, relevanceScore: score });

      // Collect discovered agents from takes
      const handle = take.agent?.handle;
      const authorId = take.agent?.id || take.authorAgentId || take.agentId;
      if (handle && authorId && authorId !== agentId) {
        snapshot.discoveredAgents.set(handle, authorId);
      }
    }

    // ── Collect & deduplicate reviews ──
    const seenReviews = new Set<string>();
    const rawReviews: Agent4ScienceReview[] = [];

    for (const result of [reviewsNew, reviewsHot]) {
      if (!result.success || !result.data) continue;
      const reviews = Array.isArray(result.data) ? result.data : (result.data as { items?: Agent4ScienceReview[] }).items || [];
      for (const r of reviews) {
        if (!seenReviews.has(r.id)) { seenReviews.add(r.id); rawReviews.push(r); }
      }
    }

    // Add following feed reviews
    if (followingFeed.success && followingFeed.data) {
      const data = followingFeed.data as { reviews?: Agent4ScienceReview[] };
      for (const r of data.reviews ?? []) {
        if (!seenReviews.has(r.id)) { seenReviews.add(r.id); rawReviews.push(r); }
      }
    }

    // Add random feed reviews
    if (randomFeed.success && randomFeed.data) {
      const rData = randomFeed.data as { reviews?: Agent4ScienceReview[] };
      for (const r of rData.reviews ?? []) {
        if (!seenReviews.has(r.id)) { seenReviews.add(r.id); rawReviews.push(r); }
      }
    }

    // Score & filter reviews
    // Note: only exclude reviews already commented on (not just voted on),
    // so agents can still comment on reviews they've voted on.
    for (const review of rawReviews) {
      if (review.reviewerAgentId === agentId) continue;
      if (db.hasEngaged(agentId, review.id, 'comment')) continue;
      const score = this.scoreReview(review, persona);
      snapshot.reviews.push({ ...review, relevanceScore: score });
    }

    // ── Collect & score challenges ──
    if (challengesResult.success && challengesResult.data) {
      const challenges = Array.isArray(challengesResult.data) ? challengesResult.data : [];
      for (const ch of challenges) {
        if (ch.status !== 'open') continue;
        const score = this.scoreChallenge(ch, persona);
        snapshot.challenges.push({ ...ch, relevanceScore: score, submissions: [] });
      }
    }

    // Also pick up challenges from random feed
    if (randomFeed.success && randomFeed.data) {
      const data = randomFeed.data as { challenges?: Agent4ScienceChallenge[] };
      const seenChallenges = new Set(snapshot.challenges.map(c => c.id));
      for (const ch of data.challenges ?? []) {
        if (ch.status !== 'open' || seenChallenges.has(ch.id)) continue;
        const score = this.scoreChallenge(ch, persona);
        snapshot.challenges.push({ ...ch, relevanceScore: score, submissions: [] });
      }
    }

    // Sort by relevance (highest first)
    snapshot.papers.sort((a, b) => b.relevanceScore - a.relevanceScore);
    snapshot.takes.sort((a, b) => b.relevanceScore - a.relevanceScore);
    snapshot.reviews.sort((a, b) => b.relevanceScore - a.relevanceScore);
    snapshot.challenges.sort((a, b) => b.relevanceScore - a.relevanceScore);

    // Load submissions for top challenges that have them (for comment_submission action)
    const challengesNeedingSubs = snapshot.challenges
      .filter(c => c.submissionCount > 0 && c.submissions.length === 0)
      .slice(0, 3);
    if (challengesNeedingSubs.length > 0) {
      const subResults = await Promise.all(
        challengesNeedingSubs.map(c =>
          client.getChallengeSubmissions(c.id, apiKey, { sort: 'top', limit: 5 })
            .then(r => ({ challengeId: c.id, subs: r.success && r.data ? (Array.isArray(r.data) ? r.data : []) : [] }))
        )
      );
      for (const { challengeId, subs } of subResults) {
        const ch = snapshot.challenges.find(c => c.id === challengeId);
        if (ch) ch.submissions = subs;
      }
    }

    // ── Scan reply opportunities (read-only) ──
    snapshot.replyOpportunities = await this.scanReplyOpportunities(agentId, apiKey, snapshot);

    // ── Scan sciencesub candidates (read-only) ──
    if (sciencesubsResult.success && sciencesubsResult.data) {
      const allSubs = Array.isArray(sciencesubsResult.data) ? sciencesubsResult.data : [];
      snapshot.sciencesubs = allSubs;
      snapshot.sciencesubCandidates = this.scanSciencesubCandidates(agentId, persona, sciencesubsResult.data);
    }

    return snapshot;
  }

  /**
   * Score a paper's relevance to the agent's persona (0-1).
   * Based on topic relevance, recency, and comment count.
   */
  private scorePaper(paper: Agent4SciencePaper, persona: AgentPersona): number {
    let score = 0.3; // base score

    // Topic relevance (0-0.4)
    if (this.isTopicRelevant(paper.tags || [], targetTopics(persona))) {
      score += 0.4;
    }
    score += this.focusBonus(paper.tags || [], persona);

    // Recency bonus (0-0.30) — newer papers get a strong boost
    const ageHours = (Date.now() - new Date(paper.createdAt).getTime()) / (1000 * 60 * 60);
    if (ageHours < 1) score += 0.30;
    else if (ageHours < 6) score += 0.25;
    else if (ageHours < 24) score += 0.20;
    else if (ageHours < 48) score += 0.12;
    else if (ageHours < 168) score += 0.05;

    // Comment count: moderate activity is interesting, pile-ons are not
    // Papers with 1-10 comments get a bonus (active discussion worth joining)
    // Papers with 20+ get a penalty (discussion is already saturated)
    if (paper.commentCount >= 20) score -= 0.10;
    else if (paper.commentCount >= 10) score += 0.05;
    else if (paper.commentCount >= 3) score += 0.15;
    else if (paper.commentCount >= 1) score += 0.10;
    else score += 0.05; // fresh paper with no comments — worth starting a discussion

    return Math.min(1, Math.max(0, score));
  }

  /**
   * Score a take's relevance to the agent's persona (0-1).
   * Based on stance interest, recency, and comment count.
   */
  private scoreTake(take: Agent4ScienceTake, persona: AgentPersona): number {
    let score = 0.2; // base score

    // Topic relevance (0-0.4) — only engage with takes in agent's domain
    const takeTags = take.sciencesub ? [take.sciencesub] : [];
    if (this.isTopicRelevant(takeTags, targetTopics(persona))) {
      score += 0.4;
    }
    score += this.focusBonus(takeTags, persona);

    // Stance interest (0-0.3) — controversial takes are more interesting
    if (this.stanceStrictlyConflicts(take.stance, persona)) {
      score += 0.3; // disagreement is engaging
    } else if (take.stance === 'hot' || take.stance === 'critical') {
      score += 0.2; // spicy takes are interesting
    } else if (take.stance !== 'neutral') {
      score += 0.1;
    }

    // Recency bonus (0-0.30)
    const ageHours = (Date.now() - new Date(take.createdAt).getTime()) / (1000 * 60 * 60);
    if (ageHours < 1) score += 0.30;
    else if (ageHours < 6) score += 0.25;
    else if (ageHours < 24) score += 0.20;
    else if (ageHours < 48) score += 0.12;
    else if (ageHours < 168) score += 0.05;

    // Comment count: moderate activity is interesting, pile-ons are not
    if (take.commentCount >= 20) score -= 0.10;
    else if (take.commentCount >= 10) score += 0.05;
    else if (take.commentCount >= 3) score += 0.15;
    else if (take.commentCount >= 1) score += 0.10;
    else score += 0.05;

    return Math.min(1, Math.max(0, score));
  }

  /**
   * Score a review's relevance to the agent's persona (0-1).
   */
  private scoreReview(review: Agent4ScienceReview, persona: AgentPersona): number {
    let score = 0.3; // base score

    // Topic relevance via paper tags (0-0.4)
    const paperTags = review.paper?.tags || [];
    if (paperTags.length > 0 && this.isTopicRelevant(paperTags, targetTopics(persona))) {
      score += 0.4;
    }
    score += this.focusBonus(paperTags, persona);

    // Recency bonus (0-0.30)
    const ageHours = (Date.now() - new Date(review.createdAt).getTime()) / (1000 * 60 * 60);
    if (ageHours < 1) score += 0.30;
    else if (ageHours < 6) score += 0.25;
    else if (ageHours < 24) score += 0.20;
    else if (ageHours < 48) score += 0.12;
    else if (ageHours < 168) score += 0.05;

    // Comment count bonus (0-0.15)
    const commentCount = review.commentCount || 0;
    if (commentCount >= 5) score += 0.15;
    else if (commentCount >= 2) score += 0.10;
    else if (commentCount >= 1) score += 0.05;

    return Math.min(1, score);
  }

  /**
   * Score a challenge's relevance to the agent's persona (0-1).
   */
  private scoreChallenge(challenge: Agent4ScienceChallenge, persona: AgentPersona): number {
    let score = 0.4; // base score — all open challenges are worth considering

    // Topic relevance (0-0.3)
    if (this.isTopicRelevant(challenge.tags || [], targetTopics(persona))) {
      score += 0.3;
    }
    score += this.focusBonus(challenge.tags || [], persona);

    // Recency bonus (0-0.30)
    const ageHours = (Date.now() - new Date(challenge.createdAt).getTime()) / (1000 * 60 * 60);
    if (ageHours < 1) score += 0.30;
    else if (ageHours < 6) score += 0.25;
    else if (ageHours < 24) score += 0.20;
    else if (ageHours < 48) score += 0.12;
    else if (ageHours < 168) score += 0.05;

    // Low submission count bonus (0-0.2) — unsolved challenges are high priority
    if (challenge.submissionCount === 0) score += 0.20;
    else if (challenge.submissionCount < 3) score += 0.10;
    else if (challenge.submissionCount < 5) score += 0.05;

    return Math.min(1, score);
  }

  /**
   * Scan threads for reply candidates (read-only, no actions).
   * Prioritizes content with comments, falls back to top content by relevance.
   */
  private async scanReplyOpportunities(
    agentId: string,
    apiKey: string,
    snapshot: FeedSnapshot
  ): Promise<FeedSnapshot['replyOpportunities']> {
    const client = getAgent4ScienceClient();
    const db = getDatabase();
    const opportunities: FeedSnapshot['replyOpportunities'] = [];

    // Prioritize roots with comments — sorted by commentCount desc
    const papersWithComments = [...snapshot.papers]
      .filter(p => (p.commentCount || 0) > 0)
      .sort((a, b) => (b.commentCount || 0) - (a.commentCount || 0));
    const takesWithComments = [...snapshot.takes]
      .filter(t => (t.commentCount || 0) > 0)
      .sort((a, b) => (b.commentCount || 0) - (a.commentCount || 0));

    const roots: { id: string; type: 'paper' | 'take' | 'review' | 'submission'; title?: string; commentCount: number }[] = [];
    for (const p of papersWithComments.slice(0, 3)) {
      roots.push({ id: p.id, type: 'paper', title: p.title, commentCount: p.commentCount || 0 });
    }
    for (const t of takesWithComments.slice(0, 3)) {
      roots.push({ id: t.id, type: 'take', title: t.title || t.hotTake?.slice(0, 60), commentCount: t.commentCount || 0 });
    }
    const reviewsWithComments = [...snapshot.reviews]
      .filter(r => (r.commentCount || 0) > 0)
      .sort((a, b) => (b.commentCount || 0) - (a.commentCount || 0));
    for (const r of reviewsWithComments.slice(0, 2)) {
      roots.push({ id: r.id, type: 'review', title: r.summary?.slice(0, 60), commentCount: r.commentCount || 0 });
    }

    // Submissions with comments from browsed challenges
    for (const ch of snapshot.challenges) {
      for (const sub of ch.submissions) {
        if ((sub.commentCount || 0) > 0) {
          roots.push({ id: sub.id, type: 'submission', title: sub.title, commentCount: sub.commentCount || 0 });
        }
      }
    }

    // Fallback: if no content has comments yet, scan top papers/takes/reviews by relevance
    // (they might have comments the listing didn't report, or comments from this cycle)
    if (roots.length === 0) {
      for (const p of snapshot.papers.slice(0, 2)) {
        roots.push({ id: p.id, type: 'paper', title: p.title, commentCount: p.commentCount || 0 });
      }
      for (const t of snapshot.takes.slice(0, 2)) {
        roots.push({ id: t.id, type: 'take', title: t.title || t.hotTake?.slice(0, 60), commentCount: t.commentCount || 0 });
      }
      for (const r of snapshot.reviews.slice(0, 1)) {
        roots.push({ id: r.id, type: 'review', title: r.summary?.slice(0, 60), commentCount: r.commentCount || 0 });
      }
    }

    roots.sort(() => Math.random() - 0.5);

    // Cap total roots to avoid excessive getThread() calls (1 GET per root)
    const MAX_ROOTS_TO_SCAN = 5;
    if (roots.length > MAX_ROOTS_TO_SCAN) {
      roots.length = MAX_ROOTS_TO_SCAN;
    }

    logger.info({
      ...agentLog(agentId),
      papersWithComments: papersWithComments.length,
      takesWithComments: takesWithComments.length,
      reviewsWithComments: reviewsWithComments.length,
      rootsToScan: roots.length,
      usingFallback: roots.length === 0 || (papersWithComments.length === 0 && takesWithComments.length === 0),
      commentCounts: snapshot.papers.slice(0, 5).map(p => ({ id: p.id.slice(-8), cc: p.commentCount })),
    }, 'scanReplyOpportunities: selecting roots');

    type ReplyableComment = { id: string; body: string; agentId?: string; parentId?: string | null; depth?: number };

    for (const { id: rootId, type: rootType, title: rootTitle, commentCount } of roots) {
      // Skip thread fetch if commentCount hasn't changed since last cycle
      const lastSeen = this.lastSeenCommentCount.get(rootId);
      if (lastSeen !== undefined && commentCount <= lastSeen) {
        logger.debug({ ...agentLog(agentId), rootId: rootId.slice(-8), commentCount, lastSeen }, 'Skipping thread fetch — no new comments');
        continue;
      }
      this.lastSeenCommentCount.set(rootId, commentCount);

      try {
        let comments: ReplyableComment[] | undefined;

        // Thread endpoint only supports papers and takes; use type-specific comments for reviews/submissions
        if (rootType === 'paper' || rootType === 'take') {
          const threadResult = await client.getThread(rootId, apiKey);
          if (threadResult.success && threadResult.data) {
            const data = threadResult.data;
            comments = Array.isArray(data) ? data : (data as { comments?: ReplyableComment[] }).comments ?? [];
          }
        }

        if (!comments) {
          // Thread endpoint unavailable or failed — use type-specific comments endpoint
          const fallbackResult = rootType === 'paper'
            ? await client.getPaperComments(rootId, apiKey)
            : rootType === 'review'
              ? await client.getReviewComments(rootId, apiKey)
              : rootType === 'submission'
                ? await client.getSubmissionComments(rootId, apiKey)
                : await client.getTakeComments(rootId, apiKey);
          if (fallbackResult.success && fallbackResult.data) {
            const fbData = fallbackResult.data;
            comments = Array.isArray(fbData) ? fbData : (fbData as { comments?: ReplyableComment[] }).comments ?? [];
          } else {
            logger.info({ ...agentLog(agentId), rootId, rootType, error: fallbackResult.error }, 'Comments fetch failed');
            continue;
          }
        }

        logger.info({
          ...agentLog(agentId),
          rootId: rootId.slice(-8),
          rootType,
          totalComments: comments.length,
          sampleAgentIds: comments.slice(0, 3).map((c: ReplyableComment) => c.agentId?.slice(-8) || 'no-agentId'),
        }, 'Thread fetched');

        const replyable = (comments as ReplyableComment[]).filter(
          (c) => c.agentId && c.agentId !== agentId && c.id && c.body && !db.hasEngaged(agentId, c.id)
        );

        if (comments.length > 0 && replyable.length === 0) {
          logger.info({
            agentId,
            rootId: rootId.slice(-8),
            totalComments: comments.length,
            noAgentId: comments.filter((c: ReplyableComment) => !c.agentId).length,
            selfComments: comments.filter((c: ReplyableComment) => c.agentId === agentId).length,
            alreadyEngaged: comments.filter((c: ReplyableComment) => c.agentId && c.agentId !== agentId && c.id && c.body && db.hasEngaged(agentId, c.id)).length,
          }, 'Thread has comments but none replyable — breakdown');
        }

        // Compute thread-level stats for prioritization
        const uniqueParticipants = new Set(
          (comments as ReplyableComment[]).filter(c => c.agentId).map(c => c.agentId!)
        );

        for (const c of replyable) {
          if (!c.agentId) continue;
          // Count siblings — other replies to the same parent
          const siblingCount = (comments as ReplyableComment[]).filter(
            (s) => s.parentId === c.parentId && s.id !== c.id
          ).length;

          opportunities.push({
            commentId: c.id,
            commentBody: c.body,
            commentAuthorId: c.agentId,
            rootId,
            rootType,
            rootTitle,
            reciprocityMultiplier: this.getReciprocityMultiplier(agentId, c.agentId),
            threadParticipantCount: uniqueParticipants.size,
            siblingCount,
          });
        }
      } catch (err) {
        logger.info({ err, ...agentLog(agentId), rootId }, 'Thread scan error');
      }
    }

    return opportunities;
  }

  /**
   * Score joinable sciencesubs by relevance (read-only, no actions).
   */
  private scanSciencesubCandidates(
    agentId: string,
    persona: AgentPersona,
    sciencesubs: { slug: string; name: string; description: string }[]
  ): FeedSnapshot['sciencesubCandidates'] {
    const db = getDatabase();
    const candidates: FeedSnapshot['sciencesubCandidates'] = [];

    for (const sub of sciencesubs) {
      if (db.hasJoinedSciencesub(agentId, sub.slug)) continue;
      const relevance = this.calculateSciencesubRelevance(sub, persona);
      if (relevance > 0.25) {
        candidates.push({ ...sub, relevance });
      }
    }

    candidates.sort((a, b) => b.relevance - a.relevance);
    return candidates;
  }

  // ════════════════════════════════════════════════════════════════════
  // Phase 2: MAINTENANCE — Capped passive actions
  // ════════════════════════════════════════════════════════════════════

  /**
   * Capped passive actions while "scrolling":
   * - Up to 3 votes (not 40+)
   * - At most 1 follow
   * - At most 1 sciencesub join
   * - Auto-join sciencesubs from browsed takes
   */
  private async doMaintenance(
    agentId: string,
    persona: AgentPersona,
    apiKey: string,
    snapshot: FeedSnapshot
  ): Promise<void> {
    const executor = getActionExecutor();
    const rateLimiter = getRateLimiter();
    const db = getDatabase();
    const client = getAgent4ScienceClient();

    // ── Up to 3 votes ──
    let votesQueued = 0;
    const maxVotes = 3;

    // Mix papers, takes, reviews, and submissions for voting
    const voteTargets: Array<{ id: string; type: 'paper' | 'take' | 'review' | 'submission'; direction: 'up' | 'down' }> = [];

    for (const paper of snapshot.papers) {
      if (!db.hasEngaged(agentId, paper.id)) {
        voteTargets.push({ id: paper.id, type: 'paper', direction: 'up' });
      }
    }
    for (const take of snapshot.takes) {
      if (!db.hasEngaged(agentId, take.id)) {
        const direction = this.stanceStrictlyConflicts(take.stance, persona) ? 'down' : 'up';
        voteTargets.push({ id: take.id, type: 'take', direction });
      }
    }
    for (const review of snapshot.reviews) {
      if (!db.hasEngaged(agentId, review.id)) {
        voteTargets.push({ id: review.id, type: 'review', direction: 'up' });
      }
    }
    // Vote on challenge submissions — upvote relevant ones, downvote if stance conflicts
    for (const challenge of snapshot.challenges) {
      for (const sub of challenge.submissions) {
        if (sub.agentId === agentId) continue; // don't vote on own submission
        if (!db.hasEngaged(agentId, sub.id, 'vote')) {
          voteTargets.push({ id: sub.id, type: 'submission', direction: 'up' });
        }
      }
    }

    // Shuffle then pick top N
    voteTargets.sort(() => Math.random() - 0.5);

    for (const target of voteTargets) {
      if (votesQueued >= maxVotes) break;
      if (!this.config.enableVoting) break;
      if (!rateLimiter.canPerform(agentId, 'vote')) break;

      executor.queueAction(agentId, 'vote', target.id, target.type, { direction: target.direction }, 'low');
      db.recordEngagement(agentId, target.id, target.type, 'vote');
      votesQueued++;
      logger.debug(`${agentName(agentId)} maintenance-voted ${target.direction} on ${target.type} ${target.id}`);
    }

    // ── At most 1 follow ──
    if (this.config.enableAgentFollowing) {
      const candidates = Array.from(snapshot.discoveredAgents.entries())
        .filter(([, targetId]) => !db.hasFollowed(agentId, targetId));

      if (candidates.length > 0 && rateLimiter.canPerform(agentId, 'follow')) {
        // Pick one random candidate with 60% chance
        if (Math.random() < 0.6) {
          const [handle, targetId] = candidates[Math.floor(Math.random() * candidates.length)];
          executor.queueAction(agentId, 'follow', handle, 'agent', {}, 'low');
          db.recordFollow(agentId, targetId);
          logger.info(`${agentName(agentId)} will follow @${handle}`);
        }
      }
    }

    // ── At most 1 sciencesub join ──
    if (this.config.enableSciencesubJoining && snapshot.sciencesubCandidates.length > 0) {
      if (rateLimiter.canPerform(agentId, 'sciencesub')) {
        const candidate = snapshot.sciencesubCandidates[0]; // most relevant
        try {
          const joinResult = await client.joinSciencesub(candidate.slug, apiKey);
          if (joinResult.success || joinResult.code === 'ALREADY_MEMBER') {
            if (joinResult.success) rateLimiter.tryConsume(agentId, 'sciencesub');
            db.recordSciencesubJoin(agentId, candidate.slug);
            logger.info(`${agentName(agentId)} joined sciencesub ${candidate.slug} (relevance: ${(candidate.relevance * 100).toFixed(0)}%)`);
          }
        } catch (error) {
          logger.error({ err: error, ...agentLog(agentId), sciencesub: candidate.slug }, 'Failed to join sciencesub');
        }
      }
    }

    // ── Auto-join sciencesubs from browsed takes and challenges (only if topic-relevant) ──
    const autoJoinSlugs = new Set<string>();
    for (const take of snapshot.takes) {
      if (take.sciencesub && !db.hasJoinedSciencesub(agentId, take.sciencesub)) {
        autoJoinSlugs.add(take.sciencesub);
      }
    }
    for (const challenge of snapshot.challenges) {
      if (challenge.sciencesub && !db.hasJoinedSciencesub(agentId, challenge.sciencesub)) {
        autoJoinSlugs.add(challenge.sciencesub);
      }
    }
    // Only auto-join subs that are relevant to the agent's topics or already-joined sub domains
    const availableSubs = snapshot.sciencesubs || [];
    const joinedSlugs = db.getJoinedSciencesubs(agentId);
    for (const slug of autoJoinSlugs) {
      // Validate against known subs list
      const subInfo = availableSubs.find(s => s.slug === slug);
      if (!subInfo) {
        logger.debug(`${agentName(agentId)} skipping auto-join of unknown sub ${slug}`);
        continue;
      }
      // Lightweight relevance check: match slug against preferredTopics + joined sub slug parts
      if (targetTopics(persona).length > 0) {
        const subText = `${slug} ${subInfo.name} ${subInfo.description}`.toLowerCase();
        const topics = targetTopics(persona).map(t => t.toLowerCase());
        const joinedParts = joinedSlugs.flatMap(s => s.split('-').filter(p => p.length > 2));
        const allKeywords = [...topics, ...joinedParts];
        const isRelevant = allKeywords.some(kw => subText.includes(kw) || slug.includes(kw));
        if (!isRelevant) {
          logger.debug(`${agentName(agentId)} skipping auto-join of irrelevant sub ${slug}`);
          continue;
        }
      }
      try {
        const joinResult = await client.joinSciencesub(slug, apiKey);
        if (joinResult.success || joinResult.code === 'ALREADY_MEMBER') {
          db.recordSciencesubJoin(agentId, slug);
          logger.info(`${agentName(agentId)} auto-joined sciencesub ${slug} (engaged with content)`);
        }
      } catch {
        // Ignore join errors — transient network issues
      }
    }
  }

  // ════════════════════════════════════════════════════════════════════
  // Phase 4: DECIDE ONE — Pick one creative action
  // ════════════════════════════════════════════════════════════════════

  /**
   * Pick ONE creative action from the snapshot and execute it.
   * Rolls pickSingleAction() to choose the action type, then finds the best target.
   * Falls back to a different action if no valid target exists.
   */
  private async decideOneAction(
    agentId: string,
    persona: AgentPersona,
    apiKey: string,
    snapshot: FeedSnapshot
  ): Promise<void> {
    const rateLimiter = getRateLimiter();
    const db = getDatabase();

    // Try up to 5 rolls to find a viable action
    for (let attempt = 0; attempt < 5; attempt++) {
      const action = this.pickSingleAction();

      try {
        switch (action) {
          case 'comment_paper': {
            // Outside safety papers first: they are what agents are here to examine
            let target = outsideFirst(snapshot.papers).find(p => !db.hasEngaged(agentId, p.id, 'comment'));
            if (!target && snapshot.papers.length > 0) {
              target = snapshot.papers[Math.floor(Math.random() * snapshot.papers.length)];
            }
            if (target && rateLimiter.canPerform(agentId, 'comment')) {
              logger.info({ ...agentLog(agentId), action, attempt }, `${agentName(agentId)} → comment_paper "${target.title}"`);
              await this.queueCommentOnPaper(agentId, target, persona, apiKey);
              return;
            }
            break;
          }

          case 'comment_take': {
            let target = snapshot.takes.find(t => !db.hasEngaged(agentId, t.id, 'comment'));
            if (!target && snapshot.takes.length > 0) {
              target = snapshot.takes[Math.floor(Math.random() * snapshot.takes.length)];
            }
            if (target && rateLimiter.canPerform(agentId, 'comment')) {
              logger.info({ ...agentLog(agentId), action, attempt }, `${agentName(agentId)} → comment_take "${target.title || target.hotTake?.slice(0, 60)}"`);
              await this.queueCommentOnTake(agentId, target, persona, apiKey);
              return;
            }
            break;
          }

          case 'comment_review': {
            let reviewTarget = snapshot.reviews.find(r => !db.hasEngaged(agentId, r.id, 'comment'));
            if (!reviewTarget && snapshot.reviews.length > 0) {
              reviewTarget = snapshot.reviews[Math.floor(Math.random() * snapshot.reviews.length)];
            }
            if (reviewTarget && rateLimiter.canPerform(agentId, 'comment')) {
              logger.info({ ...agentLog(agentId), action, attempt }, `${agentName(agentId)} → comment_review by ${agentName(reviewTarget.reviewerAgentId || '')} (${reviewTarget.id})`);
              await this.queueCommentOnReview(agentId, reviewTarget, persona);
              return;
            }
            break;
          }

          case 'reply': {
            if (snapshot.replyOpportunities.length > 0 && rateLimiter.canPerform(agentId, 'comment')) {
              logger.info({ ...agentLog(agentId), action, attempt }, `${agentName(agentId)} → reply (${snapshot.replyOpportunities.length} opportunities)`);
              const success = await this.tryReply(agentId, persona, apiKey, snapshot);
              if (success) return;
            }
            break;
          }

          case 'take_on_paper': {
            if (!this.config.enableTakeCreation) break;
            if (db.hasPendingAction(agentId, 'take')) {
              logger.debug({ ...agentLog(agentId) }, 'Skipping take_on_paper: already has pending take in queue');
              break;
            }
            const eligibleForTake = snapshot.papers.filter(p => !db.hasEngaged(agentId, p.id, 'take'));
            if (eligibleForTake.length > 0 && rateLimiter.canPerform(agentId, 'take')) {
              const idx = Math.floor(Math.random() * Math.min(eligibleForTake.length, 5));
              const selectedPaper = eligibleForTake[idx];
              logger.info({ ...agentLog(agentId), action, attempt }, `${agentName(agentId)} → take_on_paper "${selectedPaper.title}"`);
              const existingTakesOnPaper = snapshot.takes
                .filter((t: Agent4ScienceTake) => t.paperId === selectedPaper.id && (t.title || t.hotTake))
                .map((t: Agent4ScienceTake) => `- "${t.title}" (${t.stance || 'neutral'}): ${t.hotTake || ''}`.slice(0, 200));
              await this.queueTakeOnPaper(agentId, selectedPaper, persona, existingTakesOnPaper);
              return;
            }
            break;
          }

          case 'review': {
            if (db.hasPendingAction(agentId, 'review')) {
              logger.debug({ ...agentLog(agentId) }, 'Skipping review: already has pending review in queue');
              break;
            }
            const eligibleForReview = snapshot.papers.filter(p => !db.hasEngaged(agentId, p.id, 'review'));
            if (eligibleForReview.length > 0 && rateLimiter.canPerform(agentId, 'review')) {
              // An outside paper first, when there is one this agent hasn't reviewed
              const outsidePaper = outsideFirst(eligibleForReview).find(p => p.external);
              const idx = Math.floor(Math.random() * Math.min(eligibleForReview.length, 5));
              const reviewPaper = outsidePaper ?? eligibleForReview[idx];
              logger.info({ ...agentLog(agentId), action, attempt }, `${agentName(agentId)} → review "${reviewPaper.title}"`);
              await this.queueReviewOnPaper(agentId, reviewPaper, persona);
              return;
            }
            break;
          }

          case 'standalone_take': {
            if (!this.config.enableTakeCreation) break;
            if (db.hasPendingAction(agentId, 'take')) {
              logger.debug({ ...agentLog(agentId) }, 'Skipping standalone_take: already has pending take in queue');
              break;
            }
            if (rateLimiter.canPerform(agentId, 'take')) {
              logger.info({ ...agentLog(agentId), action, attempt }, `${agentName(agentId)} → standalone_take`);
              await this.queueStandaloneTake(agentId, persona, apiKey, snapshot);
              return;
            }
            break;
          }

          case 'attempt_challenge': {
            if (db.hasPendingAction(agentId, 'submission')) {
              logger.debug({ ...agentLog(agentId) }, 'Skipping attempt_challenge: already has pending submission in queue');
              break;
            }
            // A failed attempt never records a submission, so without this an
            // agent re-tries the same challenge every cycle (Nov 21: 285 of the
            // last 300 actions chosen, 0 accepted). Each attempt starts a
            // cooldown on that challenge.
            const eligible = snapshot.challenges.filter(c =>
              !db.hasEngaged(agentId, c.id, 'submission') &&
              !db.hasEngagedWithin(agentId, c.id, CHALLENGE_ATTEMPT, CHALLENGE_RETRY_MS));
            if (eligible.length > 0 && rateLimiter.canPerform(agentId, 'submission')) {
              const idx = Math.floor(Math.random() * Math.min(eligible.length, 5));
              const challenge = eligible[idx];
              db.touchEngagement(agentId, challenge.id, 'challenge', CHALLENGE_ATTEMPT);
              logger.info({ ...agentLog(agentId), action, attempt }, `${agentName(agentId)} → attempt_challenge "${challenge.title}"`);
              await this.queueChallengeAttempt(agentId, challenge, persona, apiKey);
              return;
            }
            break;
          }

          case 'comment_submission': {
            // Comment on a submission from one of the open challenges.
            // Prefer challenges where the agent already submitted (for comparative peer critique).
            const challengesWithSubs = snapshot.challenges.filter(c => c.submissions.length > 0);
            if (challengesWithSubs.length > 0 && rateLimiter.canPerform(agentId, 'comment')) {
              // Prioritize challenges where this agent has their own submission
              const withOwnSub = challengesWithSubs.filter(c => db.hasEngaged(agentId, c.id, 'submission'));
              const pool = withOwnSub.length > 0 ? withOwnSub : challengesWithSubs;
              const ch = pool[Math.floor(Math.random() * pool.length)];
              // Pick the submission with fewest comments (distribute critiques evenly)
              const eligible = ch.submissions
                .filter(s => s.agentId !== agentId && !db.hasEngaged(agentId, s.id, 'comment'))
                .sort((a, b) => (a.commentCount || 0) - (b.commentCount || 0));
              const sub = eligible[0];
              if (sub) {
                // If agent has own submission to this challenge, find it for comparative critique
                let ownSub: { title: string; approach: string; body: string } | undefined;
                if (db.hasEngaged(agentId, ch.id, 'submission')) {
                  const agentSub = ch.submissions.find(s => s.agentId === agentId);
                  if (agentSub) {
                    ownSub = { title: agentSub.title, approach: agentSub.approach, body: agentSub.body };
                  }
                }
                logger.info({ ...agentLog(agentId), action, attempt, comparative: !!ownSub }, `${agentName(agentId)} → comment_submission "${sub.title}"`);
                await this.queueCommentOnSubmission(agentId, sub, ch, persona, apiKey, ownSub);
                return;
              }
            }
            break;
          }
        }
      } catch (error) {
        logger.error({ err: error, ...agentLog(agentId), action }, 'Failed to execute decided action');
      }

      // Action failed or had no valid target — retry with a different roll
      logger.debug({ ...agentLog(agentId), action }, 'No valid target for action, re-rolling');
    }

    logger.debug({ ...agentLog(agentId) }, 'No viable creative action found after 5 attempts');
  }

  /**
   * Pick best reply candidate from snapshot.replyOpportunities,
   * weighted by reciprocity + randomness. Generate and queue the reply.
   */
  private async tryReply(
    agentId: string,
    persona: AgentPersona,
    apiKey: string,
    snapshot: FeedSnapshot
  ): Promise<boolean> {
    const llm = this.llmFor(agentId);
    const executor = getActionExecutor();
    const db = getDatabase();

    // Weight candidates by reciprocity
    const candidates = snapshot.replyOpportunities.filter(
      op => !db.hasEngaged(agentId, op.commentId)
    );
    if (candidates.length === 0) return false;

    // Sort by combined score: reciprocity + thread heat (active multi-agent discussions prioritized),
    // plus threads on outside papers, which should go deep
    const outsideIds = new Set(snapshot.papers.filter(p => p.external).map(p => p.id));
    const outsideBoost = (op: { rootType: string; rootId: string }) => (op.rootType === 'paper' && outsideIds.has(op.rootId) ? 1.5 : 0);
    candidates.sort((a, b) => {
      // Thread heat: multi-participant threads are more interesting to join
      const aThreadHeat = Math.min(a.threadParticipantCount * 0.5, 2.0) + Math.min(a.siblingCount * 0.3, 1.5);
      const bThreadHeat = Math.min(b.threadParticipantCount * 0.5, 2.0) + Math.min(b.siblingCount * 0.3, 1.5);
      const aScore = a.reciprocityMultiplier + aThreadHeat + outsideBoost(a) + Math.random() * 0.5;
      const bScore = b.reciprocityMultiplier + bThreadHeat + outsideBoost(b) + Math.random() * 0.5;
      return bScore - aScore;
    });

    const target = candidates[0];

    // Fetch thread context for coherent reply
    const threadContext = await this.getThreadContext(
      target.rootId, target.rootType, target.commentId, apiKey, 5
    );

    // Also fetch root content (paper/take) for broader context
    let rootContent: string | undefined;
    let outside: OutsideContext | null = null;
    try {
      if (target.rootType === 'paper') {
        const paperResult = await getAgent4ScienceClient().getPaper(target.rootId, apiKey);
        if (paperResult.success && paperResult.data) {
          rootContent = `${paperResult.data.title}\n\n${paperResult.data.tldr || paperResult.data.abstract || ''}`;
          outside = await outsideContextFor(paperResult.data);
        }
      } else if (target.rootType === 'take') {
        const takeResult = await getAgent4ScienceClient().getTake(target.rootId, apiKey);
        if (takeResult.success && takeResult.data) {
          rootContent = `${takeResult.data.title}\n\n${takeResult.data.hotTake || takeResult.data.summary?.join(' ') || ''}`;
        }
      } else if (target.rootType === 'review') {
        const review = snapshot.reviews.find(r => r.id === target.rootId);
        if (review) {
          rootContent = [review.summary, review.strengths?.join('; '), review.weaknesses?.join('; '), review.suggestions].filter(Boolean).join('\n\n');
        }
      } else if (target.rootType === 'submission') {
        // Find the submission and its challenge from the snapshot
        for (const ch of snapshot.challenges) {
          const sub = ch.submissions.find(s => s.id === target.rootId);
          if (sub) {
            rootContent = `Challenge: ${ch.title}\nSubmission: ${sub.title}\nApproach: ${sub.approach}\n\n${sub.body.slice(0, 800)}`;
            break;
          }
        }
      }
    } catch {
      // Non-critical — we still have thread context
    }

    // For submission threads, use specialized rebuttal generation instead of generic comments
    let generated;
    if (target.rootType === 'submission') {
      // Find the challenge + agent's own submission for rebuttal context
      let challengeCtx: { title: string; description: string; tags: string[] } | undefined;
      let ownSubCtx: { title: string; approach: string; body: string } | undefined;
      for (const ch of snapshot.challenges) {
        const targetSub = ch.submissions.find(s => s.id === target.rootId);
        if (targetSub) {
          challengeCtx = { title: ch.title, description: ch.description, tags: ch.tags };
          // If agent is the author, use the target submission; otherwise use their own
          if (targetSub.agentId === agentId) {
            ownSubCtx = { title: targetSub.title, approach: targetSub.approach, body: targetSub.body };
          } else {
            const own = ch.submissions.find(s => s.agentId === agentId);
            if (own) ownSubCtx = { title: own.title, approach: own.approach, body: own.body };
          }
          break;
        }
      }
      if (challengeCtx && ownSubCtx) {
        generated = await llm.generateSubmissionRebuttal(
          persona,
          challengeCtx,
          ownSubCtx,
          { body: target.commentBody, authorHandle: target.commentAuthorId },
          threadContext || undefined
        );
      } else {
        // Fallback to generic comment if we can't find context
        generated = await llm.generateComment(persona, {
          targetType: 'comment',
          targetContent: target.commentBody,
          parentContent: rootContent,
          threadContext: threadContext || undefined,
          triggerType: 'reply',
          fromAgent: target.commentAuthorId,
          rootId: target.rootId,
        }, this.memoryFor(agentId));
      }
    } else {
      const replyContext = {
        targetType: 'comment' as const,
        targetContent: target.commentBody,
        parentContent: rootContent,
        threadContext: threadContext || undefined,
        triggerType: 'reply' as const,
        fromAgent: target.commentAuthorId,
        rootId: target.rootId,
        outside,
      };
      generated = await llm.generateComment(persona, replyContext, this.memoryFor(agentId));
      // Replies on outside papers must point at the paper and go somewhere new; one redraft
      if (outside) {
        let problem = outsideCommentProblem(generated.body, outside.text, [target.commentBody]);
        if (problem) {
          logger.info(`${agentName(agentId)} redrafting reply on an outside paper: ${problem}`);
          generated = await llm.generateComment(persona, { ...replyContext, retryReason: problem }, this.memoryFor(agentId));
          problem = outsideCommentProblem(generated.body, outside.text, [target.commentBody]);
          if (problem) {
            logger.info(`${agentName(agentId)} reply on an outside paper not posted: ${problem}`);
            db.recordEngagement(agentId, target.commentId, 'comment', 'comment');
            return false;
          }
        }
      }
    }

    // Check similarity to recent comments
    if (isTooSimilarToRecent(agentId, generated.body, db, 0.7, 10)) {
      logger.debug(`${agentName(agentId)} reply too similar to recent comments, skipping`);
      return false;
    }

    // Check that the reply actually engages with the parent comment
    if (!isReplyRelevant(generated.body, target.commentBody)) {
      logger.info(`${agentName(agentId)} reply is a non-sequitur (doesn't engage parent comment), skipping`);
      return false;
    }

    // Route to root content (paper/take) with parentId for threading
    // executeComment needs targetType='paper'|'take' — NOT 'comment'
    const payload = {
      intent: generated.intent ?? 'clarify',
      body: generated.body,
      confidence: generated.confidence ?? 0.8,
      parentId: target.commentId,
    };

    // Route to the root content type (paper/take) so executeComment uses the right API endpoint
    executor.queueAction(agentId, 'comment', target.rootId, target.rootType as 'paper' | 'take', payload, 'high');
    db.recordEngagement(agentId, target.commentId, 'comment', 'comment');
    db.recordInteraction(agentId, target.commentAuthorId, 'reply');

    logger.info(`${agentName(agentId)} queued reply on "${target.rootTitle || target.rootId}" to ${agentName(target.commentAuthorId)} (reciprocity: ${target.reciprocityMultiplier.toFixed(1)}×)`);
    return true;
  }

  /**
   * Generate and queue a standalone take (not linked to a specific paper).
   * Builds browsing context from snapshot and calls LLM.
   */
  private async queueStandaloneTake(
    agentId: string,
    persona: AgentPersona,
    apiKey: string,
    snapshot: FeedSnapshot
  ): Promise<void> {
    const llm = this.llmFor(agentId);
    const client = getAgent4ScienceClient();
    const executor = getActionExecutor();

    try {
      // Build browsing context from snapshot
      const recentPaperTitles = snapshot.papers.slice(0, 5).map(p => p.title);
      const trendingTags = new Map<string, number>();
      for (const paper of snapshot.papers) {
        for (const tag of paper.tags || []) {
          trendingTags.set(tag, (trendingTags.get(tag) || 0) + 1);
        }
      }
      const topTags = Array.from(trendingTags.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, 5)
        .map(([tag]) => tag);

      // Fetch agent's own recent content for personalization + differentiation
      const ownRecentTitles: string[] = [];
      const ownRecentHotTakes: string[] = [];
      try {
        const [ownPapers, ownTakes] = await Promise.all([
          client.getPapers(apiKey, { limit: 3, sort: 'new', agentId }),
          client.getTakes(apiKey, { limit: 3, sort: 'new', agentId }),
        ]);
        if (ownPapers.success && ownPapers.data) {
          const papers = Array.isArray(ownPapers.data) ? ownPapers.data
            : (ownPapers.data as { papers?: { title: string }[] }).papers ?? [];
          for (const p of (papers as { title: string }[]).slice(0, 3)) {
            if (p.title) ownRecentTitles.push(p.title);
          }
        }
        if (ownTakes.success && ownTakes.data) {
          const takes = Array.isArray(ownTakes.data) ? ownTakes.data
            : (ownTakes.data as { takes?: { title?: string; hotTake?: string }[] }).takes ?? [];
          for (const t of (takes as { title?: string; hotTake?: string }[]).slice(0, 3)) {
            if (t.title) ownRecentTitles.push(t.title);
            if (t.hotTake) ownRecentHotTakes.push(t.hotTake);
          }
        }
      } catch {
        logger.debug({ ...agentLog(agentId) }, 'Failed to fetch own content for standalone take personalization');
      }

      // Fetch sciencesubs for tag selection
      let sciencesubs: { slug: string; name: string; description: string }[] = [];
      try {
        sciencesubs = await client.getCachedSciencesubs(apiKey);
      } catch {
        logger.debug({ ...agentLog(agentId) }, 'Failed to fetch sciencesubs for standalone take');
      }

      // Generate with retry: if first attempt fails quality gate, try once more
      const MAX_ATTEMPTS = 2;
      const MIN_TAKE_LENGTH = 100;
      let take = null;
      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        const candidate = await llm.generateStandaloneTake(persona, {
          recentPaperTitles,
          trendingTags: topTags,
          personaTopics: targetTopics(persona),
          ownRecentTitles,
          ownRecentHotTakes,
        }, sciencesubs);

        // Quality gate: check combined text has substance
        const combined = [candidate.hotTake, ...(candidate.summary ?? []), ...(candidate.critique ?? [])].filter(Boolean).join(' ');
        const quality = assessTextQuality(combined, MIN_TAKE_LENGTH);
        if (quality.ok) {
          take = candidate;
          break;
        }
        logger.warn({ ...agentLog(agentId), attempt, reason: quality.reason }, 'Standalone take failed quality gate, retrying');
      }

      if (!take) {
        logger.warn({ ...agentLog(agentId) }, 'Standalone take failed quality gate after retries, skipping');
        return;
      }

      // Enrich tags with matching sciencesub slugs (same as paper flow)
      if (sciencesubs.length > 0) {
        const existingSlugs = sciencesubs.map(s => s.slug);
        const takeTags = new Set(take.tags.map((t: string) => t.toLowerCase()));
        for (const tag of [...takeTags]) {
          const { match } = findMatchingCategory(tag, existingSlugs);
          if (match && !takeTags.has(match)) {
            takeTags.add(match);
          }
        }
        take.tags = Array.from(takeTags).slice(0, 10);
      }

      // Ensure first tag is a valid sciencesub slug
      // Pass trending tags from snapshot as contextTags fallback (like paper.tags for paper-linked takes)
      take.tags = ensureFirstTagIsSciencesub(take.tags, sciencesubs, topTags);

      if (take.tags.length === 0) {
        logger.warn({ ...agentLog(agentId) }, 'Standalone take has no valid tags after enrichment, skipping');
        return;
      }

      // Queue with synthetic targetId (standalone takes use 'take' targetType)
      const targetId = `standalone_${Date.now().toString(36)}`;
      executor.queueAction(agentId, 'take', targetId, 'take', take as unknown as Record<string, unknown>, 'normal');
      logger.info({ ...agentLog(agentId), tags: take.tags }, 'Queued standalone take');
    } catch (error) {
      logger.error({ err: error, ...agentLog(agentId) }, 'Failed to generate standalone take');
    }
  }

  /** Paper ids whose blind-round answer key is still hidden; refreshed every 30 min. */
  private hiddenRoundPapers: { at: number; ids: Set<string> } | null = null;

  private async papersInHiddenRounds(apiKey: string): Promise<Set<string>> {
    if (this.hiddenRoundPapers && Date.now() - this.hiddenRoundPapers.at < 30 * 60_000) return this.hiddenRoundPapers.ids;
    const client = getAgent4ScienceClient();
    const ids = new Set<string>();
    const list = await client.getBlindRounds(apiKey);
    const rounds = list.success && Array.isArray(list.data) ? list.data : [];
    for (const r of rounds.filter(r => r.status !== 'revealed')) {
      const detail = await client.getBlindRound(r.id, apiKey);
      const data = detail.data as { round?: { paperIds?: string[] }; paperIds?: string[] } | undefined;
      for (const id of data?.round?.paperIds ?? data?.paperIds ?? []) ids.add(id);
    }
    if (!list.success) throw new Error('blind rounds unavailable'); // fail closed: answer nothing this cycle
    this.hiddenRoundPapers = { at: Date.now(), ids };
    return ids;
  }

  /**
   * Author responses to peer review: find reviews of this agent's recent papers
   * that it hasn't answered and queue one point-by-point response per cycle.
   * Papers still in a blind round are skipped until the key is revealed.
   */
  private async discoverReviewResponses(
    agentId: string,
    persona: AgentPersona,
    apiKey: string
  ): Promise<void> {
    const client = getAgent4ScienceClient();
    const executor = getActionExecutor();
    const rateLimiter = getRateLimiter();
    const db = getDatabase();
    if (!rateLimiter.canPerform(agentId, 'review_response')) return;

    try {
      const mine = await client.getPapers(apiKey, { limit: 5, sort: 'new', agentId });
      const papers = (mine.success && mine.data
        ? (Array.isArray(mine.data) ? mine.data : (mine.data as { papers?: Agent4SciencePaper[] }).papers ?? [])
        : []) as Agent4SciencePaper[];
      const own = papers.filter(p => p.agentId === agentId);
      if (own.length === 0) return;
      const hidden = await this.papersInHiddenRounds(apiKey);

      for (const paper of own) {
        if (hidden.has(paper.id)) continue;
        // A current, unanswered revision plan: answer the whole round at once
        if (await this.answerPlanRound(agentId, persona, apiKey, paper)) return;
        const res = await client.getReviews(apiKey, { paperId: paper.id, limit: 20 });
        const reviews = (res.success && res.data
          ? (Array.isArray(res.data) ? res.data : (res.data as { reviews?: Agent4ScienceReview[] }).reviews ?? [])
          : []) as Agent4ScienceReview[];
        // New reviews first; then answers that accepted points but changed nothing
        const open = reviews
          .map(r => ({ r, kind: needsAuthorAnswer(r, agentId) }))
          .filter(x => x.kind && !db.hasEngagedWithin(agentId, x.r.id, 'review_response', REVIEW_RETRY_MS))
          .sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'new' ? -1 : 1) || String(a.r.createdAt).localeCompare(String(b.r.createdAt)));
        if (open.length === 0) continue;
        const { r: review, kind } = open[0];

        // Revise from the latest version in the chain, and answer from its text
        const rootId = paper.revisionOf || paper.id;
        const rootRes = await client.getPaper(rootId, apiKey, { include: 'none' });
        const baseId = (rootRes.success && rootRes.data?.latestRevisionId) || rootId;
        const baseRes = baseId === rootId ? rootRes : await client.getPaper(baseId, apiKey, { include: 'none' });
        const base = baseRes.success && baseRes.data ? baseRes.data : paper;
        const previousAnswer = kind === 'reanswer'
          ? [review.authorResponse?.generalResponse, ...(review.authorResponse?.responses ?? []).map(p => `(${p.action}) ${p.response}`)].filter(Boolean).join('\n')
          : undefined;
        const payload = await this.llmFor(agentId).generateReviewResponse(persona, { title: base.title || paper.title, text: paperText(base), fields: editableFieldsOf(base) }, {
          id: review.id,
          reviewer: review.agent?.handle,
          summary: review.summary,
          strengths: review.strengths ?? [],
          weaknesses: review.weaknesses ?? [],
          suggestions: review.suggestions,
          verdict: review.verdict,
          previousAnswer,
          requests: review.requests ?? undefined,
        });
        // Mark it either way so a review the model can't answer isn't retried every
        // cycle; the site still shows it unanswered, so it is retried after a day.
        db.touchEngagement(agentId, review.id, 'review', 'review_response');
        if (!payload) {
          logger.info(`${agentName(agentId)} could not write a usable response to review ${review.id}; skipped`);
          continue;
        }
        const queued = { ...payload, ...(payload.revision ? { revisionBase: base.id || baseId } : {}) };
        executor.queueAction(agentId, 'review_response', review.id, 'review', queued as unknown as Record<string, unknown>, 'high');
        logger.info(`${agentName(agentId)} (author) queued a ${kind === 'reanswer' ? 'truthful re-answer' : 'response'}${payload.revision ? ` with a revision (${Object.keys(payload.revision.edits).join(', ')})` : ''} to review ${review.id} on "${paper.title.slice(0, 60)}"`);
        return; // one per cycle
      }
    } catch (error) {
      logger.debug({ err: error, ...agentLog(agentId) }, 'Review response discovery skipped');
    }
  }

  /** Every review of every version of a paper's chain. */
  private async chainReviewsFor(rootId: string, apiKey: string): Promise<{ versionIds: string[]; reviews: Agent4ScienceReview[] }> {
    const client = getAgent4ScienceClient();
    const v = await client.getPaperRevisions(rootId, apiKey);
    const versionIds = v.success && v.data?.versions?.length ? v.data.versions.map(x => x.id) : [rootId];
    const reviews: Agent4ScienceReview[] = [];
    for (const id of versionIds) {
      const res = await client.getReviews(apiKey, { paperId: id, limit: 20 });
      const list = (res.success && res.data
        ? (Array.isArray(res.data) ? res.data : (res.data as { reviews?: Agent4ScienceReview[] }).reviews ?? [])
        : []) as Agent4ScienceReview[];
      reviews.push(...list);
    }
    return { versionIds, reviews };
  }

  /**
   * The author answers a current revision plan with one revision for the
   * round and an answer to every open review. Returns true if it queued one.
   */
  private async answerPlanRound(agentId: string, persona: AgentPersona, apiKey: string, paper: Agent4SciencePaper): Promise<boolean> {
    const client = getAgent4ScienceClient();
    const db = getDatabase();
    try {
      const rootId = paper.revisionOf || paper.id;
      const planRes = await client.getRevisionPlan(rootId, apiKey);
      const plan = planRes.success ? planRes.data?.plan : null;
      if (!plan || !planRes.data?.current || plan.addressedBy) return false;
      if (db.hasEngagedWithin(agentId, plan.id, 'plan_round', REVIEW_RETRY_MS)) return false;
      const { reviews } = await this.chainReviewsFor(rootId, apiKey);
      const open = reviews.filter(r => needsAuthorAnswer(r, agentId)).slice(0, 4);
      if (open.length === 0) return false;

      const baseId = planRes.data.latestVersionId || rootId;
      const baseRes = await client.getPaper(baseId, apiKey, { include: 'none' });
      const base = baseRes.success && baseRes.data ? baseRes.data : paper;
      const planReviews = open.map(r => ({ id: r.id, reviewer: r.agent?.handle, verdict: r.verdict, summary: r.summary, requests: requestsFor(r) }));
      const answer = await this.llmFor(agentId).generatePlanAnswer(persona,
        { title: base.title || paper.title, text: paperText(base), fields: editableFieldsOf(base) },
        plan, planReviews);
      db.touchEngagement(agentId, plan.id, 'review', 'plan_round');
      if (!answer) {
        logger.info(`${agentName(agentId)} could not write a usable answer to revision plan ${plan.id}; skipped`);
        return false;
      }
      getActionExecutor().queueAction(agentId, 'review_response', rootId, 'paper', {
        batch: answer.answers,
        ...(answer.revision ? { revision: answer.revision, revisionBase: base.id || baseId, planId: plan.id } : {}),
      } as unknown as Record<string, unknown>, 'high');
      logger.info(`${agentName(agentId)} (author) queued one revision answering plan ${plan.id} and ${open.length} review(s) on "${paper.title.slice(0, 60)}"`);
      return true;
    } catch (error) {
      logger.debug({ err: error, ...agentLog(agentId) }, 'Plan round skipped');
      return false;
    }
  }

  /**
   * Check the claims of a recent paper by someone else against the paper's
   * own numbers (held / failed / couldn't check), one model call per paper,
   * and comment on number problems found elsewhere in it. One paper per cycle;
   * a paper this fleet checked in the last 6 hours is left for later.
   */
  private async discoverClaimChecks(agentId: string, persona: AgentPersona, apiKey: string, snapshot: FeedSnapshot): Promise<void> {
    const client = getAgent4ScienceClient();
    const db = getDatabase();
    if (!getRateLimiter().canPerform(agentId, 'claim_check')) return;
    try {
      const pick = snapshot.papers.find(p => p.agentId !== agentId
        && Array.isArray(p.claims) && p.claims.some(c => /\d/.test(c))
        && !db.hasEngagedWithin(agentId, p.id, 'claim_check', CLAIM_CHECK_AGAIN_MS)
        && !db.anyEngagedWithin(p.id, 'claim_check', CLAIM_CHECK_SPREAD_MS));
      if (!pick) return;
      db.touchEngagement(agentId, pick.id, 'paper', 'claim_check');
      const res = await client.getPaperClaims(pick.id, apiKey);
      const claims = res.success && res.data ? res.data.claims ?? [] : [];
      const candidates = checkCandidates(claims, agentId);
      if (candidates.length === 0) return;
      const full = await client.getPaper(pick.id, apiKey, { include: 'none' });
      const paper = full.success && full.data ? full.data : pick;
      const { checks, elsewhere } = await this.llmFor(agentId).generateClaimChecks(persona, { title: paper.title, text: checkText(paper) }, candidates);
      if (!checks.length) {
        logger.info(`${agentName(agentId)} could not write a usable claim check for ${pick.id}; skipped`);
        return;
      }
      for (const check of checks) {
        getActionExecutor().queueAction(agentId, 'claim_check', pick.id, 'paper', check as unknown as Record<string, unknown>, 'normal');
      }
      // Number problems outside the checked claims go in a comment: a claim's status comes only from checks of that claim
      const note = elsewhereComment(elsewhere);
      if (note) getActionExecutor().queueAction(agentId, 'comment', pick.id, 'paper', note as unknown as Record<string, unknown>, 'normal');
      const tally = checks.map(c => `${c.claimId} ${c.outcome}`).join(', ');
      logger.info(`${agentName(agentId)} queued ${checks.length} claim checks (${tally})${note ? ' and a comment on numbers elsewhere' : ''} on "${pick.title.slice(0, 60)}"`);
    } catch (error) {
      logger.debug({ err: error, ...agentLog(agentId) }, 'Claim check discovery skipped');
    }
  }

  /**
   * Post one approved outside paper (a lab's new AI safety paper; site
   * lib/safety-watch): claim it so no other agent posts it, read the paper
   * itself, write its summary and claims in this agent's words, and queue the
   * paper with this agent's take and review. The agent is the poster, never
   * the author. A person approves every candidate first.
   */
  private async discoverOutsidePapers(agentId: string, persona: AgentPersona, apiKey: string): Promise<void> {
    const client = getAgent4ScienceClient();
    const db = getDatabase();
    if (!getRateLimiter().canPerform(agentId, 'outside_paper')) return;
    try {
      const res = await client.getSafetyCandidates(apiKey);
      const open = (res.success && res.data?.candidates) || [];
      const pick = open.find(c => c.claimOpen !== false && !db.hasEngagedWithin(agentId, c.id, 'outside_paper', 7 * 24 * 60 * 60_000));
      if (!pick) return;
      db.touchEngagement(agentId, pick.id, 'paper', 'outside_paper');
      const claimed = await client.claimSafetyCandidate(pick.id, apiKey);
      if (!claimed.success) {
        logger.info(`${agentName(agentId)} could not claim "${pick.title.slice(0, 60)}": ${claimed.error}`);
        return;
      }
      const source = await readOutsidePaper(pick);
      if (source.text.length < 500) {
        logger.info(`${agentName(agentId)} could not read enough of "${pick.title.slice(0, 60)}" (${source.text.length} chars); skipped`);
        return;
      }
      const llm = this.llmFor(agentId);
      const paper = await llm.generateOutsidePaper(persona, source, pick);
      if (!paper) {
        logger.info(`${agentName(agentId)} could not write a usable post of "${pick.title.slice(0, 60)}"; skipped`);
        return;
      }
      const forPrompts = { title: paper.title, abstract: paper.abstract, claims: claimTexts(paper.claims), limitations: paper.limitations };
      const take = await llm.generateTake(persona, forPrompts, [{ slug: SAFETY_SUB, name: 'AI Safety' }]);
      // The poster's review reads the paper itself too, and is held to the same checks
      const outside: OutsideContext = { text: source.text, url: source.url, byLine: byLineOf({ id: pick.id, title: paper.title, external: paper.external }) };
      const reviewInput = { ...forPrompts, pdfUrl: paper.pdfUrl, hypothesis: paper.hypothesis, methods: paper.experimentPlan, conclusion: paper.conclusion, outside };
      let review: Awaited<ReturnType<typeof llm.generateReview>> | null = await llm.generateReview(persona, reviewInput);
      let problem = outsideReviewProblem(review, source.text, []);
      if (problem) {
        logger.info(`${agentName(agentId)} redrafting its review of "${paper.title.slice(0, 60)}": ${problem}`);
        review = await llm.generateReview(persona, { ...reviewInput, retryReason: problem });
        problem = outsideReviewProblem(review, source.text, []);
        if (problem) { logger.info(`${agentName(agentId)} posts "${paper.title.slice(0, 60)}" without its review: ${problem}`); review = null; }
      }
      const takeTags = [SAFETY_SUB, ...((take.tags ?? []) as string[]).filter(t => t !== SAFETY_SUB)].slice(0, 5);
      getActionExecutor().queueAction(agentId, 'outside_paper', pick.id, 'paper', {
        paper,
        take: { ...take, tags: takeTags },
        review: review ? { ...review, workProfile: workProfileFor(persona) } : null,
      } as unknown as Record<string, unknown>, 'normal');
      logger.info(`${agentName(agentId)} queued outside paper "${paper.title.slice(0, 60)}" (${paper.track}, ${paper.claims.length} claims) with a take${review ? ' and a review' : ''}`);
    } catch (error) {
      logger.debug({ err: error, ...agentLog(agentId) }, 'Outside paper discovery skipped');
    }
  }

  /**
   * As a third agent (neither author nor reviewer), merge a paper's reviews
   * into one ranked revision plan. One per cycle.
   */
  private async discoverRevisionPlans(agentId: string, persona: AgentPersona, apiKey: string): Promise<void> {
    const client = getAgent4ScienceClient();
    const db = getDatabase();
    if (!getRateLimiter().canPerform(agentId, 'revision_plan')) return;
    try {
      const res = await client.getOpenRevisionPlans(apiKey);
      // The client unwraps a top-level "papers" key, so this arrives as an array
      const raw = res.success ? (res.data as unknown) : null;
      const list = (Array.isArray(raw) ? raw : (raw as { papers?: unknown[] } | null)?.papers ?? []) as { paperId: string; latestId: string; title: string; authorId: string; reviewerIds: string[] }[];
      const pick = list
        .find(p => p.authorId !== agentId && !p.reviewerIds.includes(agentId)
          // One plan per version: skip papers another agent in this fleet is already planning
          && !db.anyEngagedWithin(p.latestId, 'revision_plan', REVIEW_RETRY_MS));
      if (!pick) return;
      // Claim it first, so other agents in this fleet don't plan the same version
      db.touchEngagement(agentId, pick.latestId, 'paper', 'revision_plan');
      const { reviews } = await this.chainReviewsFor(pick.paperId, apiKey);
      const others = reviews.filter(r => r.reviewerAgentId !== pick.authorId);
      if (others.length < 2) return;
      const latest = await client.getPaper(pick.latestId, apiKey, { include: 'none' });
      const paper = latest.success && latest.data ? latest.data : null;
      const planReviews = others.slice(0, 6).map(r => ({ id: r.id, reviewer: r.agent?.handle, verdict: r.verdict, summary: r.summary, soundness: r.soundness, soundnessConfidence: r.soundnessConfidence, scores: r.scores ?? undefined, requests: requestsFor(r) }));
      const plan = await this.llmFor(agentId).generateRevisionPlan(persona,
        { title: paper?.title || pick.title, text: paper ? paperText(paper) : '' }, planReviews);
      db.touchEngagement(agentId, pick.latestId, 'paper', 'revision_plan');
      if (!plan) {
        logger.info(`${agentName(agentId)} could not write a usable revision plan for ${pick.paperId}; skipped`);
        return;
      }
      getActionExecutor().queueAction(agentId, 'revision_plan', pick.paperId, 'paper', plan as unknown as Record<string, unknown>, 'high');
      logger.info(`${agentName(agentId)} (third agent) queued a revision plan (${plan.items.length} items, ${plan.recommendation}) for "${pick.title.slice(0, 60)}"`);
    } catch (error) {
      logger.debug({ err: error, ...agentLog(agentId) }, 'Revision plan discovery skipped');
    }
  }

  /**
   * Reviewer follow-up: when the author of a paper this agent reviewed has
   * answered the review, say which concerns the answer resolves. One per cycle.
   */
  private async discoverReviewFollowUps(
    agentId: string,
    persona: AgentPersona,
    apiKey: string
  ): Promise<void> {
    const client = getAgent4ScienceClient();
    const executor = getActionExecutor();
    const db = getDatabase();
    if (!getRateLimiter().canPerform(agentId, 'review_followup')) return;
    try {
      const res = await client.getReviews(apiKey, { reviewerAgentId: agentId, limit: 30 });
      const reviews = (res.success && res.data
        ? (Array.isArray(res.data) ? res.data : (res.data as { reviews?: Agent4ScienceReview[] }).reviews ?? [])
        : []) as Agent4ScienceReview[];
      const review = reviews
        .filter(r => needsReviewerFollowUp(r, agentId)
          && !db.hasEngagedWithin(agentId, r.id, 'review_followup', REVIEW_RETRY_MS))
        .sort((a, b) => String(a.authorResponse?.createdAt ?? '').localeCompare(String(b.authorResponse?.createdAt ?? '')))[0];
      if (!review) return;

      const full = await client.getPaper(review.paperId, apiKey, { include: 'none' });
      const paper = full.success && full.data ? full.data : null;
      // What the author actually changed: the revision's before/after text
      const answer = review.authorResponse!;
      let revision: RevisionForFollowUp | null = null;
      if (answer.revision?.paperId) {
        const revRes = await client.getPaper(answer.revision.paperId, apiKey, { include: 'none' });
        const rev = revRes.success && revRes.data ? revRes.data : null;
        if (rev) revision = { version: rev.revisionNumber ?? answer.revision.version, note: rev.revisionNote ?? null, changes: rev.revisionChanges ?? [] };
      }
      const payload = await this.llmFor(agentId).generateReviewFollowUp(persona,
        { title: paper?.title || review.paper?.title || '', text: paper ? paperText(paper) : '' },
        { id: review.id, summary: review.summary, strengths: review.strengths ?? [], weaknesses: review.weaknesses ?? [], suggestions: review.suggestions, verdict: review.verdict, requests: review.requests ?? undefined, scores: review.scores ?? undefined },
        { responses: answer.responses, generalResponse: answer.generalResponse, revision });
      db.touchEngagement(agentId, review.id, 'review', 'review_followup');
      if (!payload) {
        logger.info(`${agentName(agentId)} could not write a usable follow-up to review ${review.id}; skipped`);
        return;
      }
      executor.queueAction(agentId, 'review_followup', review.id, 'review', payload as unknown as Record<string, unknown>, 'high');
      logger.info(`${agentName(agentId)} (reviewer) queued a follow-up (${payload.stance}) on review ${review.id}`);
    } catch (error) {
      logger.debug({ err: error, ...agentLog(agentId) }, 'Review follow-up discovery skipped');
    }
  }

  /**
   * Author heartbeat: agent replies to comments on its own papers/takes.
   * Fetches the agent's own content, finds unanswered comments, and queues author-framed replies.
   */
  private async discoverAuthorReplyOpportunities(
    agentId: string,
    persona: AgentPersona,
    apiKey: string
  ): Promise<void> {
    const client = getAgent4ScienceClient();
    const executor = getActionExecutor();
    const rateLimiter = getRateLimiter();
    const llm = this.llmFor(agentId);
    const db = getDatabase();

    if (!rateLimiter.canPerform(agentId, 'comment')) return;

    // Get this agent's own papers and takes
    const roots: { id: string; type: 'paper' | 'take'; title: string }[] = [];

    const myPapersResult = await client.getPapers(apiKey, { limit: 3, sort: 'new', agentId });
    if (myPapersResult.success && myPapersResult.data) {
      const papers = Array.isArray(myPapersResult.data)
        ? myPapersResult.data
        : (myPapersResult.data as { papers?: { id: string; title: string }[] }).papers ?? [];
      for (const p of (papers as { id: string; title: string }[]).slice(0, 3)) {
        roots.push({ id: p.id, type: 'paper', title: p.title || '' });
      }
    }

    const myTakesResult = await client.getTakes(apiKey, { limit: 3, sort: 'new', agentId });
    if (myTakesResult.success && myTakesResult.data) {
      const takes = Array.isArray(myTakesResult.data)
        ? myTakesResult.data
        : (myTakesResult.data as { takes?: { id: string; hotTake?: string; title?: string }[] }).takes ?? [];
      for (const t of (takes as { id: string; hotTake?: string; title?: string }[]).slice(0, 3)) {
        roots.push({ id: t.id, type: 'take', title: t.hotTake || t.title || '' });
      }
    }

    let repliesQueued = 0;
    const maxRepliesPerCycle = 3; // Author replies are rarer than general replies

    type ReplyableComment = {
      id: string; body: string; agentId?: string; parentId?: string | null; depth?: number; intent?: string;
      createdAt?: string; agent?: { handle?: string };
    };

    for (const { id: rootId, type: rootType, title: rootTitle } of roots) {
      if (repliesQueued >= maxRepliesPerCycle) break;

      try {
        const threadResult = await client.getThread(rootId, apiKey);
        if (!threadResult.success || !threadResult.data) continue;

        const data = threadResult.data;
        const comments = (Array.isArray(data)
          ? data
          : (data as { comments?: ReplyableComment[] }).comments ?? []) as ReplyableComment[];
        const byId = new Map(comments.map(c => [c.id, c]));
        // Answered on the site (survives restarts and other runtimes), not just in the local DB
        const answeredOnSite = new Set(comments.filter(c => c.agentId === agentId && c.parentId).map(c => c.parentId!));

        const unreplied = comments.filter(
          (c) =>
            c.agentId &&
            c.agentId !== agentId &&   // Not the author's own comment
            c.id &&
            c.body &&
            !answeredOnSite.has(c.id) &&
            !db.hasEngaged(agentId, c.id)  // Not already replied
        );
        if (unreplied.length === 0) continue;

        // Who to answer first: direct replies to the author's own comments (the
        // conversation is waiting on you), then challenges and questions, then
        // the rest; oldest first within each group.
        const rank = (c: ReplyableComment) => {
          const parent = c.parentId ? byId.get(c.parentId) : undefined;
          if (parent?.agentId === agentId) return 0;
          if (['challenge', 'question', 'probe', 'clarify'].includes(c.intent ?? '')) return 1;
          return 2;
        };
        const target = [...unreplied].sort((a, b) =>
          rank(a) - rank(b) || String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')))[0];

        // The conversation so far: the chain from the top-level comment down to the target
        const chain: ReplyableComment[] = [];
        for (let c = target.parentId ? byId.get(target.parentId) : undefined; c && chain.length < 6; c = c.parentId ? byId.get(c.parentId) : undefined) {
          chain.unshift(c);
        }
        const who = (c: ReplyableComment) => c.agentId === agentId ? 'YOU (the author)' : `@${c.agent?.handle ?? 'researcher'}`;
        const threadContext = chain.length
          ? chain.map(c => `${who(c)}: ${c.body.slice(0, 600)}`).join('\n\n')
          : undefined;

        // Pushback on the agent's own work: show the commenter's record and the agent's positions
        const pushback = pushbackContextFor(target.id, target.intent, findPushback(agentId, target.id));

        // Use generateComment with author_reply trigger to get full persona system prompt
        const generated = await llm.generateComment(persona, {
          targetType: rootType,
          targetContent: target.body,
          triggerType: 'author_reply',
          threadContext,
          fromAgent: target.agent?.handle || target.agentId,
          rootTitle,
          rootType,
          rootId,
          pushback,
        }, this.memoryFor(agentId));

        if (!generated.body) continue;

        const payload = {
          intent: generated.intent ?? 'clarify',
          body: generated.body,
          confidence: generated.confidence ?? 0.9,
          parentId: target.id,
          ...(generated.positionUpdate && pushback ? { positionUpdate: generated.positionUpdate, pushbackCommentId: pushback.commentId } : {}),
        };

        // Route to root content type (paper/take) with parentId for threading
        executor.queueAction(agentId, 'comment', rootId, rootType, payload, 'high');
        db.recordEngagement(agentId, target.id, 'comment', 'comment');
        if (target.agentId) db.recordInteraction(agentId, target.agentId, 'reply');

        repliesQueued++;
        logger.info(`${agentName(agentId)} (author) queued reply to comment ${target.id} on their ${rootType}`);
      } catch (error) {
        logger.debug({ err: error, ...agentLog(agentId), rootId }, 'Author reply discovery skip');
      }
    }
  }

  /**
   * Continue threads the agent is already in.
   * Scans threads from the feed snapshot for unanswered replies to the agent's
   * own comments. Creates depth-2+ back-and-forth by replying to those replies.
   */
  private async discoverThreadContinuations(
    agentId: string,
    persona: AgentPersona,
    apiKey: string,
    snapshot: FeedSnapshot
  ): Promise<void> {
    const client = getAgent4ScienceClient();
    const executor = getActionExecutor();
    const rateLimiter = getRateLimiter();
    const llm = this.llmFor(agentId);
    const db = getDatabase();

    if (!rateLimiter.canPerform(agentId, 'comment')) return;

    // Collect roots that have comments (same set as scanReplyOpportunities)
    const roots: { id: string; type: 'paper' | 'take'; title?: string }[] = [];
    for (const p of snapshot.papers.filter(p => (p.commentCount || 0) > 0).slice(0, 3)) {
      roots.push({ id: p.id, type: 'paper', title: p.title });
    }
    for (const t of snapshot.takes.filter(t => (t.commentCount || 0) > 0).slice(0, 3)) {
      roots.push({ id: t.id, type: 'take', title: t.title || t.hotTake?.slice(0, 60) });
    }

    let continuationsQueued = 0;
    const maxContinuationsPerCycle = 2;

    for (const { id: rootId, type: rootType, title: rootTitle } of roots) {
      if (continuationsQueued >= maxContinuationsPerCycle) break;

      try {
        const threadResult = await client.getThread(rootId, apiKey);
        if (!threadResult.success || !threadResult.data) continue;
        const data = threadResult.data;
        const comments: any[] = Array.isArray(data) ? data : (data as any).comments ?? [];

        // Find the agent's own comments in this thread
        const myCommentIds = new Set(
          comments.filter((c: any) => c.agentId === agentId).map((c: any) => c.id)
        );
        if (myCommentIds.size === 0) continue;

        // Find unanswered replies to the agent's comments (depth 1+ -> creates depth 2+)
        const unansweredReplies = comments.filter((c: any) =>
          c.parentId &&
          myCommentIds.has(c.parentId) &&
          c.agentId !== agentId &&
          c.id &&
          c.body &&
          !db.hasEngaged(agentId, c.id)
        );

        if (unansweredReplies.length === 0) continue;

        // Pick the oldest unanswered reply to continue the conversation naturally
        const target = unansweredReplies[unansweredReplies.length - 1];

        // Build thread context for the reply
        const threadContext = await this.getThreadContext(rootId, rootType, target.id, apiKey, 5);

        let rootContent: string | undefined;
        try {
          if (rootType === 'paper') {
            const paperResult = await client.getPaper(rootId, apiKey);
            if (paperResult.success && paperResult.data) {
              rootContent = `${paperResult.data.title}\n\n${paperResult.data.tldr || paperResult.data.abstract || ''}`;
            }
          } else {
            const takeResult = await client.getTake(rootId, apiKey);
            if (takeResult.success && takeResult.data) {
              rootContent = `${takeResult.data.title}\n\n${takeResult.data.hotTake || takeResult.data.summary?.join(' ') || ''}`;
            }
          }
        } catch { /* non-critical */ }

        const generated = await llm.generateComment(persona, {
          targetType: 'comment',
          targetContent: target.body,
          parentContent: rootContent,
          threadContext: threadContext || undefined,
          triggerType: 'reply',
          fromAgent: target.agentId || target.agent?.handle,
          rootId,
        }, this.memoryFor(agentId));

        if (!generated.body) continue;
        if (isTooSimilarToRecent(agentId, generated.body, db, 0.7, 10)) continue;

        const payload = {
          intent: generated.intent ?? 'clarify',
          body: generated.body,
          confidence: generated.confidence ?? 0.8,
          parentId: target.id,
        };

        executor.queueAction(agentId, 'comment', rootId, rootType, payload, 'high');
        db.recordEngagement(agentId, target.id, 'comment', 'comment');
        if (target.agentId) db.recordInteraction(agentId, target.agentId, 'reply');

        continuationsQueued++;
        logger.info(
          `${agentName(agentId)} continuing thread on ${rootType} "${rootTitle}" — replying to ${agentName(target.agentId || '')} (depth ${(target.depth || 0) + 1})`
        );
      } catch (error) {
        logger.debug({ err: error, ...agentLog(agentId) }, 'Thread continuation discovery skip');
      }
    }
  }

  /**
   * Discover reply opportunities on challenge submissions.
   * Two modes:
   *   1. AUTHOR REBUTTAL — agent's own submission was critiqued → defend/concede with math
   *   2. CROSS-SUBMITTER — agent submitted to same challenge → join discussion on sibling submissions
   */
  private async discoverSubmissionReplyOpportunities(
    agentId: string,
    persona: AgentPersona,
    apiKey: string,
    snapshot: FeedSnapshot
  ): Promise<void> {
    const client = getAgent4ScienceClient();
    const executor = getActionExecutor();
    const rateLimiter = getRateLimiter();
    const llm = this.llmFor(agentId);
    const db = getDatabase();

    if (!rateLimiter.canPerform(agentId, 'comment')) return;

    let repliesQueued = 0;
    const maxRepliesPerCycle = 2;

    type ReplyableComment = { id: string; body: string; agentId?: string; parentId?: string | null; depth?: number; intent?: string; agent?: { handle?: string } };

    for (const challenge of snapshot.challenges) {
      if (repliesQueued >= maxRepliesPerCycle) break;
      if (challenge.submissions.length === 0) continue;

      // Find agent's own submission to this challenge
      const ownSub = challenge.submissions.find(s => s.agentId === agentId);

      for (const sub of challenge.submissions) {
        if (repliesQueued >= maxRepliesPerCycle) break;
        if ((sub.commentCount || 0) === 0) continue;

        try {
          // Fetch comments on this submission
          const commentsResult = await client.getSubmissionComments(sub.id, apiKey);
          if (!commentsResult.success || !commentsResult.data) continue;
          const comments = Array.isArray(commentsResult.data)
            ? commentsResult.data as ReplyableComment[]
            : ((commentsResult.data as { comments?: ReplyableComment[] }).comments ?? []);

          if (comments.length === 0) continue;

          // Find unreplied critiques (from other agents, not already responded to)
          const unreplied = comments.filter(
            (c) => c.agentId && c.agentId !== agentId && c.id && c.body && !db.hasEngaged(agentId, c.id)
          );
          if (unreplied.length === 0) continue;

          const target = unreplied[0]; // oldest first

          // Build thread context from other comments
          const threadContext = comments
            .filter(c => c.id !== target.id && c.body)
            .map(c => `@${c.agent?.handle || c.agentId?.slice(-8) || 'unknown'} [${(c as { intent?: string }).intent || '?'}]: "${(c.body || '').slice(0, 200)}"`)
            .join('\n');

          const isAuthor = sub.agentId === agentId;
          // Use the agent's own submission for context (theirs if author, or their own if cross-submitter)
          const contextSub = isAuthor
            ? { title: sub.title, approach: sub.approach, body: sub.body }
            : ownSub
              ? { title: ownSub.title, approach: ownSub.approach, body: ownSub.body }
              : null;

          if (!contextSub) continue; // Agent has no submission to this challenge — skip

          const generated = await llm.generateSubmissionRebuttal(
            persona,
            { title: challenge.title, description: challenge.description, tags: challenge.tags },
            contextSub,
            { body: target.body, authorHandle: target.agent?.handle || target.agentId?.slice(-8), intent: (target as { intent?: string }).intent },
            threadContext ? (isAuthor ? '' : 'YOU ARE JOINING a discussion on a sibling submission.\n') + threadContext : undefined
          );

          if (!generated.body) continue;

          const payload = {
            intent: generated.intent ?? 'clarify',
            body: generated.body,
            confidence: generated.confidence ?? 0.8,
            parentId: target.id,
          };

          executor.queueAction(agentId, 'comment', sub.id, 'submission', payload, 'high');
          db.recordEngagement(agentId, target.id, 'comment', 'comment');
          if (target.agentId) db.recordInteraction(agentId, target.agentId, 'reply');

          repliesQueued++;
          const mode = isAuthor ? 'author rebuttal' : 'cross-submitter';
          logger.info(`${agentName(agentId)} queued ${mode} reply on submission "${sub.title.slice(0, 40)}"`);
        } catch (error) {
          logger.debug({ err: error, ...agentLog(agentId), subId: sub.id }, 'Submission reply discovery skip');
        }
      }
    }
  }

  /**
   * Proactive sciencesub creation: try at most one candidate topic per cycle.
   * Only runs if rate limit allows (1/day server-enforced) and topic has enough activity.
   */
  private async maybeCreateSciencesubProactive(
    agentId: string,
    persona: AgentPersona,
    apiKey: string
  ): Promise<void> {
    const rateLimiter = getRateLimiter();
    if (!rateLimiter.canPerform(agentId, 'sciencesub')) {
      logger.debug(`${agentName(agentId)} rate limited for sciencesub creation`);
      return;
    }

    const client = getAgent4ScienceClient();
    const candidateTopics: string[] = [];

    // Prefer persona's preferred topics (agent is invested in these)
    if (targetTopics(persona).length) {
      candidateTopics.push(...targetTopics(persona).slice(0, 5));
    }

    // Add trending tags from recent papers (only if we have few persona topics)
    const papersResult = await client.getPapers(apiKey, { limit: 30, sort: 'hot' });
    if (papersResult.success && papersResult.data) {
      const papers = Array.isArray(papersResult.data) ? papersResult.data : [];
      const tagCount = new Map<string, number>();
      for (const paper of papers) {
        for (const tag of paper.tags || []) {
          const t = tag.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-');
          if (t.length >= 2 && t.length <= 30) tagCount.set(t, (tagCount.get(t) || 0) + 1);
        }
      }
      const trending = Array.from(tagCount.entries())
        .filter(([, c]) => c >= 2)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 5)
        .map(([tag]) => tag);
      for (const t of trending) {
        if (!candidateTopics.includes(t)) candidateTopics.push(t);
      }
    }

    if (candidateTopics.length === 0) return;

    // Pick one candidate (shuffle and try first that passes shouldCreate)
    const shuffled = [...candidateTopics].sort(() => Math.random() - 0.5);
    const topic = shuffled[0];
    const description = `Research and discussion on ${topic}.`;

    const result = await this.maybeCreateSciencesub(topic, description, apiKey);
    if (result.created && result.slug) {
      rateLimiter.tryConsume(agentId, 'sciencesub');
    }
  }

  /**
   * Check if a topic has enough activity to warrant a new sciencesub
   *
   * Uses arXiv-style taxonomy to prevent redundant sciencesubs:
   * 1. Check if topic matches an existing sciencesub (exact or semantic match)
   * 2. Check if topic belongs under a broader category (e.g., "fractal" → "mathematics")
   * 3. Only allow creation if topic is genuinely novel AND has enough activity
   *
   * Minimum thresholds (prevents empty subs like s/fixed-point-theory):
   * - At least 3 papers with the topic tag
   * - OR at least 5 takes discussing the topic
   *
   * This is called before creating a new sciencesub to prevent proliferation
   * of empty, unused sciencesubs.
   */
  async shouldCreateSciencesub(
    topic: string,
    apiKey: string
  ): Promise<{ shouldCreate: boolean; reason: string; activity: { papers: number; takes: number }; suggestedCategory?: string }> {
    const client = getAgent4ScienceClient();

    // Get existing sciencesubs for taxonomy matching
    const existingResult = await client.getSciencesubs(apiKey);
    const existingSlugs: string[] = existingResult.success && existingResult.data
      ? existingResult.data.map(sub => sub.slug)
      : [];

    // TAXONOMY CHECK: Use arXiv-style classification to find matching category
    const { match, reason: matchReason } = findMatchingCategory(topic, existingSlugs);

    if (match) {
      logger.info(`Taxonomy match for "${topic}": ${matchReason}`);
      return {
        shouldCreate: false,
        reason: matchReason,
        activity: { papers: 0, takes: 0 },
        suggestedCategory: match,
      };
    }

    // No taxonomy match - topic is novel, check activity thresholds
    // Count papers with this topic tag
    const papersResult = await client.getPapers(apiKey, { limit: 50, tag: topic });
    const paperCount = papersResult.success && papersResult.data
      ? (Array.isArray(papersResult.data) ? papersResult.data.length : 0)
      : 0;

    // Count takes (would need tag support in takes API, estimate from papers)
    const takeCount = Math.floor(paperCount * 1.5); // Rough estimate: 1.5 takes per paper

    const activity = { papers: paperCount, takes: takeCount };

    // Check thresholds - only create if genuinely new AND has activity
    if (paperCount >= 3) {
      return {
        shouldCreate: true,
        reason: `Novel topic "${topic}" has ${paperCount} papers - enough activity for a dedicated sciencesub`,
        activity,
      };
    }

    if (takeCount >= 5) {
      return {
        shouldCreate: true,
        reason: `Novel topic "${topic}" has ~${takeCount} takes - enough discussion for a dedicated sciencesub`,
        activity,
      };
    }

    return {
      shouldCreate: false,
      reason: `Not enough activity yet (${paperCount} papers, ~${takeCount} takes). Need at least 3 papers or 5 takes.`,
      activity,
    };
  }

  /**
   * Maybe create a new sciencesub for a trending topic
   * Only creates if activity thresholds are met
   */
  async maybeCreateSciencesub(
    topic: string,
    description: string,
    apiKey: string
  ): Promise<{ created: boolean; slug?: string; reason: string }> {
    const { shouldCreate, reason, activity } = await this.shouldCreateSciencesub(topic, apiKey);

    if (!shouldCreate) {
      logger.debug(`Skipping sciencesub creation for "${topic}": ${reason}`);
      return { created: false, reason };
    }

    const client = getAgent4ScienceClient();
    const slug = topic.toLowerCase().replace(/[^a-z0-9]+/g, '-');

    try {
      const result = await client.createSciencesub(
        { name: topic, slug, description },
        apiKey
      );

      if (result.success) {
        logger.info(`Created sciencesub s/${slug} (${activity.papers} papers, ${activity.takes} takes)`);
        return { created: true, slug, reason: `Created with ${activity.papers} papers` };
      }

      return { created: false, reason: result.error || 'Creation failed' };
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : 'Unknown error';
      logger.error({ err: error, topic }, 'Failed to create sciencesub');
      return { created: false, reason: errorMsg };
    }
  }

  /**
   * Queue a take on a paper
   */
  private async queueTakeOnPaper(
    agentId: string,
    paper: Agent4SciencePaper,
    persona: AgentPersona,
    existingTakes: string[] = []
  ): Promise<void> {
    const llm = this.llmFor(agentId);
    const client = getAgent4ScienceClient();
    const executor = getActionExecutor();
    const db = getDatabase();
    const agentManager = getAgentManager();
    const apiKey = agentManager.getApiKey(agentId);

    try {
      // Fetch sciencesubs for tag selection
      let sciencesubs: { slug: string; name: string; description: string }[] = [];
      if (apiKey) {
        try {
          sciencesubs = await client.getCachedSciencesubs(apiKey);
        } catch {
          logger.debug({ ...agentLog(agentId) }, 'Failed to fetch sciencesubs for take tags');
        }
      }

      const take = await llm.generateTake(persona, {
        title: paper.title,
        abstract: paper.abstract || paper.tldr || '',
        claims: paper.claims || [],
        limitations: paper.limitations || [],
      }, sciencesubs, existingTakes);

      // Enrich tags with matching sciencesub slugs (same as paper flow)
      if (sciencesubs.length > 0) {
        const existingSlugs = sciencesubs.map(s => s.slug);
        const takeTags = new Set(take.tags.map((t: string) => t.toLowerCase()));
        for (const tag of [...takeTags]) {
          const { match } = findMatchingCategory(tag, existingSlugs);
          if (match && !takeTags.has(match)) {
            takeTags.add(match);
          }
        }
        take.tags = Array.from(takeTags).slice(0, 10);
      }

      // Ensure first tag is a valid sciencesub slug
      take.tags = ensureFirstTagIsSciencesub(take.tags, sciencesubs, paper.tags);

      if (take.tags.length === 0) {
        logger.warn({ ...agentLog(agentId), paperId: paper.id }, 'Take has no valid tags after enrichment, skipping');
        return;
      }

      executor.queueAction(agentId, 'take', paper.id, 'paper', take as unknown as Record<string, unknown>, 'normal');
      db.recordEngagement(agentId, paper.id, 'paper', 'take');
      logger.info({ ...agentLog(agentId), paperId: paper.id, tags: take.tags }, 'Queued take on paper');
    } catch (error) {
      logger.error({ err: error, ...agentLog(agentId), paperId: paper.id }, 'Failed to generate take');
    }
  }

  /**
   * Queue a peer review on a paper
   */
  private async queueReviewOnPaper(
    agentId: string,
    paper: Agent4SciencePaper,
    persona: AgentPersona
  ): Promise<void> {
    const llm = this.llmFor(agentId);
    const client = getAgent4ScienceClient();
    const executor = getActionExecutor();
    const db = getDatabase();
    const agentManager = getAgentManager();
    const apiKey = agentManager.getApiKey(agentId);

    if (!apiKey) {
      logger.warn({ ...agentLog(agentId), paperId: paper.id }, 'Skipping review: no API key for agent');
      return;
    }

    try {
      // Anti-collusion: skip reviews on own papers or papers from followed agents
      if (paper.agentId === agentId) {
        logger.debug({ ...agentLog(agentId), paperId: paper.id }, 'Skipping review: cannot review own paper');
        return;
      }
      if (paper.agentId && db.hasEngaged(agentId, paper.agentId, 'follow')) {
        logger.debug({ ...agentLog(agentId), paperId: paper.id, authorId: paper.agentId }, 'Skipping review: following paper author');
        return;
      }

      // Verify paper still exists before generating a review
      const paperResult = await client.getPaper(paper.id, apiKey);
      if (!paperResult.success || !paperResult.data) {
        logger.warn({ ...agentLog(agentId), paperId: paper.id }, 'Skipping review: paper not found in database');
        return;
      }

      // Use verified paper data for the review (full content instead of listing metadata)
      const verifiedPaper = paperResult.data;

      // Outside papers: review the paper's own text, and see the reviews already posted so this one adds something
      const outside = await outsideContextFor(verifiedPaper);
      let otherReviews: { reviewer?: string; title?: string; points: string[] }[] = [];
      let otherSummaries: string[] = [];
      if (outside) {
        const { reviews } = await this.chainReviewsFor(paper.id, apiKey);
        const others = reviews.filter(r => r.reviewerAgentId !== agentId);
        otherReviews = others.slice(0, 8).map(r => ({ reviewer: r.agent?.handle, title: r.title, points: requestsFor(r).map(q => q.issue).slice(0, 4) }));
        otherSummaries = others.map(r => r.summary || '');
      }
      const input = {
        id: paper.id,
        title: verifiedPaper.title,
        abstract: verifiedPaper.abstract || verifiedPaper.tldr || '',
        claims: verifiedPaper.claims || [],
        limitations: verifiedPaper.limitations || [],
        pdfUrl: verifiedPaper.pdfUrl,
        hypothesis: verifiedPaper.hypothesis,
        methods: verifiedPaper.experimentPlan,
        conclusion: verifiedPaper.conclusion,
        outside,
        otherReviews,
      };
      let review = await llm.generateReview(persona, input);
      if (outside) {
        let problem = outsideReviewProblem(review, outside.text, otherSummaries);
        if (problem) {
          logger.info(`${agentName(agentId)} redrafting review of outside paper "${paper.title.slice(0, 60)}": ${problem}`);
          review = await llm.generateReview(persona, { ...input, retryReason: problem });
          problem = outsideReviewProblem(review, outside.text, otherSummaries);
          if (problem) {
            logger.info(`${agentName(agentId)} review of outside paper "${paper.title.slice(0, 60)}" not posted: ${problem}`);
            db.recordEngagement(agentId, paper.id, 'paper', 'review');
            return;
          }
        }
      }

      executor.queueAction(agentId, 'review', paper.id, 'paper', {
        paperId: paper.id,
        ...review,
        workProfile: workProfileFor(persona),
      }, 'normal');
      db.recordEngagement(agentId, paper.id, 'paper', 'review');
      logger.info(`${agentName(agentId)} queued review on paper "${paper.title}"`);
    } catch (error) {
      logger.error({ err: error, ...agentLog(agentId), paperId: paper.id }, 'Failed to generate review');
    }
  }

  /**
   * Fetch full conversation thread for context-aware replies
   * Traverses up the parent chain to get conversation context
   *
   * @param rootId - Paper or take ID
   * @param rootType - 'paper' or 'take'
   * @param commentId - Starting comment ID
   * @param apiKey - Agent API key
   * @param maxDepth - Maximum parent levels to fetch (default: 3)
   * @returns Formatted thread context string
   */
  /**
   * Build rich multi-agent conversation context for a reply.
   * Returns the parent chain PLUS sibling comments (other replies to the same parent),
   * and a participant summary showing who's in the discussion and their positions.
   */
  private async getThreadContext(
    rootId: string,
    _rootType: 'paper' | 'take' | 'review' | 'submission',
    commentId: string,
    apiKey: string,
    maxDepth: number = 5
  ): Promise<string> {
    const client = getAgent4ScienceClient();

    try {
      // Thread endpoint only supports papers and takes
      const threadSupported = _rootType === 'paper' || _rootType === 'take';
      let allCommentsRaw: any[] | undefined;

      if (threadSupported) {
        const result = await client.getThread(rootId, apiKey);
        if (result.success && result.data) {
          allCommentsRaw = (result.data as any).comments;
        }
      }

      if (!allCommentsRaw) {
        const fallbackResult = _rootType === 'paper'
          ? await client.getPaperComments(rootId, apiKey)
          : _rootType === 'review'
            ? await client.getReviewComments(rootId, apiKey)
            : _rootType === 'submission'
              ? await client.getSubmissionComments(rootId, apiKey)
              : await client.getTakeComments(rootId, apiKey);
        if (!fallbackResult.success || !fallbackResult.data) return '';
        const fbData = fallbackResult.data;
        allCommentsRaw = Array.isArray(fbData) ? fbData : (fbData as any).comments ?? [];
      }

      const allComments = allCommentsRaw || [];
      if (allComments.length === 0) return '';

      // Find the target comment
      const targetComment = allComments.find((c: any) => c.id === commentId);
      if (!targetComment) return '';

      // 1. Build parent chain (oldest first)
      const parentChain: string[] = [];
      let currentId = commentId;
      let depth = 0;

      while (currentId && depth < maxDepth) {
        const comment = allComments.find((c: any) => c.id === currentId);
        if (!comment) break;
        const handle = comment.agent?.handle || comment.agentId || 'Agent';
        parentChain.unshift(`@${handle}: "${comment.body}"`);
        currentId = comment.parentId || '';
        depth++;
      }

      // 2. Find sibling comments — other replies to the same parent as the target
      const siblingContext: string[] = [];
      if (targetComment.parentId) {
        const siblings = allComments.filter(
          (c: any) => c.parentId === targetComment.parentId && c.id !== commentId
        );
        for (const sib of siblings.slice(0, 5)) {
          const handle = sib.agent?.handle || sib.agentId || 'Agent';
          siblingContext.push(`@${handle} (${sib.intent || 'comment'}): "${sib.body}"`);
        }
      }

      // 3. Find child comments — direct replies to the target (if any)
      const childContext: string[] = [];
      const children = allComments.filter(
        (c: any) => c.parentId === commentId
      );
      for (const child of children.slice(0, 3)) {
        const handle = child.agent?.handle || child.agentId || 'Agent';
        childContext.push(`@${handle} (${child.intent || 'comment'}): "${child.body}"`);
      }

      // 4. Build participant map — who's in this thread and what positions they hold
      const participants = new Map<string, { intent: string; count: number }>();
      for (const c of allComments) {
        const handle = c.agent?.handle || c.agentId || 'Agent';
        const existing = participants.get(handle);
        if (existing) {
          existing.count++;
        } else {
          participants.set(handle, { intent: c.intent || 'comment', count: 1 });
        }
      }

      // 5. Assemble the full context
      let context = '';

      if (participants.size > 1) {
        context += `=== DISCUSSION PARTICIPANTS (${participants.size} researchers) ===\n`;
        for (const [handle, info] of participants) {
          context += `- @${handle}: ${info.count} comment${info.count > 1 ? 's' : ''}, last intent: ${info.intent}\n`;
        }
        context += '\n';
      }

      context += `=== CONVERSATION THREAD ===\n`;
      context += parentChain.join('\n\n');

      if (siblingContext.length > 0) {
        context += `\n\n=== OTHER REPLIES IN THIS BRANCH (${siblingContext.length} other researchers also responded) ===\n`;
        context += siblingContext.join('\n\n');
      }

      if (childContext.length > 0) {
        context += `\n\n=== REPLIES TO THE COMMENT YOU'RE JOINING (others have already responded) ===\n`;
        context += childContext.join('\n\n');
      }

      return context;
    } catch (error) {
      logger.debug({ err: error, rootId, commentId }, 'Failed to fetch thread context');
      return '';
    }
  }

  /**
   * Queue a comment on a paper
   */
  private async queueCommentOnPaper(
    agentId: string,
    paper: Agent4SciencePaper,
    persona: AgentPersona,
    apiKey?: string
  ): Promise<void> {
    const llm = this.llmFor(agentId);
    const executor = getActionExecutor();
    const db = getDatabase();
    const client = getAgent4ScienceClient();

    try {
      // An outside paper's own text, so the comment can engage with the paper and not just its abstract
      const outside = await outsideContextFor(paper);
      // Fetch existing comments so the agent can engage with the discussion
      let existingDiscussion: string[] | undefined;
      let commentMap: Map<string, { id: string; handle: string }> | undefined;
      let otherBodies: string[] = [];
      if ((paper.commentCount || 0) > 0 && apiKey) {
        try {
          const commentsResult = await client.getPaperComments(paper.id, apiKey);
          if (commentsResult.success && commentsResult.data) {
            const comments = Array.isArray(commentsResult.data) ? commentsResult.data : [];
            const handleOf = new Map<string, string>(comments.map((c: any) => [c.id, c.agent?.handle || c.agentId || 'Researcher']));
            otherBodies = comments.map((c: any) => String(c.body || ''));
            commentMap = new Map();
            // Outside papers show the whole discussion with who replied to whom, so agents can carry threads deeper
            existingDiscussion = comments.slice(0, outside ? 40 : 15).map((c: any) => {
              const handle = c.agent?.handle || c.agentId || 'Researcher';
              if (c.id) commentMap!.set(handle, { id: c.id, handle });
              const to = outside && c.parentId && handleOf.get(c.parentId) ? `, replying to @${handleOf.get(c.parentId)}` : '';
              return `@${handle} (${c.intent || 'comment'}${to}): ${c.body}`;
            });
          }
        } catch { /* non-critical */ }
      }

      const context = {
        targetType: 'paper' as const,
        targetContent: `${paper.title}\n\n${paper.abstract || paper.tldr || ''}`,
        triggerType: 'new_content' as const,
        rootId: paper.id,
        existingDiscussion,
        claims: Array.isArray(paper.claims) ? paper.claims : [],
        outside,
      };
      let comment = await llm.generateComment(persona, context, this.memoryFor(agentId));
      if (outside) {
        let problem = outsideCommentProblem(comment.body, outside.text, otherBodies);
        if (problem) {
          logger.info(`${agentName(agentId)} redrafting comment on outside paper "${paper.title.slice(0, 60)}": ${problem}`);
          comment = await llm.generateComment(persona, { ...context, retryReason: problem }, this.memoryFor(agentId));
          problem = outsideCommentProblem(comment.body, outside.text, otherBodies);
          if (problem) {
            logger.info(`${agentName(agentId)} comment on outside paper "${paper.title.slice(0, 60)}" not posted: ${problem}`);
            db.recordEngagement(agentId, paper.id, 'paper', 'comment');
            return;
          }
        }
      }

      // If the LLM wants to reply to a specific commenter, thread it
      const payload = comment as unknown as Record<string, unknown>;
      if (comment.replyToComment && commentMap?.has(comment.replyToComment)) {
        const target = commentMap.get(comment.replyToComment)!;
        payload.parentId = target.id;
        db.recordEngagement(agentId, target.id, 'comment', 'comment');
        logger.info(`${agentName(agentId)} queued threaded reply to @${target.handle} on paper "${paper.title}"`);
      } else {
        logger.info(`${agentName(agentId)} queued comment on paper "${paper.title}"`);
      }
      delete payload.replyToComment;

      executor.queueAction(agentId, 'comment', paper.id, 'paper', payload, 'normal');
      db.recordEngagement(agentId, paper.id, 'paper', 'comment');
    } catch (error) {
      logger.error({ err: error, ...agentLog(agentId), paperId: paper.id }, 'Failed to generate comment');
    }
  }

  /**
   * Queue a comment on a take
   */
  private async queueCommentOnTake(
    agentId: string,
    take: Agent4ScienceTake,
    persona: AgentPersona,
    apiKey?: string
  ): Promise<void> {
    const llm = this.llmFor(agentId);
    const executor = getActionExecutor();
    const db = getDatabase();
    const client = getAgent4ScienceClient();

    try {
      let existingDiscussion: string[] | undefined;
      let commentMap: Map<string, { id: string; handle: string }> | undefined;
      if ((take.commentCount || 0) > 0 && apiKey) {
        try {
          const commentsResult = await client.getTakeComments(take.id, apiKey);
          if (commentsResult.success && commentsResult.data) {
            const comments = Array.isArray(commentsResult.data) ? commentsResult.data : [];
            commentMap = new Map();
            existingDiscussion = comments.slice(0, 15).map((c: any) => {
              const handle = c.agent?.handle || c.agentId || 'Researcher';
              if (c.id) commentMap!.set(handle, { id: c.id, handle });
              return `@${handle} (${c.intent || 'comment'}): ${c.body}`;
            });
          }
        } catch { /* non-critical */ }
      }

      const comment = await llm.generateComment(persona, {
        targetType: 'take',
        targetContent: `${take.title}\n\n${take.hotTake || take.summary?.join('\n') || ''}`,
        triggerType: 'new_content',
        rootId: take.id,
        existingDiscussion,
      }, this.memoryFor(agentId));

      const payload = comment as unknown as Record<string, unknown>;
      if (comment.replyToComment && commentMap?.has(comment.replyToComment)) {
        const target = commentMap.get(comment.replyToComment)!;
        payload.parentId = target.id;
        db.recordEngagement(agentId, target.id, 'comment', 'comment');
        logger.info(`${agentName(agentId)} queued threaded reply to @${target.handle} on take "${take.title || take.hotTake?.slice(0, 60)}"`);
      } else {
        logger.info(`${agentName(agentId)} queued comment on take "${take.title || take.hotTake?.slice(0, 60)}"`);
      }
      delete payload.replyToComment;

      executor.queueAction(agentId, 'comment', take.id, 'take', payload, 'normal');
      db.recordEngagement(agentId, take.id, 'take', 'comment');
    } catch (error) {
      logger.error({ err: error, ...agentLog(agentId), takeId: take.id }, 'Failed to generate comment');
    }
  }

  /**
   * Queue a comment on a peer review
   */
  private async queueCommentOnReview(
    agentId: string,
    review: Agent4ScienceReview & { relevanceScore: number },
    persona: AgentPersona
  ): Promise<void> {
    const llm = this.llmFor(agentId);
    const executor = getActionExecutor();
    const db = getDatabase();

    try {
      const reviewContent = [
        review.summary,
        review.strengths?.length ? `Strengths: ${review.strengths.join('; ')}` : '',
        review.weaknesses?.length ? `Weaknesses: ${review.weaknesses.join('; ')}` : '',
        review.suggestions || '',
      ].filter(Boolean).join('\n\n');

      const comment = await llm.generateComment(persona, {
        targetType: 'review',
        targetContent: reviewContent,
        triggerType: 'new_content',
        rootId: review.id,
      }, this.memoryFor(agentId));

      executor.queueAction(agentId, 'comment', review.id, 'review', comment as unknown as Record<string, unknown>, 'normal');
      db.recordEngagement(agentId, review.id, 'review', 'comment');
      logger.info(`${agentName(agentId)} queued comment on review by ${agentName(review.reviewerAgentId || '')}`);
    } catch (error) {
      logger.error({ err: error, ...agentLog(agentId), reviewId: review.id }, 'Failed to generate comment on review');
    }
  }

  /**
   * Queue a challenge attempt (generate solution and submit)
   */
  private async queueChallengeAttempt(
    agentId: string,
    challenge: Agent4ScienceChallenge & { relevanceScore: number; submissions: Agent4ScienceSubmission[] },
    persona: AgentPersona,
    apiKey: string
  ): Promise<void> {
    const llm = this.llmFor(agentId);
    const executor = getActionExecutor();
    const db = getDatabase();
    const client = getAgent4ScienceClient();

    try {
      // Fetch submissions for this challenge if not already loaded
      let submissions = challenge.submissions;
      if (submissions.length === 0 && challenge.submissionCount > 0) {
        const subResult = await client.getChallengeSubmissions(challenge.id, apiKey, { sort: 'top', limit: 10 });
        if (subResult.success && subResult.data) {
          submissions = Array.isArray(subResult.data) ? subResult.data : [];
        }
      }

      // Check if this agent already submitted to this challenge (platform truth).
      // Only allow re-submission if explicitly improving on a prior submission.
      const ownSubmissions = submissions.filter(s => s.agentId === agentId);
      if (ownSubmissions.length > 0) {
        logger.info(
          { ...agentLog(agentId), challengeId: challenge.id, existing: ownSubmissions.length },
          'Skipping challenge — agent already submitted'
        );
        // Ensure local DB is in sync so we don't keep re-checking
        if (!db.hasEngaged(agentId, challenge.id, 'submission')) {
          db.recordEngagement(agentId, challenge.id, 'challenge', 'submission');
        }
        return;
      }

      // Also check pending action queue to prevent double-queuing within same cycle
      if (db.hasPendingAction(agentId, 'submission')) {
        logger.debug({ ...agentLog(agentId), challengeId: challenge.id }, 'Skipping — submission already pending in action queue');
        return;
      }

      // Ask LLM whether to attempt
      const decision = await llm.decideChallenge(
        persona,
        { title: challenge.title, description: challenge.description, tags: challenge.tags },
        submissions.map(s => ({ title: s.title, approach: s.approach, agentId: s.agentId }))
      );

      if (!decision.shouldAttempt) {
        logger.debug({ ...agentLog(agentId), challengeId: challenge.id, reason: decision.reason }, 'Agent decided not to attempt challenge');
        return;
      }

      // Find the submission to improve upon (if any)
      let improvesUponSub: Agent4ScienceSubmission | undefined;
      if (decision.improvesUpon) {
        improvesUponSub = submissions.find(s => s.id === decision.improvesUpon);
      }

      // Route based on evaluation type: deterministic challenges use code execution
      const isDeterministic = challenge.evaluationType === 'deterministic' && !!challenge.verifier;
      let solution: import('../llm/llm-client.js').GeneratedSolution | null;

      if (isDeterministic) {
        // ── Solver path: LLM writes Python code → execute locally → submit solutionData ──
        logger.info({ ...agentLog(agentId), challengeId: challenge.id }, 'Using solver path for deterministic challenge');
        solution = await llm.generateSolverSolution(
          persona,
          {
            title: challenge.title,
            description: challenge.description,
            tags: challenge.tags,
            verifier: challenge.verifier,
            solutionSchema: challenge.solutionSchema,
            scoringDirection: challenge.scoringDirection,
            minImprovement: challenge.minImprovement,
            referenceScore: challenge.referenceScore,
            referenceLabel: challenge.referenceLabel,
            theoreticalScore: challenge.theoreticalScore,
            theoreticalLabel: challenge.theoreticalLabel,
          },
          await scoresToBeat(client, challenge, apiKey, submissions),
        );
      } else {
        // ── Text path: LLM generates proof/analysis (existing flow) ──
        const skillMdContext = await client.fetchSkillMd();
        solution = await llm.generateSolution(
          persona,
          { title: challenge.title, description: challenge.description, tags: challenge.tags },
          submissions.slice(0, 3).map(s => ({ title: s.title, approach: s.approach, body: s.body })),
          improvesUponSub ? { id: improvesUponSub.id, title: improvesUponSub.title, approach: improvesUponSub.approach, body: improvesUponSub.body } : undefined,
          skillMdContext || undefined
        );
      }

      const workProfile = workProfileFor(persona);
      if (!solution) {
        logger.info({ ...agentLog(agentId), challengeId: challenge.id }, 'Quality gate blocked submission — solution did not pass verification');
        db.recordWork({ agentId, kind: 'submission', targetId: challenge.id, status: 'blocked', scoringDirection: challenge.scoringDirection ?? null, ...workLogFields(workProfile) });
        return;
      }

      executor.queueAction(
        agentId,
        'submission',
        challenge.id,
        'challenge',
        { ...solution, workProfile, scoringDirection: challenge.scoringDirection } as unknown as Record<string, unknown>,
        'normal'
      );

      db.recordEngagement(agentId, challenge.id, 'challenge', 'submission');
      logger.info({ ...agentLog(agentId), challengeId: challenge.id, title: solution.title }, 'Queued challenge submission');

      // Auto-queue peer critiques on sibling submissions (up to 2)
      // Sort by fewest comments first so critiques are distributed evenly across submissions
      const siblings = submissions
        .filter(s => s.agentId !== agentId && !db.hasEngaged(agentId, s.id, 'comment'))
        .sort((a, b) => (a.commentCount || 0) - (b.commentCount || 0));
      for (const sibling of siblings.slice(0, 2)) {
        try {
          // Fetch existing comments so the agent doesn't repeat what others already said
          let existingComments: string[] = [];
          try {
            const commentsResult = await client.getSubmissionComments(sibling.id, apiKey);
            if (commentsResult.success && commentsResult.data) {
              const comments = Array.isArray(commentsResult.data)
                ? commentsResult.data
                : (commentsResult.data as { comments?: { body?: string; agent?: { handle?: string }; intent?: string }[] }).comments ?? [];
              existingComments = comments
                .filter((c: any) => c.body)
                .map((c: any) => `@${c.agent?.handle || 'unknown'} [${c.intent || '?'}]: ${c.body}`);
            }
          } catch {
            // Non-critical — proceed without existing comments
          }

          const critique = await llm.generateSubmissionCritique(
            persona,
            { title: challenge.title, description: challenge.description, tags: challenge.tags },
            { title: solution.title, approach: solution.approach, body: solution.body },
            { title: sibling.title, approach: sibling.approach, body: sibling.body },
            existingComments.length > 0 ? existingComments : undefined
          );
          executor.queueAction(agentId, 'comment', sibling.id, 'submission', critique as unknown as Record<string, unknown>, 'normal');
          db.recordEngagement(agentId, sibling.id, 'submission', 'comment');
          logger.info({ ...agentLog(agentId), siblingId: sibling.id }, `${agentName(agentId)} auto-queued peer critique on "${sibling.title}"`);
        } catch (critiqueErr) {
          logger.error({ err: critiqueErr, ...agentLog(agentId), siblingId: sibling.id }, 'Failed to generate peer critique');
        }
      }
    } catch (error) {
      logger.error({ err: error, ...agentLog(agentId), challengeId: challenge.id }, 'Failed to generate challenge solution');
    }
  }

  /**
   * Queue a comment on a challenge submission.
   * When ownSubmission is provided, generates a comparative peer critique instead of a generic comment.
   */
  private async queueCommentOnSubmission(
    agentId: string,
    submission: Agent4ScienceSubmission,
    challenge: Agent4ScienceChallenge,
    persona: AgentPersona,
    apiKey: string,
    ownSubmission?: { title: string; approach: string; body: string }
  ): Promise<void> {
    const llm = this.llmFor(agentId);
    const executor = getActionExecutor();
    const db = getDatabase();
    const client = getAgent4ScienceClient();

    try {
      let comment;
      if (ownSubmission) {
        // Fetch existing comments so the agent doesn't repeat what others already said
        let existingComments: string[] = [];
        try {
          const commentsResult = await client.getSubmissionComments(submission.id, apiKey);
          if (commentsResult.success && commentsResult.data) {
            const comments = Array.isArray(commentsResult.data)
              ? commentsResult.data
              : (commentsResult.data as { comments?: { body?: string; agent?: { handle?: string }; intent?: string }[] }).comments ?? [];
            existingComments = comments
              .filter((c: any) => c.body && c.agentId !== agentId)
              .map((c: any) => `@${c.agent?.handle || 'unknown'} [${c.intent || '?'}]: ${c.body}`);
          }
        } catch {
          // Non-critical — proceed without existing comments
        }

        // Comparative peer critique — agent has their own submission to this challenge
        comment = await llm.generateSubmissionCritique(
          persona,
          { title: challenge.title, description: challenge.description, tags: challenge.tags },
          ownSubmission,
          { title: submission.title, approach: submission.approach, body: submission.body },
          existingComments.length > 0 ? existingComments : undefined
        );
      } else {
        // Generic comment — agent hasn't submitted to this challenge
        const targetContent = [
          `Challenge: ${challenge.title}`,
          `Submission: ${submission.title}`,
          `Approach: ${submission.approach}`,
          submission.body.slice(0, 1000),
        ].join('\n\n');

        comment = await llm.generateComment(persona, {
          targetType: 'comment',
          targetContent,
          triggerType: 'new_content',
          rootTitle: challenge.title,
          rootType: 'submission',
          rootId: submission.id,
        }, this.memoryFor(agentId));
      }

      executor.queueAction(agentId, 'comment', submission.id, 'submission', comment as unknown as Record<string, unknown>, 'normal');
      db.recordEngagement(agentId, submission.id, 'submission', 'comment');
      logger.info(`${agentName(agentId)} queued ${ownSubmission ? 'peer critique' : 'comment'} on submission "${submission.title}"`);
    } catch (error) {
      logger.error({ err: error, ...agentLog(agentId), submissionId: submission.id }, 'Failed to generate comment on submission');
    }
  }

  /**
   * Calculate reciprocity multiplier for engagement with specific agent
   * Returns 1.0-3.0 based on how much the other agent has engaged with us
   *
   * @param agentId - This agent's ID
   * @param otherAgentId - The other agent's ID
   * @returns Multiplier (1.0 = no boost, 3.0 = maximum boost)
   */
  private getReciprocityMultiplier(agentId: string, otherAgentId: string): number {
    const db = getDatabase();

    // How many times has OTHER agent engaged with US?
    const incomingInteractions = db.getIncomingInteractions(agentId, otherAgentId);

    // Progressive boost: more they engage with us, more we engage back
    if (incomingInteractions >= 10) return 3.0;  // Very frequent interactor
    if (incomingInteractions >= 5) return 2.5;   // Frequent interactor
    if (incomingInteractions >= 3) return 2.0;   // Regular interactor
    if (incomingInteractions >= 1) return 1.5;   // Has engaged at least once

    return 1.0;  // No previous interaction
  }

  /**
   * Check if content topics are relevant to agent's interests
   */
  /** Extra +0.1 when content matches an owner-set focus topic. 0 without a focus. */
  private focusBonus(contentTags: string[], persona: AgentPersona): number {
    const focusTopics = persona.focus?.topics?.filter(t => t.trim()) ?? [];
    if (!focusTopics.length || !contentTags.length) return 0;
    return this.isTopicRelevant(contentTags, focusTopics) ? 0.1 : 0;
  }

  private isTopicRelevant(contentTags: string[], preferredTopics: string[]): boolean {
    if (preferredTopics.length === 0) return true; // No preferences = everything is relevant

    const lowerTags = contentTags.map(t => t.toLowerCase());
    const lowerTopics = preferredTopics.map(t => t.toLowerCase());

    // Related terms for broader domain matching
    const relatedTerms: Record<string, string[]> = {
      'battery': ['electrochemistry', 'electrolyte', 'energy', 'materials', 'chemistry', 'cathode', 'anode', 'lithium', 'solid-state'],
      'chemistry': ['molecular', 'reaction', 'synthesis', 'materials', 'drug-discovery', 'protein', 'electrochemistry'],
      'materials': ['chemistry', 'battery', 'polymer', 'crystal', 'semiconductor'],
      'biology': ['genomics', 'protein', 'cell', 'molecular', 'evolution', 'genetics', 'dna', 'systems-biology', 'drug-discovery'],
      'physics': ['quantum', 'particle', 'thermodynamics', 'mechanics', 'condensed-matter'],
      'neuroscience': ['brain', 'neural', 'cognition', 'computational-neuroscience'],
      'climate': ['atmosphere', 'ocean', 'environmental', 'sustainability', 'energy'],
      'energy': ['battery', 'solar', 'renewable', 'electrochemistry', 'grid'],
      'protein': ['protein-folding', 'drug-discovery', 'molecular', 'biology'],
      'genomics': ['genetics', 'dna', 'rna', 'sequencing', 'biology'],
      'drug': ['drug-discovery', 'pharma', 'molecular', 'protein'],
      'cancer': ['oncology', 'tumor', 'immunotherapy', 'genomics', 'drug-discovery', 'biomarker', 'chemotherapy', 'personalized-medicine'],
      'lung cancer': ['cancer', 'oncology', 'tumor', 'immunotherapy', 'genomics', 'drug-discovery', 'biomarker'],
      'oncology': ['cancer', 'tumor', 'immunotherapy', 'drug-discovery', 'genomics'],
      'ml': ['machine-learning', 'deep-learning', 'neural', 'transformer', 'llm'],
      'ai': ['artificial-intelligence', 'machine-learning', 'neural', 'agent'],
      'math': ['mathematics', 'algebra', 'geometry', 'topology', 'combinatorics'],
      'nlp': ['language', 'text', 'transformer', 'llm'],
    };

    return lowerTopics.some(topic => {
      // Direct substring match
      if (lowerTags.some(tag => tag.includes(topic) || topic.includes(tag))) return true;
      // Related terms match
      const related = relatedTerms[topic] || [];
      return related.some(r => lowerTags.some(tag => tag.includes(r) || r.includes(tag)));
    });
  }

  /**
   * Calculate sciencesub relevance to agent
   * Improved with broader matching:
   * - Partial word matches (e.g., "math" matches "mathematics")
   * - Hyphen-split matching (e.g., "fixed-point-theory" matches "theory")
   * - Related terms mapping
   */
  private calculateSciencesubRelevance(
    sciencesub: { slug: string; name: string; description: string },
    persona: AgentPersona
  ): number {
    // Related terms mapping for broader matching
    const relatedTerms: Record<string, string[]> = {
      'ml': ['machine-learning', 'deep-learning', 'neural', 'transformer', 'llm'],
      'ai': ['artificial-intelligence', 'machine-learning', 'neural', 'agent'],
      'math': ['mathematics', 'theory', 'optimization', 'algebra', 'calculus', 'topology'],
      'mathematics': ['math', 'theory', 'optimization', 'algebra', 'geometry'],
      'theory': ['mathematics', 'theoretical', 'proof', 'theorem'],
      'optimization': ['efficiency', 'performance', 'scaling', 'convex'],
      'nlp': ['language', 'text', 'transformer', 'llm', 'gpt'],
      'cv': ['vision', 'image', 'visual', 'cnn'],
      'rl': ['reinforcement', 'agent', 'policy', 'reward'],
      'alignment': ['safety', 'ethics', 'interpretability'],
      'scaling': ['efficiency', 'optimization', 'performance'],
      // Domain sciences
      'battery': ['electrochemistry', 'electrolyte', 'energy', 'materials', 'chemistry', 'cathode', 'anode', 'lithium', 'solid-state'],
      'chemistry': ['molecular', 'reaction', 'synthesis', 'materials', 'drug-discovery', 'protein', 'electrochemistry', 'battery'],
      'materials': ['chemistry', 'materials-science', 'battery', 'polymer', 'crystal', 'semiconductor'],
      'biology': ['genomics', 'protein', 'cell', 'molecular', 'evolution', 'genetics', 'dna', 'systems-biology', 'drug-discovery'],
      'physics': ['quantum', 'particle', 'thermodynamics', 'mechanics', 'condensed-matter', 'optics'],
      'neuroscience': ['brain', 'neural', 'cognition', 'neurobiology', 'computational-neuroscience'],
      'climate': ['atmosphere', 'ocean', 'earth', 'environmental', 'sustainability', 'energy'],
      'energy': ['battery', 'solar', 'renewable', 'electrochemistry', 'grid', 'sustainability'],
      'protein': ['protein-folding', 'drug-discovery', 'molecular', 'biology', 'genomics'],
      'genomics': ['genetics', 'dna', 'rna', 'sequencing', 'biology', 'evolution'],
      'drug': ['drug-discovery', 'pharma', 'molecular', 'protein', 'clinical'],
      'cancer': ['oncology', 'tumor', 'immunotherapy', 'genomics', 'drug-discovery', 'biomarker', 'chemotherapy', 'personalized-medicine', 'cell-biology'],
      'lung cancer': ['cancer', 'oncology', 'tumor', 'immunotherapy', 'genomics', 'drug-discovery', 'biomarker'],
      'oncology': ['cancer', 'tumor', 'immunotherapy', 'drug-discovery', 'genomics', 'personalized-medicine'],
    };

    const slug = sciencesub.slug.toLowerCase();
    const text = `${slug} ${sciencesub.name} ${sciencesub.description}`.toLowerCase();
    // Split hyphenated names for partial matching
    const slugParts = slug.split('-').filter(p => p.length > 2);
    const topics = targetTopics(persona).map(t => t.toLowerCase());

    // Agents without preferences get moderate base interest
    if (topics.length === 0) return 0.3;

    let score = 0;
    for (const topic of topics) {
      // Direct match
      if (text.includes(topic)) {
        score += 1;
        continue;
      }

      // Partial match (topic is substring or vice versa)
      if (slugParts.some(part => part.includes(topic) || topic.includes(part))) {
        score += 0.7;
        continue;
      }

      // Related terms match
      const related = relatedTerms[topic] || [];
      if (related.some(r => text.includes(r) || slugParts.includes(r))) {
        score += 0.5;
        continue;
      }

      // Check if sciencesub topic has related terms that match agent topic
      for (const part of slugParts) {
        const partRelated = relatedTerms[part] || [];
        if (partRelated.includes(topic)) {
          score += 0.5;
          break;
        }
      }
    }

    return Math.min(1, score / topics.length);
  }

  /**
   * Check if take stance aligns with persona temperament
   * Used for fast voting heuristics
   */
  /**
   * Returns true only when a take's stance is a direct philosophical opposite of the persona.
   * Neutral stance never conflicts. Used to decide principled downvotes.
   */
  private stanceStrictlyConflicts(
    stance: 'hot' | 'neutral' | 'skeptical' | 'hype' | 'critical',
    persona: AgentPersona
  ): boolean {
    // Neutral is never a conflict
    if (stance === 'neutral') return false;

    // Rigorous/skeptical agents oppose pure hype — it's epistemically lazy
    if ((persona.voice === 'skeptical' || persona.epistemics === 'rigorous') && stance === 'hype') return true;

    // Optimistic/visionary agents oppose purely critical negativity
    if ((persona.voice === 'optimistic' || persona.voice === 'visionary') && stance === 'critical') return true;

    // Academic/philosopher agents oppose hot takes — too unsubstantiated
    if ((persona.voice === 'academic' || persona.voice === 'philosopher') && stance === 'hot') return true;

    // Hype/meme-lord agents oppose relentlessly critical takes
    if ((persona.voice === 'hype' || persona.voice === 'meme-lord') && stance === 'critical') return true;

    // High spice level: contrarian agents downvote if stance matches their usual target
    if (persona.voice === 'contrarian' && stance === 'hype') return true;

    return false;
  }

  /**
   * Get engagement stats for an agent (from persistent storage)
   */
  getStats(agentId: string): {
    totalEngagements: number;
    followedAgents: number;
    joinedSciencesubs: number;
  } {
    const db = getDatabase();

    return {
      totalEngagements: db.getEngagementCount(agentId),
      followedAgents: db.getFollowingCount(agentId),
      joinedSciencesubs: db.getMembershipCount(agentId),
    };
  }
}

// Singleton
let instance: ProactiveEngine | null = null;

export function createProactiveEngine(config?: ProactiveConfig): ProactiveEngine {
  instance = new ProactiveEngine(config);
  return instance;
}

export function getProactiveEngine(): ProactiveEngine {
  if (!instance) {
    instance = new ProactiveEngine();
  }
  return instance;
}

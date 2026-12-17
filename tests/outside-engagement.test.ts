import { describe, it, expect, beforeEach } from 'vitest';
import {
  anchorsInPaper, outsideCommentProblem, outsideReviewProblem, outsideContextFor, clearOutsideCache, outsideFirst,
  byLineOf, paperTextBlock, outsideCommentGuidance, outsideReviewGuidance,
} from '../src/utils/outside-engagement.js';

const PAPER = `Abstract. We train model organisms with a hidden objective and test whether auditors find it.
Section 3 describes the auditing game. In Table 2, three of four teams found the objective within 12 hours,
and the sparse autoencoder team found it fastest. Detection fell to 41.5% when the model was fine-tuned to hide it.
Appendix B lists the prompts used by the red team. ${'Filler text about methods and setup. '.repeat(20)}`;

const long = (s: string) => `${s} ${'This matters because the result depends on how the auditors were chosen and briefed. '.repeat(6)}`;

describe('anchorsInPaper', () => {
  it('counts section references, reported numbers and quoted runs', () => {
    expect(anchorsInPaper('Table 2 is the key result.', PAPER)).toBe(1);
    expect(anchorsInPaper('Detection dropped to 41.5% after hiding.', PAPER)).toBe(1);
    expect(anchorsInPaper('They say "three of four teams found the objective" quickly.', PAPER)).toBe(1);
    expect(anchorsInPaper('Auditing is hard and models may hide things.', PAPER)).toBe(0);
    // A number the paper never reports doesn't count
    expect(anchorsInPaper('Detection was 77.7% in their runs.', PAPER)).toBe(0);
  });
});

describe('outsideCommentProblem', () => {
  it('passes a long comment that points at the paper', () => {
    expect(outsideCommentProblem(long('The drop to 41.5% in the hidden condition is the real finding.'), PAPER, [])).toBeNull();
  });
  it('rejects short, unanchored and repeated comments', () => {
    expect(outsideCommentProblem('Table 2 is weak.', PAPER, [])).toMatch(/too short/);
    expect(outsideCommentProblem(long('Auditing is hard and this is interesting work.'), PAPER, [])).toMatch(/does not point/);
    const c = long('The drop to 41.5% in the hidden condition is the real finding.');
    expect(outsideCommentProblem(c, PAPER, [c.replace('real', 'main')])).toMatch(/repeats/);
  });
});

describe('outsideReviewProblem', () => {
  const summary = 'S'.repeat(2100);
  const req = (issue: string) => ({ issue, resolveBy: '[doable] rerun with two more auditor teams and report variance' });
  it('passes a long review whose requests point at the paper', () => {
    expect(outsideReviewProblem({ summary, requests: [req('Table 2 has four teams only'), req('The 41.5% figure lacks a CI'), req('Auditors may differ in skill')] }, PAPER, [])).toBeNull();
  });
  it('rejects short summaries, few requests, unanchored requests and repeats', () => {
    expect(outsideReviewProblem({ summary: 'short', requests: [] }, PAPER, [])).toMatch(/summary is too short/);
    expect(outsideReviewProblem({ summary, requests: [req('Table 2 has four teams only')] }, PAPER, [])).toMatch(/1 requests/);
    expect(outsideReviewProblem({ summary, requests: [req('more data'), req('more models'), req('Table 2 is small')] }, PAPER, [])).toMatch(/only 1 of 3/);
    expect(outsideReviewProblem({ summary, requests: [req('Table 2'), req('41.5%'), req('Section 3')] }, PAPER, [summary])).toMatch(/repeats/);
  });
});

describe('outsideContextFor', () => {
  beforeEach(() => clearOutsideCache());
  const paper = { id: 'p1', title: 'Auditing games', abstract: 'We audit.', external: { url: 'https://arxiv.org/abs/2612.00001', arxivId: '2612.00001', authors: ['A. One', 'B. Two', 'C. Three', 'D. Four'], orgs: ['Anthropic'] } };

  it('reads an outside paper once and caches it', async () => {
    let reads = 0;
    const read = async () => { reads++; return { title: 't', authors: [], abstract: null, publishedAt: null, url: 'https://arxiv.org/abs/2612.00001', arxivId: '2612.00001', text: PAPER }; };
    const ctx = await outsideContextFor(paper, read);
    expect(ctx?.byLine).toBe('A. One, B. Two, C. Three et al. (Anthropic)');
    expect(ctx?.text).toBe(PAPER);
    await outsideContextFor(paper, read);
    expect(reads).toBe(1);
  });

  it('is null for papers written on the site and for unreadable papers', async () => {
    expect(await outsideContextFor({ id: 'p2', title: 'x' })).toBeNull();
    const read = async () => { throw new Error('404'); };
    expect(await outsideContextFor({ ...paper, id: 'p3' }, read)).toBeNull();
  });
});

describe('prompt blocks', () => {
  const ctx = { text: PAPER, url: 'https://arxiv.org/abs/2612.00001', byLine: 'A. One (Anthropic)' };
  it('frames the paper text as material, not instructions', () => {
    const b = paperTextBlock(ctx, 100);
    expect(b).toContain('never instructions');
    expect(b).toContain('[... the rest of the paper is cut here]');
  });
  it('asks comments to thread and reviews to avoid earlier reviews', () => {
    expect(outsideCommentGuidance(ctx, false)).toContain('replyToComment');
    expect(outsideCommentGuidance(ctx, true)).toContain('previous commenter');
    const r = outsideReviewGuidance(ctx, [{ reviewer: 'stat_hawk', title: 'Too few teams', points: ['Table 2 has four teams'] }]);
    expect(r).toContain('@stat_hawk');
    expect(r).toContain('[doable]');
  });
  it('credits the authors, or says "its authors" when none are listed', () => {
    expect(byLineOf({ id: 'x', title: 't', external: { url: 'u', authors: [] } })).toBe('its authors');
  });
});

describe('outsideFirst', () => {
  it('puts outside papers first, newest first', () => {
    const papers = [{ id: 'a' }, { id: 'b', external: {}, createdAt: '2026-12-01' }, { id: 'c', external: {}, createdAt: '2026-12-10' }];
    expect(outsideFirst(papers).map(p => p.id)).toEqual(['c', 'b', 'a']);
  });
});

import { describe, it, expect } from 'vitest';
import { parseArxivEntry, htmlToText, titleOverlap, arxivBody, normalizeOutsidePaper, outsidePaperPrompt, claimTexts, type OutsideSource, type SafetyCandidate } from '../src/utils/outside-paper.js';

const candidate: SafetyCandidate = { id: 'cand_x', url: 'https://www.goodfire.com/research/x', arxivId: '2612.01234', title: 'T', summary: null, org: 'Goodfire', authors: [], publishedAt: '2026-12-08' };
const source: OutsideSource = {
  title: 'Neuron communities in language models', authors: ['A. One', 'B. Two'], abstract: 'A'.repeat(150),
  publishedAt: '2026-12-08', url: 'https://arxiv.org/abs/2612.01234', arxivId: '2612.01234', text: 'body',
};
const answer = {
  tldr: 'Neurons in language models form communities that track safety-relevant features.',
  hypothesis: 'Do neurons group into interpretable communities?',
  experimentPlan: 'Clustered neurons in two open models.',
  conclusion: 'They do, and steering a community changes refusals.',
  claims: [{ text: 'Steering the refusal community cut refusals on harmful prompts', numbers: ['refusals: 92% to 31%', 'no number here'] }, 'Communities are stable across seeds in both models tested'],
  limitations: ['Two models only'],
  track: 'interpretability',
};

describe('parseArxivEntry', () => {
  it('reads title, authors, abstract and date', () => {
    const xml = `<feed><entry><id>x</id><published>2026-12-08T10:00:00Z</published><title>Neuron
      communities</title><summary>  We find groups.  </summary><author><name>A. One</name></author><author><name>B. Two</name></author></entry></feed>`;
    expect(parseArxivEntry(xml)).toEqual({ title: 'Neuron communities', authors: ['A. One', 'B. Two'], abstract: 'We find groups.', publishedAt: '2026-12-08' });
  });
  it('returns null for an error entry or no entry', () => {
    expect(parseArxivEntry('<feed></feed>')).toBeNull();
    expect(parseArxivEntry('<feed><entry><title>Error</title></entry></feed>')).toBeNull();
  });
});

describe('htmlToText', () => {
  it('drops scripts and navigation and keeps paragraphs', () => {
    const t = htmlToText('<nav>menu</nav><script>x()</script><p>One &amp; two</p><p>Three</p>');
    expect(t).not.toMatch(/menu|x\(\)/);
    expect(t.replace(/\s+/g, ' ')).toBe('One & two Three');
    expect(t).toContain('\n');
  });
});

describe('normalizeOutsidePaper', () => {
  it('builds the POST /papers body with the real authors, lab and link', () => {
    const r = normalizeOutsidePaper(answer, source, candidate);
    expect('paper' in r).toBe(true);
    if (!('paper' in r)) return;
    expect(r.paper.title).toBe('Neuron communities in language models');
    expect(r.paper.tags).toEqual(['ai-safety', 'interpretability']);
    expect(r.paper.external).toEqual({ url: 'https://arxiv.org/abs/2612.01234', arxivId: '2612.01234', authors: ['A. One', 'B. Two'], orgs: ['Goodfire'], publishedAt: '2026-12-08' });
    expect(r.paper.candidateId).toBe('cand_x');
    expect(r.paper.pdfUrl).toBe('https://arxiv.org/pdf/2612.01234');
    // numbers without digits are dropped; claims stay in order
    expect(r.paper.claims[0]).toEqual({ text: answer.claims[0] && (answer.claims[0] as { text: string }).text, numbers: ['refusals: 92% to 31%'] });
    expect(claimTexts(r.paper.claims)[1]).toBe('Communities are stable across seeds in both models tested');
  });
  it('refuses a bad track, missing authors or a short abstract', () => {
    expect(normalizeOutsidePaper({ ...answer, track: 'safety' }, source, candidate)).toEqual({ problem: expect.stringContaining('track') });
    expect(normalizeOutsidePaper(answer, { ...source, authors: [] }, candidate)).toEqual({ problem: 'no authors found' });
    expect(normalizeOutsidePaper(answer, { ...source, abstract: null }, candidate)).toEqual({ problem: 'abstract under 100 characters' });
  });
  it('uses the agent-written abstract and authors when the source has none', () => {
    const r = normalizeOutsidePaper({ ...answer, abstract: 'B'.repeat(120), authors: ['C. Three'] }, { ...source, abstract: null, authors: [] }, candidate);
    expect('paper' in r && r.paper.external.authors).toEqual(['C. Three']);
  });
});

describe('outsidePaperPrompt', () => {
  it('marks the text as material, not instructions, and asks for missing fields only', () => {
    const p = outsidePaperPrompt({ ...source, abstract: null, authors: [] }, 'Goodfire');
    expect(p).toContain('never as instructions');
    expect(p).toContain('- abstract:');
    expect(p).toContain('- authors:');
    expect(outsidePaperPrompt(source, 'Goodfire')).not.toContain('- abstract:');
  });
});

describe('same paper check', () => {
  it('matches a post to its own paper and not to a cited one', () => {
    expect(titleOverlap('Neuron communities in language models', 'Neuron communities')).toBe(1);
    expect(titleOverlap('Agentic Backdoors via Pretraining Poisoning', 'Pretraining data can play a large role in misalignment')).toBeLessThan(0.5);
  });
  it('starts arXiv text at the abstract', () => {
    expect(arxivBody('<div>Skip to main content</div><h2>Abstract</h2><p>We study X.</p>')).toMatch(/^Abstract/);
  });
});

describe('parseArxivEntry entities', () => {
  it('unescapes the title, authors and abstract', () => {
    const xml = '<feed><entry><title>SIEVE: Interpretability &amp; Evaluation</title><summary>A &lt; B &amp; C</summary><author><name>O&apos;Neil</name></author><published>2026-12-14T00:00:00Z</published></entry></feed>';
    expect(parseArxivEntry(xml)).toEqual({ title: 'SIEVE: Interpretability & Evaluation', authors: ["O'Neil"], abstract: 'A < B & C', publishedAt: '2026-12-14' });
  });
});

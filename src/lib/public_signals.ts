import type { MonidTraceStep } from './types';

export interface PublicRawSignal {
  source: 'hackernews' | 'github';
  author: string;
  title: string;
  snippet: string;
  url: string;
}

/**
 * Fetches live Show HN / Ask HN / story signals from Hacker News Algolia API ($0.00, no key required).
 */
export async function scanHackerNews(keywords: string[]): Promise<{
  signals: PublicRawSignal[];
  trace: MonidTraceStep;
}> {
  const query = keywords.slice(0, 2).join(' ') || 'ai sandbox';
  const now = new Date().toISOString();
  try {
    const url = `https://hn.algolia.com/api/v1/search_by_date?query=${encodeURIComponent(query)}&tags=(story,ask_hn,show_hn)&hitsPerPage=3`;
    const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error(`HN HTTP ${res.status}`);
    const data = (await res.json()) as {
      hits?: Array<{ objectID?: string; author?: string; title?: string; story_text?: string; url?: string }>;
    };
    const hits = data.hits ?? [];
    const signals: PublicRawSignal[] = hits.map((h) => ({
      source: 'hackernews',
      author: h.author || 'hn_user',
      title: (h.title || `HN post matching ${query}`).slice(0, 120),
      snippet: (h.story_text || '').replace(/<[^>]+>/g, '').slice(0, 240),
      url: h.url || `https://news.ycombinator.com/item?id=${h.objectID ?? ''}`,
    }));
    return {
      signals,
      trace: {
        step: 'run',
        channel: 'hackernews',
        skill: 'buyer-signals',
        provider: 'hn-algolia-public',
        endpoint: '/api/v1/search_by_date',
        costUsd: 0,
        summary: `Fetched ${signals.length} live HN thread(s) for "${query}" ($0.00)`,
        timestamp: now,
      },
    };
  } catch (err) {
    return {
      signals: [],
      trace: {
        step: 'run',
        channel: 'hackernews',
        skill: 'buyer-signals',
        provider: 'hn-algolia-public',
        costUsd: 0,
        summary: `HN lookup skipped: ${err instanceof Error ? err.message : String(err)}`,
        timestamp: now,
      },
    };
  }
}

/**
 * Fetches active builders/repos from GitHub Search API ($0.00, no key required for low volume).
 */
export async function scanGitHubRepos(keywords: string[]): Promise<{
  signals: PublicRawSignal[];
  trace: MonidTraceStep;
}> {
  const query = keywords[0] || 'ai sandbox';
  const now = new Date().toISOString();
  try {
    const url = `https://api.github.com/search/repositories?q=${encodeURIComponent(query)}&sort=updated&per_page=3`;
    const res = await fetch(url, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'steroidgtm' },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new Error(`GitHub HTTP ${res.status}`);
    const data = (await res.json()) as {
      items?: Array<{
        full_name?: string;
        html_url?: string;
        description?: string;
        stargazers_count?: number;
        owner?: { login?: string };
      }>;
    };
    const items = data.items ?? [];
    const signals: PublicRawSignal[] = items.map((r) => ({
      source: 'github',
      author: r.owner?.login || 'gh_builder',
      title: `${r.full_name ?? 'repo'} (${r.stargazers_count ?? 0}★)`,
      snippet: (r.description || '').slice(0, 240),
      url: r.html_url || 'https://github.com',
    }));
    return {
      signals,
      trace: {
        step: 'run',
        channel: 'github',
        skill: 'buyer-signals',
        provider: 'github-rest-public',
        endpoint: '/search/repositories',
        costUsd: 0,
        summary: `Fetched ${signals.length} active GitHub repo(s) for "${query}" ($0.00)`,
        timestamp: now,
      },
    };
  } catch (err) {
    return {
      signals: [],
      trace: {
        step: 'run',
        channel: 'github',
        skill: 'buyer-signals',
        provider: 'github-rest-public',
        costUsd: 0,
        summary: `GitHub lookup skipped: ${err instanceof Error ? err.message : String(err)}`,
        timestamp: now,
      },
    };
  }
}

/**
 * Waterfall Tier 1 ($0.00): Resolves real name, company & blog from GitHub user API before paid LinkedIn.
 */
export async function lookupGitHubUser(handle: string): Promise<{
  login?: string;
  type?: string;
  name?: string;
  company?: string;
  blog?: string;
  bio?: string;
  twitterUsername?: string;
} | null> {
  try {
    const clean = handle.replace(/^@/, '');
    const res = await fetch(`https://api.github.com/users/${encodeURIComponent(clean)}`, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'steroidgtm' },
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) return null;
    const u = (await res.json()) as {
      login?: string;
      type?: string;
      name?: string;
      company?: string;
      blog?: string;
      bio?: string;
      twitter_username?: string;
    };
    return {
      login: u.login || undefined,
      type: u.type || undefined,
      name: u.name || undefined,
      company: u.company || undefined,
      blog: u.blog || undefined,
      bio: u.bio || undefined,
      twitterUsername: u.twitter_username || undefined,
    };
  } catch {
    return null;
  }
}

/**
 * Sandbox Radar technique ($0.00): Resolves top human contributors & latest release for a GitHub repo.
 */
export async function lookupGitHubRepoDetails(fullName: string): Promise<{
  topContributor?: string;
  latestRelease?: string;
} | null> {
  try {
    const [contribRes, relRes] = await Promise.all([
      fetch(`https://api.github.com/repos/${fullName}/contributors?per_page=2`, {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'steroidgtm' },
        signal: AbortSignal.timeout(4000),
      }),
      fetch(`https://api.github.com/repos/${fullName}/releases/latest`, {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'steroidgtm' },
        signal: AbortSignal.timeout(4000),
      }),
    ]);
    const contribs = contribRes.ok
      ? ((await contribRes.json()) as Array<{ login?: string }>)
      : [];
    const rel = relRes.ok ? ((await relRes.json()) as { tag_name?: string }) : null;
    return {
      topContributor: contribs[0]?.login,
      latestRelease: rel?.tag_name,
    };
  } catch {
    return null;
  }
}

/**
 * Sandbox Radar technique ($0.00): Extracts founder LinkedIn links & hiring status from a YC company page.
 */
export async function lookupYCCompany(slugOrName: string): Promise<{
  company: string;
  linkedinUrls: string[];
  isHiring: boolean;
} | null> {
  try {
    const slug = slugOrName.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-|-$/g, '');
    if (!slug) return null;
    const res = await fetch(`https://www.ycombinator.com/companies/${encodeURIComponent(slug)}`, {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return null;
    const html = await res.text();
    const liMatches = html.match(/https:\/\/(?:www\.)?linkedin\.com\/in\/[a-zA-Z0-9_-]+/g) ?? [];
    const uniqueLi = [...new Set(liMatches)].slice(0, 3);
    const isHiring = /isHiring["']?\s*:\s*true/i.test(html) || /Open Jobs/i.test(html);
    if (uniqueLi.length === 0 && !isHiring) return null;
    return { company: slug, linkedinUrls: uniqueLi, isHiring };
  } catch {
    return null;
  }
}

/**
 * Sandbox Radar technique ($0.00): Checks Discord community size & online members from an invite code/URL.
 */
export async function lookupDiscordInvite(inviteOrUrl: string): Promise<{
  guildName?: string;
  members: number;
  online: number;
} | null> {
  try {
    const m = inviteOrUrl.match(/(?:discord\.gg|discord\.com\/invite)\/([A-Za-z0-9-]+)/i);
    const code = m ? m[1] : inviteOrUrl;
    const res = await fetch(`https://discord.com/api/v9/invites/${encodeURIComponent(code)}?with_counts=true`, {
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) return null;
    const d = (await res.json()) as {
      guild?: { name?: string };
      approximate_member_count?: number;
      approximate_presence_count?: number;
    };
    return {
      guildName: d.guild?.name,
      members: d.approximate_member_count ?? 0,
      online: d.approximate_presence_count ?? 0,
    };
  } catch {
    return null;
  }
}

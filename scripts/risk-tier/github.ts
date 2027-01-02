/** Reads pull requests and sets their risk label through the GitHub REST API, with `fetch` only. */

import type { ChangedFile, PullRequestContext, Tier } from './classify.ts';

export const LABEL_PREFIX = 'risk > ';

const LABEL_COLORS: Record<Tier, string> = {
  low: '0e8a16',
  medium: 'fbca04',
  high: 'd93f0b',
  critical: 'b60205',
};

const LABEL_DESCRIPTIONS: Record<Tier, string> = {
  low: 'Set by CI from the changed files: tests, docs',
  medium: 'Set by CI from the changed files: ordinary code',
  high: 'Set by CI from the changed files: payments, permissions, data model',
  critical: 'Set by CI from the changed files: ledger, authentication, CI and review rules',
};

/** Throws on an error status, except the ones listed in `allowedStatuses`. */
type GitHubRequest = (
  method: string,
  path: string,
  body?: unknown,
  allowedStatuses?: number[],
) => Promise<{ status: number; data: any }>; // eslint-disable-line @typescript-eslint/no-explicit-any

export const makeGitHubRequest =
  (token: string): GitHubRequest =>
  async (method, path, body, allowedStatuses = []) => {
    const response = await fetch(`https://api.github.com${path}`, {
      method,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'X-GitHub-Api-Version': '2022-11-28',
        ...(body !== undefined && { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    if (!response.ok && !allowedStatuses.includes(response.status)) {
      // Error pages are not always JSON
      throw new Error(`GitHub ${method} ${path} failed with ${response.status}: ${text.slice(0, 500)}`);
    }
    return { status: response.status, data: text && response.ok ? JSON.parse(text) : null };
  };

export const fetchPullRequest = async (
  request: GitHubRequest,
  repo: string,
  number: number,
): Promise<{ files: ChangedFile[]; context: PullRequestContext; labels: string[] }> => {
  const { data: pr } = await request('GET', `/repos/${repo}/pulls/${number}`);

  const files: ChangedFile[] = [];
  // 100 files per page, and GitHub stops listing after 3000 files
  for (let page = 1; page <= 30; page++) {
    const { data } = await request('GET', `/repos/${repo}/pulls/${number}/files?per_page=100&page=${page}`);
    for (const file of data) {
      files.push({
        filename: file.filename,
        previousFilename: file.previous_filename,
        status: file.status,
        additions: file.additions,
        deletions: file.deletions,
        patch: file.patch,
      });
    }
    if (data.length < 100) {
      break;
    }
  }

  return {
    files,
    labels: pr.labels.map(label => label.name),
    context: {
      // A deleted fork has no head repository
      isFork: pr.head.repo?.full_name !== pr.base.repo.full_name,
      authorAssociation: pr.author_association,
      authorType: pr.user?.type,
      changedFiles: pr.changed_files,
    },
  };
};

/** Leaves exactly one risk label on the PR, creating it in the repository if needed. */
export const syncLabels = async (
  request: GitHubRequest,
  repo: string,
  number: number,
  currentLabels: string[],
  tier: Tier,
): Promise<void> => {
  const wanted = `${LABEL_PREFIX}${tier}`;
  for (const label of currentLabels) {
    if (label.startsWith(LABEL_PREFIX) && label !== wanted) {
      // 404 when someone removed it in the meantime
      await request('DELETE', `/repos/${repo}/issues/${number}/labels/${encodeURIComponent(label)}`, undefined, [404]);
    }
  }

  if (!currentLabels.includes(wanted)) {
    // Sets the color and description of a new label. Answers 422 when the label already exists.
    try {
      await request(
        'POST',
        `/repos/${repo}/labels`,
        { name: wanted, color: LABEL_COLORS[tier], description: LABEL_DESCRIPTIONS[tier] },
        [422],
      );
    } catch (error) {
      console.warn(`Could not create the label "${wanted}", GitHub creates it without a color: ${error}`);
    }
    await request('POST', `/repos/${repo}/issues/${number}/labels`, { labels: [wanted] });
  }
};

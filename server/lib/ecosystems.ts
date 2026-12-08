const ECOSYSTEMS_API_URL = 'https://packages.ecosyste.ms/api/v1';
const ECOSYSTEMS_REPOS_API_URL = 'https://repos.ecosyste.ms/api/v1';
const ECOSYSTEMS_COMMITS_API_URL = 'https://commits.ecosyste.ms/api/v1';
const ECOSYSTEMS_ISSUES_API_URL = 'https://issues.ecosyste.ms/api/v1';

const ECOSYSTEMS_REQUEST_TIMEOUT_MS = 20 * 1000;

/** Optional API key, sent as `Authorization: Bearer` (ecosyste.ms paid/hosted tiers) */
function getEcosystemsHeaders(): Record<string, string> {
  const token = (process.env.ECOSYSTEMS_API_KEY || process.env.ECOSYSTEMS_TOKEN)?.trim();
  return {
    'Content-Type': 'application/json',
    'User-Agent': 'opencollective-api',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
}

export type RepoMetadata = {
  full_name?: string;
  owner?: string | null;
  host?: { name?: string | null } | null;
  description: string | null;
  stargazers_count?: number;
  forks_count?: number;
  open_issues_count?: number;
  pushed_at?: string;
  created_at?: string;
  license: string | null;
  topics?: string[] | null;
  archived?: boolean;
  fork?: boolean;
  commit_stats?: { total_commits: number; total_committers: number; last_synced_commit?: string | null };
};

export type EcosystemsPackage = {
  name: string;
  ecosystem: string;
  description: string | null;
  repository_url: string | null;
  downloads: number;
  dependent_packages_count: number;
  dependent_repos_count: number;
  first_release_published_at?: string | null;
  latest_release_published_at: string | null;
  maintainers?: { login?: string | null; name?: string | null }[] | null;
  repo_metadata: RepoMetadata | null;
};

type EcosystemsCommitter = {
  name?: string | null;
  email?: string | null;
  login?: string | null;
  count?: number;
};

type EcosystemsCommitsRepository = {
  status?: string | null;
  full_name?: string;
  default_branch?: string | null;
  total_commits?: number;
  total_committers?: number;
  total_bot_commits?: number;
  total_bot_committers?: number;
  past_year_total_commits?: number;
  past_year_total_committers?: number;
  past_year_total_bot_commits?: number;
  past_year_total_bot_committers?: number;
  created_at?: string;
  updated_at?: string;
  /** URL of the commits list for the repository (`.../repositories/{owner}%2F{name}/commits`) */
  commits_url?: string | null;
  committers?: EcosystemsCommitter[];
  past_year_committers?: EcosystemsCommitter[];
};

type EcosystemsCommit = {
  sha: string;
  message?: string | null;
  author?: string | null;
  committer?: string | null;
  timestamp: string;
  merge?: boolean;
  html_url?: string | null;
};

type EcosystemsMaintainer = {
  login?: string | null;
  count?: number;
  url?: string | null;
};

type EcosystemsIssuesRepository = {
  status?: string | null;
  full_name?: string;
  created_at?: string;
  updated_at?: string;
  issues_count?: number;
  pull_requests_count?: number;
  issues_closed_count?: number;
  pull_requests_closed_count?: number;
  issue_authors_count?: number;
  pull_request_authors_count?: number;
  issue_authors?: Record<string, number>;
  pull_request_authors?: Record<string, number>;
  issue_author_associations_count?: Record<string, number>;
  pull_request_author_associations_count?: Record<string, number>;
  maintainers?: EcosystemsMaintainer[];
  active_maintainers?: EcosystemsMaintainer[];
  past_year_issue_authors_count?: number;
  past_year_pull_request_authors_count?: number;
};

type EcosystemsOwner = {
  login?: string;
  kind?: string;
  name?: string | null;
  description?: string | null;
  company?: string | null;
  location?: string | null;
  website?: string | null;
  repositories_count?: number;
  total_stars?: number;
  followers?: number;
  created_at?: string;
  updated_at?: string;
};

export type EcosystemsRepoSummary = {
  packages: EcosystemsPackage[];
  repository: RepoMetadata | null;
  contributors: EcosystemsCommitsRepository | null;
  issues: EcosystemsIssuesRepository | null;
  owner: EcosystemsOwner | null;
  /** Oldest commit of the default branch, from the commits API (null when unavailable) */
  firstCommit: EcosystemsCommit | null;
};

/**
 * Compact projection of an `EcosystemsRepoSummary` stored as
 * `HostApplication.customData.ecosystemsRepositoryInfo`. Mirrors `EcosystemsRepositorySnapshot` in
 * `opencollective-frontend/lib/ecosystems.ts` (keep both in sync).
 */
export type EcosystemsRepositorySnapshot = {
  fullName: string | null;
  owner: string | null;
  description: string | null;
  stars: number | null;
  forks: number | null;
  isFork: boolean | null;
  license: string | null;
  topics: string[];
  /** Owner kind as reported by ecosyste.ms (`user` for personal accounts, `organization`) */
  ownerKind: string | null;
  archived: boolean | null;
  /** Repository creation date */
  createdAt: string | null;
  /** Date of the first commit on the default branch (may differ from the repository creation date) */
  firstCommitAt: string | null;
  firstCommitSha: string | null;
  /** Date of the last commit/push activity */
  lastCommitAt: string | null;
  lastCommitSha: string | null;
  commitStats: {
    totalCommits: number;
    /** Human committers only, bot accounts are reported separately */
    totalCommitters: number;
    /** Bot committers reported by the commits API, when available */
    botCommitters?: number;
  } | null;
  /** Whether the past-year committer list was available and the applicant was checked against it */
  applicantIsContributor?: boolean;
  /** The applicant's past-year commit activity in this repository, matched by email */
  applicantContribution?: {
    login: string | null;
    name: string | null;
    email: string;
    count: number | null;
  } | null;
  packages: Array<{
    name: string;
    ecosystem: string;
    maintainers: Array<{ login: string | null; name: string | null }>;
    dependentPackagesCount: number | null;
    dependentReposCount: number | null;
    firstReleasePublishedAt: string | null;
    latestReleasePublishedAt: string | null;
  }>;
};

const stripTrailingSlashes = (value: string): string => {
  let end = value.length;
  while (end > 0 && value[end - 1] === '/') {
    end -= 1;
  }
  return value.slice(0, end);
};

const stripGitSuffix = (value: string): string => (value.endsWith('.git') ? value.slice(0, -4) : value);

export function normalizeRepoKey(url: string): string {
  const trimmed = stripTrailingSlashes(stripGitSuffix((url || '').trim()));
  try {
    const parsed = new URL(trimmed);
    const host = (parsed.host.startsWith('www.') ? parsed.host.slice(4) : parsed.host).toLowerCase();
    const pathname = stripGitSuffix(stripTrailingSlashes(parsed.pathname));
    return `${host}${pathname.toLowerCase()}`;
  } catch {
    return trimmed.toLowerCase();
  }
}

export function findRepoMetadata(packages: EcosystemsPackage[]): RepoMetadata | null {
  for (const pkg of packages) {
    if (pkg.repo_metadata && Object.keys(pkg.repo_metadata).length > 0) {
      return pkg.repo_metadata;
    }
  }
  return null;
}

async function fetchFromEcosystems<T>(apiUrl: string, path: string, params: Record<string, string>): Promise<T | null> {
  const url = new URL(path, apiUrl);
  Object.entries(params).forEach(([key, value]) => url.searchParams.set(key, value));

  const response = await fetch(url, {
    headers: getEcosystemsHeaders(),
    signal: AbortSignal.timeout(ECOSYSTEMS_REQUEST_TIMEOUT_MS),
  });
  if (response.status === 404) {
    return null;
  } else if (!response.ok) {
    throw new Error(`ecosyste.ms request failed with status ${response.status}: ${url.pathname}`);
  }

  return response.json();
}

async function fetchRepoPackages(repoUrl: string): Promise<EcosystemsPackage[]> {
  const url = new URL(`${ECOSYSTEMS_API_URL}/packages/bulk_lookup`);

  const response = await fetch(url, {
    method: 'POST',
    headers: getEcosystemsHeaders(),
    // eslint-disable-next-line camelcase -- ecosyste.ms API payload
    body: JSON.stringify({ repository_urls: [repoUrl] }),
    signal: AbortSignal.timeout(ECOSYSTEMS_REQUEST_TIMEOUT_MS),
  });

  if (!response.ok) {
    throw new Error(`ecosyste.ms packages lookup failed with status ${response.status}`);
  }

  const packages = await response.json();
  return Array.isArray(packages) ? packages : [];
}

async function fetchRepositoryLookup(repoUrl: string): Promise<RepoMetadata | null> {
  return fetchFromEcosystems(ECOSYSTEMS_REPOS_API_URL, '/api/v1/repositories/lookup', { url: repoUrl });
}

async function fetchCommitsLookup(repoUrl: string): Promise<EcosystemsCommitsRepository | null> {
  return fetchFromEcosystems(ECOSYSTEMS_COMMITS_API_URL, '/api/v1/repositories/lookup', { url: repoUrl });
}

async function fetchIssuesLookup(repoUrl: string): Promise<EcosystemsIssuesRepository | null> {
  return fetchFromEcosystems(ECOSYSTEMS_ISSUES_API_URL, '/api/v1/repositories/lookup', { url: repoUrl });
}

/**
 * Fetches the oldest commit of a repository. ecosyste.ms doesn't expose the first commit on the
 * repository record, but its commits list accepts `order=asc&per_page=1`.
 */
async function fetchFirstCommit(commitsUrl: string): Promise<EcosystemsCommit | null> {
  const url = new URL(commitsUrl);
  // The URL comes from the upstream payload: only follow it on the ecosyste.ms commits host
  if (url.protocol !== 'https:' || url.hostname !== new URL(ECOSYSTEMS_COMMITS_API_URL).hostname) {
    return null;
  }

  url.searchParams.set('order', 'asc');
  url.searchParams.set('per_page', '1');

  const response = await fetch(url, {
    headers: getEcosystemsHeaders(),
    signal: AbortSignal.timeout(ECOSYSTEMS_REQUEST_TIMEOUT_MS),
  });
  // 202 means ecosyste.ms is still indexing the repository: no commit can be read yet. Throw so
  // the caller reports an incomplete summary and doesn't cache a null first commit for the TTL.
  if (response.status === 202) {
    throw new Error('ecosyste.ms is still indexing the repository');
  } else if (response.status === 404) {
    return null;
  } else if (!response.ok) {
    throw new Error(`ecosyste.ms commits request failed with status ${response.status}: ${url.pathname}`);
  }

  const commits = await response.json();
  return Array.isArray(commits) && commits.length > 0 ? commits[0] : null;
}

async function fetchOwnerLookup(hostName: string, owner: string): Promise<EcosystemsOwner | null> {
  return fetchFromEcosystems(
    ECOSYSTEMS_REPOS_API_URL,
    `/api/v1/hosts/${encodeURIComponent(hostName)}/owners/${encodeURIComponent(owner)}`,
    {},
  );
}

const ECOSYSTEMS_HOST_BY_HOSTNAME: Record<string, string> = {
  'github.com': 'GitHub',
  'gitlab.com': 'GitLab',
  'bitbucket.org': 'Bitbucket',
  'codeberg.org': 'Codeberg',
  'gitea.com': 'Gitea',
};

function hostAndOwnerFromUrl(url: string): { hostName: string; owner: string } | null {
  try {
    const parsed = new URL((url || '').trim());
    const hostName = ECOSYSTEMS_HOST_BY_HOSTNAME[parsed.host.replace(/^www\./, '').toLowerCase()];
    const owner = parsed.pathname.split('/').filter(Boolean)[0];
    return hostName && owner ? { hostName, owner } : null;
  } catch {
    return null;
  }
}

export async function fetchRepoSummary(repoUrl: string): Promise<EcosystemsRepoSummary> {
  const { summary } = await fetchRepoSummaryWithStatus(repoUrl);
  return summary;
}

/**
 * Same as `fetchRepoSummary`, but also reports whether every secondary lookup succeeded.
 * Callers that cache the result (e.g. the repository info controller) must not persist a
 * partial summary: a transient upstream failure would otherwise be served for the cache TTL.
 */
export async function fetchRepoSummaryWithStatus(
  repoUrl: string,
): Promise<{ summary: EcosystemsRepoSummary; isComplete: boolean }> {
  let isComplete = true;
  const tolerateFailure = <T>(promise: Promise<T>): Promise<T | null> =>
    promise.catch(() => {
      isComplete = false;
      return null;
    });

  const [packages, contributors, issues] = await Promise.all([
    fetchRepoPackages(repoUrl),
    // Secondary lookups should not fail the whole summary
    tolerateFailure(fetchCommitsLookup(repoUrl)),
    tolerateFailure(fetchIssuesLookup(repoUrl)),
  ]);

  // Same resolution order as the POC: prefer the metadata attached to a package, fall back to the repos lookup
  const repository = findRepoMetadata(packages) || (await fetchRepositoryLookup(repoUrl));

  const fromUrl = hostAndOwnerFromUrl(repoUrl);
  const hostName = repository?.host?.name || fromUrl?.hostName;
  const ownerLogin = repository?.owner || fromUrl?.owner;
  const [owner, firstCommit] = await Promise.all([
    hostName && ownerLogin ? tolerateFailure(fetchOwnerLookup(hostName, ownerLogin)) : null,
    contributors?.commits_url ? tolerateFailure(fetchFirstCommit(contributors.commits_url)) : null,
  ]);

  return { summary: { packages, repository, contributors, issues, owner, firstCommit }, isComplete };
}

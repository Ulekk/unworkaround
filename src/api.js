export class ApiError extends Error {}

/** Small read-only client for GitHub and the npm registry. Responses are cached for one run. */
export function createApi({ token, fetch = globalThis.fetch } = {}) {
  const cache = new Map();
  let rateLimited = null;

  function cached(url, load) {
    if (!cache.has(url)) cache.set(url, load());
    return cache.get(url);
  }

  async function request(url, headers, body) {
    let response;
    try {
      response = await fetch(url, {
        headers,
        signal: AbortSignal.timeout(30_000),
        ...(body && { method: 'POST', body: JSON.stringify(body) }),
      });
    } catch (error) {
      throw new ApiError(`Cannot reach ${new URL(url).host}: ${error.message}`);
    }
    if (response.ok) return response;
    if ([404, 410, 422].includes(response.status)) return null;
    if (response.status === 401) throw new ApiError('GitHub rejected GITHUB_TOKEN.');
    if (response.status === 429 || response.headers.get('x-ratelimit-remaining') === '0') {
      rateLimited = new ApiError(
        token ? 'Rate limit reached. Try again later.' : 'GitHub rate limit reached. Set GITHUB_TOKEN to raise it.',
      );
      throw rateLimited;
    }
    throw new ApiError(`${new URL(url).host} answered with HTTP ${response.status}.`);
  }

  function githubRequest(url, body) {
    if (rateLimited) throw rateLimited;
    const headers = {
      accept: 'application/vnd.github+json',
      'user-agent': 'unworkaround',
      ...(token && { authorization: `Bearer ${token}` }),
    };
    return request(url, headers, body);
  }

  return {
    /** Returns null when the resource does not exist. */
    github(path) {
      const url = `https://api.github.com${path}`;
      return cached(url, async () => (await githubRequest(url))?.json() ?? null);
    },

    githubPages(path) {
      const first = `https://api.github.com${path}`;
      return cached(`pages:${first}`, async () => {
        const items = [];
        let url = first;
        while (url) {
          const response = await githubRequest(url);
          if (!response) break;
          items.push(...(await response.json()));
          url = response.headers.get('link')?.match(/<([^>]+)>;\s*rel="next"/)?.[1];
        }
        return items;
      });
    },

    /** GitHub allows GraphQL only with a token. Returns null without one, or when the query fails. */
    graphql(query, variables) {
      if (!token) return null;
      return cached(`graphql:${JSON.stringify([query, variables])}`, async () => {
        const response = await githubRequest('https://api.github.com/graphql', { query, variables });
        const result = await response?.json();
        if (result?.errors?.some((error) => error.type === 'RATE_LIMITED')) {
          rateLimited = new ApiError('Rate limit reached. Try again later.');
          throw rateLimited;
        }
        return result?.errors ? null : (result?.data ?? null);
      });
    },

    npm(name) {
      const url = `https://registry.npmjs.org/${name.replace('/', '%2f')}`;
      return cached(url, async () => (await request(url, {}))?.json() ?? null);
    },
  };
}

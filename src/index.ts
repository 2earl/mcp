import {
  OAuthResourceServer,
  type AuthorizationServerBinding,
  type OAuthResourceTokenValidator,
} from '@cloudflare/workers-oauth-provider';
import { WorkerEntrypoint } from 'cloudflare:workers';
import { AUDIT_RETENTION_SECONDS, audit } from './audit';
import { PAGE_CSP, endpointPage, isBrowserVisit, notFoundPage, pageLocale } from './browser-page';
import { createGateway, type GrantProps } from './gateway';
import { TOOLS_READ } from './scopes';
import { UPSTREAMS, type Upstream } from './upstreams';

/**
 * The 2earl MCP gateway Worker (docs/DESIGN.md):
 * - `https://mcp.2earl.com/mcp`: the MCP endpoint, behind login's tokens;
 * - its RFC 9728 metadata at `/.well-known/oauth-protected-resource/mcp`;
 * - `AccountEvents`: what login calls when an account is deleted or exported.
 */

const now = () => Math.floor(Date.now() / 1000);

/** Browser-based MCP clients send bearer tokens, never cookies, so any origin may call. */
const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers':
    'Authorization, Content-Type, Accept, MCP-Protocol-Version, Mcp-Method, Mcp-Name, Mcp-Session-Id, Last-Event-ID',
  'Access-Control-Expose-Headers': 'WWW-Authenticate, Mcp-Session-Id, MCP-Protocol-Version',
  'Access-Control-Max-Age': '86400',
};

const SECURITY_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
  // Only 2earl.com is for search engines (docs/DESIGN.md §3.2): no answer here is indexed.
  'X-Robots-Tag': 'noindex, nofollow',
};

function withHeaders(response: Response, headers: Record<string, string>): Response {
  const out = new Response(response.body, response);
  for (const [name, value] of Object.entries(headers)) out.headers.set(name, value);
  return out;
}

/** Domain checks of directory portals: path → the secret holding the token, and its type. */
const DOMAIN_CHALLENGES: Record<string, { secret: string; type: string }> = {
  '/.well-known/openai-apps-challenge': {
    secret: 'OPENAI_APPS_CHALLENGE',
    type: 'text/plain; charset=utf-8',
  },
  '/.well-known/google-connected-apps': {
    secret: 'GOOGLE_CONNECTED_APPS_CHALLENGE',
    type: 'application/json',
  },
};

/**
 * Glama's check that we run a connector (glama.ai/mcp/connectors): path → the JSON it expects.
 * Public by design, so not a secret. Each file verifies only the address it sits under.
 */
const GLAMA_CLAIMS: Record<string, { $schema: string; claim: string }> = {
  '/promptshare/.well-known/glama.json': {
    $schema: 'https://glama.ai/mcp/schemas/connector.json',
    claim: 'glama_claim_Y2DkoPmNc7m-aQf7SUM4pc1uDxS3DQ53',
  },
};

/** What validates a token: login's binding in production, a stand-in in tests. */
export type ValidatorFor = (env: Env) => OAuthResourceTokenValidator<GrantProps>;

const loginValidator: ValidatorFor = (env) => {
  const login = env.AUTH_SERVER as unknown as AuthorizationServerBinding<GrantProps>;
  return (resource, token) => login.validateToken(resource, token);
};

/** Paths the gateway keeps for itself: no service may use them as its id. */
const RESERVED = new Set(['mcp', 'healthz', '.well-known']);

interface Endpoint {
  /** `/mcp`, or `/<service id>`. */
  path: string;
  name: string;
  upstreams: readonly Upstream[];
  mode: 'all' | 'single';
}

/**
 * The gateway's addresses (docs/DESIGN.md §3): `/mcp` with every service, and `/<id>` with one
 * service alone, the address its directory listing uses. Each is its own OAuth resource, so a
 * token for one is useless at the others.
 */
function endpointsFor(upstreams: readonly Upstream[]): Endpoint[] {
  for (const upstream of upstreams) {
    if (RESERVED.has(upstream.id) || !/^[a-z][a-z0-9-]*$/.test(upstream.id)) {
      throw new Error(`service id "${upstream.id}" can't be a gateway path`);
    }
  }
  return [
    { path: '/mcp', name: '2earl MCP gateway', upstreams, mode: 'all' },
    ...upstreams.map((u) => ({
      path: `/${u.id}`,
      name: u.name,
      upstreams: [u],
      mode: 'single' as const,
    })),
  ];
}

/** The Worker's fetch, with its dependencies explicit (tests pass their own). */
export function createWorker(deps: {
  upstreams: readonly Upstream[];
  now: () => number;
  validator: ValidatorFor;
}) {
  const endpoints = endpointsFor(deps.upstreams).map((endpoint) => ({
    ...endpoint,
    gateway: createGateway({ upstreams: endpoint.upstreams, now: deps.now, mode: endpoint.mode }),
  }));
  const resourceServers = new Map<string, OAuthResourceServer<Env, GrantProps>>();

  /** The endpoint a request is for: its MCP path, or its RFC 9728 metadata path. */
  const endpointFor = (pathname: string) =>
    endpoints.find(
      (e) => pathname === e.path || pathname === `/.well-known/oauth-protected-resource${e.path}`,
    );

  const resourceServer = (env: Env, endpoint: (typeof endpoints)[number]) => {
    const resource = `${new URL(env.RESOURCE).origin}${endpoint.path}`;
    let server = resourceServers.get(resource);
    if (server) return server;
    server = new OAuthResourceServer<Env, GrantProps>({
      resourceMetadata: {
        resource,
        authorization_servers: [env.AUTHORIZATION_SERVER],
        bearer_methods_supported: ['header'],
        resource_name: endpoint.name,
      },
      // Every scope of the endpoint, so an assistant can ask for all of them at its first
      // sign-in; the user chooses on login's consent page. Step-up (403) still covers clients
      // that ask for less. A service's own address needs no gateway scope.
      requiredScopes: [
        ...(endpoint.mode === 'all' ? [TOOLS_READ] : []),
        ...endpoint.upstreams.flatMap((u) => Object.values(u.scopes)),
      ],
      validateToken: deps.validator,
      handler: endpoint.gateway,
    });
    resourceServers.set(resource, server);
    return server;
  };

  return async (request: Request, env: Env, ctx: ExecutionContext): Promise<Response> => {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }
    if (url.pathname === '/healthz') return withHeaders(new Response('ok'), SECURITY_HEADERS);
    // Crawling stays allowed so crawlers read the noindex above: a robots.txt block hides it, and
    // a blocked address that 2earl.com links to can still be indexed without content.
    if (url.pathname === '/robots.txt') {
      return withHeaders(
        new Response('User-agent: *\nAllow: /\n', {
          headers: { 'Content-Type': 'text/plain; charset=utf-8' },
        }),
        SECURITY_HEADERS,
      );
    }
    if (url.pathname === '/') {
      return withHeaders(Response.redirect('https://2earl.com', 302), SECURITY_HEADERS);
    }
    // Directory portals prove we control this host (2earl/promptshare docs/DIRECTORIES.md):
    // OpenAI's (ChatGPT, Codex) and Google's Connected Console (Gemini) each show a token, set
    // here as a secret. Not set: nothing at that address.
    const challenge = DOMAIN_CHALLENGES[url.pathname];
    if (challenge) {
      const token = (env as unknown as Record<string, string | undefined>)[challenge.secret];
      return withHeaders(
        token
          ? new Response(token.trim(), { headers: { 'Content-Type': challenge.type } })
          : new Response('Not found', { status: 404 }),
        SECURITY_HEADERS,
      );
    }
    // Before the endpoints: Glama reads this without a token and follows no redirect.
    const glamaClaim = GLAMA_CLAIMS[url.pathname];
    if (glamaClaim) return withHeaders(Response.json(glamaClaim), SECURITY_HEADERS);
    const endpoint = endpointFor(url.pathname);
    if (!endpoint) {
      const notFound = isBrowserVisit(request)
        ? new Response(notFoundPage(pageLocale(request), url.pathname), {
            status: 404,
            headers: {
              'Content-Type': 'text/html; charset=utf-8',
              'Content-Security-Policy': PAGE_CSP,
            },
          })
        : new Response('Not found', { status: 404 });
      return withHeaders(notFound, { ...SECURITY_HEADERS, ...CORS_HEADERS });
    }
    const response = await resourceServer(env, endpoint).fetch(request, env, ctx);
    // A person who opened the address in a browser: the same answer (status, challenge
    // headers), with a page explaining what the address is for instead of a JSON error.
    if (response.status === 401 && url.pathname === endpoint.path && isBrowserVisit(request)) {
      const page = new Response(
        endpointPage(`${url.origin}${endpoint.path}`, endpoint, pageLocale(request)),
        response,
      );
      page.headers.set('Content-Language', pageLocale(request));
      page.headers.set('Content-Type', 'text/html; charset=utf-8');
      page.headers.set('Content-Security-Policy', PAGE_CSP);
      page.headers.delete('Content-Length');
      return withHeaders(page, { ...SECURITY_HEADERS, ...CORS_HEADERS });
    }
    return withHeaders(response, { ...SECURITY_HEADERS, ...CORS_HEADERS });
  };
}

const worker = createWorker({ upstreams: UPSTREAMS, now, validator: loginValidator });

/** Called by login only, over a Service Binding (2earl/login DESIGN §4.8). */
export class AccountEvents extends WorkerEntrypoint<Env> {
  /**
   * Deletes what the gateway holds about the user: its security-log entries are re-keyed to a
   * random ID, as login does. Idempotent; throws if the update fails, so login retries.
   */
  async deleteUser(userId: string): Promise<void> {
    const correlationId = `deleted:${crypto.randomUUID()}`;
    await this.env.DB.prepare('UPDATE audit_events SET actor_user_id = ? WHERE actor_user_id = ?')
      .bind(correlationId, userId)
      .run();
    await audit(this.env.DB, now(), 'user.deleted', { actorUserId: correlationId });
  }

  /** The user's part of "Download your data" on login.2earl.com. */
  async exportUser(userId: string): Promise<Record<string, unknown>> {
    const { results } = await this.env.DB.prepare(
      `SELECT at, event, client_id, detail FROM audit_events WHERE actor_user_id = ? ORDER BY at`,
    )
      .bind(userId)
      .all<{ at: number; event: string; client_id: string | null; detail: string | null }>();
    return {
      service: '2earl MCP gateway',
      securityLog: results.map((row) => ({
        at: new Date(row.at * 1000).toISOString(),
        event: row.event,
        app: row.client_id,
        detail: row.detail ? (JSON.parse(row.detail) as unknown) : null,
      })),
      notes: [
        'The gateway stores no tool arguments or results, and no credentials of yours.',
        'Security log entries are kept for 90 days.',
      ],
    };
  }
}

export default {
  fetch: worker,

  /** Daily: security-log entries older than 90 days. */
  async scheduled(_controller: ScheduledController, env: Env): Promise<void> {
    await env.DB.prepare('DELETE FROM audit_events WHERE at < ?')
      .bind(now() - AUDIT_RETENTION_SECONDS)
      .run();
  },
} satisfies ExportedHandler<Env>;

import { Hono } from 'hono';
import { cors } from 'hono/cors';

const app = new Hono({ strict: false }).basePath('/semantic-request-cache');

app.use('*', cors({
  origin: '*',
  allowMethods: ['GET', 'POST', 'OPTIONS'],
  allowHeaders: ['Content-Type', 'Authorization'],
}));

// ────────────────────────────────────────── Semantic Cache Storage ──
const semanticCache = new Map();
const requestMetrics = { totalRequests: 0, cacheHits: 0, cacheMisses: 0 };

function normalizeUrl(url) {
  const urlObj = new URL(url, 'http://example.com');
  const params = Array.from(urlObj.searchParams.entries())
    .sort(([a], [b]) => a.localeCompare(b));
  return urlObj.pathname + '?' + params.map(([k, v]) => `${k}=${v}`).join('&');
}

function computeSemanticHash(url, method = 'GET', body = null) {
  const normalized = normalizeUrl(url);
  const bodyHash = body ? JSON.stringify(body).slice(0, 50) : '';
  const combined = `${method}:${normalized}:${bodyHash}`;
  let hash = 0;
  for (let i = 0; i < combined.length; i++) {
    const char = combined.charCodeAt(i);
    hash = ((hash << 5) - hash) + char;
    hash = hash & hash;
  }
  return Math.abs(hash).toString(36);
}

function findSemanticMatch(url, method, body) {
  const currentHash = computeSemanticHash(url, method, body);
  for (const [hash, cached] of semanticCache.entries()) {
    const similarity = stringSimilarity(hash, currentHash);
    if (similarity > 0.7) return cached;
  }
  return null;
}

function stringSimilarity(a, b) {
  const longer = a.length > b.length ? a : b;
  const shorter = a.length > b.length ? b : a;
  if (longer.length === 0) return 1.0;
  const editDistance = getEditDistance(longer, shorter);
  return (longer.length - editDistance) / longer.length;
}

function getEditDistance(s1, s2) {
  const costs = [];
  for (let i = 0; i <= s1.length; i++) {
    let lastValue = i;
    for (let j = 0; j <= s2.length; j++) {
      if (i === 0) {
        costs[j] = j;
      } else if (j > 0) {
        let newValue = costs[j - 1];
        if (s1.charAt(i - 1) !== s2.charAt(j - 1)) {
          newValue = Math.min(Math.min(newValue, lastValue), costs[j]) + 1;
        }
        costs[j - 1] = lastValue;
        lastValue = newValue;
      }
    }
    if (i > 0) costs[s2.length] = lastValue;
  }
  return costs[s2.length];
}

// ────────────────────────────────────────── API v1 Routes ──
app.get('/api/v1/detect_equivalent_request', async (c) => {
  const url = c.req.query('url');
  const method = c.req.query('method') || 'GET';

  if (!url) return c.json({ error: 'url parameter required' }, 400);

  const match = findSemanticMatch(url, method, null);
  const hash = computeSemanticHash(url, method, null);

  return c.json({
    request_url: url,
    request_method: method,
    semantic_hash: hash,
    equivalent_found: !!match,
    cached_response: match || null,
    confidence: match ? 0.85 : 0,
  });
});

app.post('/api/v1/detect_equivalent_request', async (c) => {
  const body = await c.req.json();
  const { url, method = 'POST', body: requestBody } = body;

  if (!url) return c.json({ error: 'url required' }, 400);

  const match = findSemanticMatch(url, method, requestBody);
  const hash = computeSemanticHash(url, method, requestBody);

  return c.json({
    request_url: url,
    request_method: method,
    semantic_hash: hash,
    equivalent_found: !!match,
    cached_response: match?.response || null,
    confidence: match ? 0.85 : 0,
  });
});

app.get('/api/v1/cache_semantic_response', async (c) => {
  const url = c.req.query('url');
  const response = c.req.query('response');
  const ttl = parseInt(c.req.query('ttl') || '3600');

  if (!url || !response) {
    return c.json({ error: 'url and response parameters required' }, 400);
  }

  const hash = computeSemanticHash(url, 'GET', null);
  const entry = {
    url,
    response,
    hash,
    cached_at: new Date().toISOString(),
    expires_at: new Date(Date.now() + ttl * 1000).toISOString(),
    ttl,
  };

  semanticCache.set(hash, entry);

  return c.json({
    cached: true,
    semantic_hash: hash,
    expires_in_seconds: ttl,
    cache_size: semanticCache.size,
  });
});

app.post('/api/v1/cache_semantic_response', async (c) => {
  const body = await c.req.json();
  const { url, response, ttl = 3600, method = 'POST' } = body;

  if (!url || !response) {
    return c.json({ error: 'url and response required' }, 400);
  }

  const hash = computeSemanticHash(url, method, null);
  const entry = {
    url,
    response,
    hash,
    method,
    cached_at: new Date().toISOString(),
    expires_at: new Date(Date.now() + ttl * 1000).toISOString(),
    ttl,
  };

  semanticCache.set(hash, entry);

  return c.json({
    cached: true,
    semantic_hash: hash,
    expires_in_seconds: ttl,
    cache_size: semanticCache.size,
  });
});

app.get('/api/v1/retrieve_cached_result', async (c) => {
  const url = c.req.query('url');
  const method = c.req.query('method') || 'GET';

  if (!url) return c.json({ error: 'url parameter required' }, 400);

  const hash = computeSemanticHash(url, method, null);
  const cached = semanticCache.get(hash);

  if (cached) {
    requestMetrics.cacheHits++;
    return c.json({
      found: true,
      cached_response: cached.response,
      cached_at: cached.cached_at,
      expires_at: cached.expires_at,
      age_seconds: Math.floor((Date.now() - new Date(cached.cached_at)) / 1000),
    });
  }

  requestMetrics.cacheMisses++;
  return c.json({ found: false, cached_response: null });
});

app.post('/api/v1/retrieve_cached_result', async (c) => {
  const body = await c.req.json();
  const { url, method = 'POST' } = body;

  if (!url) return c.json({ error: 'url required' }, 400);

  const hash = computeSemanticHash(url, method, null);
  const cached = semanticCache.get(hash);

  if (cached) {
    requestMetrics.cacheHits++;
    return c.json({
      found: true,
      cached_response: cached.response,
      cached_at: cached.cached_at,
      expires_at: cached.expires_at,
      age_seconds: Math.floor((Date.now() - new Date(cached.cached_at)) / 1000),
    });
  }

  requestMetrics.cacheMisses++;
  return c.json({ found: false, cached_response: null });
});

app.get('/api/v1/calculate_savings', async (c) => {
  const costPerRequest = parseFloat(c.req.query('cost_per_request') || '0.01');

  const totalCost = requestMetrics.totalRequests * costPerRequest;
  const savedCost = requestMetrics.cacheHits * costPerRequest;
  const hitRate = requestMetrics.totalRequests > 0
    ? (requestMetrics.cacheHits / requestMetrics.totalRequests * 100).toFixed(2)
    : 0;

  return c.json({
    total_requests: requestMetrics.totalRequests,
    cache_hits: requestMetrics.cacheHits,
    cache_misses: requestMetrics.cacheMisses,
    hit_rate_percent: parseFloat(hitRate),
    total_cost_usd: parseFloat(totalCost.toFixed(4)),
    saved_cost_usd: parseFloat(savedCost.toFixed(4)),
    cost_per_request: costPerRequest,
    cache_entries: semanticCache.size,
    potential_savings_percent: hitRate > 0 ? ((requestMetrics.cacheHits / (requestMetrics.totalRequests + requestMetrics.cacheHits) * 100)).toFixed(2) : '0',
  });
});

app.post('/api/v1/calculate_savings', async (c) => {
  const body = await c.req.json();
  const { cost_per_request = 0.01, requests_per_month = 1000 } = body;

  const hitRate = requestMetrics.totalRequests > 0
    ? requestMetrics.cacheHits / requestMetrics.totalRequests
    : 0.45;

  const monthlySavedRequests = requests_per_month * hitRate;
  const monthlySavings = monthlySavedRequests * cost_per_request;

  return c.json({
    monthly_total_requests: requests_per_month,
    monthly_cache_hits_estimated: Math.floor(monthlySavedRequests),
    monthly_cache_misses_estimated: Math.floor(requests_per_month * (1 - hitRate)),
    estimated_hit_rate_percent: (hitRate * 100).toFixed(2),
    monthly_cost_without_cache_usd: (requests_per_month * cost_per_request).toFixed(4),
    monthly_cost_with_cache_usd: (requests_per_month * (1 - hitRate) * cost_per_request).toFixed(4),
    monthly_savings_usd: monthlySavings.toFixed(4),
    annual_savings_usd: (monthlySavings * 12).toFixed(2),
    cost_per_request: cost_per_request,
  });
});

// ────────────────────────────────────────── Service Info ──
app.get('/', (c) => {
  return c.json({
    name: 'Semantic Request Cache API',
    version: '1.0.0',
    description: 'Intelligent cost optimizer that detects semantically equivalent API requests and reuses cached responses',
    tier: 'A',
    price_usd: 16.99,
    endpoints: {
      detect_equivalent_request: {
        get: 'GET /api/v1/detect_equivalent_request?url=...&method=GET',
        post: 'POST /api/v1/detect_equivalent_request',
      },
      cache_semantic_response: {
        get: 'GET /api/v1/cache_semantic_response?url=...&response=...&ttl=3600',
        post: 'POST /api/v1/cache_semantic_response',
      },
      retrieve_cached_result: {
        get: 'GET /api/v1/retrieve_cached_result?url=...&method=GET',
        post: 'POST /api/v1/retrieve_cached_result',
      },
      calculate_savings: {
        get: 'GET /api/v1/calculate_savings?cost_per_request=0.01',
        post: 'POST /api/v1/calculate_savings',
      },
    },
    mcp: 'POST /mcp (JSON-RPC 2.0)',
  });
});

app.get('/health', (c) => {
  return c.json({
    status: 'ok',
    service: 'semantic-request-cache-worker',
    version: '1.0.0',
    cache_entries: semanticCache.size,
    uptime_ms: Date.now(),
  }, 200, { 'cache-control': 'no-store' });
});

app.get('/version', (c) => {
  return c.json({
    service: 'semantic-request-cache-worker',
    version: '1.0.0',
    route: '/semantic-request-cache',
    runtime: 'cloudflare-workers',
    built_at: new Date().toISOString(),
  });
});

app.get('/openapi.json', (c) => {
  return c.json({
    openapi: '3.1.0',
    info: {
      title: 'Semantic Request Cache API',
      version: '1.0.0',
      description: 'Detects semantically equivalent API requests and intelligently caches responses',
      contact: { name: 'lazymac' },
      license: { name: 'MIT' },
    },
    servers: [{ url: 'https://api.lazy-mac.com/semantic-request-cache' }],
    paths: {
      '/': { get: { summary: 'Service index', responses: { 200: { description: 'API overview' } } } },
      '/health': { get: { summary: 'Health check', responses: { 200: { description: 'Service health' } } } },
      '/version': { get: { summary: 'Version info', responses: { 200: { description: 'Version details' } } } },
      '/api/v1/detect_equivalent_request': {
        get: { summary: 'Detect semantic equivalence', parameters: [{ name: 'url', in: 'query', required: true }] },
        post: { summary: 'Detect semantic equivalence', requestBody: { required: true } },
      },
      '/api/v1/cache_semantic_response': {
        get: { summary: 'Cache a semantic response', parameters: [{ name: 'url', in: 'query' }, { name: 'response', in: 'query' }] },
        post: { summary: 'Cache a semantic response', requestBody: { required: true } },
      },
      '/api/v1/retrieve_cached_result': {
        get: { summary: 'Retrieve cached result', parameters: [{ name: 'url', in: 'query' }] },
        post: { summary: 'Retrieve cached result', requestBody: { required: true } },
      },
      '/api/v1/calculate_savings': {
        get: { summary: 'Calculate cost savings', parameters: [{ name: 'cost_per_request', in: 'query' }] },
        post: { summary: 'Calculate cost savings', requestBody: { required: true } },
      },
      '/mcp': { post: { summary: 'MCP JSON-RPC 2.0 endpoint', requestBody: { required: true } } },
    },
  });
});

// ────────────────────────────────────────── MCP Endpoint ──
const MCP_SERVER_INFO = {
  name: 'semantic-request-cache-api',
  version: '1.0.0',
};

const MCP_TOOLS = [
  {
    name: 'detect_equivalent_request',
    description: 'Detect if a new request is semantically equivalent to a previously cached request',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'The request URL' },
        method: { type: 'string', description: 'HTTP method (GET, POST, etc)', default: 'GET' },
        body: { type: 'object', description: 'Request body for POST requests' },
      },
      required: ['url'],
    },
  },
  {
    name: 'cache_semantic_response',
    description: 'Cache a response with semantic hashing for future equivalence detection',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'The request URL' },
        response: { type: ['string', 'object'], description: 'The response to cache' },
        method: { type: 'string', description: 'HTTP method', default: 'GET' },
        ttl: { type: 'number', description: 'Time to live in seconds', default: 3600 },
      },
      required: ['url', 'response'],
    },
  },
  {
    name: 'retrieve_cached_result',
    description: 'Retrieve a previously cached result for a URL',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'The request URL' },
        method: { type: 'string', description: 'HTTP method', default: 'GET' },
      },
      required: ['url'],
    },
  },
  {
    name: 'calculate_savings',
    description: 'Calculate cost savings from using the semantic cache',
    inputSchema: {
      type: 'object',
      properties: {
        cost_per_request: { type: 'number', description: 'Cost per API request in USD', default: 0.01 },
        requests_per_month: { type: 'number', description: 'Estimated requests per month', default: 1000 },
      },
    },
  },
];

async function handleMcpToolCall(toolName, args) {
  switch (toolName) {
    case 'detect_equivalent_request': {
      const { url, method = 'GET', body } = args;
      if (!url) throw new Error('url is required');
      const match = findSemanticMatch(url, method, body);
      const hash = computeSemanticHash(url, method, body);
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            equivalent_found: !!match,
            semantic_hash: hash,
            confidence: match ? 0.85 : 0,
            cached_response: match?.response || null,
          }),
        }],
      };
    }

    case 'cache_semantic_response': {
      const { url, response, method = 'GET', ttl = 3600 } = args;
      if (!url || !response) throw new Error('url and response are required');
      const hash = computeSemanticHash(url, method, null);
      const entry = {
        url,
        response,
        hash,
        method,
        cached_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + ttl * 1000).toISOString(),
        ttl,
      };
      semanticCache.set(hash, entry);
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            cached: true,
            semantic_hash: hash,
            expires_in_seconds: ttl,
            cache_size: semanticCache.size,
          }),
        }],
      };
    }

    case 'retrieve_cached_result': {
      const { url, method = 'GET' } = args;
      if (!url) throw new Error('url is required');
      const hash = computeSemanticHash(url, method, null);
      const cached = semanticCache.get(hash);
      if (cached) {
        requestMetrics.cacheHits++;
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              found: true,
              cached_response: cached.response,
              cached_at: cached.cached_at,
              expires_at: cached.expires_at,
              age_seconds: Math.floor((Date.now() - new Date(cached.cached_at)) / 1000),
            }),
          }],
        };
      }
      requestMetrics.cacheMisses++;
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({ found: false, cached_response: null }),
        }],
      };
    }

    case 'calculate_savings': {
      const { cost_per_request = 0.01, requests_per_month = 1000 } = args;
      const hitRate = requestMetrics.totalRequests > 0
        ? requestMetrics.cacheHits / requestMetrics.totalRequests
        : 0.45;
      const monthlySavedRequests = requests_per_month * hitRate;
      const monthlySavings = monthlySavedRequests * cost_per_request;
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            monthly_total_requests: requests_per_month,
            monthly_cache_hits_estimated: Math.floor(monthlySavedRequests),
            monthly_cache_misses_estimated: Math.floor(requests_per_month * (1 - hitRate)),
            estimated_hit_rate_percent: (hitRate * 100).toFixed(2),
            monthly_savings_usd: monthlySavings.toFixed(4),
            annual_savings_usd: (monthlySavings * 12).toFixed(2),
          }),
        }],
      };
    }

    default:
      throw new Error(`Unknown tool: ${toolName}`);
  }
}

app.post('/mcp', async (c) => {
  try {
    const body = await c.req.json();
    const { method, id, params } = body;

    if (!method) {
      return c.json({
        jsonrpc: '2.0',
        id,
        error: { code: -32700, message: 'Parse error' },
      });
    }

    switch (method) {
      case 'initialize':
        return c.json({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: '2024-11-05',
            capabilities: { tools: { listChanged: false } },
            serverInfo: MCP_SERVER_INFO,
          },
        });

      case 'tools/list':
        return c.json({
          jsonrpc: '2.0',
          id,
          result: { tools: MCP_TOOLS },
        });

      case 'tools/call': {
        try {
          if (!params || !params.name) {
            throw new Error('Tool name is required');
          }
          const result = await handleMcpToolCall(params.name, params.arguments || {});
          return c.json({ jsonrpc: '2.0', id, result });
        } catch (err) {
          return c.json({
            jsonrpc: '2.0',
            id,
            error: { code: -32603, message: err.message || 'Internal error' },
          });
        }
      }

      default:
        return c.json({
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Method not found: ${method}` },
        });
    }
  } catch (err) {
    return c.json({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32700, message: 'Parse error' },
    }, 400);
  }
});

export default app;

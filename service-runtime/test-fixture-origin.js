// Test fixtures for the all-in-plugin goldens (M0, docs/architecture/all-in-plugin.md §20.1).
// With PANOONE_TEST_FIXTURE_ORIGIN set to a plain-HTTP loopback origin, a request
// for a non-loopback host goes to <origin>/<host>[:<port>]<path>?<query>.
// Loopback targets (the service, the controller) are never rewritten. The Rust
// and Python runtimes apply the same rule (network::fixture_url, runtime_network.fixture_url).

export const TEST_FIXTURE_ORIGIN_ENV = "PANOONE_TEST_FIXTURE_ORIGIN";

function loopback(hostname) {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return host === "localhost" || host === "::1" || /^127(\.\d{1,3}){3}$/.test(host);
}

function parse(value) {
  try { return new URL(value); } catch { return null; }
}

export function fixtureOrigin(env = process.env) {
  const origin = parse(env[TEST_FIXTURE_ORIGIN_ENV] ?? "");
  if (!origin || origin.protocol !== "http:" || !loopback(origin.hostname)
    || origin.pathname !== "/" || origin.search || origin.username || origin.password) return null;
  return origin.origin;
}

export function fixtureUrl(url, origin = fixtureOrigin()) {
  if (!origin) return url;
  const target = parse(String(url));
  if (!target || !["http:", "https:"].includes(target.protocol) || loopback(target.hostname)) return url;
  return `${origin}/${target.host}${target.pathname}${target.search}`;
}

// fetch() input: a string, a URL or a Request.
export function fixtureInput(input, origin = fixtureOrigin()) {
  if (!origin) return input;
  if (input instanceof Request) {
    const url = fixtureUrl(input.url, origin);
    return url === input.url ? input : new Request(url, input);
  }
  const url = fixtureUrl(input, origin);
  return url === input || (input instanceof URL && url === input.href) ? input : url;
}

// Wraps the global fetch, for code that calls it without a collection network.
export function installFixtureFetch(env = process.env) {
  const origin = fixtureOrigin(env);
  if (!origin || globalThis.fetch.panooneFixture) return false;
  const original = globalThis.fetch;
  const wrapped = (input, init) => original(fixtureInput(input, origin), init);
  wrapped.panooneFixture = true;
  globalThis.fetch = wrapped;
  return true;
}

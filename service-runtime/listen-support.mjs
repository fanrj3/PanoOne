// Test-only helpers shared by the local-service test files.
//
// Node's fetch (undici) refuses the Fetch spec's "bad ports" with `TypeError:
// fetch failed` / `bad port`. A test server that listens on port 0 can receive
// one of those ports by chance, which made the suite flaky on busy machines.
// Every test server therefore re-listens until it lands on a fetchable port.
export const FETCH_BLOCKED_PORTS = new Set([
  0, 1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101,
  102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427,
  465, 512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990,
  993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668,
  6669, 6697, 10080,
]);

export function isFetchBlockedPort(port) {
  return FETCH_BLOCKED_PORTS.has(port);
}

// Listens on 127.0.0.1:0 until the assigned port is fetchable, then returns the
// bound port. The same Server instance may be closed and re-listened.
export async function listenOnFetchablePort(server) {
  for (;;) {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
    const { port } = server.address();
    if (!isFetchBlockedPort(port)) return port;
    await new Promise((resolve) => server.close(resolve));
  }
}

// Picks a free port that fetch may connect to (used when a child process owns
// the listener).
export async function reserveFetchablePort(createProbeServer) {
  for (;;) {
    const port = await new Promise((resolve, reject) => {
      const probe = createProbeServer();
      probe.once("error", reject);
      probe.listen(0, "127.0.0.1", () => {
        const address = probe.address();
        probe.close(() => resolve(typeof address === "object" && address ? address.port : 0));
      });
    });
    if (!isFetchBlockedPort(port)) return port;
  }
}

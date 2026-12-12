import dgram from "node:dgram";
import crypto from "node:crypto";
import { networkInterfaces } from "node:os";

/**
 * LAN discovery deliberately proves possession of the pairing code without
 * putting the code on the wire.  A short-lived nonce makes a captured reply
 * useless for a later discovery request; the HTTP handshake still remains the
 * source of truth before a worker is registered.
 */
export const DISCOVERY_VERSION = 1;
export const DISCOVERY_PORT = 48787;
export const DISCOVERY_MULTICAST_ADDRESS = "239.255.78.79";
export const DISCOVERY_REQUEST_TYPE = "panoon-discover";
export const DISCOVERY_RESPONSE_TYPE = "panoon-controller";

function digest(code, payload) {
  return crypto.createHmac("sha256", String(code)).update(payload).digest("hex");
}

function equalHex(left, right) {
  if (typeof left !== "string" || !/^[0-9a-f]{64}$/i.test(left)) return false;
  const a = Buffer.from(left, "hex");
  const b = Buffer.from(String(right ?? ""), "hex");
  return b.length === a.length && crypto.timingSafeEqual(a, b);
}

export function discoveryRequestProof(pairingCode, nonce) {
  return digest(pairingCode, `panoon-discover-v${DISCOVERY_VERSION}:${nonce}`);
}

export function discoveryResponseProof(pairingCode, nonce, controllerId, port) {
  return digest(pairingCode, `panoon-controller-v${DISCOVERY_VERSION}:${nonce}:${controllerId}:${port}`);
}

export function verifyDiscoveryRequest(message, pairingCode) {
  if (!message || message.type !== DISCOVERY_REQUEST_TYPE || message.version !== DISCOVERY_VERSION) return false;
  const nonce = String(message.nonce ?? "");
  if (!/^[0-9a-f]{32}$/i.test(nonce)) return false;
  return equalHex(message.proof, discoveryRequestProof(pairingCode, nonce));
}

export function createDiscoveryResponder({
  pairingCode,
  controllerId,
  getPort = () => 8787,
  protocolVersion = "p3.2",
  name = "PanoOne Controller",
  getName = () => name,
  now = () => Date.now(),
  port = DISCOVERY_PORT,
  address = "0.0.0.0",
  multicastAddress = DISCOVERY_MULTICAST_ADDRESS,
  onStatus = () => {},
  isEnabled = () => true,
  getP4 = () => undefined,
} = {}) {
  const socket = dgram.createSocket({ type: "udp4", reuseAddr: true });
  let closed = false;
  let membershipTimer = null;
  const memberships = new Set();
  const refreshMemberships = () => {
    const interfaces = new Set(Object.values(networkInterfaces()).flat()
      .filter((item) => item?.family === "IPv4" && !item.internal).map((item) => item.address));
    if (!interfaces.size) interfaces.add(undefined);
    for (const previous of memberships) if (!interfaces.has(previous)) {
      try { socket.dropMembership(multicastAddress, previous); } catch {}
      memberships.delete(previous);
    }
    for (const current of interfaces) if (!memberships.has(current)) {
      try { socket.addMembership(multicastAddress, current); memberships.add(current); } catch {}
    }
  };
  socket.on("message", (packet, remote) => {
    if (packet.length > 1024) return;
    let message;
    try { message = JSON.parse(packet.toString("utf8")); } catch { return; }
    if (message?.version === 4) {
      if (Object.keys(message).length !== 2 || typeof message.nonce !== "string"
          || !/^[A-Za-z0-9_-]{1,512}$/.test(message.nonce)) return;
      const controller = getP4(remote.address);
      if (!controller) return;
      const name = [...String(getName())].slice(0, 80).join("");
      const { controllerId, port } = controller;
      const bytes = Buffer.from(JSON.stringify({ controllerId, name, port }));
      try { socket.send(bytes, remote.port, remote.address, () => {}); } catch {}
      return;
    }
    if (!isEnabled() || !verifyDiscoveryRequest(message, pairingCode)) return;
    const httpPort = Number(getPort()) || 0;
    if (!(httpPort > 0 && httpPort <= 65535)) return;
    const nonce = String(message.nonce);
    const response = {
      type: DISCOVERY_RESPONSE_TYPE,
      version: DISCOVERY_VERSION,
      nonce,
      controllerId: String(controllerId),
      name: [...String(getName())].slice(0, 80).join(""),
      port: httpPort,
      protocolVersion: String(protocolVersion),
      serverTimeMillis: now(),
      proof: discoveryResponseProof(pairingCode, nonce, controllerId, httpPort),
    };
    const bytes = Buffer.from(JSON.stringify(response));
    try { socket.send(bytes, 0, bytes.length, remote.port, remote.address, () => {}); } catch {}
  });
  socket.on("error", (error) => {
    // Discovery is an enhancement. A firewall or occupied UDP port must not
    // take down the HTTP controller that workers can still use directly.
    onStatus({ status: "unavailable", port, errorCode: String(error?.code ?? "discovery_unavailable") });
  });
  socket.bind(port, address, () => {
    if (closed) { try { socket.close(); } catch {} return; }
    try { socket.setBroadcast(true); } catch {}
    // Listen on every active IPv4 interface: laptops commonly have Wi-Fi,
    // Ethernet, VPN and virtual adapters at the same time.
    refreshMemberships();
    membershipTimer = setInterval(refreshMemberships, 10_000);
    membershipTimer.unref?.();
    onStatus({ status: "ready", port: socket.address().port, errorCode: null });
  });
  socket.unref?.();
  return {
    socket,
    port,
    address,
    close(callback) {
      if (closed) { callback?.(); return; }
      closed = true;
      if (membershipTimer) clearInterval(membershipTimer);
      try { socket.close(callback); } catch { callback?.(); }
    },
  };
}


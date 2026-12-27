const http = require('http');
const net = require('net');
const dns = require('dns');
const path = require('path');
const mime = require('mime-types');

/**
 * The browser runs HTML we do not trust, so this proxy is its only way to the network.
 * It serves the uploaded template at TEMPLATE_ORIGIN and forwards everything else, but
 * only to public addresses: without it a page could read internal services and cloud
 * metadata endpoints and put what it found into the video.
 */

// *.localhost counts as a secure context, so templates keep APIs such as crypto.subtle.
const TEMPLATE_HOST = 'template.localhost';
const TEMPLATE_ORIGIN = `http://${TEMPLATE_HOST}`;
const CONNECT_TIMEOUT_MS = 10000;

const blocked = new net.BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4]
]) {
  blocked.addSubnet(address, prefix, 'ipv4');
}
// Ranges inside 2000::/3 that are reserved or can wrap an IPv4 address.
for (const [address, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]) {
  blocked.addSubnet(address, prefix, 'ipv6');
}
const globalIPv6 = new net.BlockList();
globalIPv6.addSubnet('2000::', 3, 'ipv6');

function isPublicAddress(address) {
  const family = net.isIP(address);
  if (family === 4) return !blocked.check(address, 'ipv4');
  if (family === 6) return globalIPv6.check(address, 'ipv6') && !blocked.check(address, 'ipv6');
  return false;
}

/** Resolves a host once and returns an address to connect to, so DNS cannot change after the check. */
async function resolvePublic(hostname) {
  const host = hostname.replace(/^\[|\]$/g, '');
  const addresses = await dns.promises.lookup(host, { all: true });
  if (!addresses.length || !addresses.every((a) => isPublicAddress(a.address))) {
    throw new Error(`Blocked address for ${host}`);
  }
  return (addresses.find((a) => a.family === 4) || addresses[0]).address;
}

function serveTemplate(template, url, res) {
  let name;
  try {
    name = decodeURIComponent(url.pathname).replace(/^\/+/, '');
  } catch {
    name = '';
  }
  // Root-relative links in a template that sits in a subfolder of the ZIP still work.
  const body = template.files.get(name) || template.files.get(path.posix.join(path.posix.dirname(template.entry), name));
  if (!body) {
    res.writeHead(404).end();
    return;
  }
  const type = mime.contentType(path.posix.basename(name)) || 'application/octet-stream';
  res.writeHead(200, { 'Content-Type': type, 'Content-Length': body.length, 'Cache-Control': 'no-store' });
  res.end(body);
}

async function forwardHttp(url, req, res) {
  if (url.port && url.port !== '80') throw new Error('Blocked port');
  const address = await resolvePublic(url.hostname);
  const headers = { ...req.headers, host: url.host };
  delete headers['proxy-connection'];
  delete headers['proxy-authorization'];
  const upstream = http.request(
    { host: address, port: 80, method: req.method, path: url.pathname + url.search, headers, timeout: CONNECT_TIMEOUT_MS },
    (upstreamRes) => {
      try {
        res.writeHead(upstreamRes.statusCode, upstreamRes.headers);
      } catch { // Node accepts replies that it refuses to send on, such as status 000
        upstreamRes.destroy();
        return res.destroy();
      }
      upstreamRes.pipe(res);
      upstreamRes.on('error', () => res.destroy());
    }
  );
  upstream.on('timeout', () => upstream.destroy(new Error('timeout')));
  upstream.on('error', () => (res.headersSent ? res.destroy() : res.writeHead(502).end()));
  res.on('close', () => upstream.destroy());
  req.pipe(upstream);
}

/** Starts a proxy for one render. Returns { url, close }. */
async function startSandboxProxy(template) {
  const sockets = new Set();
  const track = (socket) => {
    sockets.add(socket);
    socket.on('error', () => socket.destroy());
    socket.on('close', () => sockets.delete(socket));
  };

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url); // proxied requests carry an absolute URL
      if (url.host === TEMPLATE_HOST) return serveTemplate(template, url, res);
      await forwardHttp(url, req, res);
    } catch {
      if (!res.headersSent) res.writeHead(403).end();
    }
  });

  // HTTPS and WebSocket traffic
  server.on('connect', async (req, client, head) => {
    try {
      const { hostname, port } = new URL(`http://${req.url}`);
      const targetPort = Number(port || 80); // URL drops ":80"
      if (targetPort !== 443 && targetPort !== 80) throw new Error('Blocked port');
      const address = await resolvePublic(hostname);
      if (client.destroyed) return;

      const upstream = net.connect(targetPort, address);
      track(upstream);
      upstream.setTimeout(CONNECT_TIMEOUT_MS, () => upstream.destroy());
      upstream.on('connect', () => {
        upstream.setTimeout(0);
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) upstream.write(head);
        upstream.pipe(client);
        client.pipe(upstream);
      });
      upstream.on('close', () => client.destroy());
      client.on('close', () => upstream.destroy());
    } catch {
      client.end('HTTP/1.1 403 Forbidden\r\n\r\n');
    }
  });

  server.on('connection', track);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  return {
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => {
      server.close();
      sockets.forEach((socket) => socket.destroy());
    }
  };
}

module.exports = { startSandboxProxy, isPublicAddress, TEMPLATE_ORIGIN };

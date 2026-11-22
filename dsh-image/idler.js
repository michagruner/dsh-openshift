// idler.js — in-path activity-tracking reverse proxy.
//
//   oauth2-proxy (:8080) → idler (:3081) → dsh (:3080)
//
// Forwards every request and WebSocket upgrade UNCHANGED (Host preserved —
// DSH's fence needs it) and records activity:
//   * any HTTP request, and
//   * any currently open stream (WS upgrade, in-flight SSE response).
// Writes {"last": <epoch ms>, "open": <n>} to the PVC every 15 s, so the
// operator's idle timer can scale the pod to zero after quiet time, and
// "idle since" survives scale cycles. Open streams count as activity, which
// is what keeps a pod with a model turn in flight from being scaled down.
const http = require('node:http');
const fs = require('node:fs');

const TARGET_PORT = parseInt(process.env.DSH_PORT || '3080', 10);
const LISTEN_PORT = parseInt(process.env.IDLER_PORT || '3081', 10);
const STATE_FILE = process.env.IDLER_STATE || '/data/dsh/.idler-state';
const FLUSH_MS = 15000;

let last = Date.now();
const openStreams = new Set();

function stamp() { last = Date.now(); }

function flush() {
  fs.writeFile(STATE_FILE, JSON.stringify({ last, open: openStreams.size }), () => {});
}
setInterval(flush, FLUSH_MS).unref();
process.on('SIGTERM', () => { flush(); process.exit(0); });

function track(res, proxyRes) {
  openStreams.add(proxyRes);
  proxyRes.on('close', () => openStreams.delete(proxyRes));
}

const server = http.createServer((req, res) => {
  stamp();
  const proxy = http.request(
    {
      host: '127.0.0.1', port: TARGET_PORT, path: req.url, method: req.method,
      headers: { ...req.headers, host: req.headers.host },
    },
    (proxyRes) => {
      track(res, proxyRes);
      res.writeHead(proxyRes.statusCode, proxyRes.headers);
      proxyRes.pipe(res);
    });
  proxy.on('error', () => { res.writeHead(502); res.end('dsh unavailable'); });
  req.pipe(proxy);
});

// WebSocket upgrade passthrough (the GUI streams over WS).
server.on('upgrade', (req, clientSocket, head) => {
  stamp();
  const proxy = http.request({
    host: '127.0.0.1', port: TARGET_PORT, path: req.url,
    headers: { ...req.headers, host: req.headers.host },
  });
  proxy.end();
  proxy.on('upgrade', (proxyRes, proxySocket, proxyHead) => {
    const head = ['HTTP/1.1 101 Switching Protocols'];
    for (const [k, v] of Object.entries(proxyRes.headers)) head.push(`${k}: ${v}`);
    clientSocket.write(head.join('\r\n') + '\r\n\r\n');
    proxySocket.write(proxyHead);
    openStreams.add(proxySocket);
    const done = () => openStreams.delete(proxySocket);
    proxySocket.on('close', done); proxySocket.on('error', done);
    clientSocket.on('close', done); clientSocket.on('error', done);
    proxySocket.pipe(clientSocket);
    clientSocket.pipe(proxySocket);
  });
  proxy.on('error', () => clientSocket.destroy());
});

server.listen(LISTEN_PORT, '127.0.0.1', () => {
  process.stdout.write(`idler listening on 127.0.0.1:${LISTEN_PORT}\n`);
});

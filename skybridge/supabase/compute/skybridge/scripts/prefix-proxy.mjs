// Local stand-in for the Supabase Compute gateway: serves the app under
// `/compute/v1/<name>` and strips that prefix before forwarding.
//
//   node scripts/prefix-proxy.mjs   # PROXY_PORT=3000 TARGET=http://127.0.0.1:3200

import http from "node:http";

const port = Number(process.env.PROXY_PORT ?? 3000);
const target = new URL(process.env.TARGET ?? "http://127.0.0.1:3200");
const prefix = process.env.PREFIX ?? "/compute/v1/skybridge";

http
  .createServer((req, res) => {
    const url = req.url ?? "/";
    if (url !== prefix && !url.startsWith(`${prefix}/`) && !url.startsWith(`${prefix}?`)) {
      res.writeHead(404, { "content-type": "text/plain" }).end("not found");
      return;
    }
    const upstream = http.request(
      {
        host: target.hostname,
        port: target.port,
        method: req.method,
        path: url.slice(prefix.length) || "/",
        headers: req.headers,
      },
      (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
        upstreamRes.pipe(res);
      }
    );
    upstream.on("error", (err) => {
      res.writeHead(502, { "content-type": "text/plain" }).end(String(err));
    });
    req.pipe(upstream);
  })
  .listen(port, () => {
    console.log(`proxy :${port}${prefix}/* -> ${target.origin}/*`);
  });

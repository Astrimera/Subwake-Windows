// Zero-dependency static HTTP server & Blueprint Persistence API for 《DIE FOR YOU》 & 3D Modeling Studio
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 4173);
const CUSTOM_BP_PATH = path.resolve(ROOT, 'src/level/customBlueprint.json');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.webm': 'audio/webm',
};

const server = http.createServer((req, res) => {
  const urlPath = (req.url || '/').split('?')[0];

  if (urlPath === '/api/blueprint') {
    if (req.method === 'GET') {
      fs.readFile(CUSTOM_BP_PATH, 'utf8', (err, data) => {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
        if (err) {
          res.end('{"props":[],"zoneOverrides":[]}');
        } else {
          res.end(data);
        }
      });
      return;
    }
    if (req.method === 'POST') {
      let body = '';
      let size = 0;
      const MAX_BYTES = 2 * 1024 * 1024;
      req.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_BYTES) {
          res.writeHead(413, { 'Content-Type': 'application/json' });
          res.end('{"ok":false,"error":"Payload too large"}');
          req.destroy();
          return;
        }
        body += chunk.toString('utf8');
      });
      req.on('end', () => {
        if (size > MAX_BYTES) return;
        try {
          const parsed = JSON.parse(body || '{}');
          const clean = {
            props: Array.isArray(parsed.props) ? parsed.props : [],
            zoneOverrides: Array.isArray(parsed.zoneOverrides) ? parsed.zoneOverrides : [],
          };
          fs.writeFile(CUSTOM_BP_PATH, JSON.stringify(clean, null, 2), 'utf8', (err) => {
            if (err) {
              res.writeHead(500, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ ok: false, error: err.message }));
              return;
            }
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end('{"ok":true}');
          });
        } catch (err) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'Invalid JSON' }));
        }
      });
      return;
    }
  }

  const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
  const full = path.resolve(ROOT, rel);
  if (!full.startsWith(ROOT)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  fs.readFile(full, (err, data) => {
    if (err) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    const ext = path.extname(full).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(data);
  });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Twilight Tide server listening at http://127.0.0.1:${PORT}`);
});

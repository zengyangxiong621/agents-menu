// 极简静态服务器（仅预览用）。默认 / 返回 preview.html。
const http = require('http');
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const MIME = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.json': 'application/json' };
http
  .createServer((req, res) => {
    let p = decodeURIComponent(req.url.split('?')[0]);
    if (p === '/') p = '/prototype/preview.html';
    const fp = path.join(ROOT, p);
    fs.readFile(fp, (e, d) => {
      if (e) {
        res.writeHead(404);
        res.end('404');
        return;
      }
      res.writeHead(200, { 'content-type': MIME[path.extname(fp)] || 'text/plain' });
      res.end(d);
    });
  })
  .listen(4599, () => console.log('preview on http://localhost:4599'));

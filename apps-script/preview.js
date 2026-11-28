const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const page = fs.readFileSync(path.join(__dirname, 'frontend', 'Index.html'));
const port = Number(process.env.PORT || 4173);

http.createServer(function (request, response) {
  if (!['GET', 'HEAD'].includes(request.method) || !['/', '/index.html'].includes(request.url)) {
    response.writeHead(404).end('Not found');
    return;
  }
  response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  response.end(request.method === 'HEAD' ? undefined : page);
}).listen(port, '0.0.0.0', function () {
  console.log('Preview running on port ' + port);
});

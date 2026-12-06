import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { Readable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import worker from './worker.mjs';

const host = '127.0.0.1';
const htmlFile = new URL('./ChordRipper.html', import.meta.url);

const localAssets = {
  async fetch(request) {
    const pathname = new URL(request.url).pathname;
    if (pathname === '/' || pathname === '/index.html' || pathname === '/ChordRipper.html') {
      const body = await readFile(htmlFile, 'utf8');
      return new Response(body, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    }
    return new Response('Not found', { status: 404 });
  }
};

export async function serve(incoming, outgoing, port) {
  const address = `${host}:${port}`;
  const origin = `http://${address}`;
  if (incoming.headers.host !== address || (incoming.headers.origin && incoming.headers.origin !== origin)) {
    outgoing.writeHead(403).end('Open ChordRipper from its local address.');
    return;
  }
  try {
    const method = incoming.method;
    const url = new URL(incoming.url, origin);
    if (url.origin !== origin) {
      outgoing.writeHead(400).end();
      return;
    }
    const body = ['GET', 'HEAD'].includes(method) ? undefined : Readable.toWeb(incoming);
    const request = new Request(url, { method, headers: incoming.headers, body, duplex: 'half' });
    const response = await worker.fetch(request, { ...process.env, ASSETS: localAssets });
    outgoing.writeHead(response.status, Object.fromEntries(response.headers));
    if (response.body) Readable.fromWeb(response.body).pipe(outgoing);
    else outgoing.end();
  } catch {
    if (!outgoing.headersSent) outgoing.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    outgoing.end('ChordRipper could not complete that request.');
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const server = createServer((incoming, outgoing) => serve(incoming, outgoing, server.address().port));
  server.listen(0, host, () => {
    const url = `http://${host}:${server.address().port}/`;
    console.log(`ChordRipper is open at ${url}`);
    console.log('Keep this window open while using the app. Close it to quit.');
    if (process.argv.includes('--open') && process.platform === 'win32') {
      spawn('explorer.exe', [url], { stdio: 'ignore', windowsHide: true })
        .on('error', () => console.log(`Open ${url} in your browser.`));
    }
  });
}

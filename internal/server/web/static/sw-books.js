// Offline copies of recently opened books, loaded by /sw.js with importScripts.
const BOOK_CACHE = 'moco-books';
const BOOK_CACHE_MAX_BOOKS = 5;
const BOOK_CACHE_MAX_BYTES = 200 * 1024 * 1024;
const BOOK_PATHS = [/^\/books\/([^/]+)\/read$/, /^\/api\/v1\/books\/([^/]+)\/content$/];

function bookCacheTarget(pathname) {
  for (const pattern of BOOK_PATHS) {
    const match = pattern.exec(pathname);
    if (match) return decodeURIComponent(match[1]);
  }
  return '';
}

// Only a single "bytes=a-b", "bytes=a-" or "bytes=-n" range is answered from the cache.
function parseByteRange(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(header || '').trim());
  if (!match || (match[1] === '' && match[2] === '')) return null;
  let start;
  let end;
  if (match[1] === '') {
    start = Math.max(0, size - Number(match[2]));
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] === '' ? size - 1 : Math.min(Number(match[2]), size - 1);
  }
  if (start > end || start >= size) return null;
  return { start, end };
}

function totalFromContentRange(header) {
  const match = /\/(\d+)$/.exec(String(header || ''));
  return match ? Number(match[1]) : 0;
}

// entries run oldest first; returns the URLs to delete so the newest books fit both caps.
function planBookEviction(entries, maxBooks, maxBytes) {
  const books = new Map();
  entries.forEach((entry, index) => {
    const book = books.get(entry.bookID) || { urls: [], bytes: 0, last: 0 };
    book.urls.push(entry.url);
    book.bytes += entry.bytes;
    book.last = index;
    books.set(entry.bookID, book);
  });
  const newestFirst = [...books.values()].sort((a, b) => b.last - a.last);
  const evict = [];
  let kept = 0;
  let bytes = 0;
  for (const book of newestFirst) {
    if (kept < maxBooks && bytes + book.bytes <= maxBytes) {
      kept += 1;
      bytes += book.bytes;
    } else {
      evict.push(...book.urls);
    }
  }
  return evict;
}

async function trimBookCache(cache) {
  const entries = [];
  for (const req of await cache.keys()) {
    const res = await cache.match(req);
    entries.push({
      url: req.url,
      bookID: bookCacheTarget(new URL(req.url).pathname),
      bytes: Number(res?.headers.get('Content-Length')) || 0,
    });
  }
  await Promise.all(planBookEviction(entries, BOOK_CACHE_MAX_BOOKS, BOOK_CACHE_MAX_BYTES).map((url) => cache.delete(url)));
}

const bookFills = new Set();
const bookFillFailures = new Set();
const bookFillAborts = new Set();
let bookCacheEpoch = 0;

async function storeBookResponse(url, res, epoch) {
  if (!res.ok || res.status !== 200 || res.redirected || res.type !== 'basic') return;
  const blob = await res.blob();
  if (blob.size > BOOK_CACHE_MAX_BYTES) return;
  const headers = new Headers(res.headers);
  headers.set('Content-Length', String(blob.size));
  if (epoch !== bookCacheEpoch) return;
  const cache = await caches.open(BOOK_CACHE);
  await cache.put(url, new Response(blob, { status: 200, statusText: res.statusText, headers }));
  await trimBookCache(cache);
}

// One store per URL at a time, and none again for this worker's lifetime once one failed (quota, network).
function runBookStore(url, task) {
  if (bookFills.has(url) || bookFillFailures.has(url)) return Promise.resolve();
  bookFills.add(url);
  const abort = new AbortController();
  bookFillAborts.add(abort);
  return task(abort.signal, bookCacheEpoch)
    .catch(() => { if (!abort.signal.aborted) bookFillFailures.add(url); })
    .finally(() => {
      bookFills.delete(url);
      bookFillAborts.delete(abort);
    });
}

// pdf.js reads in ranges, so a ranged read starts one full download in the background.
function fillBookCache(url, total) {
  if (total <= 0 || total > BOOK_CACHE_MAX_BYTES) return Promise.resolve();
  return runBookStore(url, async (signal, epoch) => {
    const cached = await (await caches.open(BOOK_CACHE)).match(url);
    if (cached) return;
    await storeBookResponse(url, await fetch(url, { credentials: 'same-origin', signal }), epoch);
  });
}

// Called on logout and account delete: stops every download so none writes after the cache is gone.
async function clearBookCache() {
  bookCacheEpoch += 1;
  bookFillAborts.forEach((abort) => abort.abort());
  bookFillFailures.clear();
  await caches.delete(BOOK_CACHE);
}

function bookCacheKey(href) {
  const url = new URL(href);
  return url.origin + url.pathname;
}

async function cachedBookResponse(req) {
  const cache = await caches.open(BOOK_CACHE);
  const cached = await cache.match(bookCacheKey(req.url));
  const rangeHeader = req.headers.get('Range');
  if (!cached || !rangeHeader) return cached;
  const blob = await cached.blob();
  const range = parseByteRange(rangeHeader, blob.size);
  if (!range) return cached;
  const headers = new Headers(cached.headers);
  headers.set('Content-Range', `bytes ${range.start}-${range.end}/${blob.size}`);
  headers.set('Content-Length', String(range.end - range.start + 1));
  return new Response(blob.slice(range.start, range.end + 1), { status: 206, statusText: 'Partial Content', headers });
}

async function fetchBook(event) {
  const req = event.request;
  const url = bookCacheKey(req.url);
  try {
    const res = await fetch(req);
    if (res.status === 206) {
      event.waitUntil(fillBookCache(url, totalFromContentRange(res.headers.get('Content-Range'))));
    } else if (res.status === 200 && !bookFills.has(url) && !bookFillFailures.has(url)) {
      const copy = res.clone();
      event.waitUntil(runBookStore(url, (signal, epoch) => storeBookResponse(url, copy, epoch)));
    }
    return res;
  } catch (err) {
    const cached = await cachedBookResponse(req);
    if (cached) return cached;
    throw err;
  }
}

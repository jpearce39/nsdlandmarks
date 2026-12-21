const OVERPASS_ENDPOINTS = [
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
  'https://overpass-api.de/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter'
];
// If a mirror has not answered within this time, start the next one in parallel
// (the slow one keeps running; whichever returns a good answer first wins).
const HEDGE_DELAY_MS = 10000;
// Slightly longer than the [timeout:60] given to Overpass in the query.
const UPSTREAM_TIMEOUT_MS = 65000;
// Largest bounding box accepted, in degrees (a 20 km radius is ~0.36 deg of
// latitude; longitude spans grow towards the poles).
const MAX_LAT_SPAN = 0.4;
const MAX_LON_SPAN = 2;
const USER_AGENT = 'nsdlandmarks/1.0 (+https://nsdlandmarks.jack-e-pearce-39.workers.dev)';
const ALLOWED_TAGS = {
  amenity: ['school', 'place_of_worship'],
  railway: ['station'],
  shop: ['mall', 'supermarket', 'department_store'],
  leisure: ['park']
};

function isAllowedQuery(query) {
  const head = query.match(
    /^\[out:json\]\[timeout:60\]\[bbox:(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)\];\(/
  );
  const suffix = ');out center tags;';
  if (!head || !query.endsWith(suffix)) return false;

  const [south, west, north, east] = head.slice(1).map(Number);
  if (!(south < north && west < east)) return false;
  if (Math.abs(south) > 90 || Math.abs(north) > 90 || Math.abs(west) > 180 || Math.abs(east) > 180) return false;
  if (north - south > MAX_LAT_SPAN || east - west > MAX_LON_SPAN) return false;

  const clausesText = query.slice(head[0].length, -suffix.length);
  const clauses = [...clausesText.matchAll(
    /nwr\["(amenity|railway|shop|leisure)"(?:="([a-z_]+)"|~"\^\(([a-z_|]+)\)\$")\]\["name"\];/g
  )];
  if (!clauses.length || clauses.map(match => match[0]).join('') !== clausesText) return false;

  return clauses.every(([, key, single, alternatives]) =>
    (single ? [single] : alternatives.split('|')).every(value => ALLOWED_TAGS[key].includes(value))
  );
}

// Overpass can answer HTTP 200 and still have failed: a broken mirror sends an
// HTML error page, and a query timeout comes back as JSON with a "remark"
// after the elements array. Only look at the head and tail so we never parse
// the whole (possibly multi-MB) body, which keeps Worker CPU time low.
function badResponseReason(buffer) {
  const head = new TextDecoder().decode(new Uint8Array(buffer, 0, Math.min(buffer.byteLength, 64))).trimStart();
  if (!head.startsWith('{')) return 'sent an error page instead of data';
  const tail = new TextDecoder().decode(new Uint8Array(buffer, Math.max(0, buffer.byteLength - 2048)));
  if (/"remark"\s*:/.test(tail)) return 'ran out of time on the query';
  return null;
}

async function queryMirror(endpoint, query, signal) {
  const hostname = new URL(endpoint).hostname;
  let response;
  try {
    response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
        'User-Agent': USER_AGENT
      },
      body: new URLSearchParams({ data: query }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(UPSTREAM_TIMEOUT_MS)])
    });
  } catch (error) {
    const reason = error && error.name === 'TimeoutError' ? 'timed out' : (error && error.message) || 'request failed';
    throw new Error(`${hostname} ${reason}`);
  }
  if (!response.ok) {
    response.body?.cancel();
    throw new Error(`${hostname} returned status ${response.status}`);
  }
  const buffer = await response.arrayBuffer();
  const reason = badResponseReason(buffer);
  if (reason) throw new Error(`${hostname} ${reason}`);
  return buffer;
}

// Start with the first mirror; start the next one early if the current one
// fails or is slow. Resolve with the first good answer.
function hedgedQuery(query) {
  return new Promise((resolve, reject) => {
    const controller = new AbortController();
    const errors = [];
    let next = 0;
    let pending = 0;
    let settled = false;
    let hedgeTimer = null;

    const launch = () => {
      if (settled || next >= OVERPASS_ENDPOINTS.length) return;
      const endpoint = OVERPASS_ENDPOINTS[next++];
      pending++;
      clearTimeout(hedgeTimer);
      hedgeTimer = setTimeout(launch, HEDGE_DELAY_MS);
      queryMirror(endpoint, query, controller.signal).then(
        buffer => {
          if (settled) return;
          settled = true;
          clearTimeout(hedgeTimer);
          controller.abort();
          resolve(buffer);
        },
        error => {
          pending--;
          if (settled) return;
          errors.push(error.message);
          if (next < OVERPASS_ENDPOINTS.length) {
            launch();
          } else if (pending === 0) {
            settled = true;
            clearTimeout(hedgeTimer);
            reject(new Error(errors.join('; ')));
          }
        }
      );
    };
    launch();
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname !== '/api/overpass') return env.ASSETS.fetch(request);
    if (request.method !== 'POST') {
      return new Response('Method not allowed', { status: 405, headers: { Allow: 'POST' } });
    }

    const body = await request.text();
    if (body.length > 100000) {
      return Response.json({ error: 'Query is too large.' }, { status: 413 });
    }

    const query = new URLSearchParams(body).get('data');
    if (!query) return Response.json({ error: 'Missing Overpass query.' }, { status: 400 });
    if (!isAllowedQuery(query)) {
      return Response.json({ error: 'Invalid Overpass query.' }, { status: 400 });
    }

    let buffer;
    try {
      buffer = await hedgedQuery(query);
    } catch (error) {
      console.error('Overpass failed', error.message);
      return Response.json(
        { error: `The map data servers are busy (${error.message}). Please try again in a minute.` },
        { status: 502 }
      );
    }

    return new Response(buffer, {
      headers: { 'Content-Type': 'application/json; charset=utf-8' }
    });
  }
};

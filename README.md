# nsdlandmarks
A search tool for landmarks to the north, east, south and west of a property

The page uses a Cloudflare Worker endpoint at `/api/overpass` to query OpenStreetMap without browser CORS restrictions. Deploy with the included `wrangler.jsonc` configuration so the Worker and static assets are published together. From an authenticated Wrangler environment, run `npx wrangler deploy`; a Cloudflare Git deployment should also use this Wrangler configuration.

Serving `index.html` as a plain static file (including with `python3 -m http.server`) does not provide the Overpass proxy. Use the deployed Cloudflare Worker for searches.

The page asks Overpass for a bounding box around the address (much cheaper than radius filters) and drops anything outside the search circle itself. It searches at 3, 8 and 20 km, retries a failed request once, and keeps results from a smaller radius if a wider search fails.

The Worker tries Overpass mirrors in turn (maps.mail.ru first, then overpass-api.de, overpass.private.coffee and overpass.kumi.systems). It starts the next mirror early when one is slow, and treats a 429, an error page or a timed-out query as a failure.

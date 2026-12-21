WORDROW — CLOUDFLARE WORKERS MULTIPLAYER

Multiplayer: one Cloudflare Durable Object per four-letter room.
AI judge: the browser calls /api/ai on this same Worker, which uses
Cloudflare Workers AI first, then Pollinations as a backup, and the game
falls back to a built-in scorer so a verdict always appears.

DEPLOY
  npm install
  npx wrangler login      (first time only)
  npx wrangler deploy

Or connect this GitHub repo in Cloudflare (Workers & Pages > Create >
Import a repository). Deploy command: npx wrangler deploy

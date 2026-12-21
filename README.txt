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

ROOMS
- Each device remembers its game (localStorage) until "Leave game" is pressed
  or the game ends. Leave game also clears cookies and saved data.
- Rooms expire: 30 min after the verdict, 6 h when idle, 5 min after the host
  leaves the lobby. Reused codes can never show an old game.
- Open /api/ping after deploying: it must show "version":"v3".

WORDROW — CLOUDFLARE WORKERS MULTIPLAYER (build v7)

Multiplayer: one Cloudflare Durable Object per four-letter room. The server
owns the game: it only moves everyone to the next step (words -> story ->
results) when every player still in the game has finished the current one.

DEPLOY
  npm install
  npx wrangler login      (first time only)
  npx wrangler deploy

Or connect this GitHub repo in Cloudflare (Workers & Pages > Create >
Import a repository). Deploy command: npx wrangler deploy
Uploading files to GitHub only updates the live game if the Worker is
connected to this repo. Check after every change:

  /api/ping        must show "version":"v7"

AI JUDGE
The judge asks Cloudflare Workers AI and Pollinations at the same time and
uses the first good answer. After 12 seconds without one, the game's
built-in scorer picks the winner, so a verdict always appears.

Pollinations now needs a free API key for its main service:
  1. Get a key at https://enter.pollinations.ai (use a secret "sk_" key)
  2. Cloudflare dashboard > Workers & Pages > wordrow8 >
     Settings > Variables and Secrets > Add > type Secret,
     name POLLINATIONS_KEY, value = your key. Save and deploy.
     (or: npx wrangler secret put POLLINATIONS_KEY)
Without a key the game still tries Workers AI and the old keyless
Pollinations address.

  /api/ping?ai=1   tests the judge: "working":true and which service
                   answered, or a list of errors explaining why not.

LEAVING
- "Leave game" is on every screen of a game.
- Host leaves the lobby: the game ends for everyone.
- During a game: the player is removed and nobody waits for them. If only
  one player would be left, the game ends and is deleted.
- While writing, each device saves its draft on the server every few seconds.
  If a player leaves or loses connection, their latest draft still appears
  on the results screen.
- Each device sends a small heartbeat every 5 s. No heartbeat for 20 s
  means the connection is lost (phones often keep a dead connection open).
- A player who loses connection can come back and carry on, as long as the
  game is still on the same step.
- Nobody waits forever: once everyone else has finished the step, an
  offline player gets 30 more seconds. Then, while writing, their latest
  draft is sent for them; while choosing words, they are dropped and told
  the game went on without them (they cannot join the writing step).

STORIES THAT BREAK THE RULES
- When time runs out, stories are sent as they are, even if too long or
  missing a required word. They are shown at the end marked "Not valid"
  with the reason, and cannot win.
- Required words count in any form (andare: va, andiamo, andarono, andrei...).
- The judge scores humour, originality and whether the story holds together.

SPELL CHECK
- Words typed for another player are checked against a word list
  (loaded from cdn.jsdelivr.net). Unknown words are flagged, with a
  suggestion, but can still be kept. Capitalised words (names) are skipped.

ROOMS
- Each device remembers its game until "Leave game" is pressed or the game
  ends. Leave game also clears cookies and saved data on that device.
- Rooms expire: 30 min after the verdict, 6 h when idle.

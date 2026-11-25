# applestoappleswt

This is a basic Apples to Apples game where you can spend green cards to get
power-ups such as Double or Nothing.

## Getting started

1. Install [Node.js](https://nodejs.org/) and start a Neo4j database, either locally or through Neo4j Aura.
2. In a terminal, go to the project folder and install dependencies:

   ```bash
   npm install
   ```

3. Copy `.env.example` to `.env` and set the connection URI, username, and password for your Neo4j database. In PowerShell:

   ```powershell
   Copy-Item .env.example .env
   ```

4. Start the server:

   ```bash
   npm start
   ```

5. Open [http://localhost:3000](http://localhost:3000) in your browser. The server checks its Neo4j connection before starting.

To stop the server, press `Ctrl+C` in the terminal.

## Generate the shared card library

With Neo4j running and its connection settings configured in `.env`, generate
144 original red cards (single words and phrases) and 144 green cards (each
exactly one word):

```bash
npm run generate:cards
```

To generate a smaller number of each card type, pass `--count`:

```bash
npm run generate:cards -- --count 30
```

The script saves cards as `CardTemplate` nodes in Neo4j. It is safe to run
again: existing cards are matched instead of duplicated. It replaces the
previously generated seed cards, including multi-word green cards. The
generated deck is capped at 144 cards of each type.

The EJS page templates are in `pages/`. Account registration creates a `User`
node with a scrypt password hash. The server creates a uniqueness constraint
for usernames at startup. Valid login credentials create a session and redirect
to `/setup`; that page requires login. From setup, users can create a game or
join one by its ID. Both actions add the signed-in user as a player and open the
game page. The default session store is in-memory and is intended for local
development, not production. Set a strong `SESSION_SECRET` in `.env`. Password
recovery still needs to be implemented.

## Game API

The API uses JSON request and response bodies:

| Method | Route | Purpose |
| --- | --- | --- |
| `GET` | `/api/games` | List games |
| `POST` | `/api/games` | Create a game with an optional `name` |
| `GET` | `/api/games/:gameId` | Get a game, its players, and their recorded choices |
| `POST` | `/api/games/:gameId/players` | Add a player with a `name` |
| `POST` | `/api/games/:gameId/players/:playerId/choices` | Record a card choice with `name`, `type` (`red` or `green`), and positive integer `round` |

The signed-in setup page also submits form posts to `POST /api/setup/create`
and `POST /api/setup/join`. Creating a game generates a game ID; joining
requires the 12-digit code, displayed in an easy-to-read `123/456/789/012`
format. The game code can be entered with or without the three slashes. A
Neo4j uniqueness constraint prevents duplicate game IDs. Both actions redirect
to the game page.

## Game rules

The creator starts a game after at least one other player joins. Each player
gets seven red cards, with no duplicate card text among the cards currently
held in the same game. The judge order starts with the creator and follows
join order. Each round, the judge sees a green prompt and every other player
submits one red card from their hand. The judge selects the winning red card
without seeing who submitted it. The winner earns one point; the next round
deals a replacement red card and rotates the judge. Green prompts are not
repeated until every green card has been used in that game. The first player
to ten points wins.

The store sells a one-use Triple or Nothing token for one point. A player can
buy it before submitting and choose to use it for that round. If that submitted
card wins, they earn three points instead of one; otherwise the token is lost.

For example, create a game by sending `POST /api/games` with:

```json
{
  "name": "Friday game"
}
```

The response contains the new game's ID. Use it in the player and choice routes. Game, player, and card data are stored as Neo4j nodes; relationships connect games to players and players to played cards.

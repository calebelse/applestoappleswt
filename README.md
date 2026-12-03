# applestoappleswt

This is a multiplayer Apples to Apples game. Players submit red cards to match
green prompts, earn points, and spend points on store items during a game.

## Getting started

1. Install [Node.js](https://nodejs.org/) and create a Neo4j database, either
   locally or through Neo4j Aura.
2. In a terminal, go to the project folder and install dependencies:

   ```bash
   npm install
   ```

3. Copy `.env.example` to `.env` and set `NEO4J_URI`, `NEO4J_USERNAME`, and
   `NEO4J_PASSWORD` for your database. Set `NEO4J_DATABASE` if your database
   name is not `neo4j`; set a strong `SESSION_SECRET` to sign session cookies.
   In PowerShell:

   ```powershell
   Copy-Item .env.example .env
   ```

4. Start the server:

   ```bash
   npm start
   ```

5. Open [http://localhost:3000](http://localhost:3000) in your browser. The server checks its Neo4j connection before starting.

To stop the server, press `Ctrl+C` in the terminal.

## Deploy the playable app

GitHub Pages can host static files, but it cannot run this app's Express server,
render its EJS templates, or connect to Neo4j. Deploy the full app to a Node.js
host instead. This repository includes a Render Blueprint in `render.yaml`.

1. Create a Neo4j Aura database and have its connection URI, username, and
   password ready. Configure Aura to allow connections from your app host.
2. In Render, create a new Blueprint from this GitHub repository and apply the
   `render.yaml` configuration.
3. In the Render service's environment settings, provide `NEO4J_URI`,
   `NEO4J_USERNAME`, and `NEO4J_PASSWORD`. Render generates `SESSION_SECRET`;
   keep it secret and do not commit credentials.
4. Once deployed, run `npm run generate:cards` once with the Aura connection
   settings in your local `.env` to seed the shared card library.
5. Open the Render service URL to use the game.

The app currently uses Express's in-memory session store. Sessions are cleared
when the service restarts or redeploys, so this setup is suitable for trying
the app but should use a persistent session store before production use.

## Generate the shared card library

With Neo4j running and its connection settings configured in `.env`, generate
up to 144 red cards (single words and phrases) and 144 green cards (each
exactly one word):

```bash
npm run generate:cards
```

To generate a smaller number of each card type, pass `--count`:

```bash
npm run generate:cards -- --count 30
```

The script saves cards as `CardTemplate` nodes in Neo4j. It is safe to run
again: existing cards are matched instead of duplicated. It removes the
previously generated legacy seed cards, including multi-word green cards, but
leaves custom cards intact. The generated deck is capped at 144 cards of each
type.

The EJS page templates are in `pages/`. Account registration creates a `User`
node with a scrypt password hash. At startup, the server verifies its Neo4j
connection and ensures the required uniqueness constraints. Valid login
credentials create a session and redirect to `/setup`; that page requires
login. From setup, users can create a Standard
or Master game, or join one by its ID. In Standard mode, the judge rotates each
round. In Master mode, the room creator judges every round. Both creation and
joining add the signed-in user as a player and open the game page. The default
session store is in-memory and is intended for local development, not
production. Password recovery still needs to be implemented.

The pages use Bootstrap 5 styles from jsDelivr, with application-specific
colors and card styling in `public/styles.css`.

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
join order. Each round, the judge sees a green prompt and every other eligible
player submits one red card from their hand. The judge selects the winning red
card without seeing who submitted it. The winner earns one point; the next
round deals replacement red cards and rotates the judge. Green prompts are not
repeated until every green card has been used in that game. Games have no
score-based end condition; players keep playing until someone buys the Win item.

The store sells one-use Triple or Nothing and Reverse tokens. Triple or Nothing
costs one point; a player can use it with a submission to earn three points if
that card wins, otherwise the token is lost. Reverse costs two points; using it
with a submission reverses the judge rotation direction for following rounds,
even if that player does not win. Multiple Reverse tokens used in the same round
cancel in pairs. Reverse is available in Standard games, not Master games where
the creator remains judge every round.
Skip costs three points and can be used at any time during a Standard round to
make another non-judge player sit out. If that player already submitted, their
card returns to their hand. The judge may also use Skip. If every non-judge
player is skipped, the judge ends the round without a winner and play continues.
A custom-card item costs five points and lets a player choose red or green and
write up to 160 characters of card text. Custom cards are added to the shared
card library. A red card is also added to the buyer's hand; a green card is
queued as the next prompt in that game. The custom-card item is available in
both Standard and Master games.
A hand-size upgrade costs three points, permanently increases the buyer's red
card hand capacity by one for the current game, and deals one extra red card
immediately. Later round refills maintain the upgraded hand size. The Win item
costs ten points and immediately ends the game with the buyer as the winner. Any
player, including the judge, can buy it during an active game.

For example, create a game by sending `POST /api/games` with:

```json
{
  "name": "Friday game"
}
```

The response contains the new game's ID. Use it in the player and choice routes. Game, player, and card data are stored as Neo4j nodes; relationships connect games to players and players to played cards.

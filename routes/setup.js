const { randomInt, randomUUID } = require('crypto');
const express = require('express');
const { createSession } = require('../db/neo4j');

const router = express.Router();
const gameIdPattern = /^\d{3}(?:\/\d{3}){3}$/;

function normalizeGameId(value) {
  if (typeof value !== 'string') {
    return null;
  }

  const gameId = value.trim();
  if (/^\d{12}$/.test(gameId)) {
    return gameId;
  }
  if (!gameIdPattern.test(gameId)) {
    return null;
  }

  return gameId.replaceAll('/', '');
}

function formatGameId(gameId) {
  return gameId.match(/\d{3}/g).join('/');
}

function createGameId() {
  return randomInt(0, 1_000_000_000_000).toString().padStart(12, '0');
}

function isGameIdConflict(error) {
  return error.code === 'Neo.ClientError.Schema.ConstraintValidationFailed';
}

router.use((req, res, next) => {
  if (!req.session.user) {
    return res.redirect('/');
  }
  next();
});

router.post('/create', async (req, res, next) => {
  const gameMode = req.body?.gameMode || 'standard';
  if (gameMode !== 'standard' && gameMode !== 'master') {
    return res.redirect('/setup?error=invalid-game-mode');
  }

  const playerId = randomUUID();
  const createdAt = new Date().toISOString();
  const { id: userId, username } = req.session.user;
  const session = createSession();
  let gameId;
  let created = false;

  try {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      gameId = createGameId();
      try {
        await session.executeWrite((tx) =>
          tx.run(
            `CREATE (game:Game {
              id: $gameId,
              name: $gameName,
              creatorUserId: $userId,
              gameMode: $gameMode,
              nextPlayerOrder: 2,
              status: 'waiting',
              createdAt: $createdAt
            })
            CREATE (player:Player {
              id: $playerId,
              userId: $userId,
              gameId: $gameId,
              joinedOrder: 1,
              points: 0,
              tripleTokens: 0,
              name: $username
            })
            CREATE (game)-[:HAS_PLAYER]->(player)`,
            {
              gameId,
              gameName: `${username}'s game`,
              createdAt,
              gameMode,
              playerId,
              userId,
              username,
            }
          )
        );
        created = true;
        break;
      } catch (error) {
        if (!isGameIdConflict(error)) {
          throw error;
        }
      }
    }

    if (!created) {
      throw new Error('Unable to allocate a unique game ID after several attempts.');
    }
  } catch (error) {
    return next(error);
  } finally {
    await session.close();
  }

  res.redirect(`/game/${formatGameId(gameId)}`);
});

router.post('/join', async (req, res, next) => {
  const gameId = normalizeGameId(req.body?.gameId);
  if (!gameId) {
    return res.redirect('/setup?error=invalid-game-id');
  }

  const { id: userId, username } = req.session.user;
  const session = createSession();
  let gameExists = false;

  try {
    const result = await session.executeWrite((tx) =>
      tx.run(
        `MATCH (game:Game {id: $gameId, status: 'waiting'})
         OPTIONAL MATCH (game)-[:HAS_PLAYER]->(existingPlayer:Player)
         WITH game, count(existingPlayer) AS playerCount
         MERGE (player:Player {gameId: $gameId, userId: $userId})
         ON CREATE SET player.id = $playerId,
                       player.name = $username,
                       player.createdAt = $createdAt,
                       player.joinedOrder = playerCount + 1,
                       player.points = 0,
                       player.tripleTokens = 0,
                       game.nextPlayerOrder = playerCount + 2
         MERGE (game)-[:HAS_PLAYER]->(player)
         RETURN game.id AS gameId`,
        {
          gameId,
          userId,
          playerId: randomUUID(),
          username,
          createdAt: new Date().toISOString(),
        }
      )
    );
    gameExists = result.records.length > 0;
  } catch (error) {
    return next(error);
  } finally {
    await session.close();
  }

  if (!gameExists) {
    return res.redirect('/setup?error=game-not-found');
  }

  res.redirect(`/game/${formatGameId(gameId)}`);
});

module.exports = router;

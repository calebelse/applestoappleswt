const { randomUUID } = require('crypto');
const express = require('express');
const neo4j = require('neo4j-driver');
const { createSession } = require('../db/neo4j');

const router = express.Router();
const HAND_SIZE = 7;
const DEFAULT_WINNING_SCORE = 10;

function isGameId(value) {
  return typeof value === 'string' && /^\d{12}$/.test(value);
}

function toPlain(value) {
  if (Array.isArray(value)) {
    return value.map(toPlain);
  }
  if (value && typeof value === 'object') {
    if (typeof value.toNumber === 'function') {
      return value.toNumber();
    }
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, toPlain(item)])
    );
  }
  return value;
}

function redirectWithError(res, gameId, error) {
  return res.redirect(`/game/${gameId}?error=${error}`);
}

function isConstraintViolation(error) {
  return error.code === 'Neo.ClientError.Schema.ConstraintValidationFailed';
}

async function dealCards(tx, gameId, playerId, count) {
  if (count <= 0) {
    return;
  }
  const result = await tx.run(
    `MATCH (player:Player {id: $playerId, gameId: $gameId})
     MATCH (template:CardTemplate {type: 'red'})
     WHERE NOT EXISTS {
       MATCH (:Game {id: $gameId})-[:HAS_PLAYER]->(:Player)-[:HOLDS]->(held:GameCard)
       WHERE held.templateId = template.id
     }
     WITH player, template ORDER BY rand() LIMIT $count
     CREATE (card:GameCard {
       id: randomUUID(),
       templateId: template.id,
       name: template.name,
       type: 'red'
     })
     CREATE (player)-[:HOLDS]->(card)
     RETURN count(card) AS dealt`,
    { playerId, gameId, count: neo4j.int(count) }
  );
  const dealt = result.records[0]?.get('dealt').toNumber() || 0;
  if (dealt !== count) {
    throw new Error(
      `Could not deal ${count} unique red cards. Check that the card library has enough cards not already held in this game.`
    );
  }
}

async function startRound(tx, gameId, roundNumber, judgePlayerId) {
  const result = await tx.run(
    `MATCH (game:Game {id: $gameId, status: 'in_progress'})
     MATCH (prompt:CardTemplate {type: 'green'})
     OPTIONAL MATCH (game)-[:HAS_ROUND]->(previousRound:GameRound)-[:PROMPT]->(prompt)
     WITH game, prompt, count(previousRound) AS previousUses
     ORDER BY CASE WHEN previousUses = 0 THEN 0 ELSE 1 END, rand()
     LIMIT 1
     CREATE (round:GameRound {
       id: $roundId,
       gameId: $gameId,
       number: $roundNumber,
       judgePlayerId: $judgePlayerId,
       status: 'submitting',
       promptName: prompt.name,
       startedAt: $startedAt
     })
     CREATE (game)-[:HAS_ROUND]->(round)
     CREATE (round)-[:PROMPT]->(prompt)
     SET game.currentRound = $roundNumber,
         game.currentJudgePlayerId = $judgePlayerId
     RETURN properties(round) AS round`,
    {
      gameId,
      roundId: randomUUID(),
      roundNumber: neo4j.int(roundNumber),
      judgePlayerId,
      startedAt: new Date().toISOString(),
    }
  );

  if (result.records.length === 0) {
    throw new Error('No green cards are available. Generate the card library first.');
  }
  return toPlain(result.records[0].get('round'));
}

router.use((req, res, next) => {
  if (!req.session.user) {
    return res.redirect('/');
  }
  next();
});

router.get('/:first/:second/:third/:fourth', (req, res) => {
  const parts = [
    req.params.first,
    req.params.second,
    req.params.third,
    req.params.fourth,
  ];
  if (!parts.every((part) => /^\d{3}$/.test(part))) {
    return res.status(404).send('Game not found');
  }
  res.redirect(`/game/${parts.join('')}`);
});

router.get('/:gameId', async (req, res, next) => {
  const { gameId } = req.params;
  if (!isGameId(gameId)) {
    return res.status(404).send('Game not found');
  }

  const session = createSession();
  try {
    const view = await session.executeRead(async (tx) => {
      const gameResult = await tx.run(
        `MATCH (game:Game {id: $gameId})-[:HAS_PLAYER]->(member:Player {userId: $userId})
         RETURN properties(game) AS game`,
        { gameId, userId: req.session.user.id }
      );
      if (gameResult.records.length === 0) {
        return null;
      }

      const game = toPlain(gameResult.records[0].get('game'));
      const playersResult = await tx.run(
        `MATCH (:Game {id: $gameId})-[:HAS_PLAYER]->(player:Player)
         RETURN properties(player) AS player
         ORDER BY player.joinedOrder, player.createdAt, player.id`,
        { gameId }
      );
      const players = playersResult.records.map((record) =>
        toPlain(record.get('player'))
      );
      const currentPlayer = players.find(
        (player) => player.userId === req.session.user.id
      );
      const handResult = await tx.run(
        `MATCH (:Game {id: $gameId})-[:HAS_PLAYER]->(player:Player {userId: $userId})
         OPTIONAL MATCH (player)-[:HOLDS]->(card:GameCard)
         RETURN collect(properties(card)) AS cards`,
        { gameId, userId: req.session.user.id }
      );
      const roundResult = await tx.run(
        `MATCH (game:Game {id: $gameId})
         OPTIONAL MATCH (game)-[:HAS_ROUND]->(round:GameRound {number: game.currentRound})
         OPTIONAL MATCH (round)-[:PROMPT]->(prompt:CardTemplate)
         OPTIONAL MATCH (round)-[:HAS_SUBMISSION]->(submission:GameSubmission)
         OPTIONAL MATCH (submission)-[:USES]->(card:GameCard)
         RETURN properties(round) AS round,
                properties(prompt) AS prompt,
                collect(CASE WHEN submission IS NULL THEN null ELSE {
                  id: submission.id,
                  playerId: submission.playerId,
                  usedTriple: submission.usedTriple,
                  cardName: card.name
                } END) AS submissions`,
        { gameId }
      );
      const lastRoundResult = await tx.run(
        `MATCH (:Game {id: $gameId})-[:HAS_ROUND]->(round:GameRound {status: 'complete'})
         RETURN properties(round) AS lastRound
         ORDER BY round.number DESC
         LIMIT 1`,
        { gameId }
      );
      const roundRecord = roundResult.records[0];
      const round = toPlain(roundRecord?.get('round'));
      const lastRound = toPlain(
        lastRoundResult.records[0]?.get('lastRound')
      );
      const prompt = toPlain(roundRecord?.get('prompt'));
      const submissions = toPlain(roundRecord?.get('submissions') || []).filter(
        Boolean
      );
      const cards = toPlain(handResult.records[0]?.get('cards') || []).filter(
        Boolean
      );
      const isJudge =
        game.currentJudgePlayerId === currentPlayer?.id &&
        game.status === 'in_progress';
      const hasSubmitted = submissions.some(
        (submission) => submission.playerId === currentPlayer?.id
      );
      const errorMessages = {
        'not-creator':
          'Only the creator can start a waiting game with at least two players.',
        'game-not-waiting': 'This game has already started.',
        'not-allowed': 'You cannot perform that action in this game.',
        'not-enough-points': 'You need one point to buy Triple or Nothing.',
        'store-unavailable':
          'The store is only available before you submit this round.',
        'already-submitted': 'You have already submitted a card this round.',
        'no-triple-token': 'Buy Triple or Nothing before using it.',
        'all-cards-in':
          'Only the judge can choose a submitted card after everyone else has played.',
        'round-already-resolved': 'That round has already been resolved.',
        'invalid-submission': 'That submission cannot be selected.',
        'invalid-card': 'Choose a red card from your hand.',
        'game-not-found': 'Game not found.',
      };

      return {
        game,
        players,
        currentPlayer,
        cards,
        round,
        lastRound,
        prompt,
        submissions,
        isJudge,
        hasSubmitted,
        isCreator: game.creatorUserId === req.session.user.id,
        error: errorMessages[req.query.error],
      };
    });

    if (!view) {
      return res.status(404).send('Game not found');
    }
    res.render('game', {
      ...view,
      gameCode: view.game.id.match(/\d{3}/g).join('/'),
      submissionCount: view.submissions.length,
      expectedSubmissions:
        Math.max(view.players.length - 1, 0),
      gameName: view.game.name,
      username: req.session.user.username,
    });
  } catch (error) {
    next(error);
  } finally {
    await session.close();
  }
});

router.post('/:gameId/start', async (req, res, next) => {
  const { gameId } = req.params;
  if (!isGameId(gameId)) {
    return res.status(404).send('Game not found');
  }

  const session = createSession();
  try {
    const started = await session.executeWrite(async (tx) => {
      const result = await tx.run(
        `MATCH (game:Game {id: $gameId, status: 'waiting', creatorUserId: $userId})
         MATCH (game)-[:HAS_PLAYER]->(player:Player)
         WITH game, player ORDER BY player.joinedOrder, player.createdAt, player.id
         WITH game, collect(player) AS players
         WHERE size(players) >= 2
         MATCH (prompt:CardTemplate {type: 'green'})
         WITH game, players, prompt ORDER BY rand() LIMIT 1
         CREATE (round:GameRound {
           id: $roundId,
           gameId: $gameId,
           number: 1,
           judgePlayerId: players[0].id,
           status: 'submitting',
           promptName: prompt.name,
           startedAt: $startedAt
         })
         CREATE (game)-[:HAS_ROUND]->(round)
         CREATE (round)-[:PROMPT]->(prompt)
         SET game.status = 'in_progress',
             game.currentRound = 1,
             game.currentJudgePlayerId = players[0].id,
             game.pointsToWin = coalesce(game.pointsToWin, $pointsToWin)
         RETURN [player IN players | properties(player)] AS players`,
        {
          gameId,
          userId: req.session.user.id,
          roundId: randomUUID(),
          startedAt: new Date().toISOString(),
          pointsToWin: neo4j.int(DEFAULT_WINNING_SCORE),
        }
      );
      if (result.records.length === 0) {
        return false;
      }

      const players = toPlain(result.records[0].get('players'));
      for (const player of players) {
        await tx.run(
          `MATCH (player:Player {id: $playerId, gameId: $gameId})
           SET player.points = coalesce(player.points, 0),
               player.tripleTokens = coalesce(player.tripleTokens, 0)`,
          { playerId: player.id, gameId }
        );
        await dealCards(tx, gameId, player.id, HAND_SIZE);
      }
      return true;
    });

    if (!started) {
      return redirectWithError(res, gameId, 'not-creator');
    }
    res.redirect(`/game/${gameId}`);
  } catch (error) {
    next(error);
  } finally {
    await session.close();
  }
});

router.post('/:gameId/store/buy', async (req, res, next) => {
  const { gameId } = req.params;
  if (!isGameId(gameId)) {
    return res.status(404).send('Game not found');
  }

  const session = createSession();
  try {
    const result = await session.executeWrite((tx) =>
      tx.run(
        `MATCH (game:Game {id: $gameId, status: 'in_progress'})
         MATCH (game)-[:HAS_PLAYER]->(player:Player {userId: $userId})
         MATCH (game)-[:HAS_ROUND]->(round:GameRound {number: game.currentRound, status: 'submitting'})
         OPTIONAL MATCH (round)-[:HAS_SUBMISSION]->(existing:GameSubmission {playerId: player.id})
         WITH game, player, existing
         WHERE player.id <> game.currentJudgePlayerId
           AND existing IS NULL
           AND coalesce(player.points, 0) >= 1
         SET player.points = player.points - 1,
             player.tripleTokens = coalesce(player.tripleTokens, 0) + 1
         RETURN player.id AS playerId`,
        { gameId, userId: req.session.user.id }
      )
    );
    if (result.records.length === 0) {
      return redirectWithError(res, gameId, 'store-unavailable');
    }
    res.redirect(`/game/${gameId}`);
  } catch (error) {
    next(error);
  } finally {
    await session.close();
  }
});

router.post('/:gameId/submit', async (req, res, next) => {
  const { gameId } = req.params;
  const cardId =
    typeof req.body?.cardId === 'string' ? req.body.cardId : '';
  const useTriple = req.body?.useTriple === 'on';
  if (!isGameId(gameId)) {
    return res.status(404).send('Game not found');
  }
  if (!cardId) {
    return redirectWithError(res, gameId, 'invalid-card');
  }

  const session = createSession();
  try {
    const result = await session.executeWrite((tx) =>
      tx.run(
        `MATCH (game:Game {id: $gameId, status: 'in_progress'})
         MATCH (game)-[:HAS_PLAYER]->(player:Player {userId: $userId})
         MATCH (game)-[:HAS_ROUND]->(round:GameRound {number: game.currentRound, status: 'submitting'})
         MATCH (player)-[holds:HOLDS]->(card:GameCard {id: $cardId, type: 'red'})
         OPTIONAL MATCH (round)-[:HAS_SUBMISSION]->(existing:GameSubmission {playerId: player.id})
         WITH game, player, round, holds, card, existing
         WHERE player.id <> game.currentJudgePlayerId
           AND existing IS NULL
           AND (NOT $useTriple OR coalesce(player.tripleTokens, 0) > 0)
         CREATE (submission:GameSubmission {
           id: $submissionId,
           gameId: $gameId,
           round: game.currentRound,
           playerId: player.id,
           playerName: player.name,
           usedTriple: $useTriple,
           submittedAt: $submittedAt
         })
         CREATE (round)-[:HAS_SUBMISSION]->(submission)
         CREATE (submission)-[:USES]->(card)
         DELETE holds
         SET player.tripleTokens =
           coalesce(player.tripleTokens, 0) - CASE WHEN $useTriple THEN 1 ELSE 0 END
         RETURN submission.id AS id`,
        {
          gameId,
          userId: req.session.user.id,
          cardId,
          useTriple,
          submissionId: randomUUID(),
          submittedAt: new Date().toISOString(),
        }
      )
    );
    if (result.records.length === 0) {
      return redirectWithError(res, gameId, 'not-allowed');
    }
    res.redirect(`/game/${gameId}`);
  } catch (error) {
    if (isConstraintViolation(error)) {
      return redirectWithError(res, gameId, 'already-submitted');
    }
    next(error);
  } finally {
    await session.close();
  }
});

router.post('/:gameId/resolve', async (req, res, next) => {
  const { gameId } = req.params;
  const submissionId =
    typeof req.body?.submissionId === 'string' ? req.body.submissionId : '';
  if (!isGameId(gameId)) {
    return res.status(404).send('Game not found');
  }
  if (!submissionId) {
    return redirectWithError(res, gameId, 'invalid-submission');
  }

  const session = createSession();
  try {
    const outcome = await session.executeWrite(async (tx) => {
      const voteResult = await tx.run(
        `MATCH (game:Game {id: $gameId, status: 'in_progress'})
         MATCH (game)-[:HAS_PLAYER]->(judge:Player {userId: $userId, id: game.currentJudgePlayerId})
         MATCH (game)-[:HAS_ROUND]->(round:GameRound {number: game.currentRound, status: 'submitting'})
         MATCH (round)-[:HAS_SUBMISSION]->(winnerSubmission:GameSubmission {id: $submissionId})
         MATCH (game)-[:HAS_PLAYER]->(member:Player)
         WITH game, round, judge, winnerSubmission, count(member) AS playerCount
         MATCH (round)-[:HAS_SUBMISSION]->(submitted:GameSubmission)
         WITH game, round, judge, winnerSubmission, playerCount, count(submitted) AS submittedCount
         WHERE submittedCount = playerCount - 1
         CREATE (resolution:GameRoundResolution {
           id: $resolutionId,
           gameId: $gameId,
           round: game.currentRound,
           resolvedAt: $resolvedAt
         })
         CREATE (round)-[:HAS_RESOLUTION]->(resolution)
         MATCH (game)-[:HAS_PLAYER]->(winner:Player {id: winnerSubmission.playerId})
         RETURN game.currentRound AS roundNumber,
                game.pointsToWin AS pointsToWin,
                judge.id AS judgePlayerId,
                properties(winner) AS winner,
                winnerSubmission.usedTriple AS usedTriple,
                winnerSubmission.playerName AS winnerName,
                winnerSubmission.id AS submissionId`,
        {
          gameId,
          userId: req.session.user.id,
          submissionId,
          resolutionId: randomUUID(),
          resolvedAt: new Date().toISOString(),
        }
      );
      if (voteResult.records.length === 0) {
        return null;
      }

      const vote = toPlain(voteResult.records[0].toObject());
      const pointsAwarded = vote.usedTriple ? 3 : 1;
      const scoreResult = await tx.run(
        `MATCH (game:Game {id: $gameId})
         MATCH (game)-[:HAS_PLAYER]->(winner:Player {id: $winnerPlayerId})
         MATCH (game)-[:HAS_ROUND]->(round:GameRound {number: $roundNumber})
         MATCH (round)-[:HAS_RESOLUTION]->(resolution:GameRoundResolution)
         SET winner.points = coalesce(winner.points, 0) + $pointsAwarded,
             round.status = 'complete',
             round.winnerPlayerId = winner.id,
             round.winnerName = winner.name,
             round.pointsAwarded = $pointsAwarded,
             round.completedAt = $completedAt,
             resolution.winnerPlayerId = winner.id
         WITH game, winner, round
         SET game.status = CASE
               WHEN winner.points >= game.pointsToWin THEN 'completed'
               ELSE game.status
             END,
             game.winnerUserId = CASE
               WHEN winner.points >= game.pointsToWin THEN winner.userId
               ELSE game.winnerUserId
             END
         RETURN properties(game) AS game,
                properties(winner) AS winner,
                properties(round) AS round`,
        {
          gameId,
          winnerPlayerId: vote.winner.id,
          roundNumber: neo4j.int(vote.roundNumber),
          pointsAwarded: neo4j.int(pointsAwarded),
          completedAt: new Date().toISOString(),
        }
      );
      const score = toPlain(scoreResult.records[0].toObject());

      await tx.run(
        `MATCH (round:GameRound {gameId: $gameId, number: $roundNumber})
         OPTIONAL MATCH (round)-[:HAS_SUBMISSION]->(submission:GameSubmission)
         OPTIONAL MATCH (submission)-[:USES]->(card:GameCard)
         DETACH DELETE submission, card`,
        { gameId, roundNumber: neo4j.int(vote.roundNumber) }
      );

      let nextRound = null;
      if (score.game.status !== 'completed') {
        const playersResult = await tx.run(
          `MATCH (:Game {id: $gameId})-[:HAS_PLAYER]->(player:Player)
           RETURN properties(player) AS player
           ORDER BY player.joinedOrder, player.createdAt, player.id`,
          { gameId }
        );
        const players = playersResult.records.map((record) =>
          toPlain(record.get('player'))
        );
        const judgeIndex = players.findIndex(
          (player) => player.id === vote.judgePlayerId
        );
        if (players.length < 2 || judgeIndex < 0) {
          throw new Error('Could not determine the next judge for this game.');
        }
        const nextJudge = players[(judgeIndex + 1) % players.length];
        const nextRoundNumber = vote.roundNumber + 1;
        nextRound = await startRound(
          tx,
          gameId,
          nextRoundNumber,
          nextJudge.id
        );

        for (const player of players) {
          const handResult = await tx.run(
            `MATCH (player:Player {id: $playerId, gameId: $gameId})
             OPTIONAL MATCH (player)-[:HOLDS]->(card:GameCard)
             RETURN count(card) AS handSize`,
            { playerId: player.id, gameId }
          );
          const handSize = handResult.records[0].get('handSize').toNumber();
          await dealCards(tx, gameId, player.id, HAND_SIZE - handSize);
        }
      }

      return {
        game: score.game,
        winner: score.winner,
        round: score.round,
        pointsAwarded,
        nextRound,
      };
    });

    if (!outcome) {
      return redirectWithError(res, gameId, 'all-cards-in');
    }
    res.redirect(`/game/${gameId}`);
  } catch (error) {
    if (isConstraintViolation(error)) {
      return redirectWithError(res, gameId, 'round-already-resolved');
    }
    next(error);
  } finally {
    await session.close();
  }
});

module.exports = router;

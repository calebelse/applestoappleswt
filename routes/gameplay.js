const { randomUUID } = require('crypto');
const express = require('express');
const neo4j = require('neo4j-driver');
const { createSession } = require('../db/neo4j');

const router = express.Router();
const HAND_SIZE = 7;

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
  const queueResult = await tx.run(
    `MATCH (game:Game {id: $gameId, status: 'in_progress'})
     RETURN coalesce(game.customPromptQueue, []) AS promptQueue`,
    { gameId }
  );
  const promptQueue = toPlain(
    queueResult.records[0]?.get('promptQueue') || []
  );
  let promptId;
  const usesQueuedPrompt = promptQueue.length > 0;

  if (usesQueuedPrompt) {
    promptId = promptQueue[0];
    const customPromptResult = await tx.run(
      `MATCH (prompt:CardTemplate {id: $promptId, type: 'green'})
       RETURN prompt.id AS promptId`,
      { promptId }
    );
    if (customPromptResult.records.length === 0) {
      throw new Error('A queued custom green card could not be found.');
    }
  } else {
    const promptResult = await tx.run(
      `MATCH (game:Game {id: $gameId, status: 'in_progress'})
       MATCH (prompt:CardTemplate {type: 'green'})
       OPTIONAL MATCH (game)-[:HAS_ROUND]->(previousRound:GameRound)-[:PROMPT]->(prompt)
       WITH prompt, count(previousRound) AS previousUses
       ORDER BY CASE WHEN previousUses = 0 THEN 0 ELSE 1 END, rand()
       LIMIT 1
       RETURN prompt.id AS promptId`,
      { gameId }
    );
    if (promptResult.records.length === 0) {
      throw new Error('No green cards are available. Generate the card library first.');
    }
    promptId = promptResult.records[0].get('promptId');
  }

  const result = await tx.run(
    `MATCH (game:Game {id: $gameId, status: 'in_progress'})
     MATCH (prompt:CardTemplate {id: $promptId, type: 'green'})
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
         game.currentJudgePlayerId = $judgePlayerId,
         game.customPromptQueue = CASE
           WHEN $usesQueuedPrompt THEN tail(coalesce(game.customPromptQueue, []))
           ELSE coalesce(game.customPromptQueue, [])
         END
     RETURN properties(round) AS round`,
    {
      gameId,
      promptId,
      roundId: randomUUID(),
      roundNumber: neo4j.int(roundNumber),
      judgePlayerId,
      usesQueuedPrompt,
      startedAt: new Date().toISOString(),
    }
  );

  if (result.records.length === 0) {
    throw new Error('Could not create the next game round.');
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
                  usedReverse: submission.usedReverse,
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
      const skippedPlayerIds = round?.skippedPlayerIds || [];
      const isSkipped = skippedPlayerIds.includes(currentPlayer?.id);
      const errorMessages = {
        'not-creator':
          'Only the creator can start a waiting game with at least two players.',
        'game-not-waiting': 'This game has already started.',
        'not-allowed':
          'You cannot submit that card or use the selected power-up in this game.',
        'not-enough-points': 'You need one point to buy Triple or Nothing.',
        'store-unavailable':
          'You cannot buy that item right now. Check your points and eligibility.',
        'invalid-store-item': 'Choose a valid store item.',
        'invalid-custom-card':
          'Enter a red or green card with text between 1 and 160 characters.',
        'custom-card-unavailable':
          'You cannot create that card right now. Check your points, card text, and round status.',
        'skip-unavailable':
          'Skip is unavailable. The round may have ended or the target may not be eligible.',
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
        isSkipped,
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
        Math.max(
          view.players.length -
            1 -
            (view.round?.skippedPlayerIds?.length || 0),
          0
        ),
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
         WITH game, players,
              CASE WHEN game.gameMode = 'master'
                THEN head([member IN players WHERE member.userId = game.creatorUserId])
                ELSE players[0]
              END AS judge
         MATCH (prompt:CardTemplate {type: 'green'})
         WITH game, players, judge, prompt ORDER BY rand() LIMIT 1
         CREATE (round:GameRound {
           id: $roundId,
           gameId: $gameId,
           number: 1,
           judgePlayerId: judge.id,
           status: 'submitting',
           promptName: prompt.name,
           startedAt: $startedAt
         })
         CREATE (game)-[:HAS_ROUND]->(round)
         CREATE (round)-[:PROMPT]->(prompt)
         SET game.status = 'in_progress',
             game.currentRound = 1,
             game.currentJudgePlayerId = judge.id,
             game.judgeDirection = coalesce(game.judgeDirection, 1)
         RETURN [player IN players | properties(player)] AS players`,
        {
          gameId,
          userId: req.session.user.id,
          roundId: randomUUID(),
          startedAt: new Date().toISOString(),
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
               player.handSize = coalesce(player.handSize, $handSize),
             player.tripleTokens = coalesce(player.tripleTokens, 0),
               player.reverseTokens = coalesce(player.reverseTokens, 0),
               player.skipTokens = coalesce(player.skipTokens, 0)`,
          { playerId: player.id, gameId, handSize: neo4j.int(HAND_SIZE) }
        );
        await dealCards(
          tx,
          gameId,
          player.id,
          player.handSize || HAND_SIZE
        );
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
  const item = req.body?.item;
  if (!isGameId(gameId)) {
    return res.status(404).send('Game not found');
  }
  if (
    item !== 'triple' &&
    item !== 'reverse' &&
    item !== 'skip' &&
    item !== 'hand-size' &&
    item !== 'win'
  ) {
    return redirectWithError(res, gameId, 'invalid-store-item');
  }

  const session = createSession();
  try {
    const result = await session.executeWrite(async (tx) => {
      if (item === 'win') {
        return tx.run(
          `MATCH (game:Game {id: $gameId, status: 'in_progress'})
           MATCH (game)-[:HAS_PLAYER]->(player:Player {userId: $userId})
           WHERE coalesce(player.points, 0) >= 10
           SET player.points = player.points - 10,
               game.status = 'completed',
               game.winnerUserId = player.userId
           RETURN player.id AS playerId`,
          { gameId, userId: req.session.user.id }
        );
      }

      const purchase = await tx.run(
        `MATCH (game:Game {id: $gameId, status: 'in_progress'})
         MATCH (game)-[:HAS_PLAYER]->(player:Player {userId: $userId})
         MATCH (game)-[:HAS_ROUND]->(round:GameRound {number: game.currentRound, status: 'submitting'})
         OPTIONAL MATCH (round)-[:HAS_SUBMISSION]->(existing:GameSubmission {playerId: player.id})
         WITH game, player, round, existing
         WHERE ($item = 'skip' OR (player.id <> game.currentJudgePlayerId AND existing IS NULL))
           AND ($item <> 'reverse' OR coalesce(game.gameMode, 'standard') = 'standard')
           AND ($item <> 'skip' OR (
             coalesce(game.gameMode, 'standard') = 'standard'
             AND NOT player.id IN coalesce(round.skippedPlayerIds, [])
           ))
           AND coalesce(player.points, 0) >= CASE
             WHEN $item = 'skip' THEN 3
             WHEN $item = 'reverse' THEN 2
             WHEN $item = 'hand-size' THEN 3
             ELSE 1
           END
         SET player.points = player.points - CASE
               WHEN $item = 'skip' THEN 3
               WHEN $item = 'reverse' THEN 2
               WHEN $item = 'hand-size' THEN 3
               ELSE 1
             END,
             player.handSize = coalesce(player.handSize, $defaultHandSize)
               + CASE WHEN $item = 'hand-size' THEN 1 ELSE 0 END,
             player.tripleTokens = coalesce(player.tripleTokens, 0) + CASE WHEN $item = 'triple' THEN 1 ELSE 0 END,
             player.reverseTokens = coalesce(player.reverseTokens, 0) + CASE WHEN $item = 'reverse' THEN 1 ELSE 0 END,
             player.skipTokens = coalesce(player.skipTokens, 0) + CASE WHEN $item = 'skip' THEN 1 ELSE 0 END
         RETURN player.id AS playerId`,
        {
          gameId,
          userId: req.session.user.id,
          item,
          defaultHandSize: neo4j.int(HAND_SIZE),
        }
      );
      if (item === 'hand-size' && purchase.records.length > 0) {
        await dealCards(
          tx,
          gameId,
          purchase.records[0].get('playerId'),
          1
        );
      }
      return purchase;
    });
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

router.post('/:gameId/store/create-card', async (req, res, next) => {
  const { gameId } = req.params;
  const cardType = req.body?.cardType;
  const cardName =
    typeof req.body?.cardName === 'string' ? req.body.cardName.trim() : '';
  if (!isGameId(gameId)) {
    return res.status(404).send('Game not found');
  }
  if (
    (cardType !== 'red' && cardType !== 'green') ||
    cardName.length === 0 ||
    cardName.length > 160
  ) {
    return redirectWithError(res, gameId, 'invalid-custom-card');
  }

  const session = createSession();
  try {
    const created = await session.executeWrite(async (tx) => {
      const result = await tx.run(
        `MATCH (game:Game {id: $gameId, status: 'in_progress'})
         MATCH (game)-[:HAS_PLAYER]->(player:Player {userId: $userId})
         MATCH (game)-[:HAS_ROUND]->(round:GameRound {number: game.currentRound, status: 'submitting'})
         OPTIONAL MATCH (round)-[:HAS_SUBMISSION]->(existing:GameSubmission {playerId: player.id})
         WITH game, player, round, existing
         WHERE player.id <> game.currentJudgePlayerId
           AND existing IS NULL
           AND NOT player.id IN coalesce(round.skippedPlayerIds, [])
           AND coalesce(player.points, 0) >= 5
           AND ($cardType <> 'red' OR NOT EXISTS {
             MATCH (:Game {id: $gameId})-[:HAS_PLAYER]->(:Player)-[:HOLDS]->(held:GameCard)
             WHERE held.name = $cardName
           })
         MERGE (template:CardTemplate {type: $cardType, name: $cardName})
         ON CREATE SET template.id = $templateId,
                       template.createdAt = $createdAt
         ON MATCH SET template.id = coalesce(template.id, $templateId),
                      template.createdAt = coalesce(template.createdAt, $createdAt)
         SET player.points = player.points - 5
         FOREACH (_ IN CASE WHEN $cardType = 'red' THEN [1] ELSE [] END |
           CREATE (card:GameCard {
             id: $gameCardId,
             templateId: template.id,
             name: template.name,
             type: 'red'
           })
           CREATE (player)-[:HOLDS]->(card)
         )
         SET game.customPromptQueue = CASE
           WHEN $cardType = 'green'
             THEN coalesce(game.customPromptQueue, []) + template.id
           ELSE coalesce(game.customPromptQueue, [])
         END
         RETURN template.id AS templateId`,
        {
          gameId,
          userId: req.session.user.id,
          cardType,
          cardName,
          templateId: randomUUID(),
          gameCardId: randomUUID(),
          createdAt: new Date().toISOString(),
        }
      );
      return result.records.length > 0;
    });

    if (!created) {
      return redirectWithError(res, gameId, 'custom-card-unavailable');
    }
    res.redirect(`/game/${gameId}`);
  } catch (error) {
    next(error);
  } finally {
    await session.close();
  }
});

router.post('/:gameId/store/use-skip', async (req, res, next) => {
  const { gameId } = req.params;
  const targetPlayerId =
    typeof req.body?.targetPlayerId === 'string'
      ? req.body.targetPlayerId
      : '';
  if (!isGameId(gameId)) {
    return res.status(404).send('Game not found');
  }
  if (!targetPlayerId) {
    return redirectWithError(res, gameId, 'skip-unavailable');
  }

  const session = createSession();
  try {
    const result = await session.executeWrite((tx) =>
      tx.run(
        `MATCH (game:Game {id: $gameId, status: 'in_progress'})
         MATCH (game)-[:HAS_PLAYER]->(player:Player {userId: $userId})
         MATCH (game)-[:HAS_ROUND]->(round:GameRound {number: game.currentRound, status: 'submitting'})
         MATCH (game)-[:HAS_PLAYER]->(target:Player {id: $targetPlayerId})
         OPTIONAL MATCH (round)-[:HAS_SUBMISSION]->(targetSubmission:GameSubmission {playerId: target.id})
         OPTIONAL MATCH (targetSubmission)-[:USES]->(card:GameCard)
         WITH game, player, round, target, targetSubmission, card
         WHERE coalesce(game.gameMode, 'standard') = 'standard'
           AND player.id <> target.id
           AND target.id <> game.currentJudgePlayerId
           AND NOT target.id IN coalesce(round.skippedPlayerIds, [])
           AND coalesce(player.skipTokens, 0) > 0
         SET player.skipTokens = player.skipTokens - 1,
             round.skippedPlayerIds = coalesce(round.skippedPlayerIds, []) + target.id,
             target.tripleTokens = coalesce(target.tripleTokens, 0)
               + CASE WHEN coalesce(targetSubmission.usedTriple, false) THEN 1 ELSE 0 END,
             target.reverseTokens = coalesce(target.reverseTokens, 0)
               + CASE WHEN coalesce(targetSubmission.usedReverse, false) THEN 1 ELSE 0 END
         FOREACH (restoredCard IN CASE WHEN card IS NULL THEN [] ELSE [card] END |
           CREATE (target)-[:HOLDS]->(restoredCard)
         )
         FOREACH (submission IN CASE WHEN targetSubmission IS NULL THEN [] ELSE [targetSubmission] END |
           DETACH DELETE submission
         )
         RETURN target.id AS targetPlayerId`,
        {
          gameId,
          userId: req.session.user.id,
          targetPlayerId,
        }
      )
    );
    if (result.records.length === 0) {
      return redirectWithError(res, gameId, 'skip-unavailable');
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
  const useReverse = req.body?.useReverse === 'on';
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
           AND NOT player.id IN coalesce(round.skippedPlayerIds, [])
           AND (NOT $useTriple OR coalesce(player.tripleTokens, 0) > 0)
           AND (NOT $useReverse OR (
             coalesce(game.gameMode, 'standard') = 'standard'
             AND coalesce(player.reverseTokens, 0) > 0
           ))
         CREATE (submission:GameSubmission {
           id: $submissionId,
           gameId: $gameId,
           round: game.currentRound,
           playerId: player.id,
           playerName: player.name,
           usedTriple: $useTriple,
           usedReverse: $useReverse,
           submittedAt: $submittedAt
         })
         CREATE (round)-[:HAS_SUBMISSION]->(submission)
         CREATE (submission)-[:USES]->(card)
         DELETE holds
         SET player.tripleTokens =
               coalesce(player.tripleTokens, 0) - CASE WHEN $useTriple THEN 1 ELSE 0 END,
             player.reverseTokens =
               coalesce(player.reverseTokens, 0) - CASE WHEN $useReverse THEN 1 ELSE 0 END
         RETURN submission.id AS id`,
        {
          gameId,
          userId: req.session.user.id,
          cardId,
          useTriple,
          useReverse,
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

  const session = createSession();
  try {
    const outcome = await session.executeWrite(async (tx) => {
      const voteResult = await tx.run(
        `MATCH (game:Game {id: $gameId, status: 'in_progress'})
         MATCH (game)-[:HAS_PLAYER]->(judge:Player {userId: $userId, id: game.currentJudgePlayerId})
         MATCH (game)-[:HAS_ROUND]->(round:GameRound {number: game.currentRound, status: 'submitting'})
         MATCH (game)-[:HAS_PLAYER]->(member:Player)
         WITH game, round, judge, count(member) AS playerCount
         OPTIONAL MATCH (round)-[:HAS_SUBMISSION]->(submitted:GameSubmission)
         WITH game, round, judge, playerCount, collect(submitted) AS submittedRecords
         WITH game, round, judge, playerCount,
              [submission IN submittedRecords WHERE submission IS NOT NULL] AS submissions,
              coalesce(round.skippedPlayerIds, []) AS skippedPlayerIds
         WHERE size(submissions) = playerCount - 1 - size(skippedPlayerIds)
           AND (
             ($submissionId = '' AND size(submissions) = 0)
             OR any(submission IN submissions WHERE submission.id = $submissionId)
           )
         WITH game, round, judge, submissions,
              head([submission IN submissions WHERE submission.id = $submissionId]) AS winnerSubmission,
              reduce(reverseUses = 0, submission IN submissions |
                reverseUses + CASE WHEN submission.usedReverse THEN 1 ELSE 0 END
              ) AS reverseUses
         CREATE (resolution:GameRoundResolution {
           id: $resolutionId,
           gameId: $gameId,
           round: game.currentRound,
           resolvedAt: $resolvedAt
         })
         CREATE (round)-[:HAS_RESOLUTION]->(resolution)
         OPTIONAL MATCH (game)-[:HAS_PLAYER]->(winner:Player {id: winnerSubmission.playerId})
         RETURN game.currentRound AS roundNumber,
                game.gameMode AS gameMode,
                game.creatorUserId AS creatorUserId,
                reverseUses,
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
      const pointsAwarded = vote.winner
        ? vote.usedTriple
          ? 3
          : 1
        : 0;
      const scoreResult = vote.winner
        ? await tx.run(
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
                 resolution.winnerPlayerId = winner.id,
                 game.judgeDirection = CASE
                   WHEN $reverseUses % 2 = 1 THEN -coalesce(game.judgeDirection, 1)
                   ELSE coalesce(game.judgeDirection, 1)
                 END
             RETURN properties(game) AS game,
                    properties(winner) AS winner,
                    properties(round) AS round`,
            {
              gameId,
              winnerPlayerId: vote.winner.id,
              roundNumber: neo4j.int(vote.roundNumber),
              pointsAwarded: neo4j.int(pointsAwarded),
              reverseUses: neo4j.int(vote.reverseUses),
              completedAt: new Date().toISOString(),
            }
          )
        : await tx.run(
            `MATCH (game:Game {id: $gameId})
             MATCH (game)-[:HAS_ROUND]->(round:GameRound {number: $roundNumber})
             MATCH (round)-[:HAS_RESOLUTION]->(resolution:GameRoundResolution)
             SET round.status = 'complete',
                 round.pointsAwarded = 0,
                 round.completedAt = $completedAt,
                 game.judgeDirection = CASE
                   WHEN $reverseUses % 2 = 1 THEN -coalesce(game.judgeDirection, 1)
                   ELSE coalesce(game.judgeDirection, 1)
                 END
             RETURN properties(game) AS game,
                    null AS winner,
                    properties(round) AS round`,
            {
              gameId,
              roundNumber: neo4j.int(vote.roundNumber),
              reverseUses: neo4j.int(vote.reverseUses),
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
        const nextJudge =
          vote.gameMode === 'master'
            ? players.find((player) => player.userId === vote.creatorUserId)
            : players[
                (judgeIndex +
                  score.game.judgeDirection +
                  players.length) %
                  players.length
              ];
        if (!nextJudge) {
          throw new Error('Could not determine the next judge for this game.');
        }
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
          await dealCards(
            tx,
            gameId,
            player.id,
            (player.handSize || HAND_SIZE) - handSize
          );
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

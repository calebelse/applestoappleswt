const neo4j = require('neo4j-driver');

let driver;

function getDriver() {
  if (driver) {
    return driver;
  }

  const { NEO4J_URI, NEO4J_USERNAME, NEO4J_PASSWORD } = process.env;
  if (!NEO4J_URI || !NEO4J_USERNAME || !NEO4J_PASSWORD) {
    throw new Error(
      'Set NEO4J_URI, NEO4J_USERNAME, and NEO4J_PASSWORD in your .env file.'
    );
  }

  driver = neo4j.driver(
    NEO4J_URI,
    neo4j.auth.basic(NEO4J_USERNAME, NEO4J_PASSWORD)
  );
  return driver;
}

function createSession() {
  return getDriver().session({
    database: process.env.NEO4J_DATABASE || 'neo4j',
  });
}

function verifyConnectivity() {
  return getDriver().verifyConnectivity();
}

async function ensureSchema() {
  const session = createSession();
  try {
    await session.run(
      'CREATE CONSTRAINT user_username_unique IF NOT EXISTS FOR (user:User) REQUIRE user.username IS UNIQUE'
    );
    await session.run(
      'CREATE CONSTRAINT game_id_unique IF NOT EXISTS FOR (game:Game) REQUIRE game.id IS UNIQUE'
    );
    await session.run(
      'CREATE CONSTRAINT card_template_type_name_unique IF NOT EXISTS FOR (card:CardTemplate) REQUIRE (card.type, card.name) IS UNIQUE'
    );
    await session.run(
      'CREATE CONSTRAINT game_round_number_unique IF NOT EXISTS FOR (round:GameRound) REQUIRE (round.gameId, round.number) IS UNIQUE'
    );
    await session.run(
      'CREATE CONSTRAINT game_round_resolution_unique IF NOT EXISTS FOR (resolution:GameRoundResolution) REQUIRE (resolution.gameId, resolution.round) IS UNIQUE'
    );
    await session.run(
      'CREATE CONSTRAINT game_submission_player_unique IF NOT EXISTS FOR (submission:GameSubmission) REQUIRE (submission.gameId, submission.round, submission.playerId) IS UNIQUE'
    );
    await session.run(
      'CREATE CONSTRAINT game_card_id_unique IF NOT EXISTS FOR (card:GameCard) REQUIRE card.id IS UNIQUE'
    );
  } finally {
    await session.close();
  }
}

function closeDriver() {
  return driver ? driver.close() : Promise.resolve();
}

module.exports = {
  closeDriver,
  createSession,
  ensureSchema,
  verifyConnectivity,
};

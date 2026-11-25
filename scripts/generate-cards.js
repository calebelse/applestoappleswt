require('dotenv').config();

const { randomUUID } = require('crypto');
const {
  closeDriver,
  createSession,
  ensureSchema,
  verifyConnectivity,
} = require('../db/neo4j');

const redWords = [
  'Avalanche',
  'Backpack',
  'Carousel',
  'Dragon',
  'Earthquake',
  'Fireworks',
  'Giraffe',
  'Helicopter',
  'Jellyfish',
  'Kangaroo',
  'Lighthouse',
  'Marshmallow',
  'Nightmare',
  'Orchestra',
  'Pineapple',
  'Quicksand',
  'Rollercoaster',
  'Spaceship',
  'Thunderstorm',
  'Umbrella',
  'Volcano',
  'Waterfall',
  'Xylophone',
  'Yo-yo',
];

const redPhraseAdjectives = [
  'Accidental',
  'Brilliant',
  'Crumbling',
  'Dramatic',
  'Enormous',
  'Fidgety',
  'Glittering',
  'Invisible',
  'Mysterious',
  'Unstoppable',
];

const redPhraseNouns = [
  'Balloon',
  'Banana',
  'Cat',
  'Crown',
  'Detective',
  'Disco',
  'Elevator',
  'Garden',
  'Hamster',
  'Pancake',
  'Penguin',
  'Telescope',
];

const greenWords = [
  'Amazing',
  'Ancient',
  'Awkward',
  'Bashful',
  'Bouncy',
  'Brave',
  'Bright',
  'Calm',
  'Careful',
  'Cheerful',
  'Clumsy',
  'Colorful',
  'Curious',
  'Daring',
  'Dazzling',
  'Delightful',
  'Dizzy',
  'Dramatic',
  'Eager',
  'Elegant',
  'Enormous',
  'Excited',
  'Fancy',
  'Fearless',
  'Fierce',
  'Fluffy',
  'Fortunate',
  'Friendly',
  'Frosty',
  'Funny',
  'Gentle',
  'Gigantic',
  'Gleaming',
  'Glorious',
  'Goofy',
  'Graceful',
  'Grumpy',
  'Handy',
  'Happy',
  'Helpful',
  'Hilarious',
  'Honest',
  'Hungry',
  'Icy',
  'Incredible',
  'Jazzy',
  'Jolly',
  'Jumpy',
  'Kind',
  'Lively',
  'Lucky',
  'Luminous',
  'Majestic',
  'Mellow',
  'Mighty',
  'Mischievous',
  'Misty',
  'Mysterious',
  'Nervous',
  'Nice',
  'Nimble',
  'Noisy',
  'Odd',
  'Optimistic',
  'Patient',
  'Peaceful',
  'Perfect',
  'Perplexed',
  'Playful',
  'Polite',
  'Powerful',
  'Precious',
  'Proud',
  'Quick',
  'Quiet',
  'Radiant',
  'Rare',
  'Remarkable',
  'Ridiculous',
  'Robust',
  'Romantic',
  'Rowdy',
  'Rusty',
  'Salty',
  'Sassy',
  'Scary',
  'Selfless',
  'Shiny',
  'Silly',
  'Restless',
  'Slippery',
  'Smart',
  'Smelly',
  'Smiley',
  'Sneaky',
  'Sparkly',
  'Spicy',
  'Spooky',
  'Sturdy',
  'Sunny',
  'Superb',
  'Surprised',
  'Swift',
  'Tactful',
  'Talented',
  'Tame',
  'Tasty',
  'Thankful',
  'Thoughtful',
  'Tiny',
  'Tough',
  'Tricky',
  'Trusty',
  'Unusual',
  'Valiant',
  'Vast',
  'Vibrant',
  'Victorious',
  'Wacky',
  'Warm',
  'Whimsical',
  'Wild',
  'Wise',
  'Witty',
  'Wonderful',
  'Worried',
  'Wobbly',
  'Zany',
  'Zealous',
  'Zesty',
  'Agile',
  'Beaming',
  'Charming',
  'Clever',
  'Drowsy',
  'Earnest',
  'Fearful',
  'Generous',
  'Hopeful',
  'Itchy',
  'Jealous',
  'Magical',
  'Neat',
  'Sleepy',
  'Thirsty',
  'Youthful',
];

const maxCardsPerType =
  redWords.length + redPhraseAdjectives.length * redPhraseNouns.length;

const legacyGreenAdjectives = [
  'Almost',
  'Awkwardly',
  'Delightfully',
  'Extremely',
  'Mostly',
  'Mysteriously',
  'Remarkably',
  'Suspiciously',
  'Surprisingly',
  'Unreasonably',
  'Unusually',
  'Wildly',
];

const legacyRedAdjectives = [
  'Copper',
  'Moonlit',
  'Clockwork',
  'Velvet',
  'Cosmic',
  'Misty',
  'Pocket',
  'Golden',
  'Curious',
  'Midnight',
  'Paper',
  'Whispering',
];

const legacyRedNouns = [
  'Comet',
  'Garden',
  'Octopus',
  'Teapot',
  'Mountain',
  'Parade',
  'Lighthouse',
  'Sandwich',
  'Dragon',
  'Backpack',
  'Piano',
  'Telescope',
];

const legacyGreenQualities = [
  'Bouncy',
  'Brilliant',
  'Calm',
  'Dramatic',
  'Fluffy',
  'Generous',
  'Mischievous',
  'Sleepy',
  'Sparkly',
  'Tiny',
  'Wobbly',
  'Zesty',
];

function parseCount(args) {
  const countIndex = args.indexOf('--count');
  if (countIndex === -1) {
    return maxCardsPerType;
  }

  const count = Number(args[countIndex + 1]);
  if (!Number.isSafeInteger(count) || count < 1 || count > maxCardsPerType) {
    throw new Error(
      `--count must be a whole number between 1 and ${maxCardsPerType}.`
    );
  }
  return count;
}

function makeRedCards(count) {
  const cards = redWords.slice(0, Math.min(count, redWords.length));

  for (const adjective of redPhraseAdjectives) {
    for (const noun of redPhraseNouns) {
      if (cards.length >= count) {
        return cards;
      }
      cards.push(`${adjective} ${noun}`);
    }
  }

  return cards;
}

function makeCards(type, names) {
  return names.map((name) => ({
    id: randomUUID(),
    type,
    name,
  }));
}

async function main() {
  let session;
  try {
    const count = parseCount(process.argv.slice(2));
    const redNames = makeRedCards(count);
    const greenNames = greenWords.slice(0, count);
    if (
      new Set(redNames).size !== redNames.length ||
      new Set(greenNames).size !== greenNames.length ||
      greenNames.some((name) => /\s/.test(name))
    ) {
      throw new Error('Card names must be unique, and green cards must be single words.');
    }

    await verifyConnectivity();
    await ensureSchema();
    session = createSession();

    const legacyGreenNames = legacyGreenAdjectives.flatMap((adjective) =>
      legacyGreenQualities.map((quality) => `${adjective} ${quality}`)
    );
    const legacyRedNames = legacyRedAdjectives.flatMap((adjective) =>
      legacyRedNouns.map((noun) => `${adjective} ${noun}`)
    );
    const removedRed = await session.executeWrite((tx) =>
      tx.run(
        `MATCH (card:CardTemplate {type: 'red'})
         WHERE card.name IN $legacyNames
         WITH collect(card) AS obsolete
         FOREACH (card IN obsolete | DELETE card)
         RETURN size(obsolete) AS removed`,
        { legacyNames: legacyRedNames }
      )
    );
    const removedGreen = await session.executeWrite((tx) =>
      tx.run(
        `MATCH (card:CardTemplate {type: 'green'})
         WHERE card.name IN $legacyNames
         WITH collect(card) AS obsolete
         FOREACH (card IN obsolete | DELETE card)
         RETURN size(obsolete) AS removed`,
        { legacyNames: legacyGreenNames }
      )
    );

    const cards = [
      ...makeCards('red', redNames),
      ...makeCards('green', greenNames),
    ];
    await session.executeWrite((tx) =>
      tx.run(
        `UNWIND $cards AS entry
         MERGE (card:CardTemplate {type: entry.type, name: entry.name})
         ON CREATE SET card.id = entry.id,
                       card.createdAt = $createdAt
         RETURN count(card) AS total`,
        {
          cards,
          createdAt: new Date().toISOString(),
        }
      )
    );

    console.log(
      `Card library ready: ${redNames.length} red cards (words and phrases) and ` +
      `${greenNames.length} single-word green cards. Removed ` +
      `${removedRed.records[0].get('removed').toNumber()} old red cards and ` +
      `${removedGreen.records[0].get('removed').toNumber()} obsolete green phrases.`
    );
  } finally {
    if (session) {
      await session.close();
    }
    await closeDriver();
  }
}

main().catch((error) => {
  console.error('Unable to generate card library:', error);
  process.exitCode = 1;
});

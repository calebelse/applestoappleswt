require('dotenv').config();

const express = require('express');
const session = require('express-session');
const path = require('path');
const { randomBytes } = require('crypto');
const gamesRouter = require('./routes/games');
const gameplayRouter = require('./routes/gameplay');
const setupRouter = require('./routes/setup');
const usersRouter = require('./routes/users');
const {
  closeDriver,
  ensureSchema,
  verifyConnectivity,
} = require('./db/neo4j');

const app = express();
const port = Number(process.env.PORT || 3000);
const sessionSecret =
  process.env.SESSION_SECRET || randomBytes(32).toString('hex');

if (process.env.NODE_ENV === 'production' && !process.env.SESSION_SECRET) {
  throw new Error('Set SESSION_SECRET in production.');
}

if (process.env.NODE_ENV === 'production') {
  app.set('trust proxy', 1);
}

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'pages'));

app.use(express.static(path.join(__dirname, 'public')));
app.use(express.json({ limit: '100kb' }));
app.use(express.urlencoded({ extended: false }));
app.use(
  session({
    name: 'apples.sid',
    secret: sessionSecret,
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,
      sameSite: 'lax',
      secure: process.env.NODE_ENV === 'production',
      maxAge: 24 * 60 * 60 * 1000,
    },
  })
);
app.use('/api/games', gamesRouter);
app.use('/api/setup', setupRouter);
app.use('/api', usersRouter);
app.use('/game', gameplayRouter);

app.get('/', (req, res) => {
  res.render('index', {
    registered: req.query.registered === '1',
  });
});

app.get('/register', (req, res) => {
  res.render('register');
});

app.get('/forgot-password', (req, res) => {
  res.render('forgot-password');
});

app.get('/setup', (req, res) => {
  if (!req.session.user) {
    return res.redirect('/');
  }
  const error =
    req.query.error === 'invalid-game-id'
      ? 'Enter a valid game ID.'
      : req.query.error === 'invalid-game-mode'
        ? 'Choose a valid game mode.'
        : req.query.error === 'game-not-found'
          ? 'No game was found with that ID.'
          : undefined;
  res.render('setup', {
    username: req.session.user.username,
    error,
  });
});

app.get('/game', (req, res) => {
  res.redirect(req.session.user ? '/setup' : '/');
});

app.get('/master', (req, res) => {
  res.render('master');
});

app.use('/api', (req, res) => {
  res.status(404).json({ error: 'API route not found' });
});

app.use((req, res) => {
  res.status(404).send('Page not found');
});

app.use((error, req, res, next) => {
  if (res.headersSent) {
    return next(error);
  }

  console.error(error);
  const status = error.status || error.statusCode || 500;
  res.status(status).json({
    error: status < 500 ? error.message : 'Internal server error',
  });
});

async function startServer() {
  await verifyConnectivity();
  await ensureSchema();
  const server = app.listen(port, () => {
    console.log(`Server running on http://localhost:${port}`);
  });

  const shutdown = () => {
    server.close(async (error) => {
      if (error) {
        console.error('Error closing the HTTP server:', error);
        process.exitCode = 1;
      }

      try {
        await closeDriver();
      } catch (closeError) {
        console.error('Error closing the Neo4j driver:', closeError);
        process.exitCode = 1;
      }
    });
  };

  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

startServer().catch(async (error) => {
  console.error(
    'Unable to start the server. Check your Neo4j settings and connection:',
    error
  );
  try {
    await closeDriver();
  } catch (closeError) {
    console.error('Error closing the Neo4j driver:', closeError);
  }
  process.exitCode = 1;
});

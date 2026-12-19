// Karma configuration

const { createSign } = require('crypto');
const { existsSync, readFileSync } = require('fs');

// the files that scripts/org-setup.mjs writes: the key of SF_OAUTH2_JWT_KEY, and the consumer key
// of the external client app in test/package/JSforceTestSuite, which the org generates on deploy
const jwtKeyFile = 'jwtKey.txt';
const jwtClientIdFile = 'jwtClientId.txt';
const jwtAssertionPath = '/jwt-assertion';
if (existsSync(jwtKeyFile)) {
  process.env.SF_JWT_ASSERTION_URL = jwtAssertionPath;
}
if (existsSync(jwtClientIdFile)) {
  process.env.SF_JWT_CLIENT_ID = readFileSync(jwtClientIdFile, 'utf8').trim();
}

const webpackConfig = require('./webpack.config.test');

// sign JWT bearer assertions for the browser tests, so that the key stays out of the browser
function jwtAssertionMiddleware() {
  return (req, res, next) => {
    if (req.method !== 'POST' || req.url !== jwtAssertionPath) {
      return next();
    }
    let claims = '';
    req.on('data', (chunk) => (claims += chunk));
    req.on('end', () => {
      const header = Buffer.from(JSON.stringify({ alg: 'RS256' })).toString('base64url');
      const payload = Buffer.from(claims).toString('base64url');
      const signature = createSign('RSA-SHA256')
        .update(`${header}.${payload}`)
        .sign(readFileSync(jwtKeyFile))
        .toString('base64url');
      res.setHeader('Content-Type', 'text/plain');
      res.end(`${header}.${payload}.${signature}`);
    });
  };
}

// Set BABEL_ENV to use proper preset config
process.env.NODE_ENV = 'test';
process.env.BABEL_ENV = 'test';

module.exports = function (config) {

  let specsToRetry;
  if (config.retryFailed) {
    // Loads names of failed specs and prepares them for use in a regex.
    specsToRetry = readFileSync(
      'test/karma/karma-failed-tests.txt',
      'utf-8'
    )
      .replace(/[|\\{}()[\]^$+*?.]/g, '\\$&')
      .replace(/-/g, '\\x2d')
      .split('\n')
      .join('|');
  }

  config.set({
    // base path that will be used to resolve all patterns (eg. files, exclude)
    basePath: '',

    plugins: [
      'karma-webpack',
      'karma-jasmine',
      'karma-sourcemap-loader',
      'karma-jasmine-html-reporter',
      'karma-chrome-launcher',
      require('./test/karma/karma-failed-tests-reporter.js'),
      { 'middleware:jwt-assertion': ['factory', jwtAssertionMiddleware] },
    ],

    beforeMiddleware: process.env.SF_JWT_ASSERTION_URL ? ['jwt-assertion'] : [],

    // frameworks to use
    // available frameworks: https://npmjs.org/browse/keyword/karma-adapter
    frameworks: ['jasmine', 'webpack'],

    // list of files / patterns to load in the browser
    files: ['dist/jsforce.js', 'test/**/!(*http-api|*sfdx-registry|*bulk-auth.mock).test.ts'],

    // list of files / patterns to exclude
    exclude: ['test/perf/**/*.ts'],

    // preprocess matching files before serving them to the browser
    // available preprocessors: https://npmjs.org/browse/keyword/karma-preprocessor
    preprocessors: {
      'test/**/*.ts': ['webpack', 'sourcemap'],
    },

    // test results reporter to use
    // possible values: 'dots', 'progress'
    // available reporters: https://npmjs.org/browse/keyword/karma-reporter
    reporters: ['kjhtml', 'progress','failed-tests'],

    failedTestsReporter: {
      outputFile: 'test/karma/karma-failed-tests.txt',
    },

    // web server port
    port: 9876,

    // enable / disable colors in the output (reporters and logs)
    colors: true,

    // level of logging
    // possible values: config.LOG_DISABLE || config.LOG_ERROR || config.LOG_WARN || config.LOG_INFO || config.LOG_DEBUG
    logLevel: config.LOG_INFO,

    // enable / disable watching file and executing tests whenever any file changes
    autoWatch: true,

    // start these browsers
    // available browser launchers: https://npmjs.org/browse/keyword/karma-launcher
    browsers: ['Chrome'],

    // Continuous Integration mode
    // if true, Karma captures browsers, runs the tests and exits
    singleRun: process.env.CI === 'true',

    // Concurrency level
    // how many browser should be started simultaneous
    concurrency: 1,

    // Webpack
    webpack: webpackConfig,

    // Jasmine Setting
    client: {
      args: [
        specsToRetry && '--grep',
        specsToRetry && `/${specsToRetry}/`,
      ].filter(Boolean),
      jasmine: {
        random: false,
        timeoutInterval: 120000,
      },
    },

    // Karma Timeout
    browserNoActivityTimeout: 140000,
  });
};

process.env.NODE_ENV = "test";
module.exports = {
  preset: 'ts-jest/presets/js-with-ts-esm',
  resolver: "jest-ts-webcompat-resolver",
  clearMocks: true,
  testEnvironment: "node",
  roots: [
    "../__test__"
  ],
  testMatch: [
    "**/__test__/teamspeak.test.js",
    "**/@(teamspeak.)+(spec|test).[tj]s?(x)"
  ],
  verbose: false,
};

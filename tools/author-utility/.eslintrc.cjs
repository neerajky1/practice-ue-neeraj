// Local Node tool (never served to the site): imports between its own .mjs modules, and AEM
// writes that must run one after another (for...of with await), not in parallel.
module.exports = {
  env: { node: true, browser: true },
  rules: {
    'import/extensions': ['error', { js: 'always', mjs: 'always' }],
    'no-await-in-loop': 'off',
    'no-restricted-syntax': ['error', 'ForInStatement', 'LabeledStatement', 'WithStatement'],
  },
};

// Start the real desktop modules with an isolated test connector.
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const paths = require(path.join(root, 'electron', 'paths.js'));
paths.getConnectorPaths = () => ({
  command: process.env.PYTHON || 'python',
  args: [path.join(root, 'tests', 'context_runtime_ui_server.py')],
  cwd: root,
  runtimeDir: path.join(root, 'connector'),
});

// A test instance must leave the user's OS protocol registration unchanged.
require(path.join(root, 'electron', 'protocols.js')).setupDefaultProtocolClient = () => {};
require(path.join(root, 'electron', 'main.js'));

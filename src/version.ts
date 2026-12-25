/**
 * Plugin identity constants. Kept in one place so the CLI, the MCP server, the
 * gateway's `/health` and the diagnostic output cannot drift apart.
 *
 * @module qoder-connect-workbuddy/version
 */

/** The package / plugin version. Keep in sync with package.json and .qoder-plugin/plugin.json. */
export const WORKBUDDY_CONNECT_VERSION = '0.2.19'

/** Machine name of the plugin (MCP serverInfo.name, /health name, log prefix). */
export const PLUGIN_NAME = 'qoder-connect-workbuddy'

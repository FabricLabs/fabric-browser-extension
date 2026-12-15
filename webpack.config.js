'use strict';

const fs = require('fs');
const path = require('path');
const webpack = require('webpack');
const packageJson = require('./package.json');

/** Themes + fonts for `@fabric/http` Semantic (Fomantic); CSS uses `url(themes/fabric/...)` relative to `css/*.css`. */
const FABRIC_HTTP_PKG = path.resolve(__dirname, 'node_modules/@fabric/http');
let FABRIC_HTTP_ROOT = FABRIC_HTTP_PKG;
try {
  // npm link / file: installs resolve outside node_modules; webpack include must use realpath.
  FABRIC_HTTP_ROOT = fs.realpathSync(FABRIC_HTTP_PKG);
} catch (_) {
  if (process.env.FABRIC_HTTP && fs.existsSync(process.env.FABRIC_HTTP)) {
    FABRIC_HTTP_ROOT = path.resolve(process.env.FABRIC_HTTP);
  } else if (fs.existsSync(path.resolve(__dirname, '../fabric-http'))) {
    FABRIC_HTTP_ROOT = path.resolve(__dirname, '../fabric-http');
  }
}
const FABRIC_HTTP_ASSETS = path.join(FABRIC_HTTP_ROOT, 'assets');
const FABRIC_HTTP_ASSETS_ALIASES = Array.from(new Set([
  FABRIC_HTTP_ASSETS,
  path.join(FABRIC_HTTP_PKG, 'assets'),
  path.resolve(__dirname, '../fabric-http/assets')
].filter((p) => fs.existsSync(p))));

/** FABRIC_CORE when set (a local checkout), else the pinned `node_modules/@fabric/core`. */
function fabricCoreRoots () {
  const roots = [];
  if (process.env.FABRIC_CORE) roots.push(path.resolve(process.env.FABRIC_CORE));
  roots.push(path.resolve(__dirname, 'node_modules/@fabric/core'));
  return roots;
}
/** Core tree for Passport sign-in and accounts (same order as `src/utils/loadFabricPassport.js`). */
function resolveFabricPassportCoreRoot () {
  for (const root of fabricCoreRoots()) {
    const file = path.join(root, 'types', 'passport.js');
    const keyFile = path.join(root, 'types', 'key.js');
    if (fs.existsSync(file) && fs.existsSync(keyFile) &&
        fs.readFileSync(file, 'utf8').includes('createPeerChallenge') &&
        fs.readFileSync(keyFile, 'utf8').includes('Key.Accounts')) {
      console.log(`[webpack] Passport core: ${root}`);
      return root;
    }
  }
  throw new Error('Passport needs @fabric/core with types/passport.js (peer sessions) and Key.Accounts (set FABRIC_CORE to a core checkout)');
}
/** Core tree for named federations (same order as `src/utils/loadFabricFederation.js`). */
function resolveFabricFederationCoreRoot () {
  for (const root of fabricCoreRoots()) {
    const file = path.join(root, 'types', 'federation.js');
    if (fs.existsSync(file) && fs.readFileSync(file, 'utf8').includes('MESSAGE_TYPES')) {
      console.log(`[webpack] federations core: ${root}`);
      return root;
    }
  }
  throw new Error('Federations need @fabric/core whose types/federation has the member messages (set FABRIC_CORE to a core checkout)');
}
/** Core tree for delegation (same order and check as `src/utils/loadFabricDelegation.js`). */
function resolveFabricDelegationCoreRoot () {
  for (const root of fabricCoreRoots()) {
    const fn = path.join(root, 'types', 'delegation.js');
    if (fs.existsSync(fn) && fs.readFileSync(fn, 'utf8').includes('pubkeys: { initiator')) {
      console.log(`[webpack] delegation core: ${root}`);
      return root;
    }
  }
  throw new Error('Linked signers need @fabric/core with types/delegation.js frame statics (set FABRIC_CORE to a core checkout)');
}
/** Core tree for the WebRTC session handshake (same order as `src/utils/loadFabricChannelSession.js`). */
function resolveFabricChannelCoreRoot () {
  for (const root of fabricCoreRoots().concat([path.resolve(__dirname, '../fabric-clean')])) {
    if (fs.existsSync(path.join(root, 'functions', 'channelSession.js'))) {
      console.log(`[webpack] channel session core: ${root}`);
      return root;
    }
  }
  throw new Error('The Fabric mesh needs @fabric/core with functions/channelSession.js (set FABRIC_CORE to a core checkout)');
}
const MiniCssExtractPlugin = require('mini-css-extract-plugin');
const HtmlWebpackPlugin = require('html-webpack-plugin');
const CopyPlugin = require('copy-webpack-plugin');
const ProgressBar = require('progress-bar-webpack-plugin');
const TerserPlugin = require('terser-webpack-plugin');

module.exports = (env, argv) => {
  const passportCore = resolveFabricPassportCoreRoot();
  const isProduction = (env && env.NODE_ENV === 'production') || process.env.NODE_ENV === 'production' || (argv && argv.mode === 'production');
  // File Storage (page capture, page index, budget agent) stays out of the release build.
  const fileStorageOn = process.env.PASSPORT_FILE_STORAGE === '1';
  return {
    mode: isProduction ? 'production' : 'development',
    entry: {
      popup: './src/UIElements/popup/index.tsx',
      options: './src/UIElements/options/index.tsx',
      content: './src/content.ts',
      background: './src/background/serviceWorkerMain.ts',
      offscreen: './src/background/offscreenMain.ts'
    },
    output: {
      path: path.resolve(__dirname, 'assets'),
      filename: (pathData) => {
        const n = pathData.chunk.name;
        if (n === 'content') return 'js/[name].js';
        if (n === 'background') return 'background/serviceWorker.js';
        if (n === 'offscreen') return 'background/offscreen.js';
        return 'js/[name].[contenthash].js';
      },
      publicPath: '/',
      // Drop prior contenthashed popup/vendors chunks. Do not clean: true —
      // that would wipe assets/icons before CopyPlugin recopies them.
      clean: {
        keep: (filename) => {
          const f = String(filename || '').replace(/\\/g, '/');
          return !/^js\/(popup|options|vendors)\.[a-f0-9]+\.js(\.map)?$/.test(f);
        }
      }
    },
    optimization: {
      minimize: isProduction,
      minimizer: [
        new TerserPlugin({
          terserOptions: {
            compress: {
              drop_console: isProduction,
              drop_debugger: isProduction
            },
            format: {
              comments: false
            }
          },
          extractComments: false
        })
      ],
      splitChunks: {
        chunks: (chunk) => chunk.name === 'popup' || chunk.name === 'options',
        cacheGroups: {
          vendor: {
            test: /[\\/]node_modules[\\/]/,
            name: 'vendors',
            // Content scripts and the service worker load as single files; only the popup HTML
            // and options HTML include the vendors chunk.
            chunks: (chunk) => chunk.name === 'popup' || chunk.name === 'options'
          }
        }
      }
    },
    experiments: {
      asyncWebAssembly: true
    },
    resolve: {
      extensions: ['.tsx', '.ts', '.js', '.jsx', '.json', '.wasm'],
      fallback: {
        // fabricNativeAccel is stubbed below; keep fs/path from breaking other Node-only probes.
        fs: false,
        // Core `Service` lazy-requires `Peer` (TCP); never reached in the extension.
        net: false,
        dns: false,
        // Program isolation uses worker_threads only on Node. The extension loads
        // Program through federation contracts; a page awaits a Worker, and this
        // CSP does not allow a blob worker until a same-origin workerUrl is passed.
        child_process: false,
        worker_threads: false,
        // Linked core pulls Wallet → Service → CLI. These stay out of the extension.
        assert: require.resolve('assert/'),
        http: require.resolve('stream-http'),
        https: require.resolve('https-browserify'),
        module: false,
        readline: false,
        tls: false,
        url: require.resolve('url/'),
        zlib: require.resolve('browserify-zlib'),
        // `Key` reads `~/.fabric/wallet.json` through `os.homedir` on Node only.
        os: require.resolve('os-browserify/browser'),
        path: require.resolve('path-browserify'),
        crypto: require.resolve('@fabric/http/functions/browserCrypto'),
        stream: require.resolve('stream-browserify'),
        buffer: require.resolve('buffer/'),
        util: require.resolve('util/'),
        // Absolute: linked ../fabric-clean bech32 must not look for process under fabric-clean/node_modules.
        process: require.resolve('process/browser')
      },
      alias: {
        'process/browser': require.resolve('process/browser'),
        // blessed's terminal widget; Passport never opens one.
        'term.js': path.resolve(__dirname, 'shims/empty.js'),
        'pty.js': path.resolve(__dirname, 'shims/empty.js'),
        // Every `require('buffer')` (and the provided global) gets the base64url-capable polyfill.
        buffer$: path.resolve(__dirname, 'shims/buffer.browser.js'),
        // Package exports only expose ./constants for `require`; map explicitly for webpack/browser.
        '@fabric/core/constants': path.resolve(__dirname, 'node_modules/@fabric/core/constants.js'),
        '@fabric/core/types/message': path.resolve(__dirname, 'node_modules/@fabric/core/types/message.js'),
        '@fabric/http/assets': path.resolve(__dirname, 'node_modules/@fabric/http/assets'),
        'fabric-passport-core': passportCore,
        [path.resolve(__dirname, 'src/utils/loadFabricPassport.js')]: path.resolve(__dirname, 'src/utils/fabricPassportCore.browser.js'),
        'fabric-federation-core': resolveFabricFederationCoreRoot(),
        [path.resolve(__dirname, 'src/utils/loadFabricFederation.js')]: path.resolve(__dirname, 'src/utils/fabricFederationCore.browser.js'),
        'fabric-delegation-core': resolveFabricDelegationCoreRoot(),
        [path.resolve(__dirname, 'src/utils/loadFabricDelegation.js')]: path.resolve(__dirname, 'src/utils/fabricDelegationCore.browser.js'),
        'fabric-channel-core': resolveFabricChannelCoreRoot(),
        [path.resolve(__dirname, 'src/utils/loadFabricChannelSession.js')]: path.resolve(__dirname, 'src/utils/fabricChannelSessionCore.browser.js')
      }
    },
    module: {
      rules: [
        {
          test: /\.wasm$/,
          type: 'webassembly/async'
        },
        {
          test: /\.[jt]sx?$/,
          use: {
            loader: 'babel-loader',
            options: {
              presets: [
                '@babel/preset-env',
                ['@babel/preset-react', { runtime: 'automatic' }],
                '@babel/preset-typescript'
              ]
            }
          },
          exclude: /node_modules/,
          include: [
            path.resolve(__dirname, 'src')
          ],
        },
        {
          test: /\.css$/,
          oneOf: [
            {
              // Leave the @fabric/http bundle's url()s alone: they point at themes/fabric/,
              // copied to css/themes below. Include realpath (npm link) as well as the node_modules path.
              include: FABRIC_HTTP_ASSETS_ALIASES,
              use: [
                MiniCssExtractPlugin.loader,
                {
                  loader: 'css-loader',
                  options: {
                    url: false
                  }
                }
              ]
            },
            {
              use: [
                MiniCssExtractPlugin.loader,
                'css-loader'
              ],
              include: [
                path.join(__dirname, 'assets')
              ]
            }
          ]
        },
        {
          test: /\.(s[ac]|c)ss$/i,
          use: [
            MiniCssExtractPlugin.loader,
            'css-loader',
            'sass-loader'
          ],
          include: [
            path.join(__dirname, 'src')
          ]
        },
        {
          test: /\.(png|svg|jpe?g|gif)$/i,
          type: 'asset/resource',
          generator: {
            filename: 'img/[hash][ext][query]',
          },
        },
        {
          test: /\.(woff|woff2|eot|ttf|otf)$/i,
          type: 'asset/resource',
          generator: {
            filename: 'fonts/[hash][ext][query]',
          },
        }
      ],
    },
    plugins: [
      new webpack.DefinePlugin({
        __PASSPORT_EXTENSION_VERSION__: JSON.stringify(packageJson.version),
        /** Dev/test hook: `FABRIC_ACTION` background fetch target (see tests). */
        __FABRIC_ACTION_DEBUG_URL__: JSON.stringify(
          process.env.FABRIC_ACTION_DEBUG_URL || 'http://localhost:3003/api/endpoint'
        )
      }),
      new webpack.ProvidePlugin({
        process: require.resolve('process/browser'),
        Buffer: ['buffer', 'Buffer']
      }),
      new webpack.IgnorePlugin({
        resourceRegExp: /^\.\/wordlists\/(?!english)/,
        contextRegExp: /bip39/
      }),
      // Stub optional fabric.node (dynamic require). Matches npm package and file:../fabric-clean symlink.
      new webpack.NormalModuleReplacementPlugin(
        /[\\/](@fabric[\\/]core|fabric-clean)[\\/]functions[\\/]fabricNativeAccel\.js$/,
        path.resolve(__dirname, 'shims/fabricNativeAccel.browser.js')
      ),
      // Node-only core modules (audit M4). `DocumentBook` → `types/cli` brings in blessed,
      // the TCP `Peer`, and the bitcoind / Lightning / ZMQ services; `FabricShell` (in
      // `types/service`) constructs a `Peer`. Passport never runs either.
      new webpack.NormalModuleReplacementPlugin(
        /[\\/](@fabric[\\/]core|fabric-clean)[\\/]types[\\/]cli\.js$/,
        path.resolve(__dirname, 'shims/fabricCli.browser.js')
      ),
      new webpack.NormalModuleReplacementPlugin(
        /[\\/](@fabric[\\/]core|fabric-clean)[\\/]types[\\/]peer\.js$/,
        path.resolve(__dirname, 'shims/fabricPeer.browser.js')
      ),
      !fileStorageOn && new webpack.NormalModuleReplacementPlugin(
        /[\\/]src[\\/]features[\\/]fileStorage\.ts$/,
        path.resolve(__dirname, 'src/features/fileStorage.off.ts')
      ),
      new HtmlWebpackPlugin({
        filename: 'popup.html',
        template: 'src/UIElements/popup/index.html',
        chunks: ['popup'],
      }),
      new HtmlWebpackPlugin({
        filename: 'options.html',
        template: 'src/UIElements/options/index.html',
        chunks: ['options'],
      }),
      new CopyPlugin({
        patterns: [
          {
            from: 'src/manifest.json',
            to: 'manifest.json'
          },
          {
            from: 'assets/icons',
            to: 'icons'
          },
          {
            from: 'src/background/offscreen.html',
            to: 'background/offscreen.html'
          },
          {
            from: 'src/test.html',
            to: 'test.html'
          },
          {
            from: 'src/hub-mesh-bridge.html',
            to: 'hub-mesh-bridge.html'
          },
          {
            from: path.join(FABRIC_HTTP_ASSETS, 'themes'),
            to: 'css/themes',
            noErrorOnMissing: true
          }
        ],
      }),
      new MiniCssExtractPlugin({
        filename: 'css/[name].css',
      }),
      isProduction && new ProgressBar()
    ].filter(Boolean),
    devtool: isProduction ? false : 'source-map',
    devServer: {
      port: 3003,
      host: 'localhost',
      open: true,
      compress: true,
      static: {
        directory: path.join(__dirname, 'assets'),
        publicPath: '/',
        watch: {
          poll: true,
          ignored: /node_modules/
        }
      },
      headers: {
        'Access-Control-Allow-Origin': '*'
      }
    }
  };
};

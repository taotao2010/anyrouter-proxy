module.exports = {
  apps: [
    {
      name: 'anyrouter-proxy',
      script: './server.js',
      cwd: __dirname,
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      max_memory_restart: '512M',
      kill_timeout: 10000,
      env: {
        NODE_ENV: 'production',
        HOST: '0.0.0.0',
        PORT: 2005,
        UPSTREAM_TIMEOUT_MS: 120000,
        MAX_BODY_BYTES: 67108864,
      },
    },
  ],
};

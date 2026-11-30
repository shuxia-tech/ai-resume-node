module.exports = {
  apps: [
    {
      name: 'ai-resume-node',
      cwd: __dirname,
      script: 'dist/server.js',
      interpreter: 'node',
      exec_mode: 'fork',
      instances: 1,
      env: {
        NODE_ENV: 'production',
        DOTENV_CONFIG_PATH: '.env.production',
      },
    },
  ],
};

/* global module */
// 本地独立候选包，不替换安装版，也不复用正式队列。
module.exports = {
  appId: 'com.doubao.studio.freefast',
  productName: '豆包工作室-Fast免费验收',
  extraMetadata: { name: 'doubao-studio-free-fast' },
  directories: { output: 'release/free-fast' },
  files: [
    'dist/main/**/*',
    'package.json',
    { from: 'release/free-fast-web', to: 'dist/renderer', filter: ['**/*'] },
  ],
  extraFiles: [
    { from: 'scripts/studio-agent.mjs', to: 'studio-agent.mjs' },
    { from: 'docs/FREE_FAST.md', to: '使用说明.md' },
    { from: 'docs/LOCAL_CONTROL.md', to: 'LOCAL_CONTROL.md' },
  ],
  win: { signAndEditExecutable: false },
};

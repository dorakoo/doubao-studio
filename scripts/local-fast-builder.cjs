/* global module */
// 本机安装沿用正式版身份和账号目录，渲染端使用 Fast 限定模式。与独立验收包分开构建。
module.exports = {
  appId: 'com.doubao.studio.desktop',
  productName: '豆包工作室',
  directories: { output: 'release/local-fast-239' },
  files: [
    'dist/main/**/*',
    'package.json',
    { from: 'release/local-fast-web', to: 'dist/renderer', filter: ['**/*'] },
  ],
  extraFiles: [
    { from: 'scripts/studio-agent.mjs', to: 'studio-agent.mjs' },
    ...['LOCAL_FAST', 'LOCAL_CONTROL', 'FREE_FAST', 'BATCH_HANDOFF_20261212'].map(name => ({
      from: 'docs/' + name + '.md', to: name + '.md',
    })),
  ],
};

# 内嵌子插件版本

这两个子插件由 `node tools/build.mjs` 从各自仓库现打，然后装进本包的 `node_modules/<名字>/`，
并按 npm 的 `bundledDependencies` 机制打进组合包 tgz——所以安装时**不需要网络**，也不需要单独分发。

| 子插件 | 版本 |
|---|---|
| dsh-tool-compact | **0.4.2** |
| dsh-tool-usage | **0.1.4** |

生成时间：2026-12-04T22:41:41.076Z

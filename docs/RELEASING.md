# npm 自动发布

工作流： [Publish npm package](https://github.com/littercarp16/kuaimai-agent-connector/actions/workflows/publish.yml)，配置位于 `.github/workflows/publish.yml`。

## 首次启用

1. 将本次新增的工作流、脚本和测试提交并推送到 GitHub 的 `main` 分支，确保仓库已启用 GitHub Actions。当前版本已经发布时，工作流只验证并跳过发布，因此首次推送不需要先配置 npm 凭据。
2. 使用该包的维护者账号，打开 [npm 包设置](https://www.npmjs.com/package/kuaimai-agent-connector/access)，在 **Trusted Publisher** 中添加 **GitHub Actions**：

   | 字段 | 值 |
   | --- | --- |
   | Organization or user | `littercarp16` |
   | Repository | `kuaimai-agent-connector` |
   | Workflow filename | `publish.yml`（不要填写完整路径） |
   | Environment name | 留空（工作流没有使用 GitHub Environment） |
   | Allowed actions | 启用直接发布 `npm publish` |

3. 保存后，下一次推送新版本即可自动发布。无需配置 `NPM_TOKEN` 或提交 `.npmrc`。此工作流使用 GitHub 托管的 macOS runner、Node.js 22 和 npm 11.11.1；`id-token: write` 用于获取 OIDC 发布身份。

配置字段必须与仓库、工作流文件名完全一致。npm 不会在保存时验证绑定，首次实际发布才能验证授权。详情见 [npm Trusted Publishing](https://docs.npmjs.com/trusted-publishers/)。

## 日常发布

准备好要发布的代码后，在 `main` 分支更新版本号。例如从 `0.12.1` 升到 `0.12.2`：

```sh
npm version patch --no-git-tag-version
# 将业务代码和文档改动一并提交；以下命令只暂存版本文件。
git add package.json package-lock.json
git commit -m "chore: release 0.12.2"
git push origin main
```

也可以使用 `npm version minor --no-git-tag-version` 或指定版本。版本由维护者决定，工作流不修改版本、不回写提交、不要求创建 Git 标签。

每次 push 到 `main` 后，工作流依次：

1. 使用 lockfile 安装依赖，运行 `npm test`。
2. 生成 npm tarball，并使用现有 `KM_NPM_TARBALL` 集成测试从该包安装依赖、检查 CLI、启动和停止后台服务。
3. 检查 `package.json` 与 lockfile 的包名、版本是否一致，查询 npm 官方 registry。
4. 如果该版本已经存在，成功结束并跳过发布；如果是高于 `latest` 的新正式版本，则通过 OIDC 发布刚才测试过的同一个 tarball。

测试、安装或 registry 查询失败都会停止流程。工作流只发布 `x.y.z` 正式版本到 `latest`；预发布版本需要单独设计对应 dist-tag。未发布但低于 `latest` 的版本也会被拒绝，避免旧任务覆盖默认安装版本。浏览器、Windows 和需要本机 Agent 的可选测试仍遵循原有测试的环境条件，不代表全部真机验收。

普通代码提交如果没有更新版本，只会验证并跳过 npm 发布。npm 已发布的版本不能覆盖，后续改动必须使用新版本号。

## 查看结果与重试

在 GitHub 的 **Actions → Publish npm package** 查看测试日志和任务摘要。失败修复后可以重跑该任务，也可以在 `main` 上使用 **Run workflow**；其他分支的手动运行不会发布。相同仓库的发布任务排队串行执行，不会中途取消正在进行的发布；`queue: max` 最多保留 100 个等待任务。具体限制见 [GitHub 并发队列说明](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/control-workflow-concurrency)。

可查询 npm 确认发布结果：

```sh
npm view kuaimai-agent-connector version --registry=https://registry.npmjs.org/
```

若出现 OIDC 授权错误，检查 Trusted Publisher 的四项绑定信息及 `npm publish` 权限，然后重跑工作流。不要将 registry 超时、403 或 404 当作“版本不存在”继续发布。

## 绫通前端同步

npm 发布成功并不自动更新绫通前端使用的固定版本。确认新版本已在 npm 可用后，执行：

```sh
node desktop/sync-code.mjs /absolute/path/to/lingtong-app-view
```

然后在前端仓库检查、提交并部署同步生成的 `code-release.json`、SDK 和回调页。macOS 应用及浏览器扩展压缩包的构建仍使用各自的 `build:macos`、`build:extension` 命令。

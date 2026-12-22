# CN2 GIA VPS 24 小时云端守卫（GitHub Actions）

用于配合本机 Windows 3 分钟高频巡检，在电脑关机或夜间休眠期间通过 GitHub Actions 每 5 分钟云端盯守：
- **搬瓦工**：`MEGABOX-PRO` (`pid=157`)、`BIGGERBOX-PRO` (`pid=156`)、`POWERBOX` (`pid=153`) 等真 CN2 GIA 限量款及 `status.bwgyhw.cn` 预算内（≤ \$115/年）新品（已排除日本移动回程 `SAKURABOX`）；
- **DMIT**：`@dmitnews`、`@DMIT_INC` 官方主频道与 `@hostmonit` 的 `LAX.Pro`（CN2 GIA）补货动态，自动排除 `T1` 国际线、`EB` 移动线、运维状态流与超预算正价款。

## 使用方法（3 步启用 24 小时微信提醒）
1. 在 GitHub 创建一个 **Public（公开）仓库**（公开仓库的 Actions **永久免费不限时长**；私有仓库免费额度仅 2,000 分钟/月，跑每 5 分钟会超额）。
2. 将本目录推送到该仓库，并在仓库 `Settings → Secrets and variables → Actions → New repository secret` 中添加：
   - 名称：`PUSHPLUS_TOKEN`
   - 值：你的微信 PushPlus Token（在 `https://www.pushplus.plus` 微信扫码免费获取；Token 存于加密 Secret，公开仓库外部不可见）。
3. 进入仓库 `Actions → CN2 GIA VPS 24h Stock Guard → Run workflow`，将 `test_notify` 改为 `true` 点运行，手机微信收到测试卡片即完成联调！
4. 成功买到心仪 VPS 后，在 Actions 页面点击右上角 `... → Disable workflow` 即可一键停用。

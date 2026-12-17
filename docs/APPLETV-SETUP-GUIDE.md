# Apple TV 5 分钟部署与验收手册

本手册对应项目 `appletv-cn-cloud`，全部配置均可通过浏览器后台完成，无需在家里新增任何硬件，也不会影响公司网络中枢。

---

## 第一步：建立 GitHub 仓库并生成 iPlayTV 直播源

1. 在 GitHub 新建一个仓库（例如 `appletv-cn-cloud`），**建议设为 Private（私有仓库）**，避免个人订阅地址暴露。
2. 将本项目推送到该仓库：
   ```bash
   cd /Users/huaqilong/.gemini/antigravity/scratch/appletv-cn-cloud
   git init -b main
   git add .
   git commit -m "init: appletv-cn-cloud"
   git remote add origin https://github.com/<你的用户名>/appletv-cn-cloud.git
   git push -u origin main
   ```
3. 打开 GitHub 仓库的 **Settings → Actions → General → Workflow permissions**，确认勾选 **Read and write permissions**，点击 Save。
4. 进入 **Actions → Update iPlayTV Minimalist IPTV Playlist → Run workflow**，等待约 1 分钟运行完成。仓库会自动生成：
   - `dist/iplaytv.m3u`（按「央视 → 卫视 → 港澳台 → 少儿动画 → 纪录片」排好序的极简直播单，已附带 EPG）
   - `dist/iplaytv-report.json`（各分组频道数、可用流与容错保留流统计）

> **关于私有仓库读取**：如果仓库是 Private，给 GitHub 账号生成一个仅含 `Contents: Read-only` 权限的 Fine-grained PAT（Token），配合下面第二步 Worker 的 `/iptv/iplaytv.m3u` 代理端点即可让 iPlayTV 免密读取。

---

## 第二步：两层零维护点播自动愈合说明（已内置）

本方案已通过两层机制解决“免费采集站换域名或突然失效”的维护痛点：
1. **每日自动发现与替换（GitHub Actions `vod-update.yml`）**：每天北京时间 04:15 自动拉取社区聚合清单，严格过滤 `🔞`/成人栏目站点，逐一探测接口返回和 `.m3u8` 播放链路，按延迟排序写入 `dist/vod-sources.json`；Worker 通过环境变量 `VOD_SOURCES_URL` 自动同步（15 分钟内存缓存）。
2. **实时秒级故障切换（Worker `/vod/auto/...`）**：在 Syncnext 中置顶的 **`智能主力源（自动防断线）`** 会按延迟依次尝试前 4 个活跃后端（单站超时 6 秒即切下一个），即便某站点白天下线也完全无感。

---

## 第三步：浏览器快速验收 Worker 是否正常

在浏览器打开以下地址（把域名与口令替换为你自己的）：

1. **健康检查**：`https://<你的Worker域名>/health`
   - 应返回 `"status": "ok"`、`"adFilterEnabled": true` 以及 `"sourcesMode": "remote-auto-healing"`。
2. **Syncnext 订阅检查**：`https://<你的Worker域名>/t/<你的ACCESS_TOKEN>/syncnext/sources.json`
   - 应返回 JSON 数组，首条为 `智能主力源（自动防断线）`，且 `api` 字段中**不含**多余 `?`（避免与 Syncnext 自带的 `?ac=...` 参数冲突）。
3. **IPTV 代理检查**：`https://<你的Worker域名>/t/<你的ACCESS_TOKEN>/iptv/iplaytv.m3u`
   - 应直接展示 `#EXTM3U x-tvg-url="..."` 开头、只含 5 个干净分组的 IPv4 频道列表。

---

## 第四步：Apple TV 终端配置（全在手机端操作，免遥控器打字）

### 1. 电视直播：iPlayTV（已购，直接复用）

1. 在 Apple TV 打开 **iPlayTV** → 添加播放列表（Playlist）→ 选择远程 URL / 手机扫码输入。
2. **M3U 订阅地址**填入：
   ```text
   https://<你的Worker域名>/t/<你的ACCESS_TOKEN>/iptv/iplaytv.m3u
   ```
3. **EPG 节目单**：M3U 文件头已内嵌 `x-tvg-url="https://epg.112114.xyz/pp.xml"`，iPlayTV 会自动识别加载；若未自动显示，可在 iPlayTV 的 EPG 设置中手动填入该 XML 地址。
4. 建议把自动更新间隔设为 **每天 1 次**，即可同步 GitHub Actions 每天凌晨 04:00 的最新测速源。

### 2. 在线点播：Syncnext（主推）或 Forward（备选）

#### 方案 2A：Syncnext（三角播放器，App Store 常驻稳定）
1. 确保 iPhone 与 Apple TV 登录同一个外区 Apple ID 并开启 iCloud 同步（或在 Apple TV 端选手机扫码/局域网传链接）。
2. 打开 **Syncnext → 设置 → 资源订阅 / Sources**，添加外部 JSON 地址：
   ```text
   https://<你的Worker域名>/t/<你的ACCESS_TOKEN>/syncnext/sources.json
   ```
3. 刷新后即可看到置顶的 **`智能主力源（自动防断线）`** 以及按延迟排序的多个备用源；播放任意 M3U8 剧集时，播放清单会先经 Worker 剥离 `#EXT-X-DISCONTINUITY` 赌博切片广告，再由 Apple TV 直连正片 CDN 播放。

#### 方案 2B：Forward（备选，适合已购用户）
1. 打开 **Forward → 模块 / Widgets → 添加远程 `.fwd` 订阅**：
   ```text
   https://<你的Worker域名>/t/<你的ACCESS_TOKEN>/forward/widgets.fwd
   ```
2. 导入后会在模块列表出现「家庭极简影视（去广告）」，可直接按分类浏览或片名搜索。

---

## 第五步：与你现有网络及 200GB 配额的配合原则

为了避免看国产剧和电视直播误走新加坡通道（保护公司奶昔每月 200GB IEPL 配额）：

1. **海外流媒体 App（YouTube / Netflix / Disney+ / Apple TV+）**：保持走你家里 Apple TV 已配好的新加坡线路。
2. **Cloudflare Worker 域名（如 `*.workers.dev` 或自定义域名）**：由于只是极轻量的文本目录和 `.m3u8` 索引（单部剧仅几 KB），如果家里直连 `workers.dev` 较慢或被干扰，**让 Worker 域名走新加坡代理**反而能保证选片秒开，流量消耗可忽略不计。
3. **真正吃流量的视频 CDN（`.ts` / `.m4s` 分片及国内 IPTV 直播流）**：本项目的 Worker **已经把所有相对分片路径还原为原始直连 CDN URL**，确保 Apple TV 侧分流规则（`GEOIP,CN` / 国内直连规则）正常生效时，全部高清视频流量直接走家里本地宽带 `DIRECT`，零代理流量损耗。

---

## 第六步：常见问题排查

| 现象 | 排查与解决办法 |
|---|---|
| **某条点播源搜不到片或报错** | 每日 04:15 Action 会自动淘汰死链并替换为新可用源；同时置顶的 `智能主力源（自动防断线）` 会自动按序切换前 4 个后端。 |
| **某部冷门剧被误删了部分片段** | 在 Cloudflare Worker 环境变量把 `ENABLE_AD_FILTER` 改为 `"false"` 保存测试；注意本 Worker 已内置「超过 50% 时长自动放弃剥离」保护机制，常规影片不会误伤。 |
| **GitHub Actions 跑完后香港/国内台变少** | `iptv/config.json` 默认为 `"mode": "smart"`（允许海外 Action 机器探测不到的国内源按保底数量保留）。若你确认部分台彻底失效，可在 `iptv/config.json` 的 `upstream_m3u_urls` 补充新的开源 GitHub M3U 源，或调高 `max_streams_per_channel`。 |
| **国内电视打不开 IPv6 直播台** | `iptv/config.json` 已锁定 `"ipv6_mode": "ipv4_only"`，完美匹配你家 Apple TV Surge 的 `ipv6 = false` 配置。 |

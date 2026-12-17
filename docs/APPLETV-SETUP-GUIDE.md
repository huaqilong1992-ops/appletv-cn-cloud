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

## 第二步：部署 Cloudflare Worker 点播去广告中台

### 方式 A：零命令行网页直接部署（推荐，2 分钟完成）

1. 登录 [Cloudflare Dashboard](https://dash.cloudflare.com/) → 左侧 **Workers & Pages → Create → Create Worker**。
2. 名称可填 `appletv-cn-gateway`，点击 **Deploy** 后点 **Edit code**。
3. 全选清空默认代码，把本项目的 [worker/src/index.js](file:///Users/huaqilong/.gemini/antigravity/scratch/appletv-cn-cloud/worker/src/index.js) 完整复制进去，点击右上角 **Deploy**。
4. 进入该 Worker 的 **Settings → Variables and Secrets**，按需添加以下环境变量（建议将敏感口令设为 Secret）：

| 变量名 | 是否必填 | 说明与示例 |
|---|---|---|
| `ACCESS_TOKEN` | **强烈建议** | 自定义访问口令（如 `myHomeTv2026`），防止别人扫到你的 Worker 地址白嫖接口 |
| `VOD_SOURCES_JSON` | **点播必填** | 替换内置的占位模板源，填入你实测可用的苹果 CMS（MacCMS v10）接口数组 |
| `ENABLE_AD_FILTER` | 可选 | 默认 `"true"`。设为 `"false"` 可一键关闭切片去广告用于对比排错 |
| `IPTV_M3U_URL` | 私有仓建议 | 填 `https://raw.githubusercontent.com/<用户名>/appletv-cn-cloud/main/dist/iplaytv.m3u` |
| `GITHUB_TOKEN` | 私有仓必填 | 仅当你的 GitHub 仓库为 Private 时填写（只读 PAT） |

#### `VOD_SOURCES_JSON` 标准格式示例

在 Cloudflare 后台新建变量 `VOD_SOURCES_JSON`，类型选 Text / Secret，值为紧凑的一行 JSON 数组（以下 `api` 需替换为实际可用的苹果 CMS 接口）：

```json
[
  {
    "key": "source1",
    "id": "11111111-1111-4111-8111-111111111111",
    "title": "主力纯净源",
    "name": "MainVOD",
    "api": "https://你的可用苹果CMS域名/api.php/provide/vod/",
    "top": true,
    "search": true,
    "note": "直连去切片广告"
  },
  {
    "key": "source2",
    "id": "22222222-2222-4222-8222-222222222222",
    "title": "备用影视源",
    "name": "BackupVOD",
    "api": "https://你的备用苹果CMS域名/api.php/provide/vod/",
    "top": false,
    "search": true,
    "note": "备用线路"
  }
]
```

> **提示**：若在国内访问默认的 `*.workers.dev` 域名不稳定，在 Worker 的 **Settings → Domains & Routes → Add Custom Domain** 中绑定一个你自己在 Cloudflare 托管的二级域名（例如 `tv.yourdomain.com`）即可秒开。

### 方式 B：GitHub Actions 自动部署（可选）

如果你以后会频繁修改 [worker/src/index.js](file:///Users/huaqilong/.gemini/antigravity/scratch/appletv-cn-cloud/worker/src/index.js)，在 GitHub 仓库 **Settings → Secrets and variables → Actions** 中添加 `CLOUDFLARE_API_TOKEN` 和 `CLOUDFLARE_ACCOUNT_ID`，以后每次修改 `worker/**` 推到 GitHub 都会自动部署。

---

## 第三步：浏览器快速验收 Worker 是否正常

在浏览器打开以下地址（把域名与口令替换为你自己的）：

1. **健康检查**：`https://<你的Worker域名>/health`
   - 应返回 `"status": "ok"`、`"adFilterEnabled": true` 以及你配置的 `sourceCount`。
2. **Syncnext 订阅检查**：`https://<你的Worker域名>/syncnext/sources.json?token=<你的ACCESS_TOKEN>`
   - 应返回 JSON 数组，且其中的 `api` 字段已自动指向 `/vod/<key>/api.php/provide/vod/at/xml?token=...`。
3. **IPTV 代理检查**（如配置了 `IPTV_M3U_URL`）：`https://<你的Worker域名>/iptv/iplaytv.m3u?token=<你的ACCESS_TOKEN>`
   - 应直接展示 `#EXTM3U x-tvg-url="..."` 开头、只含 5 个干净分组的频道列表。

---

## 第四步：Apple TV 终端配置（全在手机端操作，免遥控器打字）

### 1. 电视直播：iPlayTV（已购，直接复用）

1. 在 Apple TV 打开 **iPlayTV** → 添加播放列表（Playlist）→ 选择远程 URL / 手机扫码输入。
2. **M3U 订阅地址**填入：
   ```text
   https://<你的Worker域名>/iptv/iplaytv.m3u?token=<你的ACCESS_TOKEN>
   ```
   *(如果仓库设为 Public 且不想过 Worker，也可直接填经过加速的 GitHub Raw 链接)*
3. **EPG 节目单**：M3U 文件头已内嵌 `x-tvg-url="https://epg.112114.xyz/pp.xml"`，iPlayTV 会自动识别加载；若未自动显示，可在 iPlayTV 的 EPG 设置中手动填入该 XML 地址。
4. 建议把自动更新间隔设为 **每天 1 次**，即可同步 GitHub Actions 每天凌晨 04:00 的最新测速源。

### 2. 在线点播：Syncnext（主推）或 Forward（备选）

#### 方案 2A：Syncnext（三角播放器，App Store 常驻稳定）
1. 确保 iPhone 与 Apple TV 登录同一个外区 Apple ID 并开启 iCloud 同步（或在 Apple TV 端选手机扫码/局域网传链接）。
2. 打开 **Syncnext → 设置 → 资源订阅 / Sources**，添加外部 JSON 地址：
   ```text
   https://<你的Worker域名>/syncnext/sources.json?token=<你的ACCESS_TOKEN>
   ```
3. 刷新后即可看到已自动屏蔽「伦理/短剧/解说/福利」等杂乱分类的极简影视库；播放任意 M3U8 剧集时，播放清单会先经 Worker 剥离 `#EXT-X-DISCONTINUITY` 赌博切片广告，再由 Apple TV 直连正片 CDN 播放。

#### 方案 2B：Forward（备选，适合已购用户）
1. 打开 **Forward → 模块 / Widgets → 添加远程 `.fwd` 订阅**：
   ```text
   https://<你的Worker域名>/forward/widgets.fwd?token=<你的ACCESS_TOKEN>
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
| **某条点播源搜不到片或报错** | 公开苹果 CMS 接口偶有换域名或停服，只需在 Cloudflare 后台更新 `VOD_SOURCES_JSON` 中对应的 `api` 网址并 Save，**Apple TV 端无需做任何改动**。 |
| **某部冷门剧被误删了部分片段** | 在 Cloudflare Worker 环境变量把 `ENABLE_AD_FILTER` 改为 `"false"` 保存测试；注意本 Worker 已内置「超过 50% 时长自动放弃剥离」保护机制，常规影片不会误伤。 |
| **GitHub Actions 跑完后香港/国内台变少** | `iptv/config.json` 默认为 `"mode": "smart"`（允许海外 Action 机器探测不到的国内源按保底数量保留）。若你确认部分台彻底失效，可在 `iptv/config.json` 的 `upstream_m3u_urls` 补充新的开源 GitHub M3U 源，或调高 `max_streams_per_channel`。 |
| **国内电视打不开 IPv6 直播台** | 检查家里宽带/路由器是否开启 IPv6；若家里只通 IPv4，把 `iptv/config.json` 的 `"ipv6_mode"` 改为 `"ipv4_only"` 后重跑一次 IPTV Action 即可。 |

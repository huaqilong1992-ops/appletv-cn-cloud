# appletv-cn-cloud · Apple TV 大陆化零掉签云端轻自建方案

面向家庭客厅 **Apple TV (tvOS)** 的纯云端免费增强工程（**GitHub Actions + Cloudflare Workers**）：
- **零新增硬件、零月费**：不买 NAS/小盒子，不碰公司常驻网关机。
- **零掉签、全家即开即用**：仅使用 App Store 正规上架/已购外壳（**Syncnext / Forward** + **iPlayTV**），不折腾 7 天自签证书。
- **极简分类 + 自动去切片贴片广告**：Worker 仅过滤苹果 CMS 杂乱分类并清除 `.m3u8` 中的 `#EXT-X-DISCONTINUITY` 赌博/贴片广告切片，**真实音视频分片（`.ts`/`.m4s`）由 Apple TV 直连 CDN**，不中转流量，不消耗海外代理配额。
- **海外正版流媒体保持原生**：YouTube / Netflix / Disney+ / Apple TV+ 直接使用官方 App 走你已配置好的新加坡线路。

---

## 整体架构与流量路径

```mermaid
flowchart LR
    subgraph Cloud["免费云端自动化（零服务器月费）"]
        GA["GitHub Actions（每日 04:00）<br/>iptv/build_m3u.py 测速整理"] -->|提交| M3U["dist/iplaytv.m3u<br/>5大极简分组 + EPG"]
        CF["Cloudflare Worker<br/>appletv-cn-gateway"]
    end

    subgraph Upstream["公开数据源"]
        VOD_API["用户自选苹果CMS片源<br/>(VOD_SOURCES_JSON)"]
        LIVE_SRC["GitHub 公开 IPTV 源<br/>(fanmingming / YanG-1989)"]
        CDN["国内视频 CDN<br/>(.ts / .m4s 音视频分片)"]
    end

    subgraph ATV["客厅 Apple TV（零掉签 App Store 外壳）"]
        SN["Syncnext / Forward<br/>在线点播"]
        IPTV["iPlayTV（已购）<br/>电视直播"]
        OFF["YouTube / Netflix / Disney+<br/>官方 App"]
    end

    VOD_API -->|仅传输轻量 XML/JSON 与 .m3u8 文本| CF
    CF -->|去杂乱分类 + 去切片广告索引| SN
    SN -->|真实视频分片全速直连，不经代理| CDN

    LIVE_SRC --> GA
    M3U -->|直连或经 Worker /iptv/iplaytv.m3u| IPTV
    IPTV -->|直播流直连国内宽带| CDN

    OFF -->|走现有新加坡代理| NET["海外流媒体服务器"]
```

---

## GitHub 生态参考坐标（选型说明）

| 能力域 | 选定组件 / 参考项目 | 定位与采用原因 |
|---|---|---|
| **点播外壳（主推）** | **Syncnext（三角播放器）** / `qoli/syncnext-api` | tvOS 原生 App Store 买断壳，支持 MacCMS XML/JSON `sources.json` 一键导入与 iPhone 同步 |
| **点播外壳（备选）** | **Forward** / `huangxd-/ForwardWidgets` | 模块化 `.fwd` + `.js` 插件体系，本项目已同步输出 `/forward/widgets.fwd` 兼容接口 |
| **电视直播外壳** | **iPlayTV**（用户已购） | 原生支持远程 M3U + `x-tvg-url` EPG 节目单，换台快、遥控器逻辑最适合家人 |
| **直播源参考仓** | `fanmingming/live`、`YanG-1989/m3u`、`Guovin/iptv-api` | 本项目通过 `iptv/build_m3u.py` 每天自动拉取、智能测速并压缩为 5 大极简分组 |
| **纯自建容器路线（备忘）** | `senshinya/MoonTV` / `MoonTechLab/LunaTV` | 功能最全但需常驻 Docker（Vercel 10s 超时易受限）；本方案改用无超时风险的 Worker 轻中台 |
| **tvOS 生态导航** | `bitxeno/awesome-appletv` | 可随时查阅最新 tvOS 播放器与工具动态 |

---

## 仓库目录结构

```text
appletv-cn-cloud/
├── .github/workflows/
│   ├── iptv-update.yml          # 每日北京时间 04:00 自动更新 dist/iplaytv.m3u
│   └── deploy-worker.yml        # worker/** 变更时自动部署至 Cloudflare Workers
├── worker/
│   ├── wrangler.toml            # Worker 配置与默认过滤参数
│   └── src/index.js             # 单文件零依赖 Cloudflare Worker（可直接粘贴进控制台）
├── iptv/
│   ├── config.json              # 极简 5 分组（央视/卫视/港澳台/少儿动画/纪录片）与屏蔽词配置
│   ├── build_m3u.py             # 纯 Python 标准库 M3U 清洗、规范化与智能测速生成器
│   └── test_build_m3u.py        # IPTV 构建器单元测试
├── tests/
│   └── run_all_tests.py         # 本地一键全量校验（Python 单测 + JXA JS 真实执行校验）
└── docs/
    └── APPLETV-SETUP-GUIDE.md   # 5 分钟上线与 Apple TV 配置实操手册
```

---

## 5 分钟上线概览

1. **推送代码到 GitHub**（新建私有或公开仓库并推入本目录）。
2. **部署 Cloudflare Worker**：将 [worker/src/index.js](file:///Users/huaqilong/.gemini/antigravity/scratch/appletv-cn-cloud/worker/src/index.js) 直接粘贴到 Cloudflare Dashboard 新建的 Worker 中（或配置 GitHub Secrets 自动部署），设置变量 `ACCESS_TOKEN` 与 `VOD_SOURCES_JSON`。
3. **触发一次 IPTV Action**：在 GitHub `Actions` 手动点一次 `Update iPlayTV Minimalist IPTV Playlist` 生成 `dist/iplaytv.m3u`。
4. **导入 Apple TV**：
   - **iPlayTV**：填入 `https://<你的Worker域名>/iptv/iplaytv.m3u?token=<你的口令>`（或公开仓 Raw 地址）。
   - **Syncnext**：填入 `https://<你的Worker域名>/syncnext/sources.json?token=<你的口令>`。

详细图文操作步骤、网络分流注意事项与常见问题排查请直接阅读 [APPLETV-SETUP-GUIDE.md](file:///Users/huaqilong/.gemini/antigravity/scratch/appletv-cn-cloud/docs/APPLETV-SETUP-GUIDE.md)。

---

## 本地测试

在终端运行全量本地验证（Python 3.9+ 标准库 + macOS `osascript -l JavaScript`，无需安装 Node.js）：

```bash
/usr/bin/python3 tests/run_all_tests.py
```

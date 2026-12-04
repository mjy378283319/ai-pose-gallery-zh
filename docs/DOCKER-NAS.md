# A 房 Unraid Docker 部署 + B 房 ComfyUI 桥接

> 本 fork 在 upstream（`anhao/ai-pose-gallery-zh`，Cloudflare Workers/Pages 静态站）基础上加了
> `server.mjs`、Docker 打包与 HTTP 轮询桥接。
> 现在只有两条生图路径：B 房 4060 走 bridge，或本机 A3000m 走 GPU 直通。

## 一、架构

| 路径 | 链路 | 说明 |
| --- | --- | --- |
| B 房 4060（默认） | 浏览器 → HTTPS 同源 `/comfy` → NAS 内存队列 → B 房桌面控制台 → `127.0.0.1:8188` | B 房主动出站轮询，不开入站端口；ComfyUI 不暴露公网 |
| 本机 A3000m | 浏览器 → 同源 `/comfy` → NAS 本机 ComfyUI | 在「服务控制台」切换，完全绕开 B 房 |

B 房桌面控制台：`C:\ComfyUI-cu130\ComfyUI-Console.exe`。关窗口会同时停 ComfyUI 与桥接。

## 二、前置条件

| 位置 | 服务 | 端口 | 说明 |
| --- | --- | --- | --- |
| A 房 Unraid | Lucky 反代 + DDNS | 443/9443 | 公网唯一入口，HTTPS + 登录保护 |
| A 房 Unraid | 本容器 `ai-pose-gallery-zh` | 8198 | 8199 已被其他服务占用 |
| B 房 Windows | ComfyUI（4060） | 8188 | 只监听 `127.0.0.1` |
| B 房 Windows | `ComfyUI-Console.exe` | — | 内含 bridge 轮询线程 |

公网只需开放 Lucky 的 HTTPS 端口。不要转发任何内部端口。

## 三、部署

```bash
mkdir -p /mnt/sl/ai-pose-gallery-zh/userdata /mnt/sl/ai-pose-gallery-zh/assets
cd /mnt/sl/ai-pose-gallery-zh
curl -O https://raw.githubusercontent.com/mjy378283319/ai-pose-gallery-zh/main/docker-compose.yml
curl -O https://raw.githubusercontent.com/mjy378283319/ai-pose-gallery-zh/main/.env.example
cp .env.example .env
# 编辑 .env：设置 APP_PASSWORD 与 BRIDGE_TOKEN
```

**首次从旧镜像迁移图库素材**（一次性；旧镜像仍内置 data/thumbs/img）：

```bash
docker cp <旧容器ID>:/app/data   /mnt/sl/ai-pose-gallery-zh/assets/
docker cp <旧容器ID>:/app/thumbs /mnt/sl/ai-pose-gallery-zh/assets/
docker cp <旧容器ID>:/app/img    /mnt/sl/ai-pose-gallery-zh/assets/
# 核对：img 6011、thumbs 6011、data 至少含 6 个 *-zh.json
```

然后拉新镜像重建：

```bash
docker compose pull
docker compose up -d
```

GHCR 包若为 private：

```bash
echo <PAT> | docker login ghcr.io -u mjy378283319 --password-stdin
```

`.env` 关键项：

```dotenv
HOST_PORT=8198
APP_PASSWORD=<强密码>              # 公网必填，否则接口裸奔
BRIDGE_TOKEN=<强随机字符串>        # B 房桌面控制台内填同一个值
COMFYUI_URL=                       # 留空；B 房走 bridge，不用直连地址
COMFY_BASE_URL=/comfy              # 不要改
USERDATA_DIR=/mnt/sl/ai-pose-gallery-zh/userdata
ASSETS_DIR=/mnt/sl/ai-pose-gallery-zh/assets   # 图库素材只读卷，镜像已不再打包
```

图库素材后续增量更新（只传变化文件）：

```bash
rsync -av --checksum --delete <更新源>/data/   /mnt/sl/ai-pose-gallery-zh/assets/data/
rsync -av --checksum --delete <更新源>/thumbs/ /mnt/sl/ai-pose-gallery-zh/assets/thumbs/
rsync -av --checksum --delete <更新源>/img/    /mnt/sl/ai-pose-gallery-zh/assets/img/
```

`/data/*.json` 已设为 `no-cache` + ETag，浏览器刷新即可看到更新；`/thumbs`、`/img` 长缓存但按 mtime+size 校验，改图后自动失效。

改 `BRIDGE_TOKEN` / `APP_PASSWORD` 后需重建容器并同步 B 房 exe 源码后重新打包。

## 四、B 房设置

1. 打开 `C:\ComfyUI-cu130\ComfyUI-Console.exe`。
2. 确认源码里的 `BRIDGE_TOKEN` 与容器一致；不一致则改 `comfyui_desktop.py` 并用 `build_exe.bat` 重新打包。
3. 点击「▶ 启动」启动 ComfyUI，状态灯变绿。
4. 「📡 桥接：开」保持开启。关闭只暂停任务转发，可远程恢复；彻底断开请退出 exe。
5. 不想让 B 房参与时，直接在应用「服务控制台」切到「本机 A3000m」。

## 五、Lucky 反代

| 名称 | 前端域名 | 上游 | 其他 |
| --- | --- | --- | --- |
| Pose Atlas | `pose.你的域名` | `http://127.0.0.1:8198` | HTTPS + 自动证书 + **登录保护** + WebSocket 默认开启 |

- 只走 443/9443；不要再开任何隧道端口。
- 应用自带登录（`APP_PASSWORD`），Lucky 也可再套 Basic Auth。

## 六、连通性验证

```bash
# 1) 容器活着
curl -s http://127.0.0.1:8198/healthz

# 2) bridge 已启用（用 header，不猜 token）
curl -s -H "X-Bridge-Token: <你的TOKEN>" https://cd.109622.xyz:9443/api/bridge/status

# 3) 反代连通性：B 房桥接开启且 ComfyUI 已启动时，应返回 system_stats JSON
curl -s http://127.0.0.1:8198/comfy/system_stats | head -c 300
```

第 3 步失败时按序排查：B 房 ComfyUI 是否在 8188 → 桌面控制台桥接是否开 → token 是否一致 → 容器网络能否访问公网 HTTPS 域名。

## 七、浏览器接入

1. 打开应用 →「工作台 → 服务控制台」→ 选「B 房 4060」或「本机 A3000m」。
2. 「合成台」导入 API 格式工作流；Base URL 保持 `/comfy`。
3. 选人像/服装/姿势 → 合成。bridge 模式进度走 HTTP 轮询，属正常。
4. 提示词可在右上角「加素材」一键存入「我的素材」。
5. 生成图自动落盘 NAS：`/app/userdata/generated/`（宿主机 = `USERDATA_DIR/generated`，如 `/mnt/user/appdata/ai-pose-gallery-zh/userdata/generated`）。每张图一个文件，同名 `.json` 是配方快照，`index.json` 是文本索引；浏览器「生成历史」只存轻量 URL。旧版存在浏览器里的图，在「生成历史」点「迁移旧图到 NAS」即可搬过去。

## 八、安全

- B 房只发出站 HTTPS 到 `cd.109622.xyz:9443`，不开放入站端口。
- 单位网络正常只能看到域名、时间与流量；看不到提示词/图片。若单位做 HTTPS 中间人审计则例外。
- `APP_PASSWORD` 必须设置；公网无密码等于裸奔。
- 桥接 token 不要写进 URL；只用 `X-Bridge-Token` header。
- 用户素材在 `/app/userdata`，更新镜像不丢失。

## 九、常见问题

| 现象 | 原因 / 处理 |
| --- | --- |
| `/comfy` 返回 503「桥接未启用」 | B 房 exe 没开、桥接暂停，或容器 `BRIDGE_TOKEN` 为空；也可切到本机 A3000m |
| 检测连接成功但生成超时 | B 房 ComfyUI 忙 / 显存不足；降低分辨率或分批生成 |
| 进度条不动 | bridge 模式无 WebSocket，自动 HTTP 轮询，不影响出图 |
| HTTPS 页面报混合内容 | Base URL 必须是 `/comfy`，不能填 `http://...` 内网地址 |
| 想彻底不让单位网络看到外网连接 | 退出 B 房桌面控制台，或切到本机 A3000m |

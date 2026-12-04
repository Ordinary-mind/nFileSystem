# nFileSystem

轻量级自托管文件管理系统，基于 Node.js、Express 和 SQLite，面向单机、单实例部署。

## 主要能力

- 邮箱验证码 + 邀请码注册、登录、密码重置和 JWT 鉴权
- 文件夹创建、重命名、移动、递归删除和层级防环
- 文件与文件夹拖拽上传（保留目录结构）、SHA-256 秒传、下载、预览、搜索和批量操作
- 跨设备多草稿：SQLite 直存纯文本、自动保存、版本冲突保护、可选有效期与一键转存为网盘文件
- 文件/文件夹分享：免登录访问链接、1/7/30 天或永久有效期、可选提取码、访问次数统计与删除
- SHA-256 内容寻址与物理去重，同一内容只保留一份物理副本
- 用户权限隔离、配额、磁盘低水位、上传并发限制和分级限流
- 接入应用、独立 API Token、目录隔离和可控访问链接
- 接入应用 OAuth2 授权登录（授权码模式），外部系统无需接触用户密码
- 回收站（恢复与永久删除）、SQLite WAL、事务、存储校验和孤儿文件清理

## 运行边界

当前版本只支持一个应用实例访问同一组 `data/` 和 `uploads/`。不要让多个容器或 Node.js 进程共享同一个 SQLite 数据库和上传目录。

持久化目录应放在可靠的本地块存储或本机文件系统上，不要直接放在无法保证 SQLite 文件锁、原子重命名和目录同步语义的网络文件系统上。

这是 SHA-256 基线版本，不提供旧 MD5 数据库、API 或物理路径迁移。启动时会自动把 v1～v6 数据库逐步升级到当前 v7（补充回收站、分享链接、邀请码、OAuth 授权码与多草稿结构），重复启动安全；结构不匹配或版本未知的数据库会被拒绝。全新部署应使用空的 `data/` 和 `uploads/`。

## 快速开始

环境要求：Node.js 22+，推荐 Node.js 24 LTS。

```bash
npm ci
cp .env.example .env
```

在 `.env` 中配置至少 32 字节、彼此不同的 `JWT_SECRET` 和 `AUTH_CODE_SECRET`，然后启动。生产环境还需配置 SMTP 发件信息；开发环境未配置 SMTP 时，验证码会输出到服务控制台。

```bash
npm start
```

默认地址为 `http://127.0.0.1:6001`。开发模式使用 `npm run dev`。

注册采用邀请码制：首次部署时系统还没有用户，可直接注册首个账号；此后注册必须填写邀请码。已登录用户在「我的 - 邀请码」中生成邀请码（一次性，可选 7/30 天有效期）发给朋友，朋友在注册页先验证邀请码，再进入邮箱注册流程。无需再修改环境变量或重启服务。

## 配置

完整模板见 `.env.example`，下表列出模板值（复制模板后生效）：

| 变量 | 说明 | 模板值 |
|------|------|--------|
| `PORT` | HTTP 端口 | `6001` |
| `JWT_SECRET` | JWT 签名密钥，至少 32 字节 | 必填 |
| `AUTH_CODE_SECRET` | 邮箱验证码 HMAC 密钥，至少 32 字节 | 必填 |
| `TOKEN_EXPIRES_IN` | 登录 Token 有效期 | `7d` |
| `SHARE_TOKEN_SECRET` | 分享链接可逆加密密钥，未配置时回退 `JWT_SECRET` | 空 |
| `SMTP_HOST` / `SMTP_PORT` | SMTP 服务 | 空 / `587` |
| `SMTP_SECURE` | 是否直接使用 TLS | `false` |
| `SMTP_USER` / `SMTP_PASS` | SMTP 认证 | 空 |
| `MAIL_FROM` | 发件人 | 模板值 |
| `DATA_DIR` | SQLite 数据目录 | `./data` |
| `UPLOAD_DIR` | 文件存储目录 | `./uploads` |
| `MAX_UPLOAD_FILES` | 单次上传文件数 | `20` |
| `MAX_FILE_SIZE_BYTES` | 单文件大小上限 | `52428800` |
| `MAX_UPLOAD_BYTES` | 单次请求总大小上限 | `1048576000` |
| `MAX_UPLOAD_CONCURRENCY` | 并发上传请求数 | `2` |
| `USER_QUOTA_BYTES` | 每用户逻辑配额，`0` 表示不限 | `10737418240` |
| `MIN_FREE_BYTES` | 上传后保留磁盘空间 | `268435456` |
| `DRIVE_PAGE_SIZE` | 目录分页大小 | `200` |
| `MAX_FOLDER_DEPTH` | 最大文件夹深度 | `128` |
| `THUMBNAIL_CONCURRENCY` | 缩略图生成并发数 | `2` |
| `TRASH_RETENTION_DAYS` | 回收站保留天数 | `7` |
| `MAX_DRAFT_BYTES` | 单条草稿字节上限 | `262144` |
| `MAX_DRAFTS_PER_USER` | 每用户有效草稿数量上限 | `50` |
| `AUTH_RATE_LIMIT` / `AUTH_RATE_WINDOW_MS` | 登录与注册接口限流（次数 / 窗口毫秒） | `10` / `60000` |
| `SHARE_RATE_LIMIT` / `SHARE_RATE_WINDOW_MS` | 分享访客端点限流（独立计数桶） | `300` / `60000` |

`.env` 不应提交到仓库。

若不复制模板，程序内置端口为 `3000`；未设置 `TOKEN_EXPIRES_IN` 时，生产环境登录 Token 有效期为 `2h`，其他环境为 `7d`。

## Docker

按目标服务器的 CPU 架构选择打包命令：

```bash
npm run build:docker:x86     # linux/amd64
npm run build:docker:arm64   # linux/arm64
```

两条命令都会构建 `n-file-system:latest` 并导出对应架构的 tar 包：

```text
npm run build:docker:x86   -> n-file-system-amd64.tar
npm run build:docker:arm64 -> n-file-system-arm64.tar
```

镜像标签不含架构后缀，服务端配置不用改。构建机与服务器同架构（或直接在目标服务器上构建）时仍可用原生打包：

```bash
npm run build:docker         # n-file-system.tar
```

交叉构建依赖 QEMU：Docker Desktop 已内置；Linux 构建机需先执行
`docker run --privileged --rm tonistiigi/binfmt --install arm64`。

将对应架构的 tar 包、`docker-compose.yml`、`.env`（由 `.env.example` 复制并填写）以及需要持久化的 `data/`、`uploads/` 目录传到服务端，例如：

```bash
scp n-file-system-arm64.tar docker-compose.yml .env user@server:/opt/docker/n-file-system/
```

在服务端加载镜像并启动服务：

```bash
cd /opt/docker/n-file-system
docker load -i n-file-system-arm64.tar   # x86 服务器换成 -amd64.tar
docker compose up -d
docker compose ps
```

服务端使用已经加载的 `n-file-system:latest` 镜像，不需要再次构建。更新版本时，在构建机重新执行对应架构的打包命令，替换服务端 tar 包后再次执行 `docker load` 和 `docker compose up -d`。

Compose 只把端口发布到宿主机回环地址 `127.0.0.1:${PORT:-6001}`，公网访问需要在本机用反向代理（如 Nginx）转发到该地址。镜像架构必须与服务器一致，否则容器会因 `exec format error` 启动后立即退出，表现为 `unhealthy`。

用于正式部署的 `.env` 应设置 `NODE_ENV=production` 并配置可用的 SMTP；`.env.example` 中的 `development` 会通过 Compose 的 `env_file` 覆盖镜像内的生产环境设置。

镜像通过入口脚本初始化 `/app/data` 和 `/app/uploads` 的权限，然后以 `node` 用户运行。两个目录必须同时持久化。

## CI/CD（Woodpecker）

push 到 `main` 会自动执行 `.woodpecker.yaml`，PR 不触发、也拿不到部署 Secret：

1. `verify`：`node:24-bookworm` 中执行 `npm ci` → `npm run check` → `npm test`（sqlite3 在 CI 内源码编译，避免预编译二进制依赖更高版本 glibc）
2. `deploy`：把源码打包经 SSH 传到服务器，在 `/opt/docker/n-file-system` 用 `docker compose build` 构建 `n-file-system:<commit SHA>`，重建容器并等待健康检查；构建或健康检查失败会切回上一镜像

流水线不挂 Docker Socket、不使用 privileged、不挂宿主机目录，因此仓库不需要开启 trusted 模式。

仓库级 Secrets（事件只勾 `push`）：

| 名称 | 内容 |
|------|------|
| `deploy_ssh_key` | CI 专用私钥全文 |
| `deploy_host` | 服务器私网 IP（CI 容器访问宿主机用，不是你本地登录的地址） |
| `deploy_known_hosts` | 服务器主机公钥，在服务器上 `ssh-keyscan -H <私网IP>` 的输出 |

首次初始化（步骤标注了在哪台机器执行）：

> 本地命令里的 `-i ~/.ssh/<你的私钥>` 换成你平时登录服务器的私钥；不指定时 ssh 只会尝试默认的 `~/.ssh/id_*`。scp 的端口参数是大写 `-P`，ssh 是小写 `-p`。

1. **服务器**：确认 `ubuntu` 在 docker 组，且对 `/opt/docker/n-file-system` 有写权限
2. **本地（仓库根目录）**：把 `deploy/entry.sh` 放到服务器的 `/opt/docker/n-file-system/entry.sh`，属主 ubuntu、权限 `700`。
   目标地址用你平时登录服务器的公网 IP 或域名（不是私网 IP）：

   ```bash
   scp -i ~/.ssh/<你的私钥> deploy/entry.sh ubuntu@<服务器地址>:/tmp/entry.sh
   ssh -i ~/.ssh/<你的私钥> ubuntu@<服务器地址> \
     'sudo install -o ubuntu -g ubuntu -m 700 /tmp/entry.sh /opt/docker/n-file-system/entry.sh'
   ```

   若 `/opt/docker/n-file-system` 属主就是 ubuntu，可去掉 `sudo`；sudo 需要输密码时给 ssh 加 `-t`。
3. **本地**：生成 CI 专用密钥（私钥填进 Woodpecker Secret，公钥给服务器）：

   ```bash
   ssh-keygen -t ed25519 -N '' -C woodpecker-nfs -f ~/.ssh/woodpecker-nfs
   ```

4. **本地**：把公钥追加到服务器 ubuntu 的 `authorized_keys`，并加上 `command=` 限制。
   `authorized_keys` 里一行就是一把钥匙，**必须是一整行**（下面的命令会自动拼成一行），
   这里同样用你平时登录服务器的地址：

   ```bash
   KEYLINE="command=\"/opt/docker/n-file-system/entry.sh\",no-agent-forwarding,no-port-forwarding,no-pty,no-user-rc,no-X11-forwarding $(cat ~/.ssh/woodpecker-nfs.pub)"
   printf '%s\n' "$KEYLINE" | ssh -i ~/.ssh/<你的私钥> ubuntu@<服务器地址> \
     'mkdir -p ~/.ssh && chmod 700 ~/.ssh && cat >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys'
   ```

   验证限制是否生效：预期输出 `forbidden` 且退出码为 2，说明密钥可用但只能走部署入口。

   ```bash
   ssh -i ~/.ssh/woodpecker-nfs ubuntu@<服务器地址> true
   ```

5. **服务器**：取主网卡私网 IP 并采集主机公钥，整段输出填入 `deploy_known_hosts`

   ```bash
   hostname -I | awk '{print $1}'      # 主网卡私网 IP，例如 10.0.0.12
   ssh-keyscan -H <上面的IP>           # 输出多行是正常的，每行一种密钥类型
   ss -lntp | grep ':22'               # 应为 0.0.0.0:22 或 *:22，不能只有 127.0.0.1:22
   ```

服务器目录约定：

```text
/opt/docker/n-file-system/
  .env                # 手工维护，CI 不覆盖
  data/ uploads/      # 持久化数据，CI 不触碰
  docker-compose.yml  # 每次由 app/ 内的版本覆盖
  app/                # CI 每次整体替换的源码与构建上下文
  app.prev/           # 上一次源码，便于排查
  entry.sh            # 受限 SSH 入口
  .release-tag        # 当前已上线的 commit SHA
```

手工回滚：

```bash
cd /opt/docker/n-file-system
IMAGE_TAG=<上一版本 SHA> docker compose up -d
```

CI 只构建 ARM64 镜像；AMD64 环境继续用 `npm run build:docker:x86` 手动发布。

## SHA-256 存储模型

`files.sha256` 是文件内容的唯一身份，同时用于数据库去重、API 文件指纹、磁盘路径和完整性校验。物理路径为：

```text
uploads/<sha256前2位>/<sha256第3-4位>/<完整sha256>
```

上传时先完整写入并同步物理文件，再提交数据库事务；永久删除或回收站记录到期后，才会回收没有引用的物理文件。异常中断最多留下可检测、可清理的孤儿文件，不会提交指向未落盘内容的新记录。

浏览器在 Web Crypto 可用时计算 SHA-256 并尝试秒传；在不支持的环境或摘要计算失败时直接正常上传，由服务端计算 SHA-256 并去重。秒传只允许复用当前账号已经持有的内容，摘要不是访问凭证。

选择 SHA-256 而不是 MD5，是因为内容寻址系统必须避免可构造碰撞导致不同内容被误判为同一文件。代价是摘要和索引由 32 个十六进制字符增加到 64 个，浏览器整块摘要还会占用与文件大小相关的内存。

## 回收站

删除文件或文件夹会移入当前用户的回收站，默认保留 7 天，可通过 `TRASH_RETENTION_DAYS` 配置。每个用户的回收记录独立到期：用户 A 的记录到期不会影响仍由用户 B 使用的同一物理内容。物理文件仅在没有活跃引用、也没有任何未过期回收站引用后删除。删除会立即撤销接入应用创建的访问链接；普通分享链接在删除期间失效、恢复后自动恢复有效，永久删除时随记录级联清理。恢复后文件重新按正常权限访问。

## 文件与文件夹分享

登录用户可在文件或文件夹的「更多操作 - 分享」中创建免登录访问链接：

- 有效期：1 天 / 7 天 / 30 天 / 永久
- 提取码：可选 4-6 位字母或数字；启用后访客需先验证，通过后本浏览器 12 小时内免重复输入
- 链接形如 `/share/<token>`，token 为 256 位随机数；数据库中可逆加密保存（AES-256-GCM），查找使用其 SHA-256 摘要
- 「我的 - 我的分享」可查看访问次数、复制链接、重置链接（旧链接立即失效）或删除分享

公开端点（无需登录，按 IP 独立限流）：

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/share/:token` | 分享元信息；浏览器直接打开时返回分享页面 |
| POST | `/share/:token/verify` | 校验提取码，签发 12 小时有效的 HttpOnly 验证 Cookie |
| GET | `/share/:token/list?folderId=` | 浏览文件夹分享的子目录，每层最多 `DRIVE_PAGE_SIZE` 项 |
| GET | `/share/:token/file/:fileId?dl=1` | 预览或下载文件，支持 HTTP Range |
| GET | `/share/:token/thumb/:fileId` | 公开的图片缩略图 |

访问控制与失效规则：

- 每次访问都在事务内校验链接、有效期、删除状态与对象是否存在
- 文件夹分享的每个子资源都会校验仍在分享根的子树内，文件被移出子树即失效
- 分享链接随内容删除而失效、随恢复而复活，永久删除后记录级联清除
- 提取码使用 bcrypt 哈希存储，验证凭证是 audience 绑定的短期签名 Cookie，重置链接后旧凭证自动失效
- 公开端点使用独立的访客限流桶（`SHARE_RATE_LIMIT`），不占用登录接口额度
- 更换 `SHARE_TOKEN_SECRET`（未配置时回退 `JWT_SECRET`）后，已发出的链接仍可访问（校验依赖摘要），但无法在管理页回显，需要重置链接

## 邀请码注册

首次部署时系统还没有用户，注册页直接展示邮箱注册表单。创建首个账号后，注册改为邀请码制：

- 已登录用户在「我的 - 邀请码」生成邀请码，可备注用途并选择永久 / 7 天 / 30 天有效期
- 邀请码为 12 位随机字符，展示为 `XXXX-XXXX-XXXX`，输入时带不带横杠均可
- 一次性使用：注册成功时在事务内原子消耗，验证码校验失败不会消耗邀请码
- 生成者可以查看自己邀请码的使用状态与使用者，未使用的邀请码可随时删除
- 注册验证码接口同样需要有效邀请码，避免绕过前端直接请求验证码

## 用户 API

健康检查、注册状态、邀请码校验、邮箱验证码、注册、登录和密码重置接口无需登录；其他用户接口使用 `Authorization: Bearer <login-jwt>`。分享访问端点（`/share/*`）无需登录，见上文「文件与文件夹分享」。

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/healthz` | 健康检查 |
| GET | `/auth/register-status` | 查询注册模式（首个账号直接注册 / 需要邀请码） |
| POST | `/auth/invite/verify` | 校验邀请码 |
| POST | `/auth/email-codes` | 发送注册或重置密码验证码（注册用途需邀请码） |
| POST | `/auth/register` | 注册（首个账号除外，需要邀请码） |
| POST | `/auth/login` | 登录 |
| POST | `/auth/password/reset` | 重置密码 |
| POST | `/auth/password/change` | 修改密码 |
| GET | `/drive` | 目录列表，支持 `folderId`、`name`、`limit`、`offset` |
| GET | `/drive/search` | 全局或当前目录搜索 |
| GET | `/drive/trash` | 查看回收站 |
| POST | `/drive/trash/:batchId/restore` | 恢复回收站项目 |
| DELETE | `/drive/trash/:batchId` | 永久删除回收站项目 |
| DELETE | `/drive/trash` | 清空回收站 |
| POST | `/drive/folder` | 创建文件夹 |
| PUT | `/drive/folder/:id` | 重命名文件夹 |
| DELETE | `/drive/folder/:id` | 将文件夹及内容移入回收站 |
| PUT | `/drive/file/:id` | 重命名文件 |
| DELETE | `/drive/file/:id` | 删除文件引用 |
| POST | `/drive/move` | 移动文件或文件夹 |
| GET | `/drive/drafts` | 获取有效草稿列表（摘要与元信息） |
| POST | `/drive/drafts` | 创建草稿 |
| GET | `/drive/drafts/:id` | 获取草稿详情 |
| PUT | `/drive/drafts/:id` | 更新草稿（支持 `expectedVersion` 乐观锁） |
| DELETE | `/drive/drafts/:id` | 永久删除草稿 |
| POST | `/drive/drafts/:id/save-to-drive` | 将草稿保存为网盘正式文件 |
| POST | `/drive/share` | 创建文件或文件夹分享 |
| GET | `/drive/shares` | 我的分享列表 |
| POST | `/drive/share/:id/reset` | 重置分享链接（旧链接立即失效） |
| DELETE | `/drive/share/:id` | 删除分享记录 |
| POST | `/drive/invite-codes` | 生成邀请码 |
| GET | `/drive/invite-codes` | 我的邀请码列表 |
| DELETE | `/drive/invite-codes/:id` | 删除未使用的邀请码 |
| POST | `/files/upload` | multipart 批量上传，字段名 `files` |
| POST | `/files/instant` | 按 SHA-256 尝试当前账号内秒传 |
| POST | `/files/:sha256/download-ticket` | 为浏览器原生下载签发 5 分钟有效的 HttpOnly 下载 Cookie |
| GET | `/files/:sha256/download` | 使用登录 JWT 或下载 Cookie 下载文件，支持 HTTP Range |
| GET | `/files/:sha256/thumbnail` | 获取图片缩略图 |

浏览器原生下载先携带登录 JWT 调用 `POST /files/:sha256/download-ticket`，服务端会设置仅适用于该文件下载路径、有效期 5 分钟的 HttpOnly Cookie，并返回 `path`；随后直接访问返回的路径即可下载，文件内容不会先进入页面内存。已有的 Bearer JWT 下载方式仍可使用。

秒传请求示例：

```json
{
  "folderId": null,
  "files": [
    {
      "sha256": "64位小写十六进制摘要",
      "originalName": "example.pdf"
    }
  ]
}
```

## 接入应用 API

登录用户可通过 `/integrations` 及其 Token 子路由管理接入应用。外部系统调用应用 API 时只接受：

```http
N-File-Token: <api-token>
```

| 方法 | 路径 | 权限 |
|------|------|------|
| GET | `/api/v1/files` | `files:read` |
| POST | `/api/v1/folders` | `files:upload` |
| POST | `/api/v1/files/upload` | `files:upload` |
| POST | `/api/v1/files/:id/access-links` | `links:create` |
| DELETE | `/api/v1/files/:id` | `files:delete` |
| GET | `/api/v1/trash` | `files:read` |
| POST | `/api/v1/trash/:batchId/restore` | `files:upload` |
| DELETE | `/api/v1/trash/:batchId` | `files:delete` |
| DELETE | `/api/v1/trash` | `files:delete` |

`GET /api/v1/files` 支持 `folderId`、`limit`、`offset`。默认每类返回 `DRIVE_PAGE_SIZE` 项（模板为 200），`limit` 最大 500；响应的 `folders` 和 `files` 分别按相同的 `offset` 分页，并通过 `page.hasMore` 表示是否还有下一页。

应用 Token 只能访问绑定根目录及其子目录。访问链接只通过以下路径公开读取：

```text
/n_file_system_api/access/:token
```

## 接入应用 OAuth2 授权登录

除 API Token 之外，接入应用还可以作为 OAuth2 客户端，让外部系统（例如博客）复用本系统的注册与登录，而无需接触用户密码。采用授权码模式：

1. 在「应用」页新建接入应用，勾选需要的权限（授权登录需要 `user:read`），并填写授权回跳地址（每行一个，最多 5 个，必须 HTTPS，本机调试可用 `localhost` 的 HTTP）。创建后可在应用详情页「编辑权限」「编辑回跳地址」随时修改，无需重置 `client_id` / `client_secret`；权限收窄后已有的 API Token 与访问令牌按新权限立即失效超出部分。
2. 创建成功后会一次性显示 `client_id` 与 `client_secret`，请立即写入外部系统配置；`client_secret` 只保存 sha256 摘要，之后无法再次查看，可在应用详情页「重置凭证」重新生成（旧凭证立即失效）。
3. 外部系统把用户浏览器重定向到授权页：

```text
/oauth/authorize?client_id=<client_id>&redirect_uri=<redirect_uri>&scope=user:read&state=<state>
```

4. 用户在授权页确认后，浏览器回到 `redirect_uri?code=<code>&state=<state>`；授权码 10 分钟有效、只能使用一次。
5. 外部系统在服务端用 `client_id` + `client_secret` 换取访问令牌：

```http
POST /api/v1/oauth/token
Content-Type: application/json

{ "grant_type": "authorization_code", "code": "<code>", "client_id": "<client_id>", "client_secret": "<client_secret>", "redirect_uri": "<redirect_uri>" }
```

响应包含 `access_token`（JWT，`audience=oauth-app`，有效期 1 小时）、`scope` 与 `user: { id, email }`。随后可用该令牌读取用户信息：

```http
GET /api/v1/oauth/userinfo
Authorization: Bearer <access_token>
```

该接口需要 `user:read` 权限，返回 `{ id, email, name }`，其中 `name` 为邮箱前缀，仅作为默认昵称参考，外部系统应自行维护昵称、头像等资料。

安全约定：

- `redirect_uri` 必须与登记值完全一致，不做前缀或通配匹配
- `client_secret` 使用常量时间比较，授权码只存哈希，日志不记录 code、secret 与 access token
- 停用应用或重置凭证后，新授权立即失败；已签发的 access token 最长 1 小时后自然过期
- 本系统不提供 CORS，令牌交换必须由外部系统的服务端发起

## 备份和校验

停止应用后同时备份 `data/` 和 `uploads/`。运行中只复制 `app.db` 可能遗漏 WAL 数据，也不能保证数据库与物理文件处于同一时间点。

若使用分享功能，请一并妥善保存 `SHARE_TOKEN_SECRET`（未配置时回退使用 `JWT_SECRET`）：密钥丢失后已发出的分享链接仍可访问，但无法在「我的分享」中回显，只能逐个重置链接。

```bash
npm run storage:check
npm run storage:check -- --quick
npm run storage:check -- --clean-orphans
```

完整检查验证 SQLite、逻辑引用、文件大小、SHA-256 和孤儿文件。执行 `--clean-orphans` 前应停止应用并完成备份。

## 开发验证

```bash
npm run check
npm test
npm audit --omit=dev
docker compose config
```

集成测试使用临时数据库和上传目录，不会修改实际运行数据。

## License

MIT

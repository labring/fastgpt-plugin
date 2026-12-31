# Coworkerd 0.7 阿里云 OSS 协议适配 Sidecar (`coworkerd-oss-proxy`)

零外部依赖的 Go 静态代理，用于在 Sealos 杭州集群（K8s v1.28.9 `linux/amd64`，PSA `enforce: baseline:v1.25` / `warn: restricted:v1.25`）上让 **Coworkerd 0.7** 直接使用阿里云 OSS（`oss-cn-hangzhou-internal.aliyuncs.com`）。

## 已实现的 5 项 OSS 协议改写

1. **寻址风格改写（保留原始编码路径）**
   - 将 Coworkerd 的 path-style 请求（`/<bucket>/<key>`）转换为 OSS virtual-hosted style（`Host: <bucket>.<endpoint>`，路径去除 `/<bucket>` 前缀）。
   - 直接解析 `r.RequestURI`（不使用 `http.ServeMux`），严禁二次 decode 或 normalize，原样透传 `%2E`、`%2E%2E`、`%252E`、`//`、`./`、`../`。
2. **条件写头映射与 SigV4 重签（无签名原样透传）**
   - 仅在 `PutObject`（`PUT /<key>`，排除 `UploadPart`）和 `CompleteMultipartUpload`（`POST /<key>?uploadId=...`，排除 `?uploads`）携带 `If-None-Match: *` 时移除 `If-None-Match` 并添加 `x-oss-forbid-overwrite: true`，纳入 AWS4-HMAC-SHA256 `SignedHeaders` 重签。
   - 复用 Coworkerd 传入的 `x-amz-content-sha256` 实现零缓冲流式透传；`GET`/`HEAD` 保留 `Range`、`If-Match`、`If-None-Match`。
   - **无签名请求严禁补签**，原样无签名透传给 OSS，确保 `coworkerd check storage` 的无签名 `403` 契约成立。
3. **冲突错误码映射**
   - 当请求触发了 `x-oss-forbid-overwrite: true` 且上游返回 `409` XML `<Code>FileAlreadyExists</Code>` 时，精确改写为 `412` XML `<Code>PreconditionFailed</Code>` 并更新 `Content-Length`。
4. **`ListMultipartUploads` 分页 XML 回显修补**
   - 在 `GET /?uploads` 且携带 `key-marker` / `upload-id-marker` 时，若上游返回空的 `<KeyMarker></KeyMarker>` / `<KeyMarker/>` 或 `<UploadIdMarker></UploadIdMarker>` / `<UploadIdMarker/>`，自动补回 XML 转义后的请求 marker 并更新 `Content-Length`，保持其它字节不变以通过 Coworkerd 严格 XML 解析。
5. **建桶请求可选兜底**
   - 通过 `OSS_CREATE_BUCKET_FALLBACK` 控制签名 `PUT /<bucket>` 行为：`off`（默认透传）、`head`（转为签名 `HEAD /` 检查桶存在性）、`ok`（直接返回 `200 OK`）。无签名 `PUT /<bucket>` 始终原样透传。

## 镜像形态

`sidecars/coworkerd-oss-proxy/Dockerfile` 提供两个多架构目标（`linux/amd64`、`linux/arm64`）：

| Target | 基础镜像 | 说明 |
| --- | --- | --- |
| `sidecar` | `scratch` | 独立轻量 Sidecar 镜像（仅含静态二进制 + CA 证书），与官方 `coworkerd` 同 Pod 共享 `127.0.0.1:8333`。 |
| `coworkerd-oss` | `ARG COWORKERD_IMAGE` | 一体化封装镜像，内置 `coworkerd-oss-proxy` 与 `coworkerd-oss-entrypoint`，Sealos 可单容器直接部署。 |

两种目标均满足 K8s `restricted:v1.25`：非 root `UID 10001`、drop `ALL`、支持 `readOnlyRootFilesystem: true`、内置 `/healthz` 与 `--healthcheck`。

## 环境变量

| 变量名 | 默认值 | 说明 |
| --- | --- | --- |
| `OSS_UPSTREAM_ENDPOINT` | **必填** | 上游 OSS endpoint（仅 `scheme://host[:port]`，如 `https://oss-cn-hangzhou-internal.aliyuncs.com`）。 |
| `OSS_PROXY_LISTEN_ADDR` | `127.0.0.1:8333` | 代理监听地址。 |
| `OSS_REGION` | `cn-hangzhou` | SigV4 签名区域。 |
| `OSS_ACCESS_KEY_ID` / `AWS_ACCESS_KEY_ID` | - | 默认签名 Access Key ID（与 Secret 成对设置）。 |
| `OSS_SECRET_ACCESS_KEY` / `AWS_SECRET_ACCESS_KEY` | - | 默认签名 Access Key Secret。 |
| `OSS_READ_ACCESS_KEY_ID` / `COWORKERD_READ_ACCESS_KEY` | - | 可选读/节点身份 AK，用于保留 `check storage` 的 deploy vs node RAM 策略校验。 |
| `OSS_READ_SECRET_ACCESS_KEY` / `COWORKERD_READ_SECRET_KEY` | - | 可选读/节点身份 SK。 |
| `OSS_CREDENTIALS_JSON` | - | 可选多身份映射 JSON：`{"<ak>":"<sk>"}`。 |
| `OSS_STRICT_CREDENTIAL_MATCH` | `false` | `true` 时未知入站 AK 返回 `403 InvalidAccessKeyId`，否则回退到默认凭据。 |
| `OSS_ALLOWED_BUCKETS` | 空（不限） | 可选逗号分隔桶名白名单。 |
| `OSS_CREATE_BUCKET_FALLBACK` | `off` | `off` / `head` / `ok`。 |
| `OSS_UPSTREAM_MAX_IDLE_CONNS_PER_HOST` | `128` | 上游 HTTP/1.1 长连接池每主机最大空闲连接数。 |
| `OSS_UPSTREAM_IDLE_CONN_TIMEOUT` | `18s` | 上游空闲连接超时。 |
| `OSS_UPSTREAM_RESPONSE_HEADER_TIMEOUT` | `60s` | 上游响应头超时。 |
| `OSS_UPSTREAM_DIAL_TIMEOUT` | `10s` | 上游 TCP 建连超时。 |
| `OSS_TLS_INSECURE_SKIP_VERIFY` | `false` | 仅调试用，生产保持 `false`。 |
| `OSS_PROXY_LOG_LEVEL` | `info` | `debug` / `info` / `warn` / `error`；日志永不输出 AK/SK 或签名 URL。 |
| `OSS_PROXY_ENABLED` | `true` | 仅 `coworkerd-oss` 一体化入口使用；设 `false` 直接透传官方 `coworkerd-entrypoint`。 |
| `OSS_PROXY_STARTUP_TIMEOUT_SEC` | `15` | 仅 `coworkerd-oss` 一体化入口等待 `/healthz` 就绪秒数。 |

> 并发与可靠性说明：代理无全局锁，使用 HTTP/1.1 长连接池避免大上传阻塞 5s 心跳车道；**严禁在代理层重试任何写请求（`PUT`/`POST`/`DELETE`）**，保留 Coworkerd 自身的 read-back 与 503 状态机。

## 本地测试与构建

```bash
# 单元测试 + 竞态检测 + 静态检查
cd sidecars/coworkerd-oss-proxy
go vet ./...
go test -race -v ./...

# 在仓库根目录构建独立 Sidecar 镜像
docker build --target sidecar -f sidecars/coworkerd-oss-proxy/Dockerfile -t coworkerd-oss-proxy:local .

# 在仓库根目录构建一体化镜像（需可拉取目标 COWORKERD_IMAGE）
docker build --target coworkerd-oss \
  --build-arg COWORKERD_IMAGE=ghcr.io/coworkerd/coworkerd:0.7.17 \
  -f sidecars/coworkerd-oss-proxy/Dockerfile \
  -t coworkerd-oss:local .
```

## 发布与 Sealos K8s 示例

- GitHub Actions 手动发布工作流：`.github/workflows/build-coworkerd-oss.yml`（默认推送 `ghcr.io/<owner>/fastgpt-plugin-coworkerd-oss-proxy` 与 `ghcr.io/<owner>/fastgpt-plugin-coworkerd-oss`，可选勾选 `push_aliyun` 同步 Ali Hub）。
- Sealos 杭州集群（`restricted:v1.25`、显式声明 `ephemeral-storage` 与 `sandbox.mode=auto`）部署示例：[`deploy/sealos-k8s-example.yaml`](./deploy/sealos-k8s-example.yaml)。

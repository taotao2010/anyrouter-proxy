# AnyRouter POST 代理

使用 Node.js 18+，无需运行时依赖。默认监听 `0.0.0.0:2005`，将 POST 请求转发至 `https://anyrouter.top`，保留原始路径、查询参数、请求体字节及 `Authorization` 等业务请求头。`Host` 和 HTTP 连接相关请求头会按代理协议处理。

请求体先缓存在内存中，以便收到 429 或 503 后完整重发；上游响应直接流式返回，支持 SSE。遇到 429 或 503（包括“没有符合亲和容量或等级门槛的可用渠道”）立即重试，不设等待间隔、不限制次数，也不等待 `Retry-After`。其他状态码和响应体直接返回。客户端断开时取消上游请求并停止重试。

## 启动

```bash
npm start
```

## PM2 启动

```bash
npm install -g pm2
npm run start:pm2
pm2 logs anyrouter-proxy
```

修改 `ecosystem.config.cjs` 中的 `env` 可调整配置，然后运行 `pm2 restart ecosystem.config.cjs --update-env`。

如需开机启动，运行 `pm2 startup`，执行它输出的安装命令，再运行 `pm2 save`。

## 请求示例

```bash
curl http://127.0.0.1:2005/v1/messages \
  -H "Authorization: Bearer YOUR_API_KEY" \
  -H "Content-Type: application/json" \
  -H "anthropic-version: 2023-06-01" \
  --data-binary '{"model":"YOUR_MODEL","max_tokens":128,"messages":[{"role":"user","content":"你好"}]}'
```

实际访问的上游地址为 `https://anyrouter.top/v1/messages`。API 客户端的 Base URL 可设置为 `http://127.0.0.1:2005`，或按客户端要求添加 `/v1`。

## 配置

直接启动时使用环境变量；PM2 使用配置文件中的 `env`。

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` | `2005` | 监听端口 |
| `HOST` | `0.0.0.0` | 监听地址；仅本机使用可改为 `127.0.0.1` |
| `UPSTREAM_TIMEOUT_MS` | `120000` | 每次上游请求的 socket 空闲超时，毫秒 |
| `MAX_BODY_BYTES` | `67108864` | 请求体上限，默认 64 MiB，超限返回 413 |

429 和 503 会一直立即重试，直到上游返回其他状态码或客户端断开。网络错误返回 502，上游超时返回 504。仅支持 POST，其他方法返回 405。

## 验证

```bash
npm test
```

测试使用本地模拟上游，不需要 API Key，也不会调用真实 AnyRouter 接口。
